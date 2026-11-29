"""Cohesive source-role hypothesis discovery, bidirectional span tracking, and sublayer splitting."""

from __future__ import annotations

from dataclasses import dataclass, field
import math
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

from .landmarks import (
    _fast_running_median_1d,
    refine_subms_causal_onset_sample,
    select_minimal_anchors,
)
from .stft import (
    HOP_LONG,
    HOP_SHORT,
    N_FFT_LONG,
    N_FFT_SHORT,
    get_hann_window,
    lr_to_ms_np,
)
from .time_utils import clamp_int, hz_to_note_name, safe_float, sample_to_us, us_to_sample


@dataclass
class ProposedSlot:
    slot_key: str
    family: str              # "single" | "chord_split" | "sublayer"
    source_role: str         # "percussive" | "bass" | "harmony" | "vocal_lead"
    label: str
    mask_ms: np.ndarray      # float32 [2, F_long, T_long] in [0, 1]
    raw_power_ms: np.ndarray # float32 [2, F_long, T_long]
    start_us: int
    end_us: int
    end_kind: str
    anchors: list[dict[str, Any]]
    pitch_hz: float | None
    brightness: float | None
    loudness_db: float | None
    confidence: float
    can_split_sublayers: bool
    onset_frame: int
    band_center_hz: float | None = None
    voice_f0s: list[float] = field(default_factory=list)
    preserve_transient_short: bool = False
    sub_slots: list["ProposedSlot"] = field(default_factory=list)


def _fast_interharmonic_floor_torch(power_t: torch.Tensor) -> torch.Tensor:
    """Fast inter-harmonic spectral floor via morphological opening along frequency."""
    orig_t = power_t.shape[-1]
    stride_t = max(1, orig_t // 192)
    sub = power_t[:, :, ::stride_t].unsqueeze(0)
    sm = F.avg_pool2d(F.pad(sub, (0, 0, 1, 1), mode="replicate"), kernel_size=(3, 1), stride=1)
    eroded = -F.max_pool2d(F.pad(-sm, (0, 0, 6, 6), mode="replicate"), kernel_size=(13, 1), stride=1)
    floor_sub = F.avg_pool2d(F.pad(eroded, (0, 0, 4, 4), mode="replicate"), kernel_size=(9, 1), stride=1)
    if floor_sub.shape[-1] != orig_t:
        floor_full = F.interpolate(floor_sub, size=(power_t.shape[1], orig_t), mode="bilinear", align_corners=False)
    else:
        floor_full = floor_sub
    return (floor_full.squeeze(0) * 1.45).clamp_min(0.0)


def _fast_hpss_perc_ratio(total_2d: np.ndarray) -> np.ndarray:
    """Fast vectorized harmonic-percussive soft mask ratio in [0, 1] on [F, T] power spectrogram."""
    x = torch.from_numpy(np.ascontiguousarray(total_2d, dtype=np.float32))[None, None, :, :]
    h_er = -F.max_pool2d(F.pad(-x, (4, 4, 0, 0), mode="replicate"), kernel_size=(1, 9), stride=1)
    h_est = F.avg_pool2d(F.pad(h_er, (3, 3, 0, 0), mode="replicate"), kernel_size=(1, 7), stride=1)
    p_er = -F.max_pool2d(F.pad(-x, (0, 0, 6, 6), mode="replicate"), kernel_size=(13, 1), stride=1)
    p_est = F.avg_pool2d(F.pad(p_er, (0, 0, 4, 4), mode="replicate"), kernel_size=(9, 1), stride=1)

    p2 = (p_est * 1.35).square()
    h2 = h_est.square()
    ratio = (p2 / (p2 + h2 + 1e-18)).squeeze(0).squeeze(0).numpy()
    return ratio.astype(np.float32)


def _fast_smooth_2d(arr_cft: np.ndarray) -> np.ndarray:
    x = torch.from_numpy(np.ascontiguousarray(arr_cft, dtype=np.float32)).unsqueeze(0)
    y = F.avg_pool2d(F.pad(x, (1, 1, 1, 1), mode="replicate"), kernel_size=(3, 3), stride=1)
    return y.squeeze(0).numpy()


def compute_characteristics(
    masked_power_ms: np.ndarray,
    freqs_hz: np.ndarray,
    frame_lo: int,
    frame_hi: int,
    pitch_hz: float | None,
) -> dict[str, float | None]:
    """Compute pitchHz, brightness in [0, 1], and loudnessDb over [frame_lo, frame_hi)."""
    f_lo = max(0, int(frame_lo))
    f_hi = max(f_lo + 1, min(masked_power_ms.shape[2], int(frame_hi)))
    seg = masked_power_ms[:, :, f_lo:f_hi]
    spec_e = np.sum(seg, axis=(0, 2))
    tot_e = float(np.sum(spec_e))

    if tot_e <= 1e-16:
        return {
            "pitchHz": safe_float(pitch_hz, digits=2) if pitch_hz is not None else None,
            "brightness": 0.0,
            "loudnessDb": -100.0,
        }

    norm_factor = 0.375 * (N_FFT_LONG * N_FFT_LONG) * max(1, f_hi - f_lo)
    mean_sq = max(tot_e / norm_factor, 1e-12)
    loudness_db = max(-100.0, min(12.0, 10.0 * math.log10(mean_sq)))

    valid_f = np.maximum(freqs_hz, 40.0)
    log_cent = float(np.sum(np.log2(valid_f) * spec_e) / tot_e)
    lo_b = math.log2(80.0)
    hi_b = math.log2(10000.0)
    brightness = max(0.0, min(1.0, (log_cent - lo_b) / (hi_b - lo_b)))

    return {
        "pitchHz": safe_float(pitch_hz, digits=2) if pitch_hz is not None else None,
        "brightness": safe_float(brightness, digits=4),
        "loudnessDb": safe_float(loudness_db, digits=2),
    }


def detect_multif0_klapuri(
    pcm_active_ms: np.ndarray,
    sample_rate_hz: int,
    onset_sample_rel: int,
    span_samples: int,
    *,
    max_polyphony: int = 5,
    min_rel_salience: float = 0.14,
    suppress_percussive: bool = False,
    high_sensitivity: bool = False,
    notched_f0s: list[float] | None = None,
    notch_sub_perc_hz: float = 0.0,
) -> list[tuple[float, float, float]]:
    """Multi-f0 pitch detection with formant-safe harmonic subtraction and anti-ghosting.

    Returns list of (f0_hz, salience_score, inharmonicity_beta) sorted by salience.
    """
    n_total = pcm_active_ms.shape[1]
    if n_total < 64:
        return []
    s0 = clamp_int(onset_sample_rel, 0, max(0, n_total - 64))
    s1 = clamp_int(s0 + max(2048, min(span_samples, int(0.45 * sample_rate_hz))), min(n_total, s0 + 64), n_total)
    seg = pcm_active_ms[:, s0:s1]

    n_fft_hr = 8192
    win_len = min(4096, max(256, seg.shape[1]))
    hop_hr = max(512, win_len // 4)
    if seg.shape[1] < win_len:
        pad = np.zeros((2, win_len), dtype=np.float32)
        pad[:, : seg.shape[1]] = seg
        seg = pad

    win = torch.hann_window(win_len, periodic=True, dtype=torch.float32)
    spec_hr = torch.stft(
        torch.from_numpy(seg),
        n_fft=n_fft_hr,
        hop_length=hop_hr,
        win_length=win_len,
        window=win,
        center=True,
        pad_mode="reflect" if seg.shape[-1] > n_fft_hr // 2 else "constant",
        return_complex=True,
    )
    power_hr = (spec_hr.real.square() + spec_hr.imag.square()).sum(dim=0).numpy()  # [4097, T_hr]
    q_pct = 55 if (suppress_percussive and power_hr.shape[1] >= 4) else 75
    avg_mag = np.sqrt(np.maximum(np.percentile(power_hr, q_pct, axis=1), 0.0)).astype(np.float32)
    bin_hz = sample_rate_hz / float(n_fft_hr)

    med_bins = max(11, int(round(190.0 / bin_hz)) | 1)
    smooth_bg = _fast_running_median_1d(avg_mag, med_bins)
    bg_mult = 1.12 if high_sensitivity else 1.30
    excess_mag = np.maximum(avg_mag - bg_mult * smooth_bg, 0.0)

    total_peak_e = float(np.sum(excess_mag * excess_mag))
    total_raw_e = float(np.sum(avg_mag * avg_mag)) + 1e-12
    if total_peak_e < 0.008 * total_raw_e or float(np.max(excess_mag)) < 1e-6:
        return []

    global_ref = 0.025 * float(np.max(avg_mag)) + 1e-9
    whitened_spec = excess_mag / np.sqrt(smooth_bg * smooth_bg + global_ref * global_ref) * np.sqrt(avg_mag + 1e-12)

    # Gate whitened spectrum to genuine spectral peak neighborhoods (within +-1 bin of a local maximum of avg_mag)
    # so sloped Hann mainlobe/transient skirts never synthesize sub-harmonic ghosts (e.g. 50 Hz under 82 Hz bass)!
    n_bins = len(whitened_spec)
    local_pk = np.zeros(n_bins, dtype=bool)
    if n_bins >= 7:
        mid_sl = avg_mag[2:-2]
        local_pk[2:-2] = (
            (mid_sl >= avg_mag[1:-3])
            & (mid_sl >= avg_mag[3:-1])
            & (excess_mag[2:-2] > 0.0)
            & (mid_sl > 1.05 * np.minimum(avg_mag[:-4], avg_mag[4:]))
        )
        peak_neigh = local_pk.copy()
        peak_neigh[1:] |= local_pk[:-1]
        peak_neigh[:-1] |= local_pk[1:]
        whitened_spec = whitened_spec * peak_neigh.astype(np.float32)

    cents = np.arange(0.0, 1200.0 * math.log2(3200.0 / 45.0), 10.0, dtype=np.float32)
    f0_grid = 45.0 * (2.0 ** (cents / 1200.0))
    max_h = 16
    h_idx = np.arange(1, max_h + 1, dtype=np.float32)[None, :]
    h_weights = (1.0 / (h_idx ** 0.60)).astype(np.float32)

    working = whitened_spec.copy()
    if notch_sub_perc_hz > 0.0:
        working[: clamp_int(int(round(notch_sub_perc_hz / bin_hz)), 0, n_bins)] = 0.0
    if notched_f0s:
        for f_rej in notched_f0s:
            if f_rej <= 20.0:
                continue
            for h_r in range(1, 27):
                fc_r = h_r * f_rej
                if fc_r >= 0.485 * sample_rate_hz:
                    break
                lo_r = clamp_int(int(math.floor(fc_r * (2.0 ** (-42.0 / 1200.0)) / bin_hz)) - 1, 0, n_bins)
                hi_r = clamp_int(int(math.ceil(fc_r * (2.0 ** (42.0 / 1200.0)) / bin_hz)) + 2, lo_r, n_bins)
                working[lo_r:hi_r] *= 0.03
    found: list[tuple[float, float, float]] = []
    first_salience = 0.0

    harm_freqs = f0_grid[:, None] * h_idx
    harm_bins = np.rint(harm_freqs / bin_hz).astype(np.int32)
    valid_mask = (harm_bins >= 2) & (harm_bins < n_bins - 2)
    safe_bins = np.clip(harm_bins, 2, n_bins - 3)

    odd_mask = ((np.arange(1, max_h + 1) % 2) == 1)[None, :].astype(np.float32)
    upper_odd_mask = (((np.arange(1, max_h + 1) % 2) == 1) & (np.arange(1, max_h + 1) >= 3))[None, :].astype(np.float32)
    even_mask = 1.0 - odd_mask
    non_mod3_mask = ((np.arange(1, max_h + 1) % 3) != 0)[None, :].astype(np.float32)

    for _iter in range(max_polyphony):
        vals = np.maximum(
            working[safe_bins],
            np.maximum(working[safe_bins - 1], working[safe_bins + 1]),
        ) * valid_mask

        weighted = vals * h_weights
        e_odd = np.sum(weighted * odd_mask, axis=1)
        e_upper_odd = np.sum(weighted * upper_odd_mask, axis=1)
        e_even = np.sum(weighted * even_mask, axis=1)
        e_non3 = np.sum(weighted * non_mod3_mask, axis=1)
        sal = e_odd + e_even

        sub_oct_gate = np.where(
            (e_odd >= 0.24 * (e_even + 1e-9)) & ((e_even <= 0.35 * vals[:, 0]) | (e_upper_odd >= 0.20 * (e_even + 1e-9))),
            1.0,
            0.04,
        )
        sub_fifth_gate = np.where(e_non3 >= 0.22 * (sal + 1e-9), 1.0, 0.04)
        row_max = np.max(vals, axis=1, keepdims=True)
        # Require actual fundamental h=1 OR consecutive lower harmonics (h=2 & h=3) to reject 3/5 & 2/5 sub-harmonic ghosts!
        low_h_support = np.where(
            (vals[:, 0] >= 0.10 * row_max[:, 0])
            | ((vals[:, 1] >= 0.14 * row_max[:, 0]) & (vals[:, 2] >= 0.14 * row_max[:, 0])),
            1.0,
            0.03,
        )
        active_h_count = np.sum((vals > 0.12 * row_max + 1e-8) & valid_mask, axis=1)
        min_h_req = np.where(f0_grid > 900.0, 2, 3)
        multi_h_gate = np.where(active_h_count >= min_h_req, 1.0, 0.12)

        scored = sal * sub_oct_gate * sub_fifth_gate * low_h_support * multi_h_gate
        best_i = int(np.argmax(scored))
        best_score = float(scored[best_i])
        if _iter == 0:
            first_salience = best_score
            if first_salience <= 1e-6:
                break
        elif best_score < min_rel_salience * first_salience:
            break

        base_f0 = float(f0_grid[best_i])
        fine_f0s = base_f0 * (2.0 ** (np.linspace(-18.0, 18.0, 25, dtype=np.float32) / 1200.0))
        best_f0 = base_f0
        best_beta = 0.0
        best_fine_val = -1.0
        for beta in (0.0, 1.5e-4, 8e-4):
            stretch = np.sqrt(1.0 + beta * (h_idx * h_idx))
            ff = fine_f0s[:, None] * h_idx * stretch
            fb = np.clip(ff / bin_hz, 1.0, n_bins - 2.001)
            b0 = fb.astype(np.int32)
            frac = fb - b0
            interp_v = ((1.0 - frac) * working[b0] + frac * working[b0 + 1]) * (ff < 0.48 * sample_rate_hz)
            sc = np.sum(interp_v * h_weights, axis=1)
            idx_f = int(np.argmax(sc))
            if float(sc[idx_f]) > best_fine_val:
                best_fine_val = float(sc[idx_f])
                best_f0 = float(fine_f0s[idx_f])
                best_beta = float(beta)

        is_dup = False
        for prev_f0, _, _ in found:
            cents_diff = abs(1200.0 * math.log2(best_f0 / prev_f0))
            sub_oct_cents = abs(1200.0 * math.log2((2.0 * best_f0) / prev_f0))
            if cents_diff < 55.0:
                is_dup = True
                break
            if sub_oct_cents < 55.0 and float(e_odd[best_i]) < 0.72 * float(e_even[best_i] + 1e-9):
                is_dup = True
                break
        if not is_dup:
            found.append((best_f0, best_score, best_beta))

        h_all = np.arange(1, 32, dtype=np.float32)
        f_all = best_f0 * h_all * np.sqrt(1.0 + best_beta * h_all * h_all)
        valid_all = f_all < 0.485 * sample_rate_hz
        h_all = h_all[valid_all]
        f_all = f_all[valid_all]
        if len(f_all) > 0:
            amps = np.zeros(len(f_all), dtype=np.float32)
            radii = np.maximum(2, np.rint(0.026 * f_all / bin_hz).astype(np.int32))
            for k_h, (fk, rk) in enumerate(zip(f_all, radii)):
                bk = int(round(fk / bin_hz))
                lo_b = max(0, bk - int(rk))
                hi_b = min(n_bins, bk + int(rk) + 1)
                amps[k_h] = float(np.max(working[lo_b:hi_b])) if hi_b > lo_b else 0.0

            odd_amps = amps[0::2]
            # Confirm whether upper odd harmonics exist (true rich/formant voice vs pure low kick thump)
            has_rich_odd = len(odd_amps) >= 3 and float(np.max(odd_amps[1:min(6, len(odd_amps))])) > 0.14 * float(
                max(amps[0], np.max(amps[:4]), 1e-9)
            )
            if len(odd_amps) >= 3 and not has_rich_odd:
                padded_odd = np.pad(odd_amps, (1, 1), mode="edge")
                med_odd = np.median(
                    np.stack([padded_odd[:-2], padded_odd[1:-1], padded_odd[2:]], axis=0),
                    axis=0,
                )
                med_odd[0] = max(med_odd[0], odd_amps[0])
                smooth_ref = np.interp(
                    np.arange(len(amps), dtype=np.float32),
                    np.arange(0, len(amps), 2, dtype=np.float32),
                    med_odd,
                )
                cap_amps = np.minimum(amps, 1.65 * smooth_ref)
            elif len(odd_amps) >= 4:
                # Formant-tolerant subtraction:
                # - For midrange/vocal leads (f0 >= 175 Hz), subtract full measured harmonics h=1..14 so vowel
                #   formants (F1/F2/F3) never split into separate harmonic ghosts.
                # - For low bass roots (f0 < 175 Hz), bound h >= 4 by a natural bass decay envelope anchored at
                #   h=1..3 so independent upper chords (e.g. C4-E4-G4 over C2 bass) are never wiped out!
                padded_odd = np.pad(odd_amps, (1, 1), mode="edge")
                max_local_odd = np.maximum(padded_odd[:-2], np.maximum(padded_odd[1:-1], padded_odd[2:]))
                smooth_ref = np.interp(
                    np.arange(len(amps), dtype=np.float32),
                    np.arange(0, len(amps), 2, dtype=np.float32),
                    max_local_odd,
                )
                cap_amps = amps.copy()
                if best_f0 < 175.0 and len(amps) > 3:
                    # Bound h >= 4 by natural decaying bass envelope (capped by 0.55*h1 so snare/chord overlap at h3 never inflates!)
                    bass_anchor = min(float(amps[2]), max(0.55 * float(amps[0]), 0.62 * float(amps[1])))
                    bass_curve = bass_anchor * np.power(3.0 / np.maximum(h_all[3:], 3.0), 0.65)
                    cap_amps[3:] = np.minimum(cap_amps[3:], 1.25 * bass_curve)
                elif len(amps) > 14:
                    cap_amps[14:] = np.minimum(amps[14:], 2.8 * smooth_ref[14:])
            else:
                cap_amps = amps

            for fk, rk, ak in zip(f_all, radii, cap_amps):
                bk = int(round(fk / bin_hz))
                lo_b = max(0, bk - int(rk) - 1)
                hi_b = min(n_bins, bk + int(rk) + 2)
                working[lo_b:hi_b] = np.maximum(working[lo_b:hi_b] - 1.20 * ak, 0.0)

    return found


def detect_cohesive_percussive_slot(
    pcm_lr_full: np.ndarray,
    *,
    pcm_start_sample: int,
    power_raw_ms: np.ndarray,
    avail_weight: np.ndarray,
    freqs_long_hz: np.ndarray,
    base_frame: int,
    click_us: int,
    sample_rate_hz: int,
    duration_us: int,
    win_start_us: int,
    win_end_us: int,
    clamped_start_us: int | None,
    clamped_end_us: int | None,
    local_landmarks: list[dict[str, Any]],
    search_radius_us: int = 90_000,
) -> ProposedSlot | None:
    """Detect crisp percussive/drum event near click_us on short-hop STFT + native stereo PCM.

    Unifies attack click + resonant sub/mid body + high-band wires/cymbal into ONE cohesive
    `percussive` hypothesis with ms-accurate `[startUs, endUs]`, while strictly rejecting pure
    harmonic synth/bass note-on steps so single tonal instruments are never fragmented!
    """
    sr = sample_rate_hz
    c_samp_global = us_to_sample(click_us, sr)
    pre_pad = int(round(0.180 * sr))
    post_pad = int(round(0.380 * sr))
    rad_samp = int(round((search_radius_us / 1_000_000.0) * sr))

    lo_rel = max(0, (c_samp_global - pre_pad) - pcm_start_sample)
    hi_rel = min(pcm_lr_full.shape[1], (c_samp_global + post_pad) - pcm_start_sample)
    if hi_rel - lo_rel < 512:
        return None

    seg_lr = pcm_lr_full[:, lo_rel:hi_rel]
    seg_ms = torch.from_numpy(lr_to_ms_np(seg_lr))
    seg_global_start = pcm_start_sample + lo_rel

    # Short STFT (N_FFT=256, hop=64 -> 1.33ms hop) for crisp transient flux + medium 512-pt for sub/body
    win_256 = get_hann_window(N_FFT_SHORT)
    spec_256 = torch.stft(
        seg_ms,
        n_fft=N_FFT_SHORT,
        hop_length=HOP_SHORT,
        win_length=N_FFT_SHORT,
        window=win_256,
        center=True,
        pad_mode="reflect" if seg_ms.shape[-1] > N_FFT_SHORT // 2 else "constant",
        return_complex=True,
    )
    pow_256 = (spec_256.real.square() + spec_256.imag.square()).sum(dim=0).numpy()  # [129, T_s]
    t_s = pow_256.shape[1]
    if t_s < 16:
        return None

    win_512 = get_hann_window(512)
    spec_512 = torch.stft(
        seg_ms,
        n_fft=512,
        hop_length=HOP_SHORT,
        win_length=512,
        window=win_512,
        center=True,
        pad_mode="reflect" if seg_ms.shape[-1] > 256 else "constant",
        return_complex=True,
    )
    pow_512 = (spec_512.real.square() + spec_512.imag.square()).sum(dim=0).numpy()  # [257, T_s]
    freqs_512 = np.linspace(0.0, sr * 0.5, pow_512.shape[0], dtype=np.float32)

    sub_b = (freqs_512 >= 35.0) & (freqs_512 <= 165.0)
    body_b = (freqs_512 > 165.0) & (freqs_512 <= 480.0)
    mid_b = (freqs_512 > 480.0) & (freqs_512 <= 3600.0)
    hi_b = freqs_512 > 3600.0

    band_envs = np.stack(
        [
            np.sum(pow_512[sub_b], axis=0),
            np.sum(pow_512[body_b], axis=0),
            np.sum(pow_512[mid_b], axis=0),
            np.sum(pow_512[hi_b], axis=0),
        ],
        axis=0,
    )  # [4, T_s]

    # Positive log-flux across bands (detects drum hits cleanly even over loud sustained pads!)
    hop_ms = 1000.0 * HOP_SHORT / float(sr)
    med_w = max(9, int(round(65.0 / hop_ms)) | 1)
    band_baselines = np.stack([_fast_running_median_1d(band_envs[b], med_w) for b in range(4)], axis=0)
    band_excess = np.maximum(band_envs - 1.12 * band_baselines, 0.0)

    log_p = np.log1p(pow_256 * (80.0 / (float(np.mean(pow_256)) + 1e-12)))
    d_log_p = np.maximum(log_p[:, 1:] - log_p[:, :-1], 0.0)
    freqs_256 = np.linspace(0.0, sr * 0.5, pow_256.shape[0], dtype=np.float32)
    hi_256 = freqs_256 >= 3800.0
    hi_pow = pow_256[hi_256]
    log_p_hi = np.log1p(hi_pow * (80.0 / (float(np.mean(hi_pow)) + 1e-12))) if np.any(hi_256) else log_p
    d_log_hi = np.maximum(log_p_hi[:, 1:] - log_p_hi[:, :-1], 0.0)
    pos_flux = np.zeros(t_s, dtype=np.float32)
    pos_flux[1:] = np.maximum(np.mean(d_log_p, axis=0), 0.88 * np.mean(d_log_hi, axis=0))
    flux_med = _fast_running_median_1d(pos_flux, med_w)
    flux_mad = _fast_running_median_1d(np.abs(pos_flux - flux_med), med_w)

    search_s_lo = max(2, (c_samp_global - rad_samp - seg_global_start) // HOP_SHORT)
    search_s_hi = min(t_s - 4, (c_samp_global + rad_samp - seg_global_start) // HOP_SHORT + 1)
    if clamped_start_us is not None:
        search_s_lo = max(search_s_lo, (us_to_sample(clamped_start_us, sr) - seg_global_start) // HOP_SHORT)
    if clamped_end_us is not None:
        search_s_hi = min(search_s_hi, (us_to_sample(clamped_end_us, sr) - seg_global_start) // HOP_SHORT)
    if search_s_hi <= search_s_lo:
        return None

    # Score candidate onset frames inside [click_us - 90ms, click_us + 90ms] by transient crest & click proximity
    cand_frames = np.arange(search_s_lo, search_s_hi)
    click_s_fr = (c_samp_global - seg_global_start) / float(HOP_SHORT)
    dt_ms = (click_s_fr - cand_frames) * hop_ms
    prox = np.exp(-0.5 * (dt_ms / np.where(dt_ms >= 0.0, 55.0, 35.0)) ** 2)
    flux_snr = (pos_flux[cand_frames] - flux_med[cand_frames]) / (1.4826 * flux_mad[cand_frames] + 0.03)
    best_rel_i = int(np.argmax(flux_snr * (0.45 + 0.55 * prox)))
    p_fr = int(cand_frames[best_rel_i])

    if float(flux_snr[best_rel_i]) < 2.2:
        return None

    # Refine exact causal onset sample to < 1.5 ms on raw stereo PCM
    refined_seg_samp = refine_subms_causal_onset_sample(seg_lr, p_fr * HOP_SHORT, sr)
    p_fr_exact = clamp_int(refined_seg_samp // HOP_SHORT, 1, t_s - 4)
    onset_global_samp = seg_global_start + refined_seg_samp
    s_us = clamp_int(sample_to_us(max(0, onset_global_samp), sr), max(0, win_start_us), max(0, duration_us - 2))
    if clamped_start_us is not None:
        s_us = clamp_int(clamped_start_us, 0, max(0, duration_us - 2))

    # Inspect post-onset [0..260ms] excess profile to verify genuine percussive physics vs pure harmonic note-on!
    pre_fr_lo = max(0, p_fr_exact - int(round(45.0 / hop_ms)))
    pre_fr_hi = max(pre_fr_lo + 1, p_fr_exact - 2)
    pre_band_med = np.median(band_envs[:, pre_fr_lo:pre_fr_hi], axis=1, keepdims=True)
    post_fr_hi = min(t_s, p_fr_exact + int(round(280.0 / hop_ms)))
    if post_fr_hi <= p_fr_exact + 6:
        return None

    post_excess = np.maximum(band_envs[:, p_fr_exact:post_fr_hi] - 1.08 * pre_band_med, 0.0)  # [4, T_post]
    tot_post_ex = np.sum(post_excess, axis=0)
    atk_frames = min(post_excess.shape[1], max(3, int(round(28.0 / hop_ms))))
    pk_atk_ex = float(np.max(tot_post_ex[:atk_frames]))
    mix_ref_e = float(np.max(np.sum(band_envs, axis=0))) + 1e-16
    if pk_atk_ex < 0.012 * mix_ref_e:
        return None

    # Check 1: Impulsive decay vs flat sustained tone
    sus_lo = min(post_excess.shape[1] - 1, int(round(75.0 / hop_ms)))
    sus_hi = min(post_excess.shape[1], int(round(210.0 / hop_ms)))
    sus_med_ex = float(np.median(tot_post_ex[sus_lo:sus_hi])) if sus_hi > sus_lo + 2 else 0.0
    decays_impulsively = sus_med_ex < 0.42 * pk_atk_ex

    # Check 2: Sub pitch-drop (Kick) OR Broadband aperiodic noise flatness (Snare / Clap / Hat / Beater click)
    early_hi = min(t_s, p_fr_exact + max(3, int(round(20.0 / hop_ms))))
    mid_late_lo = min(t_s - 2, p_fr_exact + int(round(32.0 / hop_ms)))
    mid_late_hi = min(t_s, p_fr_exact + int(round(105.0 / hop_ms)))

    sub_idxs = np.where((freqs_512 >= 38.0) & (freqs_512 <= 240.0))[0]
    has_pitch_drop = False
    if sub_idxs.size >= 2 and mid_late_hi > mid_late_lo:
        sub_pre_spec = np.median(pow_512[sub_idxs, pre_fr_lo:pre_fr_hi], axis=1)
        w_e = np.maximum(np.mean(pow_512[sub_idxs, p_fr_exact:early_hi], axis=1) - sub_pre_spec, 0.0)
        w_l = np.maximum(np.mean(pow_512[sub_idxs, mid_late_lo:mid_late_hi], axis=1) - sub_pre_spec, 0.0)
        if float(np.sum(w_e)) > 1e-10 and float(np.sum(w_l)) > 1e-10:
            f_early = float(np.sum(freqs_512[sub_idxs] * w_e) / np.sum(w_e))
            f_late = float(np.sum(freqs_512[sub_idxs] * w_l) / np.sum(w_l))
            has_pitch_drop = f_early > 1.18 * f_late

    # Spectral flatness of transient excess across mid-crack, high-hat sizzle, and wideband noise ranges
    hf_win_hi = min(t_s, p_fr_exact + max(3, int(round(32.0 / hop_ms))))
    noise_ranges = [
        (900.0, 4500.0),
        (4500.0, min(15000.0, 0.46 * sr)),
        (900.0, min(14000.0, 0.46 * sr)),
    ]
    total_atk_ex = float(np.sum(tot_post_ex[: max(2, hf_win_hi - p_fr_exact)])) + 1e-15
    hf_flatness = 0.0
    for f_lo_n, f_hi_n in noise_ranges:
        b_idxs = np.where((freqs_512 >= f_lo_n) & (freqs_512 <= f_hi_n))[0]
        if b_idxs.size < 5:
            continue
        b_pre = np.median(pow_512[b_idxs, pre_fr_lo:pre_fr_hi], axis=1)
        b_atk = np.maximum(np.mean(pow_512[b_idxs, p_fr_exact:hf_win_hi], axis=1) - b_pre, 0.0)
        b_e = float(np.sum(b_atk)) * max(1, hf_win_hi - p_fr_exact)
        if b_e >= 0.03 * total_atk_ex and float(np.mean(b_atk)) > 1e-12:
            geo_b = float(np.exp(np.mean(np.log(b_atk + 1e-12))))
            arith_b = float(np.mean(b_atk)) + 1e-12
            hf_flatness = max(hf_flatness, geo_b / arith_b)

    e_hi_early = float(np.sum(post_excess[3, : min(post_excess.shape[1], int(round(90.0 / hop_ms)))]))
    e_tot_early = float(np.sum(post_excess[:, : min(post_excess.shape[1], int(round(90.0 / hop_ms)))])) + 1e-15

    # Also measure high-resolution harmonicity of [8ms..110ms] post-onset to reject pure staccato harmonic tones/plucks!
    h_chk_lo = min(seg_lr.shape[1] - 64, refined_seg_samp + int(round(0.008 * sr)))
    h_chk_len = min(seg_lr.shape[1] - h_chk_lo, int(round(0.110 * sr)))
    pure_steady_harmonic = False
    if h_chk_len >= 1024 and not has_pitch_drop and e_hi_early < 0.65 * e_tot_early:
        cand_p = detect_multif0_klapuri(seg_ms.numpy(), sr, h_chk_lo, h_chk_len, max_polyphony=2, min_rel_salience=0.20)
        if cand_p:
            f0_chk = cand_p[0][0]
            # Check fraction of post-onset energy explained by steady harmonic series h * f0_chk
            n_fft_c = 2048
            seg_c = seg_ms[:, h_chk_lo : h_chk_lo + h_chk_len]
            if seg_c.shape[1] < n_fft_c:
                seg_c = F.pad(seg_c, (0, n_fft_c - seg_c.shape[1]))
            sp_c = torch.stft(
                seg_c,
                n_fft=n_fft_c,
                hop_length=512,
                win_length=n_fft_c,
                window=get_hann_window(n_fft_c),
                center=True,
                pad_mode="reflect" if seg_c.shape[-1] > n_fft_c // 2 else "constant",
                return_complex=True,
            )
            p_c = (sp_c.real.square() + sp_c.imag.square()).sum(dim=0).mean(dim=-1).numpy()
            bw_c = sr / float(n_fft_c)
            comb_c = np.zeros_like(p_c)
            for h_k in range(1, 28):
                fc_k = h_k * f0_chk
                if fc_k >= 0.48 * sr:
                    break
                bc_k = int(round(fc_k / bw_c))
                rad_k = max(2, int(round(0.025 * fc_k / bw_c)))
                comb_c[max(0, bc_k - rad_k) : min(len(p_c), bc_k + rad_k + 1)] = 1.0
            harm_ratio = float(np.sum(p_c * comb_c)) / (float(np.sum(p_c)) + 1e-15)
            if harm_ratio > 0.78:
                pure_steady_harmonic = True

    is_genuine_perc = decays_impulsively and (has_pitch_drop or hf_flatness >= 0.26) and not pure_steady_harmonic
    if not is_genuine_perc:
        return None

    # Measure tight percussive [startUs, endUs] on smoothed 1.33 ms excess envelope!
    sm_k = np.ones(3, dtype=np.float32) / 3.0
    sm_ex = np.convolve(np.pad(tot_post_ex, (1, 1), mode="edge"), sm_k, mode="valid")
    pk_sm = max(float(np.max(sm_ex[:atk_frames])), 1e-16)
    pre_noise_ex = float(np.percentile(np.sum(band_excess[:, pre_fr_lo:pre_fr_hi], axis=0), 75)) if pre_fr_hi > pre_fr_lo else 0.0
    stop_thresh = max(0.035 * pk_sm, 1.6 * pre_noise_ex)

    e_sub_tot = float(np.sum(post_excess[0, : int(round(180.0 / hop_ms))]))
    e_body_tot = float(np.sum(post_excess[1, : int(round(160.0 / hop_ms))]))
    e_mid_tot = float(np.sum(post_excess[2, : int(round(120.0 / hop_ms))]))
    e_hi_tot = float(np.sum(post_excess[3, : int(round(140.0 / hop_ms))]))
    e_sum_bands = e_sub_tot + e_body_tot + e_mid_tot + e_hi_tot + 1e-16

    if e_sub_tot > 0.30 * e_sum_bands or has_pitch_drop:
        lbl = "Kick Drum"
        max_dur_ms = 250.0
        band_center = 75.0
    elif e_hi_tot > 0.52 * e_sum_bands and e_body_tot < 0.18 * e_sum_bands:
        lbl = "Hi-Hat / Cymbal"
        max_dur_ms = 175.0
        band_center = 7500.0
    elif (e_body_tot + e_mid_tot) > 0.25 * e_sum_bands and e_hi_tot > 0.08 * e_sum_bands:
        lbl = "Snare / Clap Hit"
        max_dur_ms = 230.0
        band_center = 1600.0
    else:
        lbl = "Percussive Hit"
        max_dur_ms = 210.0
        band_center = 1200.0

    max_rel_fr = min(len(sm_ex) - 1, max(12, int(round(max_dur_ms / hop_ms))))
    min_rel_fr = min(max_rel_fr, max(8, int(round(22.0 / hop_ms))))
    end_rel_fr = max_rel_fr
    for r_i in range(min_rel_fr, max_rel_fr):
        if float(sm_ex[r_i]) <= stop_thresh and float(np.median(sm_ex[r_i : min(len(sm_ex), r_i + 4)])) <= stop_thresh * 1.4:
            end_rel_fr = r_i
            break
        # Stop before a new distinct re-attack
        if r_i >= int(round(28.0 / hop_ms)) and float(sm_ex[r_i]) < 0.28 * pk_sm and r_i + 3 < len(sm_ex):
            if float(sm_ex[r_i + 3]) > 2.8 * max(float(sm_ex[r_i]), 1e-15) and float(sm_ex[r_i + 3]) > 0.40 * pk_sm:
                end_rel_fr = r_i
                break

    end_global_samp = seg_global_start + (p_fr_exact + end_rel_fr) * HOP_SHORT
    e_us = sample_to_us(max(0, end_global_samp), sr)
    e_us = clamp_int(e_us, min(duration_us, s_us + 18_000), min(win_end_us, duration_us))
    if clamped_end_us is not None:
        e_us = clamp_int(clamped_end_us, s_us + 1, duration_us)

    # Build unified cohesive Mid/Side mask on long STFT grid covering click + body + wires
    n_bins_l, n_frames_l = power_raw_ms.shape[1], power_raw_ms.shape[2]
    s_fr_l = clamp_int(us_to_sample(s_us, sr) // HOP_LONG - base_frame, 0, n_frames_l - 1)
    e_fr_l = clamp_int((us_to_sample(e_us, sr) + HOP_LONG - 1) // HOP_LONG - base_frame + 1, s_fr_l + 1, n_frames_l)

    loc_lo = max(0, s_fr_l - 6)
    loc_hi = min(n_frames_l, e_fr_l + 6)
    total_l = power_raw_ms[0] + power_raw_ms[1]
    perc_ratio_loc = _fast_hpss_perc_ratio(total_l[:, loc_lo:loc_hi])

    # Frequency weighting unifying sub/body + transient crack + high wires according to detected drum excess
    w_sub = float(e_sub_tot / e_sum_bands)
    w_body = float(e_body_tot / e_sum_bands)
    w_mid = float(e_mid_tot / e_sum_bands)
    w_hi = float(e_hi_tot / e_sum_bands)

    band_prof_l = np.zeros(n_bins_l, dtype=np.float32)
    band_prof_l[freqs_long_hz <= 175.0] = 0.25 + 1.45 * w_sub
    band_prof_l[(freqs_long_hz > 175.0) & (freqs_long_hz <= 520.0)] = 0.30 + 1.35 * max(w_sub * 0.5, w_body)
    band_prof_l[(freqs_long_hz > 520.0) & (freqs_long_hz <= 3800.0)] = 0.35 + 1.30 * max(w_body * 0.5, w_mid)
    band_prof_l[freqs_long_hz > 3800.0] = 0.35 + 1.35 * max(w_mid * 0.4, w_hi)
    band_prof_l = np.clip(band_prof_l, 0.20, 1.0)

    # Subtract pre-hit stationary harmonic background in each bin so sustained chord bleed is suppressed
    if s_fr_l >= 2:
        pre_bg_l = np.median(power_raw_ms[:, :, max(0, s_fr_l - 8) : s_fr_l], axis=2, keepdims=True)
    else:
        pre_bg_l = np.zeros((2, n_bins_l, 1), dtype=np.float32)

    span_len_l = max(1, e_fr_l - s_fr_l)
    env_decay_l = np.exp(-np.linspace(0.0, 2.2, span_len_l, dtype=np.float32))[None, None, :]
    p_slice_l = perc_ratio_loc[:, s_fr_l - loc_lo : e_fr_l - loc_lo]
    span_raw = power_raw_ms[:, :, s_fr_l:e_fr_l]
    wiener_ex = np.clip((span_raw - 0.82 * pre_bg_l) / (span_raw + 0.12 * pre_bg_l + 1e-15), 0.15, 1.0)
    combined_gain = np.clip(
        np.maximum(p_slice_l[None, :, :] * 1.15, wiener_ex * band_prof_l[None, :, None]) * (0.45 + 0.55 * env_decay_l),
        0.0,
        1.0,
    )
    # Preserve initial transient click across all frequency bins in the first 2 STFT frames
    atk_l = min(span_len_l, 2)
    combined_gain[:, :, :atk_l] = np.maximum(combined_gain[:, :, :atk_l], wiener_ex[:, :, :atk_l] * 0.88)

    mask_ms = np.zeros_like(avail_weight, dtype=np.float32)
    mask_ms[:, :, s_fr_l:e_fr_l] = np.clip(avail_weight[:, :, s_fr_l:e_fr_l] * combined_gain, 0.0, 1.0)
    raw_v = power_raw_ms * mask_ms

    ch = compute_characteristics(power_raw_ms * (mask_ms * mask_ms), freqs_long_hz, s_fr_l, e_fr_l, None)
    share = float(np.sum((power_raw_ms * (mask_ms * mask_ms))[:, :, s_fr_l:e_fr_l])) / (
        float(np.sum(power_raw_ms[:, :, s_fr_l:e_fr_l])) + 1e-16
    )
    conf = round(float(min(0.97, max(0.35, 0.52 + 0.44 * math.sqrt(min(1.0, share * 1.8))))), 4)
    ancs = select_minimal_anchors(s_us, e_us, "observed", local_landmarks, is_percussive=True)

    return ProposedSlot(
        slot_key="percussive_0",
        family="single",
        source_role="percussive",
        label=lbl,
        mask_ms=mask_ms,
        raw_power_ms=raw_v,
        start_us=int(s_us),
        end_us=int(e_us),
        end_kind="observed",
        anchors=ancs,
        pitch_hz=None,
        brightness=ch["brightness"],
        loudness_db=ch["loudnessDb"],
        confidence=conf,
        can_split_sublayers=True,
        onset_frame=s_fr_l,
        band_center_hz=band_center,
        preserve_transient_short=True,
    )


def _track_voice_span_bidirectional(
    excess_2d: np.ndarray,
    total_mix_t: np.ndarray,
    perc_spike_t: np.ndarray,
    freqs_hz: np.ndarray,
    *,
    f0_hz: float,
    beta: float,
    probe_frame: int,
    base_frame: int,
    sample_rate_hz: int,
    duration_us: int,
    win_start_us: int,
    win_end_us: int,
    clamped_start_us: int | None,
    clamped_end_us: int | None,
    local_landmarks: list[dict[str, Any]],
    perc_interval_frames: tuple[int, int] | None = None,
    rejected_f0s: list[float] | None = None,
) -> tuple[int, int, int, int, str]:
    """Trace [start_frame, end_frame] and [startUs, endUs] backward & forward up to +-3.5s from probe_frame."""
    n_bins, n_frames = excess_2d.shape
    bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4
    p_fr = clamp_int(probe_frame, 0, n_frames - 1)

    h_idx = np.arange(1, 15, dtype=np.float32)
    fh = f0_hz * h_idx * np.sqrt(1.0 + beta * h_idx * h_idx)
    valid = fh < freqs_hz[-1] * 0.96
    fh = fh[valid]
    h_idx = h_idx[valid]
    if len(fh) == 0:
        s_u = sample_to_us(max(0, (base_frame + p_fr) * HOP_LONG), sample_rate_hz)
        return p_fr, min(n_frames, p_fr + 4), s_u, min(duration_us, s_u + 50_000), "estimated"

    is_rej_self = bool(
        rejected_f0s and any(abs(1200.0 * math.log2(f0_hz / fr)) < 60.0 for fr in rejected_f0s if fr > 20.0)
    )
    rel_rad = 0.022 if is_rej_self or not rejected_f0s else 0.014

    comb_w = np.zeros(n_bins, dtype=np.float32)
    harm_slices: list[np.ndarray] = []
    for k_i, fk in enumerate(fh):
        if not is_rej_self and rejected_f0s:
            # Skip upper harmonics that collide closely with harmonics of a dismissed foreground voice
            collides_rej = False
            for fr in rejected_f0s:
                if fr > 20.0:
                    m_near = max(1, round(fk / fr))
                    if m_near <= 26 and abs(1200.0 * math.log2(fk / (m_near * fr))) <= 36.0:
                        collides_rej = True
                        break
            if collides_rej and k_i >= 2:
                continue
        bc = int(round(fk / bin_bw))
        rad = max(1, int(round(rel_rad * fk / bin_bw)))
        lo_b = max(0, bc - rad)
        hi_b = min(n_bins, bc + rad + 1)
        w_h = 1.0 / ((k_i + 1) ** 0.45)
        comb_w[lo_b:hi_b] = np.maximum(comb_w[lo_b:hi_b], w_h)
        harm_slices.append(np.max(excess_2d[lo_b:hi_b, :], axis=0))

    if not harm_slices:
        bc0 = clamp_int(int(round(fh[0] / bin_bw)), 0, n_bins - 1)
        comb_w[bc0] = 1.0
        harm_slices.append(excess_2d[bc0, :])

    harm_mat = np.stack(harm_slices, axis=0)  # [H_act, T]
    # Discount single-frame broadband drum spikes so kicks don't create false valleys or false early starts
    clean_factor = 1.0 - 0.65 * perc_spike_t
    raw_curve = (comb_w @ excess_2d) * clean_factor

    # Smooth over ~35ms (3 frames) to eliminate unison beating dips
    sm_k = np.array([0.22, 0.56, 0.22], dtype=np.float32)
    smooth_e = np.convolve(np.pad(raw_curve, (1, 1), mode="edge"), sm_k, mode="valid") if n_frames >= 3 else raw_curve
    smooth_mix = np.convolve(np.pad(total_mix_t, (1, 1), mode="edge"), sm_k, mode="valid") if n_frames >= 3 else total_mix_t

    # Choose unoccluded reference frames around probe_frame (skipping concurrent kick/snare burst frames!)
    cand_ref_lo = max(0, p_fr - 16)
    cand_ref_hi = min(n_frames, p_fr + 28)
    clean_ref_idxs = [
        idx_r
        for idx_r in range(cand_ref_lo, cand_ref_hi)
        if perc_spike_t[idx_r] < 0.35
        and (perc_interval_frames is None or not (perc_interval_frames[0] <= idx_r <= perc_interval_frames[1]))
        and float(smooth_e[idx_r]) > 0.15 * float(np.max(smooth_e[cand_ref_lo:cand_ref_hi]) + 1e-16)
    ]
    if len(clean_ref_idxs) >= 3:
        e_ref = max(float(np.percentile(smooth_e[clean_ref_idxs], 75)), float(smooth_e[p_fr]), 1e-16)
        ref_vec = np.median(harm_mat[:, clean_ref_idxs], axis=1)
    else:
        ref_lo = max(0, p_fr - 4)
        ref_hi = min(n_frames, p_fr + 8)
        e_ref = max(float(np.percentile(smooth_e[ref_lo:ref_hi], 75)), float(smooth_e[p_fr]), 1e-16)
        ref_vec = np.median(harm_mat[:, ref_lo:ref_hi], axis=1)

    ref_vec_norm = ref_vec / (float(np.linalg.norm(ref_vec)) + 1e-12)
    col_norms = np.linalg.norm(harm_mat, axis=0) + 1e-12
    cos_sim = (ref_vec_norm @ harm_mat) / col_norms

    global_floor = float(np.percentile(smooth_e, 12)) if n_frames >= 10 else 0.0
    on_thresh = max(0.055 * e_ref, 2.2 * global_floor)

    # 1. Trace BACKWARD from p_fr to true start_frame (up to 3.5s earlier!)
    start_fr = p_fr
    local_pk_back = e_ref
    for t in range(p_fr - 1, -1, -1):
        val = float(smooth_e[t])
        local_pk_back = max(local_pk_back, val)
        if val <= on_thresh:
            # Confirm sustained silence/absence for >= 2 frames (not a 1-frame phase dip)
            prev_val = float(smooth_e[max(0, t - 1)])
            if prev_val <= on_thresh * 1.35:
                start_fr = t + 1
                break
        # Re-articulation valley: deep dip (<10% of post-valley peak) followed by >4.5x rise toward p_fr
        if t + 3 <= p_fr and val < 0.10 * local_pk_back and float(smooth_e[min(p_fr, t + 3)]) > 4.5 * max(val, 1e-16):
            start_fr = t + 1
            break
        # Harmonic profile change (different note/timbre before t) sustained across 3 frames
        if t >= 2 and float(cos_sim[t]) < 0.36 and float(cos_sim[t - 1]) < 0.36 and perc_spike_t[t] < 0.5:
            start_fr = t + 1
            break
    else:
        if float(smooth_e[0]) > on_thresh:
            start_fr = 0

    # 2. Trace FORWARD from p_fr to true end_frame (up to 3.5s later!)
    e_max = max(e_ref, float(np.max(smooth_e[start_fr : min(n_frames, p_fr + 20)])))
    obs_floor = max(e_max * (10.0 ** (-25.0 / 10.0)), global_floor * 1.9)
    est_floor = max(e_max * (10.0 ** (-17.0 / 10.0)), global_floor * 3.0)

    end_fr = n_frames - 1
    end_kind = "right_censored"
    for t in range(p_fr + 1, n_frames):
        cur_e = float(smooth_e[t])
        if cur_e <= obs_floor:
            tail_hi = min(n_frames, t + 3)
            if float(np.median(smooth_e[t:tail_hi])) <= obs_floor * 1.45:
                end_fr = t
                end_kind = "observed"
                break
        if t > p_fr + 3 and cur_e < 0.08 * e_max and t + 3 < n_frames:
            if float(smooth_e[t + 3]) > 5.0 * max(cur_e, 1e-16) and float(smooth_e[t + 3]) > 0.40 * e_max:
                end_fr = t
                end_kind = "observed"
                break
        if (
            t > p_fr + 3
            and t + 2 < n_frames
            and float(cos_sim[t]) < 0.20
            and float(cos_sim[t + 1]) < 0.20
            and float(cos_sim[t + 2]) < 0.20
            and perc_spike_t[t] < 0.4
        ):
            end_fr = t
            end_kind = "observed"
            break
        if t > p_fr + 4 and float(smooth_mix[t]) > 40.0 * max(cur_e, 1e-16) and cur_e < 0.10 * e_max:
            end_fr = t
            end_kind = "right_censored"
            break

    if end_kind == "right_censored" and end_fr == n_frames - 1:
        tail_med = float(np.median(smooth_e[max(p_fr, n_frames - 4) : n_frames]))
        if tail_med <= est_floor:
            below = np.where(smooth_e[p_fr:] <= est_floor)[0]
            if below.size > 0:
                end_fr = p_fr + int(below[0])
            end_kind = "estimated"

    approx_start_us = sample_to_us(max(0, (base_frame + start_fr) * HOP_LONG), sample_rate_hz)
    approx_end_us = sample_to_us(max(0, (base_frame + end_fr) * HOP_LONG), sample_rate_hz)

    s_us = approx_start_us
    if start_fr > 0:
        best_dt = 30_000
        for lm in local_landmarks:
            if lm["role"] in ("transient_attack", "harmonic_change"):
                dt = int(lm["atUs"]) - approx_start_us
                if -28_000 <= dt <= 24_000 and abs(dt) < best_dt:
                    best_dt = abs(dt)
                    s_us = int(lm["atUs"])
    else:
        s_us = max(win_start_us, approx_start_us)

    e_us = min(approx_end_us, win_end_us, duration_us)
    if end_kind == "observed":
        best_rel_dt = 28_000
        for lm in local_landmarks:
            if lm["role"] in ("release", "harmonic_change"):
                dt = int(lm["atUs"]) - e_us
                if -26_000 <= dt <= 26_000 and abs(dt) < best_rel_dt and int(lm["atUs"]) > s_us + 15_000:
                    best_rel_dt = abs(dt)
                    e_us = int(lm["atUs"])

    if clamped_start_us is not None:
        s_us = clamp_int(clamped_start_us, 0, max(0, duration_us - 2))
    if clamped_end_us is not None:
        e_us = clamp_int(clamped_end_us, s_us + 1, duration_us)
        if clamped_start_us is not None:
            end_kind = "observed"

    s_us = clamp_int(s_us, max(0, win_start_us if clamped_start_us is None else 0), max(0, duration_us - 2))
    if e_us <= s_us:
        e_us = min(duration_us, s_us + max(1, min(15_000, duration_us - s_us)))

    return start_fr, max(start_fr + 1, end_fr), int(s_us), int(e_us), end_kind


def fit_batched_tonal_slots_pytorch(
    power_ms: np.ndarray,
    freqs_hz: np.ndarray,
    pitch_proposals: list[tuple[float, float, float]],
    voice_spans: list[tuple[int, int]],
    device: torch.device,
) -> tuple[np.ndarray, list[float], np.ndarray]:
    """Fast batched PyTorch differentiable refinement of tonal/unison/filter-sweep Mid/Side slots."""
    k_slots = len(pitch_proposals)
    n_bins, n_frames = power_ms.shape[1], power_ms.shape[2]
    if k_slots == 0:
        return np.zeros((0, 2, n_bins, n_frames), dtype=np.float32), [], np.zeros((0,), dtype=np.float32)

    bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4
    f_lo = clamp_int(min(sp[0] for sp in voice_spans), 0, n_frames - 1)
    f_hi = clamp_int(max(sp[1] for sp in voice_spans), f_lo + 1, n_frames)
    t_act = max(1, f_hi - f_lo)

    opt_dev = torch.device("cpu")
    power_full_t = torch.from_numpy(power_ms).to(opt_dev)
    inter_bg_full_t = _fast_interharmonic_floor_torch(power_full_t)

    t_stride = max(1, t_act // 32)
    opt_bins = min(n_bins, 448)
    target_full = power_full_t[:, :, f_lo:f_hi]
    inter_bg_act = inter_bg_full_t[:, :, f_lo:f_hi]
    target_sub = target_full[:, :opt_bins, ::t_stride]
    t_sub = target_sub.shape[-1]
    scale_sub = 1.0 / max(float(target_sub.mean().item()), 1e-8)
    target_sub_log = torch.log1p(target_sub * scale_sub)

    max_h = 18
    h_vec = torch.arange(1, max_h + 1, dtype=torch.float32, device=opt_dev)[None, :, None]
    f0_init = torch.tensor([p[0] for p in pitch_proposals], dtype=torch.float32, device=opt_dev)[:, None, None]
    betas = torch.tensor([p[2] for p in pitch_proposals], dtype=torch.float32, device=opt_dev)[:, None, None]
    t_norm_sub = torch.linspace(-1.0, 1.0, t_sub, dtype=torch.float32, device=opt_dev)[None, None, :]

    delta_cents = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev, requires_grad=True)
    glide_cents = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev, requires_grad=True)
    detune_raw = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev, requires_grad=True)
    cutoff_start = torch.full((k_slots, 1, 1), math.log(8000.0), dtype=torch.float32, device=opt_dev, requires_grad=True)
    cutoff_sweep = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev, requires_grad=True)
    tilt_raw = torch.full((k_slots, 1, 1), 0.72, dtype=torch.float32, device=opt_dev, requires_grad=True)

    with torch.no_grad():
        f_h0 = f0_init * h_vec * torch.sqrt(1.0 + betas * h_vec * h_vec)
        b_idx = torch.clamp((f_h0[:, :, 0] / bin_bw).round().long(), 0, opt_bins - 1)
        valid_h = (f_h0[:, :, 0] < freqs_hz[opt_bins - 1] * 0.97).float()
        env_sub_init = torch.zeros((k_slots, 2, t_sub), dtype=torch.float32, device=opt_dev)
        for k in range(k_slots):
            vh = valid_h[k, :, None]
            gathered = target_sub[:, b_idx[k], :] * vh[None, :, :]
            env_sub_init[k] = gathered.sum(dim=1) / (vh.sum() + 1.0)
    log_env_sub = torch.log(torch.clamp(env_sub_init, min=1e-10)).clone().detach().requires_grad_(True)

    params = [delta_cents, glide_cents, detune_raw, cutoff_start, cutoff_sweep, tilt_raw, log_env_sub]
    g_sq = [torch.zeros_like(p) for p in params]
    lr = 0.14
    freqs_1d = torch.from_numpy(freqs_hz).to(opt_dev)
    freqs_opt = freqs_1d[:opt_bins]

    for _step in range(3):
        for p in params:
            if p.grad is not None:
                p.grad.zero_()
        cents_traj = 1.2 * torch.tanh(delta_cents) + 30.0 * torch.tanh(glide_cents) * t_norm_sub
        f0_mean = (f0_init * torch.pow(2.0, cents_traj / 1200.0)).mean(dim=-1, keepdim=True)
        f_h = f0_mean * h_vec * torch.sqrt(1.0 + betas * h_vec * h_vec)
        valid = (f_h < freqs_hz[opt_bins - 1] * 0.98).float()

        rel_detune = 0.003 + 0.030 * torch.sigmoid(detune_raw)
        glide_spread = torch.abs(30.0 * torch.tanh(glide_cents)) / 1731.0
        sigma_hz = torch.sqrt((0.88 * bin_bw) ** 2 + (f_h * (rel_detune + glide_spread)) ** 2)

        diff = (freqs_opt[None, None, :] - f_h) / sigma_hz
        comb_khf = torch.exp(-0.5 * torch.clamp(diff * diff, max=28.0)) * valid
        tilt = torch.clamp(tilt_raw, 0.15, 2.5)
        base_spec_kf = (comb_khf * torch.pow(h_vec, -tilt)).sum(dim=1)

        log_fc = torch.clamp(
            cutoff_start + 1.2 * torch.tanh(cutoff_sweep) * t_norm_sub, math.log(120.0), math.log(19500.0)
        )
        lp_resp = 1.0 / (1.0 + torch.pow(freqs_opt[None, :, None] / torch.exp(log_fc), 4.0))
        env_kct_sub = torch.exp(torch.clamp(log_env_sub, min=-26.0, max=16.0))
        pred_sum = (env_kct_sub[:, :, None, :] * (base_spec_kf[:, :, None] * lp_resp)[:, None, :, :]).sum(dim=0)

        res = torch.log1p(pred_sum * scale_sub) - target_sub_log
        loss = (res * res).mean()
        loss.backward()
        with torch.no_grad():
            for p, sq in zip(params, g_sq):
                if p.grad is not None:
                    sq.mul_(0.85).addcmul_(p.grad, p.grad, value=0.15)
                    p.sub_(p.grad / (sq.sqrt() + 1e-6), alpha=lr)

    with torch.no_grad():
        cents_shift = 1.2 * torch.tanh(delta_cents)
        refined_f0 = (f0_init[:, 0, 0] * torch.pow(2.0, cents_shift[:, 0, 0] / 1200.0)).cpu().numpy().tolist()

        f0_mean = f0_init * torch.pow(2.0, cents_shift / 1200.0)
        h_full = torch.arange(1, 35, dtype=torch.float32, device=opt_dev)[None, :, None]
        f_h = f0_mean * h_full * torch.sqrt(1.0 + betas * h_full * h_full)
        valid = (f_h < freqs_hz[-1] * 0.99).float()

        emp_rel_widths = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev)
        pure_ch_share_kc = torch.ones((k_slots, 2, 1), dtype=torch.float32, device=opt_dev)
        harm_line_gate_kh = torch.ones((k_slots, 34, 1), dtype=torch.float32, device=opt_dev)
        for k in range(k_slots):
            s_k, e_k = voice_spans[k]
            r_lo = clamp_int(s_k - f_lo, 0, max(0, target_full.shape[-1] - 1))
            r_hi = clamp_int(e_k - f_lo, r_lo + 1, target_full.shape[-1])
            spec_ch_np = target_full[:, :, r_lo:r_hi].mean(dim=-1).numpy()  # [2, F]
            bg_ch_np = inter_bg_act[:, :, r_lo:r_hi].sum(dim=0).mean(dim=-1).numpy()  # [F]
            net_spec_np = np.maximum(spec_ch_np[0] + spec_ch_np[1] - bg_ch_np, 0.0)
            f0_k = float(refined_f0[k])
            ratios: list[float] = []
            ch_line_e = np.zeros(2, dtype=np.float64)
            line_excess_h = np.zeros(34, dtype=np.float32)
            pk_sh_ratio_h = np.zeros(34, dtype=np.float32)
            f_nyq_lim = float(freqs_hz[-1]) * 0.98
            f_width_lim = float(freqs_hz[-1]) * 0.85
            for hk in range(1, 35):
                f_center = hk * f0_k
                if f_center >= f_nyq_lim:
                    harm_line_gate_kh[k, hk - 1, 0] = 0.0
                    continue
                bc = int(round(f_center / bin_bw))
                pk_c = np.max(spec_ch_np[:, max(0, bc - 1) : min(n_bins, bc + 2)], axis=1)
                sh_l = np.mean(spec_ch_np[:, max(0, bc - 6) : max(1, bc - 3)], axis=1) if bc >= 4 else np.zeros(2, dtype=np.float32)
                sh_r = np.mean(spec_ch_np[:, min(n_bins - 1, bc + 4) : min(n_bins, bc + 7)], axis=1) if bc + 5 < n_bins else np.zeros(2, dtype=np.float32)
                sh_mean = 0.5 * (sh_l + sh_r)
                line_ex_c = np.maximum(pk_c - sh_mean, 0.0)
                line_excess_h[hk - 1] = float(line_ex_c[0] + line_ex_c[1])
                pk_sh_ratio_h[hk - 1] = float(pk_c[0] + pk_c[1]) / (float(sh_mean[0] + sh_mean[1]) + 1e-18)
                if hk <= 18 and f_center < f_width_lim:
                    ch_line_e += line_ex_c

                if 2 <= hk <= 18 and 400.0 <= f_center < f_width_lim:
                    rad = max(4, int(round(0.026 * f_center / bin_bw)))
                    seg_b = net_spec_np[max(0, bc - rad) : min(n_bins, bc + rad + 1)]
                    if seg_b.size >= 5:
                        edge_floor = 0.5 * float(seg_b[0] + seg_b[-1])
                        clean_seg = np.maximum(seg_b - edge_floor, 0.0)
                        pk_b = float(np.max(clean_seg))
                        if pk_b > 1e-14:
                            above = np.where(clean_seg > 0.28 * pk_b)[0]
                            if above.size >= 2:
                                span_hz = float(above[-1] - above[0]) * bin_bw * 0.5
                                det_hz = max(0.0, span_hz - 0.90 * bin_bw)
                                ratios.append(det_hz / f_center)
            emp_w = float(np.median(ratios)) if ratios else 0.0025
            emp_rel_widths[k, 0, 0] = min(0.013, max(0.0025, emp_w))
            max_lex = float(np.max(line_excess_h[:12])) + 1e-18
            if emp_w <= 0.005:
                for hk_i in range(34):
                    if line_excess_h[hk_i] < 0.004 * max_lex or (hk_i >= 3 and pk_sh_ratio_h[hk_i] < 1.45):
                        harm_line_gate_kh[k, hk_i, 0] = 0.0
            ch_sum = float(ch_line_e[0] + ch_line_e[1])
            if ch_sum > 1e-15:
                pure_ch_share_kc[k, 0, 0] = float(ch_line_e[0] / ch_sum)
                pure_ch_share_kc[k, 1, 0] = float(ch_line_e[1] / ch_sum)

        opt_rel = 0.0025 + 0.012 * torch.sigmoid(detune_raw)
        wide_boost = torch.where(emp_rel_widths > 0.005, emp_rel_widths * 1.15, emp_rel_widths)
        rel_detune = torch.where(emp_rel_widths > 0.005, torch.maximum(wide_boost, 0.35 * opt_rel), emp_rel_widths)
        sigma_hz = torch.minimum(
            torch.sqrt((0.68 * bin_bw) ** 2 + (f_h * rel_detune) ** 2),
            torch.clamp(0.28 * f0_mean, min=1.0 * bin_bw),
        )

        diff = (freqs_1d[None, None, :] - f_h) / sigma_hz
        gauss_khf = torch.exp(-0.5 * torch.clamp(diff * diff, max=32.0)) * valid * harm_line_gate_kh
        comb_gate_kf = torch.clamp(1.18 * gauss_khf.amax(dim=1), 0.0, 1.0)

        tonal_excess = torch.clamp(target_full - 0.28 * inter_bg_act, min=0.0)
        tilt = torch.clamp(tilt_raw, 0.15, 2.5)
        w_spec_kf = (gauss_khf * torch.pow(h_full, -tilt)).sum(dim=1)
        w_norm_kf = w_spec_kf / (w_spec_kf.sum(dim=1, keepdim=True) + 1e-12)
        env_full_kct = torch.einsum("kf,cft->kct", w_norm_kf, tonal_excess)

        frame_tot_kt = env_full_kct.sum(dim=1, keepdim=True) + 1e-15
        tot_kc = env_full_kct.sum(dim=2, keepdim=True)
        # Use narrowband shoulder-subtracted channel share whenever one M/S channel has <12% true line energy
        use_pure_ch = pure_ch_share_kc.amin(dim=1, keepdim=True) < 0.12
        global_ch_share = torch.where(
            use_pure_ch,
            pure_ch_share_kc,
            tot_kc / (tot_kc.sum(dim=1, keepdim=True) + 1e-15),
        )
        ch_gate_kc = torch.where(
            global_ch_share < 0.12,
            global_ch_share * 0.5,
            torch.ones_like(global_ch_share),
        )
        pk_env_k = frame_tot_kt.amax(dim=2, keepdim=True) + 1e-15
        temp_gate_kt = torch.where(
            frame_tot_kt > 0.04 * pk_env_k,
            torch.ones_like(frame_tot_kt),
            frame_tot_kt / (0.04 * pk_env_k + 1e-15),
        )
        env_gate_np = (ch_gate_kc * temp_gate_kt).cpu().numpy()

        fc_mean = torch.exp(torch.clamp(cutoff_start[:, 0, 0], math.log(120.0), math.log(19500.0)))[:, None]
        lp_kf = 1.0 / (1.0 + torch.pow(freqs_1d[None, :] / fc_mean, 4.0))

        ch_pk_kc = torch.quantile(env_full_kct, 0.80, dim=2)
        u_kcf = ch_pk_kc[:, :, None] * (w_spec_kf * lp_kf)[:, None, :] + 1e-12 * comb_gate_kf[:, None, :]
        share_kcf = u_kcf / (u_kcf.sum(dim=0, keepdim=True) + 1e-15)
        mask_kcf = (share_kcf * comb_gate_kf[:, None, :]).cpu().numpy()
        tonal_excess_np = tonal_excess.cpu().numpy()

        out = np.zeros((k_slots, 2, n_bins, n_frames), dtype=np.float32)
        for k in range(k_slots):
            s_k, e_k = voice_spans[k]
            r_lo = clamp_int(s_k - f_lo, 0, t_act - 1)
            r_hi = clamp_int(e_k - f_lo, r_lo + 1, t_act)
            # Capture full time-varying harmonic energy (including bright pluck/filter-sweep openings!)
            comb_only_k = (share_kcf[k] * comb_gate_kf[k, None, :]).cpu().numpy()
            out[k, :, :, f_lo + r_lo : f_lo + r_hi] = np.maximum(
                mask_kcf[k, :, :, None] * env_gate_np[k, :, None, r_lo:r_hi] * tonal_excess_np[:, :, r_lo:r_hi],
                0.92 * comb_only_k[:, :, None] * env_gate_np[k, :, None, r_lo:r_hi] * tonal_excess_np[:, :, r_lo:r_hi],
            )
            # Include initial note-attack transient frames [s_k, s_k + 2] ONLY for solo unoccluded instruments
            if k_slots == 1:
                atk_end = min(f_lo + r_hi, f_lo + r_lo + 2)
                if atk_end > f_lo + r_lo:
                    ch_w = ch_gate_kc[k, :, 0].cpu().numpy()[:, None, None]
                    out[k, :, :, f_lo + r_lo : atk_end] = np.maximum(
                        out[k, :, :, f_lo + r_lo : atk_end],
                        0.55 * ch_w * power_ms[:, :, f_lo + r_lo : atk_end],
                    )

    return out, [float(f) for f in refined_f0], emp_rel_widths[:, 0, 0].cpu().numpy()


def detect_localized_formant_lead_slot(
    power_raw_ms: np.ndarray,
    avail_weight: np.ndarray,
    parametric_sum_ms: np.ndarray,
    perc_spike_t: np.ndarray,
    freqs_hz: np.ndarray,
    *,
    click_frame: int,
    base_frame: int,
    sample_rate_hz: int,
    duration_us: int,
    win_start_us: int,
    win_end_us: int,
    clamped_start_us: int | None,
    clamped_end_us: int | None,
    local_landmarks: list[dict[str, Any]],
    has_tonal_or_perc: bool,
) -> ProposedSlot | None:
    """Detect non-harmonic FM / formant / breathy lead active at click_us WITHOUT residual garbage!"""
    n_bins, n_frames = power_raw_ms.shape[1], power_raw_ms.shape[2]
    c_fr = clamp_int(click_frame, 0, n_frames - 1)

    non_perc_gate = (1.0 - 0.88 * perc_spike_t)[None, None, :]
    rem_ms = np.maximum((power_raw_ms - 0.96 * parametric_sum_ms) * (avail_weight * avail_weight), 0.0) * non_perc_gate
    mid_hi_bins = (freqs_hz >= 420.0) & (freqs_hz <= 9500.0)
    if not np.any(mid_hi_bins):
        return None

    mh_curve = np.sum(rem_ms[:, mid_hi_bins, :], axis=(0, 1))
    sm_k = np.array([0.25, 0.5, 0.25], dtype=np.float32)
    sm_mh = np.convolve(np.pad(mh_curve, (1, 1), mode="edge"), sm_k, mode="valid") if n_frames >= 3 else mh_curve

    tot_mix_near = float(np.sum(power_raw_ms[:, :, max(0, c_fr - 6) : min(n_frames, c_fr + 12)])) + 1e-16
    rem_near = float(np.sum(rem_ms[:, mid_hi_bins, max(0, c_fr - 6) : min(n_frames, c_fr + 12)]))

    # If harmonic/percussive sources already explain > 91% of local energy and there is no localized FM/formant burst, skip!
    if has_tonal_or_perc and rem_near < 0.012 * tot_mix_near:
        return None

    ref_val = max(float(np.percentile(sm_mh[max(0, c_fr - 4) : min(n_frames, c_fr + 10)], 75)), float(sm_mh[c_fr]))
    if ref_val <= 1e-15:
        return None

    floor_mh = float(np.percentile(sm_mh, 18)) if n_frames >= 12 else 0.0
    if has_tonal_or_perc and ref_val < 2.25 * (floor_mh + 1e-15):
        # Stationary comb-skirt remnant rather than a distinct localized formant/FM sound!
        return None

    thresh = max(0.14 * ref_val, 1.65 * floor_mh)
    f_lo = c_fr
    while f_lo > 0 and float(sm_mh[f_lo - 1]) > thresh:
        f_lo -= 1
    f_hi = c_fr + 1
    while f_hi < n_frames and float(sm_mh[f_hi]) > thresh:
        f_hi += 1

    if clamped_start_us is not None:
        f_lo = clamp_int(us_to_sample(clamped_start_us, sample_rate_hz) // HOP_LONG - base_frame, 0, n_frames - 1)
    if clamped_end_us is not None:
        f_hi = clamp_int(
            (us_to_sample(clamped_end_us, sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 1,
            f_lo + 1,
            n_frames,
        )
    if f_hi <= f_lo:
        f_hi = min(n_frames, f_lo + 2)

    bg_slices: list[np.ndarray] = []
    if f_lo >= 3:
        bg_slices.append(rem_ms[:, :, max(0, f_lo - 18) : f_lo])
    if f_hi + 3 <= n_frames:
        bg_slices.append(rem_ms[:, :, f_hi : min(n_frames, f_hi + 18)])

    span_rem = rem_ms[:, :, f_lo:f_hi]
    if bg_slices:
        bg_cat = np.concatenate(bg_slices, axis=2)
        bg_prof = np.percentile(bg_cat, 65, axis=2, keepdims=True).astype(np.float32)
    else:
        bg_prof = np.percentile(span_rem, 15, axis=2, keepdims=True).astype(np.float32)

    excess = np.maximum(span_rem - 1.12 * bg_prof, 0.0)
    if has_tonal_or_perc and float(np.sum(excess[:, mid_hi_bins, :])) < 0.22 * float(np.sum(span_rem[:, mid_hi_bins, :]) + 1e-16):
        return None
    if float(np.sum(excess)) < 0.05 * float(np.sum(span_rem)):
        excess = span_rem

    # Rank-2 contrastive spectral-spatial NMF basis over [f_lo, f_hi)
    c_flat = excess.reshape(2 * n_bins, f_hi - f_lo) + np.float32(1e-12)
    rank = min(2, c_flat.shape[1])
    c_sub = c_flat[:, :: max(1, c_flat.shape[1] // 64)]
    w_mat = np.abs(np.mean(c_sub, axis=1, keepdims=True)).repeat(rank, axis=1).astype(np.float32)
    if rank == 2 and c_sub.shape[1] >= 2:
        q1 = np.percentile(c_sub, 80, axis=1).astype(np.float32)
        w_mat[:, 0] = q1 + np.float32(1e-9)
        w_mat[:, 1] = np.maximum(c_sub.mean(axis=1) - np.float32(0.5) * q1, np.float32(0.0)) + np.float32(1e-9)
    h_sub = np.full((rank, c_sub.shape[1]), 1.0 / rank, dtype=np.float32)
    for _ in range(3):
        wh = w_mat @ h_sub + np.float32(1e-12)
        h_sub *= (w_mat.T @ (c_sub / wh)) / (np.sum(w_mat, axis=0, keepdims=True).T + np.float32(1e-12))
        wh = w_mat @ h_sub + np.float32(1e-12)
        w_mat *= ((c_sub / wh) @ h_sub.T) / (np.sum(h_sub, axis=1, keepdims=True).T + np.float32(1e-12))

    w_norm = w_mat / (np.sum(w_mat * w_mat, axis=0, keepdims=True) + np.float32(1e-12))
    h_full = np.maximum(w_norm.T @ c_flat, np.float32(0.0))
    recon = (w_mat @ h_full).reshape(2, n_bins, f_hi - f_lo)
    smooth_gain = _fast_smooth_2d(recon / (recon + bg_prof + 1e-14))

    v_span = np.maximum(span_rem * smooth_gain, excess * 0.88)
    m_span = np.clip(v_span / (power_raw_ms[:, :, f_lo:f_hi] + 1e-15), 0.0, 1.0)
    mask_ms = np.zeros_like(avail_weight, dtype=np.float32)
    mask_ms[:, :, f_lo:f_hi] = np.clip(avail_weight[:, :, f_lo:f_hi] * m_span, 0.0, 1.0)

    approx_s = sample_to_us(max(0, (base_frame + f_lo) * HOP_LONG), sample_rate_hz)
    approx_e = sample_to_us(max(0, (base_frame + f_hi) * HOP_LONG), sample_rate_hz)
    s_us = approx_s
    for lm in local_landmarks:
        if lm["role"] == "transient_attack" and abs(int(lm["atUs"]) - approx_s) <= 25_000:
            s_us = int(lm["atUs"])
            break
    e_us = min(approx_e, win_end_us, duration_us)
    end_kind = "observed" if f_hi < n_frames - 1 else "right_censored"

    if clamped_start_us is not None:
        s_us = clamp_int(clamped_start_us, 0, max(0, duration_us - 2))
    if clamped_end_us is not None:
        e_us = clamp_int(clamped_end_us, s_us + 1, duration_us)
        if clamped_start_us is not None:
            end_kind = "observed"
    if e_us <= s_us:
        e_us = min(duration_us, s_us + 20_000)

    ch = compute_characteristics(power_raw_ms * (mask_ms * mask_ms), freqs_hz, f_lo, f_hi, None)
    ancs = select_minimal_anchors(s_us, e_us, end_kind, local_landmarks, is_percussive=False)
    rel_share = float(np.sum((power_raw_ms * (mask_ms * mask_ms))[:, :, f_lo:f_hi])) / (
        float(np.sum(power_raw_ms[:, :, f_lo:f_hi])) + 1e-16
    )
    conf = round(float(min(0.90, max(0.28, 0.42 + 0.48 * math.sqrt(min(1.0, rel_share * 3.5))))), 4)

    return ProposedSlot(
        slot_key="formant_lead_0",
        family="single",
        source_role="vocal_lead",
        label="Vocal / Formant / FM Lead",
        mask_ms=mask_ms,
        raw_power_ms=power_raw_ms * mask_ms,
        start_us=int(s_us),
        end_us=int(e_us),
        end_kind=end_kind,
        anchors=ancs,
        pitch_hz=None,
        brightness=ch["brightness"],
        loudness_db=ch["loudnessDb"],
        confidence=conf,
        can_split_sublayers=True,
        onset_frame=f_lo,
        band_center_hz=2400.0,
    )


def discover_source_role_hypotheses(
    pcm_lr_full: np.ndarray,
    pcm_ms_full: np.ndarray,
    *,
    spec_raw_ms: torch.Tensor | None = None,
    pcm_start_sample: int,
    power_raw_ms: np.ndarray,
    avail_weight: np.ndarray,
    discovery_weight: np.ndarray,
    freqs_hz: np.ndarray,
    base_frame: int,
    click_us: int,
    sample_rate_hz: int,
    duration_us: int,
    win_start_us: int,
    win_end_us: int,
    clamped_start_us: int | None,
    clamped_end_us: int | None,
    local_landmarks: list[dict[str, Any]],
    device: torch.device,
    rejected_f0s: list[float] | None = None,
    rejected_kick_near_click: bool = False,
) -> list[ProposedSlot]:
    """Discover 1..5 mutually distinct, cohesive source-role hypotheses active across click_us."""
    sr = sample_rate_hz
    n_bins, n_frames = power_raw_ms.shape[1], power_raw_ms.shape[2]
    click_frame = clamp_int(us_to_sample(click_us, sr) // HOP_LONG - base_frame, 0, n_frames - 1)

    # 1. High-precision percussive / transient detector near click_us (+-90ms)
    perc_slot = detect_cohesive_percussive_slot(
        pcm_lr_full,
        pcm_start_sample=pcm_start_sample,
        power_raw_ms=power_raw_ms,
        avail_weight=avail_weight,
        freqs_long_hz=freqs_hz,
        base_frame=base_frame,
        click_us=click_us,
        sample_rate_hz=sr,
        duration_us=duration_us,
        win_start_us=win_start_us,
        win_end_us=win_end_us,
        clamped_start_us=clamped_start_us,
        clamped_end_us=clamped_end_us,
        local_landmarks=local_landmarks,
    )

    # 2. Multi-f0 discovery around click_us (single clean unoccluded probe + optional secondary buried-voice pass)
    c_rel_samp = clamp_int(us_to_sample(click_us, sr) - pcm_start_sample, 0, max(0, pcm_ms_full.shape[1] - 64))
    raw_pitches_b: list[tuple[float, float, float]] = []
    if perc_slot is not None:
        # Use a contiguous unoccluded window immediately BEFORE (or AFTER) the percussive transient so sustained
        # chords spanning across a loud snare/kick are discovered cleanly in ONE fast call with zero phase jump!
        perc_s_rel = clamp_int(us_to_sample(perc_slot.start_us, sr) - pcm_start_sample, 0, pcm_ms_full.shape[1])
        perc_e_rel = clamp_int(us_to_sample(perc_slot.end_us, sr) - pcm_start_sample, 0, pcm_ms_full.shape[1])
        pre_avail = perc_s_rel
        post_avail = pcm_ms_full.shape[1] - perc_e_rel
        if pre_avail >= int(0.22 * sr) and pre_avail >= post_avail * 0.7:
            pre_lo = max(0, perc_s_rel - int(0.34 * sr))
            raw_pitches_a = detect_multif0_klapuri(
                pcm_ms_full, sr, pre_lo, perc_s_rel - pre_lo, max_polyphony=5, min_rel_salience=0.11, suppress_percussive=True
            )
        elif post_avail >= int(0.22 * sr):
            raw_pitches_a = detect_multif0_klapuri(
                pcm_ms_full, sr, perc_e_rel, min(int(0.36 * sr), post_avail), max_polyphony=5, min_rel_salience=0.11, suppress_percussive=True
            )
        else:
            probe_lo = max(0, c_rel_samp - int(0.12 * sr))
            raw_pitches_a = detect_multif0_klapuri(
                pcm_ms_full, sr, probe_lo, int(0.34 * sr), max_polyphony=5, min_rel_salience=0.11, suppress_percussive=True
            )
    else:
        probe_lo = max(0, c_rel_samp - int(0.12 * sr))
        raw_pitches_a = detect_multif0_klapuri(
            pcm_ms_full, sr, probe_lo, int(0.34 * sr), max_polyphony=5, min_rel_salience=0.11, suppress_percussive=True
        )

    # Secondary pitch-search pass when foreground dismissals / peel_residual are active (exposes -18 dB buried arps!)
    # Notches already-dismissed foreground harmonic combs ONLY during f0 search (NEVER zeroes rendered audio!).
    disc_pitches: list[tuple[float, float, float]] = []
    if float(np.min(discovery_weight)) < 0.95 or rejected_f0s or rejected_kick_near_click:
        notches = list(rejected_f0s or [])
        if not notches and raw_pitches_a:
            notches = [raw_pitches_a[0][0]]
        disc_lo = c_rel_samp
        if perc_slot is not None:
            perc_e_rel = clamp_int(us_to_sample(perc_slot.end_us, sr) - pcm_start_sample, 0, pcm_ms_full.shape[1])
            if pcm_ms_full.shape[1] - perc_e_rel >= int(0.18 * sr):
                disc_lo = perc_e_rel
        disc_span = min(int(0.45 * sr), max(2048, pcm_ms_full.shape[1] - disc_lo))
        disc_pitches = detect_multif0_klapuri(
            pcm_ms_full,
            sr,
            disc_lo,
            disc_span,
            max_polyphony=5,
            min_rel_salience=0.06,
            suppress_percussive=True,
            high_sensitivity=True,
            notched_f0s=notches,
            notch_sub_perc_hz=145.0 if (rejected_kick_near_click or perc_slot is not None) else 0.0,
        )

    merged_pitches: list[tuple[float, float, float]] = []
    # Prioritize newly exposed discovery pitches when dismissals are active so buried voices aren't crowded out by 6-voice cap
    pitch_stream = (disc_pitches + raw_pitches_a + raw_pitches_b) if disc_pitches else (raw_pitches_a + raw_pitches_b)
    for f0_c, sal_c, beta_c in pitch_stream:
        if any(abs(1200.0 * math.log2(f0_c / p[0])) < 48.0 for p in merged_pitches):
            continue
        merged_pitches.append((f0_c, sal_c, beta_c))
        if len(merged_pitches) >= 6:
            break

    # 3. Bidirectional span tracking (+-3.5s) & anti-overtone-fragmentation merge
    has_disc_deemph = float(np.min(discovery_weight)) < 0.95
    power_disc_ms = power_raw_ms * (discovery_weight * discovery_weight) if has_disc_deemph else power_raw_ms
    power_t = torch.from_numpy(power_disc_ms)
    inter_bg_t = _fast_interharmonic_floor_torch(power_t)
    excess_2d = torch.clamp((power_t - inter_bg_t).sum(dim=0), min=0.0).numpy()
    total_mix_t = np.sum(power_disc_ms, axis=(0, 1))

    # Identify transient spike frames so sustained chords track smoothly right across drum hits!
    hf_bins = freqs_hz > 2600.0
    hf_t = np.sum(power_raw_ms[:, hf_bins, :], axis=(0, 1)) if np.any(hf_bins) else total_mix_t
    hf_med = _fast_running_median_1d(hf_t, max(5, min(n_frames, 13) | 1))
    perc_spike_t = np.clip((hf_t - 2.2 * hf_med) / (2.5 * hf_med + 1e-12), 0.0, 1.0).astype(np.float32)

    perc_iv: tuple[int, int] | None = None
    if perc_slot is not None:
        p_iv_lo = clamp_int(us_to_sample(perc_slot.start_us, sr) // HOP_LONG - base_frame - 1, 0, n_frames - 1)
        p_iv_hi = clamp_int((us_to_sample(perc_slot.end_us, sr) + HOP_LONG - 1) // HOP_LONG - base_frame + 1, p_iv_lo, n_frames - 1)
        perc_iv = (p_iv_lo, p_iv_hi)

    tracked_meta: list[tuple[int, int, int, int, str]] = []
    valid_pitches: list[tuple[float, float, float]] = []
    for f0_c, sal_c, beta_c in merged_pitches:
        s_fr, e_fr, s_u, e_u, ek = _track_voice_span_bidirectional(
            excess_2d,
            total_mix_t,
            perc_spike_t,
            freqs_hz,
            f0_hz=f0_c,
            beta=beta_c,
            probe_frame=click_frame,
            base_frame=base_frame,
            sample_rate_hz=sr,
            duration_us=duration_us,
            win_start_us=win_start_us,
            win_end_us=win_end_us,
            clamped_start_us=clamped_start_us,
            clamped_end_us=clamped_end_us,
            local_landmarks=local_landmarks,
            perc_interval_frames=perc_iv,
            rejected_f0s=rejected_f0s,
        )
        # Only retain voices whose tracked [startUs, endUs] actually covers click_us (within 60ms tolerance)
        if clamped_start_us is None and clamped_end_us is None:
            if s_u > click_us + 60_000 or e_u < click_us - 60_000:
                continue
        # Skip brief kick-body artifacts (<240ms low thump coinciding with perc_slot)
        if perc_slot is not None and f0_c < 140.0 and (e_u - s_u) <= 260_000 and abs(s_u - perc_slot.start_us) <= 35_000:
            continue
        valid_pitches.append((f0_c, sal_c, beta_c))
        tracked_meta.append((s_fr, e_fr, s_u, e_u, ek))

    tonal_voices: list[ProposedSlot] = []
    emp_widths = np.zeros((0,), dtype=np.float32)
    if valid_pitches:
        v_spans = [(m[0], m[1]) for m in tracked_meta]
        v_raw_arr, ref_f0s, emp_widths = fit_batched_tonal_slots_pytorch(
            power_disc_ms if has_disc_deemph else power_raw_ms, freqs_hz, valid_pitches, v_spans, device=device
        )

        # Merge exact integer-harmonic overtones (m=2..4, <=12 cents) ONLY when neighboring odd harmonics
        # of the lower root confirm a single continuous instrument spectrum (never swallows a C4-E4-G4 chord over C2 bass!)
        bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4
        keep_flags = [True] * len(ref_f0s)
        order_by_f0 = sorted(range(len(ref_f0s)), key=lambda idx: ref_f0s[idx])
        for ii in range(len(order_by_f0)):
            lo_i = order_by_f0[ii]
            if not keep_flags[lo_i]:
                continue
            f_lo_v = ref_f0s[lo_i]
            s_i, e_i = tracked_meta[lo_i][2], tracked_meta[lo_i][3]
            s_fr_i, e_fr_i = tracked_meta[lo_i][0], max(tracked_meta[lo_i][0] + 1, tracked_meta[lo_i][1])
            spec_i = np.mean(excess_2d[:, s_fr_i:e_fr_i], axis=1)
            for jj in range(ii + 1, len(order_by_f0)):
                hi_j = order_by_f0[jj]
                if not keep_flags[hi_j]:
                    continue
                ratio = ref_f0s[hi_j] / f_lo_v
                nearest_m = round(ratio)
                if 2 <= nearest_m <= 4 and abs(1200.0 * math.log2(ratio / nearest_m)) <= 12.0:
                    s_j, e_j = tracked_meta[hi_j][2], tracked_meta[hi_j][3]
                    ov = max(0, min(e_i, e_j) - max(s_i, s_j))
                    un = max(1, max(e_i, e_j) - min(s_i, s_j))
                    # Never swallow an upper chord root (e.g. C4 = 4*C2) when synchronous non-harmonic chord tones (E4, G4) coexist!
                    has_chord_companions = any(
                        m_idx not in (lo_i, hi_j)
                        and keep_flags[m_idx]
                        and 0.55 * ref_f0s[hi_j] <= ref_f0s[m_idx] <= 1.85 * ref_f0s[hi_j]
                        and abs(tracked_meta[m_idx][2] - s_j) <= 65_000
                        and abs(1200.0 * math.log2((ref_f0s[m_idx] / f_lo_v) / max(1, round(ref_f0s[m_idx] / f_lo_v)))) > 12.0
                        for m_idx in range(len(ref_f0s))
                    )
                    if not has_chord_companions and abs(s_i - s_j) <= 35_000 and (ov / float(un)) >= 0.70:
                        # Check adjacent odd harmonic (m+1)*f_lo_v vs 2*f_hi_j (= 2m*f_lo_v)
                        b_adj = clamp_int(int(round((nearest_m + 1) * f_lo_v / bin_bw)), 0, n_bins - 1)
                        b_oct = clamp_int(int(round(2.0 * ref_f0s[hi_j] / bin_bw)), 0, n_bins - 1)
                        e_adj = float(np.max(spec_i[max(0, b_adj - 2) : min(n_bins, b_adj + 3)]))
                        e_oct = float(np.max(spec_i[max(0, b_oct - 2) : min(n_bins, b_oct + 3)])) + 1e-16
                        e_i_ms = np.sum(v_raw_arr[lo_i], axis=(1, 2)) + 1e-16
                        e_j_ms = np.sum(v_raw_arr[hi_j], axis=(1, 2)) + 1e-16
                        side_i = float(e_i_ms[1] / np.sum(e_i_ms))
                        side_j = float(e_j_ms[1] / np.sum(e_j_ms))
                        if e_adj >= 0.30 * e_oct and abs(side_i - side_j) <= 0.25:
                            v_raw_arr[lo_i] += v_raw_arr[hi_j]
                            keep_flags[hi_j] = False

        surv_indices = [k for k in range(len(ref_f0s)) if keep_flags[k]]
        fit_target_ms = power_disc_ms if has_disc_deemph else power_raw_ms
        parametric_tonal_sum = np.sum(v_raw_arr[surv_indices], axis=0) if surv_indices else np.zeros_like(fit_target_ms)
        perc_v = (
            perc_slot.raw_power_ms * (discovery_weight * discovery_weight)
            if (perc_slot is not None and has_disc_deemph)
            else (perc_slot.raw_power_ms if perc_slot is not None else np.zeros_like(fit_target_ms))
        )
        bg_rem = np.maximum(fit_target_ms - parametric_tonal_sum - perc_v, 0.0)

        # If ONLY 1 tonal instrument exists and NO percussive hit, unify full rich timbre (formant/breath/overtones) cleanly!
        single_clean_tonal = len(surv_indices) == 1 and perc_slot is None and not has_disc_deemph

        denom = parametric_tonal_sum + perc_v + bg_rem + 1e-15
        for k in surv_indices:
            f0_v = ref_f0s[k]
            s_fr, e_fr, s_u, e_u, ek = tracked_meta[k]
            if single_clean_tonal:
                # Smooth envelope gate so the single rich instrument isn't artificially comb-carved against silence!
                wiener_k = np.clip((v_raw_arr[k] + 0.80 * bg_rem) / (fit_target_ms + 1e-15), 0.0, 1.0)
            else:
                wiener_k = v_raw_arr[k] / denom

            gate_t = np.zeros(n_frames, dtype=np.float32)
            g_lo = max(0, s_fr - 1)
            g_hi = min(n_frames, e_fr + 2)
            gate_t[g_lo:g_hi] = 1.0
            m_k = np.clip(avail_weight * wiener_k * gate_t[None, None, :], 0.0, 1.0).astype(np.float32)

            masked_p = power_raw_ms * (m_k * m_k)
            span_mix_e = float(np.sum(power_raw_ms[:, :, s_fr : max(s_fr + 1, e_fr)])) + 1e-16
            share = float(np.sum(masked_p[:, :, s_fr : max(s_fr + 1, e_fr)])) / span_mix_e
            if share < 0.0015:
                continue
            disc_span_e = float(np.sum(power_disc_ms[:, :, s_fr : max(s_fr + 1, e_fr)])) + 1e-16
            disc_share = float(np.sum((power_disc_ms * (wiener_k * wiener_k))[:, :, s_fr : max(s_fr + 1, e_fr)])) / disc_span_e

            ch = compute_characteristics(masked_p, freqs_hz, s_fr, max(s_fr + 1, e_fr), f0_v)
            ancs = select_minimal_anchors(s_u, e_u, ek, local_landmarks, is_percussive=False)
            mid_e = float(np.sum(v_raw_arr[k, 0]))
            side_e = float(np.sum(v_raw_arr[k, 1]))
            tot_v_e = mid_e + side_e + 1e-16
            min_ms_share = min(mid_e, side_e) / tot_v_e
            ms_coherence = 1.0
            if min_ms_share > 0.16 and spec_raw_ms is not None:
                sp_lo = clamp_int(s_fr, 0, spec_raw_ms.shape[-1] - 1)
                sp_hi = clamp_int(max(s_fr + 1, e_fr), sp_lo + 1, spec_raw_ms.shape[-1])
                w_harm = np.mean(m_k[:, :, sp_lo:sp_hi], axis=(0, 2))
                w_t = torch.from_numpy(w_harm > 0.15).float()[:, None]
                m_sl = spec_raw_ms[0, :, sp_lo:sp_hi] * w_t
                s_sl = spec_raw_ms[1, :, sp_lo:sp_hi] * w_t
                em = float((m_sl.real.square() + m_sl.imag.square()).sum().item()) + 1e-16
                es = float((s_sl.real.square() + s_sl.imag.square()).sum().item()) + 1e-16
                cr_re = float((m_sl.real * s_sl.real + m_sl.imag * s_sl.imag).sum().item())
                cr_im = float((m_sl.imag * s_sl.real - m_sl.real * s_sl.imag).sum().item())
                ms_coherence = math.sqrt(cr_re * cr_re + cr_im * cr_im) / math.sqrt(em * es)
            is_wide_unison = min_ms_share > 0.16 and (float(emp_widths[k]) > 0.0045 or ms_coherence < 0.55)

            note = hz_to_note_name(f0_v)
            if f0_v < 165.0 and not is_wide_unison:
                v_role = "bass"
                v_lbl = f"Bass ({note}, {f0_v:.0f} Hz)"
            elif is_wide_unison:
                v_role = "harmony"
                v_lbl = f"Wide Supersaw / Pad ({note}, {f0_v:.0f} Hz)"
            else:
                v_role = "vocal_lead"
                v_lbl = f"Melodic / Vocal Lead ({note}, {f0_v:.0f} Hz)"

            eff_share = max(share, 0.85 * disc_share)
            conf = round(float(min(0.98, max(0.28, 0.48 + 0.48 * math.sqrt(min(1.0, eff_share * 2.2))))), 4)
            tonal_voices.append(
                ProposedSlot(
                    slot_key=f"voice_{k}",
                    family="single",
                    source_role=v_role,
                    label=v_lbl,
                    mask_ms=m_k,
                    raw_power_ms=v_raw_arr[k],
                    start_us=s_u,
                    end_us=e_u,
                    end_kind=ek,
                    anchors=ancs,
                    pitch_hz=ch["pitchHz"],
                    brightness=ch["brightness"],
                    loudness_db=ch["loudnessDb"],
                    confidence=conf,
                    can_split_sublayers=True,
                    onset_frame=s_fr,
                    band_center_hz=f0_v,
                    voice_f0s=[f0_v],
                    preserve_transient_short=((e_u - s_u) < 400_000),
                )
            )

    # 4. Group synchronous chord tones into ONE cohesive `harmony` hypothesis (while keeping independent bass / lead separate!)
    final_slots: list[ProposedSlot] = []
    if perc_slot is not None:
        final_slots.append(perc_slot)

    if len(tonal_voices) == 1:
        final_slots.append(tonal_voices[0])
    elif len(tonal_voices) >= 2:
        tonal_by_pitch = sorted(tonal_voices, key=lambda s: float(s.pitch_hz or 0.0))
        bass_slot: ProposedSlot | None = None
        rem_voices = tonal_by_pitch

        # Separate dedicated low-end bass (<155 Hz) when higher voices (>=185 Hz) coexist AND either
        # its span differs or it sits >= 7 semitones below the chord cluster!
        lowest = tonal_by_pitch[0]
        second = tonal_by_pitch[1]
        if (
            lowest.source_role == "bass"
            and lowest.pitch_hz is not None
            and second.pitch_hz is not None
            and lowest.pitch_hz < 155.0
            and (second.pitch_hz / lowest.pitch_hz >= 1.48 or abs(lowest.start_us - second.start_us) > 80_000)
        ):
            lowest.label = f"Bass ({hz_to_note_name(lowest.pitch_hz)}, {lowest.pitch_hz:.0f} Hz)"
            bass_slot = lowest
            rem_voices = tonal_by_pitch[1:]
            final_slots.append(bass_slot)

        # Partition remaining voices into synchronous chord cluster (`harmony`) vs independent `vocal_lead`,
        # never merging newly-discovered voices into already-dismissed foreground pitches (or their octaves)!
        def _matches_rejected_pitch(v_slot: ProposedSlot) -> bool:
            if not rejected_f0s or v_slot.pitch_hz is None or v_slot.pitch_hz <= 20.0:
                return False
            for fr in rejected_f0s:
                if fr <= 20.0:
                    continue
                ratio_r = v_slot.pitch_hz / fr
                m_r = max(1, round(ratio_r))
                if m_r <= 4 and abs(1200.0 * math.log2(ratio_r / m_r)) <= 55.0:
                    return True
            return False

        rej_voice_slots = [v for v in rem_voices if _matches_rejected_pitch(v)]
        active_rem_voices = [v for v in rem_voices if not _matches_rejected_pitch(v)]

        if len(active_rem_voices) == 1:
            v_only = active_rem_voices[0]
            if bass_slot is not None and v_only.source_role == "bass":
                v_only.source_role = "vocal_lead"
            final_slots.append(v_only)
        elif len(active_rem_voices) >= 2:
            # Find largest synchronous cluster (|start_a - start_b| <= 85ms and IoU >= 0.55)
            best_cluster: list[ProposedSlot] = []
            for seed_v in active_rem_voices:
                cluster = []
                for cand_v in active_rem_voices:
                    ov = max(0, min(seed_v.end_us, cand_v.end_us) - max(seed_v.start_us, cand_v.start_us))
                    un = max(1, max(seed_v.end_us, cand_v.end_us) - min(seed_v.start_us, cand_v.start_us))
                    if abs(seed_v.start_us - cand_v.start_us) <= 85_000 and (ov / float(un)) >= 0.55:
                        cluster.append(cand_v)
                if len(cluster) > len(best_cluster):
                    best_cluster = cluster

            if len(best_cluster) >= 2:
                # Unify synchronous chord tones into ONE `harmony` slot (with sub_slots = individual voices!)
                c_mask = np.clip(np.sum([v.mask_ms for v in best_cluster], axis=0), 0.0, 1.0).astype(np.float32)
                c_raw = np.sum([v.raw_power_ms for v in best_cluster], axis=0).astype(np.float32)
                cs_us = min(v.start_us for v in best_cluster)
                ce_us = max(v.end_us for v in best_cluster)
                eks = {v.end_kind for v in best_cluster}
                cek = "right_censored" if "right_censored" in eks else ("estimated" if "estimated" in eks else "observed")
                cs_fr = min(v.onset_frame for v in best_cluster)
                ce_fr = clamp_int(
                    (us_to_sample(ce_us, sr) + HOP_LONG - 1) // HOP_LONG - base_frame + 1, cs_fr + 1, n_frames
                )
                c_f0s = [float(v.pitch_hz) for v in best_cluster if v.pitch_hz is not None]
                notes_str = ", ".join(hz_to_note_name(f) for f in c_f0s[:4])
                c_ch = compute_characteristics(power_raw_ms * (c_mask * c_mask), freqs_hz, cs_fr, ce_fr, c_f0s[0] if c_f0s else None)
                c_ancs = select_minimal_anchors(cs_us, ce_us, cek, local_landmarks, is_percussive=False)

                for v in best_cluster:
                    v.source_role = "harmony"

                harmony_slot = ProposedSlot(
                    slot_key="harmony_chord",
                    family="chord_split",
                    source_role="harmony",
                    label=f"Harmony / Chord ({notes_str})",
                    mask_ms=c_mask,
                    raw_power_ms=c_raw,
                    start_us=cs_us,
                    end_us=ce_us,
                    end_kind=cek,
                    anchors=c_ancs,
                    pitch_hz=c_ch["pitchHz"],
                    brightness=c_ch["brightness"],
                    loudness_db=c_ch["loudnessDb"],
                    confidence=round(min(0.99, max(v.confidence for v in best_cluster) + 0.02), 4),
                    can_split_sublayers=True,
                    onset_frame=cs_fr,
                    band_center_hz=float(np.mean(c_f0s)) if c_f0s else 330.0,
                    voice_f0s=c_f0s,
                    sub_slots=best_cluster,
                )
                final_slots.append(harmony_slot)

                cluster_ids = {id(v) for v in best_cluster}
                leftovers = [v for v in active_rem_voices if id(v) not in cluster_ids]
                leftovers.sort(key=lambda s: float(s.confidence), reverse=True)
                for lv in leftovers[:2]:
                    lv.source_role = "vocal_lead"
                    if lv.pitch_hz is not None:
                        lv.label = f"Melodic / Vocal Lead ({hz_to_note_name(lv.pitch_hz)}, {lv.pitch_hz:.0f} Hz)"
                    final_slots.append(lv)
            else:
                # Asynchronous voices (e.g. sustained pad + shorter lead/arpeggio!)
                by_dur = sorted(active_rem_voices, key=lambda v: (v.end_us - v.start_us), reverse=True)
                pad_v = by_dur[0]
                pad_v.source_role = "harmony"
                if pad_v.pitch_hz is not None and "Pad" not in pad_v.label:
                    pad_v.label = f"Sustained Harmony ({hz_to_note_name(pad_v.pitch_hz)}, {pad_v.pitch_hz:.0f} Hz)"
                final_slots.append(pad_v)
                for lead_v in by_dur[1:3]:
                    lead_v.source_role = "vocal_lead"
                    if lead_v.pitch_hz is not None:
                        lead_v.label = f"Melodic / Vocal Lead ({hz_to_note_name(lead_v.pitch_hz)}, {lead_v.pitch_hz:.0f} Hz)"
                    final_slots.append(lead_v)

        # Keep dismissed foreground voices as defeasibly down-ranked fallback options (never silently erased!)
        for rv in rej_voice_slots[:2]:
            final_slots.append(rv)

    # 5. Check for localized non-harmonic FM / formant / breathy lead (strictly ZERO residual garbage!)
    param_sum = np.zeros_like(power_raw_ms, dtype=np.float32)
    for sl in final_slots:
        if has_disc_deemph and sl.source_role != "percussive":
            # Convert discovery-space raw_power_ms back to power_raw_ms scale for apples-to-apples residual check
            param_sum += sl.raw_power_ms / np.maximum(discovery_weight * discovery_weight, 0.06)
        else:
            param_sum += sl.raw_power_ms

    has_strong_lead = any(sl.source_role == "vocal_lead" and sl.confidence >= 0.72 for sl in final_slots)
    formant_slot = (
        None
        if (len(final_slots) == 1 and perc_slot is None)
        else detect_localized_formant_lead_slot(
            power_raw_ms,
            avail_weight,
            param_sum,
            perc_spike_t,
            freqs_hz,
            click_frame=click_frame,
            base_frame=base_frame,
            sample_rate_hz=sr,
            duration_us=duration_us,
            win_start_us=win_start_us,
            win_end_us=win_end_us,
            clamped_start_us=clamped_start_us,
            clamped_end_us=clamped_end_us,
            local_landmarks=local_landmarks,
            has_tonal_or_perc=(len(final_slots) > 0),
        )
    )
    if formant_slot is not None and not (has_strong_lead and formant_slot.confidence < 0.68):
        final_slots.append(formant_slot)

    # 6. Pure-silence / ultra-quiet edge fallback so versions is always non-empty (>= 1)
    if not final_slots:
        s_u = clamp_int(
            clamped_start_us if clamped_start_us is not None else max(win_start_us, click_us - 20_000),
            0,
            max(0, duration_us - 2),
        )
        e_u = clamp_int(
            clamped_end_us if clamped_end_us is not None else min(win_end_us, duration_us, s_u + 120_000),
            s_u + 1,
            duration_us,
        )
        ek = "observed" if (clamped_start_us is not None and clamped_end_us is not None) else "estimated"
        s_fr = clamp_int(us_to_sample(s_u, sr) // HOP_LONG - base_frame, 0, n_frames - 1)
        e_fr = clamp_int((us_to_sample(e_u, sr) + HOP_LONG - 1) // HOP_LONG - base_frame + 1, s_fr + 1, n_frames)
        m_fb = np.zeros_like(avail_weight, dtype=np.float32)
        m_fb[:, :, s_fr:e_fr] = avail_weight[:, :, s_fr:e_fr]
        ch_fb = compute_characteristics(power_raw_ms * (m_fb * m_fb), freqs_hz, s_fr, e_fr, None)
        ancs_fb = select_minimal_anchors(s_u, e_u, ek, local_landmarks, is_percussive=False)
        final_slots.append(
            ProposedSlot(
                slot_key="fallback_0",
                family="single",
                source_role="vocal_lead",
                label="Quiet / Ambient Sound Span",
                mask_ms=m_fb,
                raw_power_ms=power_raw_ms * m_fb,
                start_us=s_u,
                end_us=e_u,
                end_kind=ek,
                anchors=ancs_fb,
                pitch_hz=None,
                brightness=ch_fb["brightness"],
                loudness_db=ch_fb["loudnessDb"],
                confidence=0.12,
                can_split_sublayers=False,
                onset_frame=s_fr,
            )
        )

    return final_slots[:5]


def decompose_sublayers(
    spec_active_ms: torch.Tensor,
    avail_weight: np.ndarray,
    freqs_hz: np.ndarray,
    *,
    base_frame: int,
    sample_rate_hz: int,
    duration_us: int,
    win_start_us: int,
    win_end_us: int,
    clamped_start_us: int | None,
    clamped_end_us: int | None,
    local_landmarks: list[dict[str, Any]],
    device: torch.device,
    rejected_f0s: list[float] | None = None,
    rejected_kick_near_click: bool = False,
) -> list[ProposedSlot]:
    """Decompose a parent candidate's masked complex STFT into finer voice/spatial/transient sublayers."""
    power_ms = (spec_active_ms.real.square() + spec_active_ms.imag.square()).numpy()
    n_bins, n_frames = power_ms.shape[1], power_ms.shape[2]
    total_t = np.sum(power_ms, axis=(0, 1))
    if float(np.sum(total_t)) <= 1e-16:
        return []

    active_frames = np.where(total_t > 0.01 * float(np.max(total_t)))[0]
    f_lo = int(active_frames[0]) if active_frames.size > 0 else 0
    f_hi = int(active_frames[-1]) + 1 if active_frames.size > 0 else n_frames

    win = get_hann_window(N_FFT_LONG)
    pcm_ms = torch.istft(
        spec_active_ms,
        n_fft=N_FFT_LONG,
        hop_length=HOP_LONG,
        win_length=N_FFT_LONG,
        window=win,
        center=True,
    ).numpy()

    pitches = detect_multif0_klapuri(
        pcm_ms,
        sample_rate_hz,
        f_lo * HOP_LONG,
        max(2048, (f_hi - f_lo) * HOP_LONG),
        max_polyphony=4,
        min_rel_salience=0.12,
    )

    s_us_def = clamp_int(
        clamped_start_us if clamped_start_us is not None else sample_to_us(max(0, (base_frame + f_lo) * HOP_LONG), sample_rate_hz),
        0,
        max(0, duration_us - 2),
    )
    e_us_def = clamp_int(
        clamped_end_us if clamped_end_us is not None else min(win_end_us, duration_us, sample_to_us(max(0, (base_frame + f_hi) * HOP_LONG), sample_rate_hz)),
        s_us_def + 1,
        duration_us,
    )
    ek_def = "observed" if f_hi < n_frames - 1 or clamped_end_us is not None else "estimated"
    ancs_def = select_minimal_anchors(s_us_def, e_us_def, ek_def, local_landmarks, is_percussive=False)

    sub_slots: list[ProposedSlot] = []
    if len(pitches) >= 2:
        v_spans = [(f_lo, f_hi) for _ in pitches]
        v_voices, ref_f0s, _ = fit_batched_tonal_slots_pytorch(
            power_ms, freqs_hz, pitches, v_spans, device=device
        )
        v_sum = np.sum(v_voices, axis=0) + 1e-14
        for idx, f0 in enumerate(ref_f0s):
            w_k = v_voices[idx] / (v_sum + 0.02 * power_ms + 1e-14)
            m_k = np.clip(avail_weight * w_k, 0.0, 1.0).astype(np.float32)
            ch = compute_characteristics(power_ms * (m_k * m_k), freqs_hz, f_lo, f_hi, f0)
            note = hz_to_note_name(f0)
            role = "bass" if f0 < 155.0 else "harmony"
            sub_slots.append(
                ProposedSlot(
                    slot_key=f"sub_voice_{idx}",
                    family="sublayer",
                    source_role=role,
                    label=f"Voice {idx + 1} ({note}, {f0:.0f} Hz)",
                    mask_ms=m_k,
                    raw_power_ms=v_voices[idx],
                    start_us=s_us_def,
                    end_us=e_us_def,
                    end_kind=ek_def,
                    anchors=ancs_def,
                    pitch_hz=ch["pitchHz"],
                    brightness=ch["brightness"],
                    loudness_db=ch["loudnessDb"],
                    confidence=round(max(0.35, min(0.96, 0.90 - 0.08 * idx)), 4),
                    can_split_sublayers=False,
                    onset_frame=f_lo,
                    band_center_hz=f0,
                    voice_f0s=[f0],
                )
            )
        return sub_slots

    e_mid = float(np.sum(power_ms[0, :, f_lo:f_hi]))
    e_side = float(np.sum(power_ms[1, :, f_lo:f_hi]))
    side_share = e_side / (e_mid + e_side + 1e-16)

    total_2d = power_ms[0] + power_ms[1]
    p_share_act = _fast_hpss_perc_ratio(total_2d[:, f_lo:f_hi])
    p_share = np.zeros_like(total_2d, dtype=np.float32)
    p_share[:, f_lo:f_hi] = p_share_act
    e_perc = float(np.sum(total_2d[:, f_lo:f_hi] * p_share_act))
    perc_frac = e_perc / (float(np.sum(total_2d[:, f_lo:f_hi])) + 1e-16)

    raw_parts: list[tuple[str, str, np.ndarray, float | None]] = []
    p0 = pitches[0][0] if len(pitches) == 1 else None
    tonal_role = "bass" if (p0 is not None and p0 < 165.0) else "harmony"

    if 0.14 <= side_share <= 0.86:
        m_mid = np.zeros_like(avail_weight, dtype=np.float32)
        m_side = np.zeros_like(avail_weight, dtype=np.float32)
        m_mid[0] = avail_weight[0]
        m_side[1] = avail_weight[1]
        raw_parts.append((tonal_role, "Center Mid Sub-Layer", m_mid, p0))
        raw_parts.append(("harmony", "Wide Stereo Side Sub-Layer", m_side, p0))
    elif 0.10 <= perc_frac <= 0.90:
        m_tr = np.clip(avail_weight * p_share[None, :, :], 0.0, 1.0).astype(np.float32)
        m_sus = np.clip(avail_weight * (1.0 - p_share[None, :, :]), 0.0, 1.0).astype(np.float32)
        sus_lbl = f"Sustained Body ({hz_to_note_name(p0)})" if p0 else "Sustained / Sub Body Layer"
        raw_parts.append(("percussive", "Transient Attack Layer", m_tr, None))
        raw_parts.append((tonal_role, sus_lbl, m_sus, p0))
    else:
        spec_cum = np.cumsum(np.sum(power_ms[:, :, f_lo:f_hi], axis=(0, 2)))
        split_bin = clamp_int(int(np.searchsorted(spec_cum, 0.5 * spec_cum[-1])), 4, n_bins - 5)
        split_hz = max(120.0, float(freqs_hz[split_bin]))
        lp = (1.0 / (1.0 + np.power(freqs_hz / split_hz, 4.0))).astype(np.float32)[None, :, None]
        raw_parts.append(("bass", "Lower Body Sub-Layer", np.clip(avail_weight * lp, 0.0, 1.0), p0))
        raw_parts.append(("vocal_lead", "Upper Harmonic / Air Sub-Layer", np.clip(avail_weight * (1.0 - lp), 0.0, 1.0), None))

    for idx, (s_role, lbl, m_part, p_hz) in enumerate(raw_parts):
        ch = compute_characteristics(power_ms * (m_part * m_part), freqs_hz, f_lo, f_hi, p_hz)
        sub_slots.append(
            ProposedSlot(
                slot_key=f"sub_part_{idx}",
                family="sublayer",
                source_role=s_role,
                label=lbl,
                mask_ms=m_part,
                raw_power_ms=power_ms * m_part,
                start_us=s_us_def,
                end_us=e_us_def,
                end_kind=ek_def,
                anchors=ancs_def,
                pitch_hz=ch["pitchHz"],
                brightness=ch["brightness"],
                loudness_db=ch["loudnessDb"],
                confidence=round(0.84 - 0.08 * idx, 4),
                can_split_sublayers=False,
                onset_frame=f_lo,
                voice_f0s=[p_hz] if p_hz is not None else [],
            )
        )
    return sub_slots
