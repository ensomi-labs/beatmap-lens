"""Hybrid parametric + non-parametric Partition-of-Unity sound decomposition & peeling."""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

from .landmarks import _fast_running_median_1d
from .stft import HOP_LONG, N_FFT_LONG, get_hann_window
from .time_utils import clamp_int, hz_to_note_name, safe_float, sample_to_us


@dataclass
class ProposedSlot:
    slot_key: str
    family: str              # "tonal" | "percussive" | "contrastive_span" | "residual_complement" | "sublayer"
    label: str
    mask_ms: np.ndarray      # float32 [2, F_long, T_long] in [0, 1], already multiplied by avail_weight
    raw_power_ms: np.ndarray # float32 [2, F_long, T_long] modeled variance (for joint Wiener)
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
    # Horizontal morphological opening + average isolates temporal sustain (harmonic ridges)
    h_er = -F.max_pool2d(F.pad(-x, (4, 4, 0, 0), mode="replicate"), kernel_size=(1, 9), stride=1)
    h_est = F.avg_pool2d(F.pad(h_er, (3, 3, 0, 0), mode="replicate"), kernel_size=(1, 7), stride=1)
    # Vertical morphological opening + average isolates broadband vertical impulses (transients)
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
    mean_sq = max(tot_e * 2.0 / norm_factor, 1e-12)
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


def _estimate_span_and_anchors(
    slot_energy: np.ndarray,
    total_mix_energy: np.ndarray,
    *,
    anchor_frame: int,
    click_frame: int | None = None,
    base_frame: int,
    sample_rate_hz: int,
    duration_us: int,
    win_start_us: int,
    win_end_us: int,
    clamped_start_us: int | None,
    clamped_end_us: int | None,
    local_landmarks: list[dict[str, Any]],
    has_pitch: bool,
) -> tuple[int, int, str, list[dict[str, Any]]]:
    """Estimate [startUs, endUs], endKind, and bounded anchors for a candidate slot."""
    num_frames = len(slot_energy)
    a_idx = clamp_int(anchor_frame, 0, num_frames - 1)
    frame_dur_us = 1_000_000.0 * HOP_LONG / sample_rate_hz

    if clamped_start_us is not None and clamped_end_us is not None and clamped_end_us > clamped_start_us:
        s_us = clamp_int(clamped_start_us, 0, max(0, duration_us - 1))
        e_us = clamp_int(clamped_end_us, s_us + 1, duration_us)
        end_kind = "observed"
    else:
        # Smooth slot energy (~40 ms window) so multi-voice unison beating / vibrato phase dips
        # never falsely terminate a sustained synth or chord!
        sm_win = max(3, int(round(42_000.0 / frame_dur_us)))
        kernel = np.ones(sm_win, dtype=np.float32) / float(sm_win)
        smooth_e = np.convolve(np.pad(slot_energy, (sm_win // 2, sm_win - 1 - sm_win // 2), mode="edge"), kernel, mode="valid")
        smooth_mix = np.convolve(np.pad(total_mix_energy, (sm_win // 2, sm_win - 1 - sm_win // 2), mode="edge"), kernel, mode="valid")

        pk_hi = min(num_frames, max(a_idx + 4, (click_frame or a_idx) + max(4, int(round(500_000.0 / frame_dur_us)))))
        seg_init = smooth_e[a_idx:pk_hi] if pk_hi > a_idx else smooth_e
        pk_rel = int(np.argmax(seg_init)) if seg_init.size > 0 else 0
        pk_idx = min(num_frames - 1, a_idx + pk_rel)
        e_max = max(float(smooth_e[pk_idx]), 1e-16)

        # If the slot is still active around click_frame, never terminate before click_frame!
        search_start = pk_idx
        if click_frame is not None:
            cf = clamp_int(click_frame, 0, num_frames - 1)
            if cf > search_start and float(smooth_e[cf]) > 0.06 * e_max:
                search_start = cf

        pre_lo = max(0, a_idx - max(3, int(round(180_000.0 / frame_dur_us))))
        noise_floor = float(np.percentile(smooth_e[pre_lo : max(pre_lo + 1, a_idx)], 30)) if a_idx > 0 else 0.0

        approx_start_sample = (base_frame + a_idx) * HOP_LONG
        approx_start_us = sample_to_us(max(0, approx_start_sample), sample_rate_hz)
        s_us = approx_start_us
        best_atk_dist = 26_000
        for lm in local_landmarks:
            if lm["role"] == "transient_attack":
                dt = int(lm["atUs"]) - approx_start_us
                if -25_000 <= dt <= 22_000 and abs(dt) < best_atk_dist:
                    best_atk_dist = abs(dt)
                    s_us = int(lm["atUs"])

        if clamped_start_us is not None:
            s_us = clamp_int(clamped_start_us, 0, max(0, duration_us - 1))

        obs_floor = max(e_max * (10.0 ** (-26.0 / 10.0)), noise_floor * 2.0)
        est_floor = max(e_max * (10.0 ** (-17.0 / 10.0)), noise_floor * 3.2)
        hold_frames = max(3, int(round(30_000.0 / frame_dur_us)))

        end_idx = num_frames - 1
        end_kind = "right_censored"

        for t in range(search_start + 1, num_frames):
            cur_e = float(smooth_e[t])
            if cur_e <= obs_floor:
                tail_hi = min(num_frames, t + hold_frames)
                if float(np.median(smooth_e[t:tail_hi])) <= obs_floor * 1.5:
                    end_idx = t
                    end_kind = "observed"
                    break
            # Genuine re-articulation requires deep sustained valley (<6% of peak) followed by >6x attack jump
            if t > search_start + 4 and cur_e < 0.06 * e_max and t + 3 < num_frames:
                if float(smooth_e[t + 3]) > 6.5 * max(cur_e, 1e-16) and float(smooth_e[t + 3]) > 0.45 * e_max:
                    end_idx = t
                    end_kind = "observed"
                    break
            # Masked by much louder (> +16 dB = 40x) incoming mixture wall while candidate already decayed <10%
            if t > search_start + 4 and float(smooth_mix[t]) > 40.0 * max(cur_e, 1e-16) and cur_e < 0.10 * e_max:
                end_idx = t
                end_kind = "right_censored"
                break

        if end_kind == "right_censored" and end_idx == num_frames - 1:
            tail_med = float(np.median(smooth_e[max(search_start, num_frames - 5) : num_frames]))
            if tail_med <= est_floor:
                below = np.where(smooth_e[search_start:] <= est_floor)[0]
                if below.size > 0:
                    end_idx = search_start + int(below[0])
                end_kind = "estimated"

        raw_end_sample = (base_frame + end_idx) * HOP_LONG
        e_us = sample_to_us(max(0, raw_end_sample), sample_rate_hz)
        e_us = min(e_us, win_end_us, duration_us)

        if clamped_end_us is not None:
            e_us = clamp_int(clamped_end_us, s_us + 1, duration_us)
            if clamped_start_us is not None:
                end_kind = "observed"

        s_us = clamp_int(s_us, max(0, win_start_us), max(0, duration_us - 2))
        min_span_us = min(12_000, max(1, duration_us - s_us))
        if e_us <= s_us:
            e_us = min(duration_us, s_us + min_span_us)
        if e_us <= s_us and s_us > 0:
            s_us = max(0, e_us - 1)

    anchors: list[dict[str, Any]] = []
    for lm in local_landmarks:
        at = int(lm["atUs"])
        if s_us <= at <= e_us:
            if lm["role"] == "transient_attack" and at - s_us <= 35_000:
                anchors.append(dict(lm))
            elif lm["role"] == "p_center" and at - s_us <= 90_000:
                anchors.append(dict(lm))
            elif lm["role"] == "harmonic_change" and has_pitch and s_us < at < e_us:
                anchors.append(dict(lm))
            elif lm["role"] == "release" and e_us - at <= 45_000:
                anchors.append(dict(lm))

    if not any(a["role"] == "transient_attack" for a in anchors):
        anchors.append({"role": "transient_attack", "atUs": int(s_us), "confidence": 0.78})

    if end_kind == "observed" and not any(a["role"] == "release" for a in anchors) and (e_us - s_us) >= 20_000:
        anchors.append({"role": "release", "atUs": int(e_us), "confidence": 0.65})

    anchors.sort(key=lambda a: (int(a["atUs"]), str(a["role"])))
    return int(s_us), int(e_us), end_kind, anchors


def detect_multif0_klapuri(
    pcm_active_ms: np.ndarray,
    sample_rate_hz: int,
    onset_sample_rel: int,
    span_samples: int,
    *,
    max_polyphony: int = 4,
    min_rel_salience: float = 0.14,
) -> list[tuple[float, float, float]]:
    """Multi-f0 pitch detection with local-SNR spectral whitening and octave/fifth anti-ghosting.

    Returns list of (f0_hz, salience_score, inharmonicity_beta) sorted by salience.
    """
    n_total = pcm_active_ms.shape[1]
    s0 = clamp_int(onset_sample_rel, 0, max(0, n_total - 64))
    s1 = clamp_int(s0 + max(2048, min(span_samples, int(0.42 * sample_rate_hz))), s0 + 64, n_total)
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
        return_complex=True,
    )
    power_hr = (spec_hr.real.square() + spec_hr.imag.square()).sum(dim=0).numpy()  # [4097, T_hr]
    avg_mag = np.sqrt(np.maximum(np.percentile(power_hr, 75, axis=1), 0.0)).astype(np.float32)
    bin_hz = sample_rate_hz / float(n_fft_hr)

    # Local spectral whitening: normalizes narrowband partial prominence relative to local noise floor
    # so higher-register inner melodies/arpeggios over broadband FM/noise are detected cleanly!
    med_bins = max(11, int(round(190.0 / bin_hz)) | 1)
    smooth_bg = _fast_running_median_1d(avg_mag, med_bins)
    excess_mag = np.maximum(avg_mag - 1.32 * smooth_bg, 0.0)

    total_peak_e = float(np.sum(excess_mag * excess_mag))
    total_raw_e = float(np.sum(avg_mag * avg_mag)) + 1e-12
    if total_peak_e < 0.008 * total_raw_e or float(np.max(excess_mag)) < 1e-6:
        return []

    global_ref = 0.025 * float(np.max(avg_mag)) + 1e-9
    whitened_spec = excess_mag / np.sqrt(smooth_bg * smooth_bg + global_ref * global_ref) * np.sqrt(avg_mag + 1e-12)

    cents = np.arange(0.0, 1200.0 * math.log2(3200.0 / 45.0), 10.0, dtype=np.float32)
    f0_grid = 45.0 * (2.0 ** (cents / 1200.0))
    max_h = 16
    h_idx = np.arange(1, max_h + 1, dtype=np.float32)[None, :]
    h_weights = (1.0 / (h_idx ** 0.60)).astype(np.float32)

    working = whitened_spec.copy()
    n_bins = len(working)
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

        # Prevent sub-octave ghosting both for pure octave aliasing AND (55 Hz kick + 110 Hz synth) where
        # h=1 comes from kick while h=2,4,6,8 come from 2*f0 synth (leaving upper odd harmonics h=3,5,7 ~ 0!)
        sub_oct_gate = np.where(
            (e_odd >= 0.24 * (e_even + 1e-9)) & ((e_even <= 0.35 * vals[:, 0]) | (e_upper_odd >= 0.20 * (e_even + 1e-9))),
            1.0,
            0.04,
        )
        sub_fifth_gate = np.where(e_non3 >= 0.22 * (sal + 1e-9), 1.0, 0.04)
        active_h_count = np.sum((vals > 0.12 * np.max(vals, axis=1, keepdims=True) + 1e-8) & valid_mask, axis=1)
        # Require >= 3 active harmonics (or >= 2 when f0 > 900 Hz) to reject isolated 2-peak remnants!
        min_h_req = np.where(f0_grid > 900.0, 2, 3)
        multi_h_gate = np.where(active_h_count >= min_h_req, 1.0, 0.12)

        scored = sal * sub_oct_gate * sub_fifth_gate * multi_h_gate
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
            # Reject near-unison (<55c) or sub-octave ghost (~ -1200c) of an already-found stronger voice
            # unless the lower pitch has strong independent odd harmonics (>= 0.65 * even)
            sub_oct_cents = abs(1200.0 * math.log2((2.0 * best_f0) / prev_f0))
            if cents_diff < 55.0:
                is_dup = True
                break
            if sub_oct_cents < 55.0 and float(e_odd[best_i]) < 0.72 * float(e_even[best_i] + 1e-9):
                is_dup = True
                break
        if not is_dup:
            found.append((best_f0, best_score, best_beta))

        h_all = np.arange(1, 28, dtype=np.float32)
        f_all = best_f0 * h_all * np.sqrt(1.0 + best_beta * h_all * h_all)
        valid_all = f_all < 0.485 * sample_rate_hz
        h_all = h_all[valid_all]
        f_all = f_all[valid_all]
        if len(f_all) > 0:
            amps = np.zeros(len(f_all), dtype=np.float32)
            radii = np.maximum(2, np.rint(0.025 * f_all / bin_hz).astype(np.int32))
            for k_h, (fk, rk) in enumerate(zip(f_all, radii)):
                bk = int(round(fk / bin_hz))
                lo_b = max(0, bk - int(rk))
                hi_b = min(n_bins, bk + int(rk) + 1)
                amps[k_h] = float(np.max(working[lo_b:hi_b])) if hi_b > lo_b else 0.0

            odd_amps = amps[0::2]
            if len(odd_amps) >= 3:
                # Local 3-point median of odd harmonics prevents a low bass thump (only h=1,2 active)
                # from subtracting genuine high-pitched notes at h=10..27!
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
                cap_amps = np.minimum(amps, 1.55 * smooth_ref)
            else:
                cap_amps = amps

            for fk, rk, ak in zip(f_all, radii, cap_amps):
                bk = int(round(fk / bin_hz))
                lo_b = max(0, bk - int(rk) - 1)
                hi_b = min(n_bins, bk + int(rk) + 2)
                working[lo_b:hi_b] = np.maximum(working[lo_b:hi_b] - 1.18 * ak, 0.0)

    return found


def fit_batched_tonal_slots_pytorch(
    power_ms: np.ndarray,
    freqs_hz: np.ndarray,
    pitch_proposals: list[tuple[float, float, float]],
    onset_frame: int,
    end_frame: int,
    device: torch.device,
) -> tuple[np.ndarray, list[float], list[int]]:
    """Fast batched PyTorch differentiable refinement of tonal/unison/filter-sweep Mid/Side slots."""
    k_slots = len(pitch_proposals)
    n_bins, n_frames = power_ms.shape[1], power_ms.shape[2]
    if k_slots == 0:
        return np.zeros((0, 2, n_bins, n_frames), dtype=np.float32), [], []

    bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4
    anchor_clamped = clamp_int(onset_frame, 0, n_frames - 1)
    f_hi = clamp_int(end_frame, anchor_clamped + 1, n_frames)

    opt_dev = torch.device("cpu")
    power_full_t = torch.from_numpy(power_ms).to(opt_dev)  # [2, F, T]
    inter_bg_full_t = _fast_interharmonic_floor_torch(power_full_t)  # [2, F, T]
    excess_2d = torch.clamp((power_full_t - inter_bg_full_t).sum(dim=0), min=0.0).numpy()  # [F, T]

    # Trace backward from anchor_clamped if a sustained tonal layer (e.g., pad/chord/supersaw) started earlier
    slot_onsets: list[int] = []
    for f0_cand, _sal, beta_cand in pitch_proposals:
        h_idx_np = np.arange(1, 12, dtype=np.float32)
        fh_np = f0_cand * h_idx_np * np.sqrt(1.0 + beta_cand * h_idx_np * h_idx_np)
        fh_np = fh_np[fh_np < freqs_hz[-1] * 0.96]
        if len(fh_np) == 0 or anchor_clamped == 0:
            slot_onsets.append(anchor_clamped)
            continue
        bins_np = np.clip(np.rint(fh_np / bin_bw).astype(np.int32), 0, n_bins - 1)
        raw_comb = np.sum(excess_2d[bins_np, :], axis=0)
        if raw_comb.size >= 5:
            comb_curve = np.convolve(np.pad(raw_comb, (2, 2), mode="edge"), np.ones(5, dtype=np.float32) / 5.0, mode="valid")
        else:
            comb_curve = raw_comb
        ref_post = float(np.percentile(comb_curve[anchor_clamped : min(f_hi, anchor_clamped + 30)], 70))
        cur_on = anchor_clamped
        if ref_post > 1e-14:
            while cur_on > 0 and float(comb_curve[cur_on - 1]) > 0.12 * ref_post:
                cur_on -= 1
        slot_onsets.append(cur_on)

    f_lo = min(slot_onsets)
    t_act = max(1, f_hi - f_lo)

    # Subsample temporal frames (<= 48) and frequencies (<= 512 bins ~12 kHz) during 5-step differentiable fit
    t_stride = max(1, t_act // 48)
    opt_bins = min(n_bins, 512)
    target_full = power_full_t[:, :, f_lo:f_hi]       # [2, F, T_act]
    inter_bg_act = inter_bg_full_t[:, :, f_lo:f_hi]   # [2, F, T_act]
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
    cutoff_start = torch.full((k_slots, 1, 1), math.log(7500.0), dtype=torch.float32, device=opt_dev, requires_grad=True)
    cutoff_sweep = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev, requires_grad=True)
    tilt_raw = torch.full((k_slots, 1, 1), 0.75, dtype=torch.float32, device=opt_dev, requires_grad=True)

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

    for _step in range(5):
        for p in params:
            if p.grad is not None:
                p.grad.zero_()
        cents_traj = 22.0 * torch.tanh(delta_cents) + 30.0 * torch.tanh(glide_cents) * t_norm_sub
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
        cents_shift = 22.0 * torch.tanh(delta_cents)
        refined_f0 = (f0_init[:, 0, 0] * torch.pow(2.0, cents_shift[:, 0, 0] / 1200.0)).cpu().numpy().tolist()

        f0_mean = f0_init * torch.pow(2.0, cents_shift / 1200.0)
        h_full = torch.arange(1, 33, dtype=torch.float32, device=opt_dev)[None, :, None]
        f_h = f0_mean * h_full * torch.sqrt(1.0 + betas * h_full * h_full)
        valid = (f_h < freqs_hz[-1] * 0.99).float()

        # Estimate empirical unison spread directly around harmonics 2..8 to adapt tightly to narrow tones vs wide supersaws
        emp_rel_widths = torch.zeros((k_slots, 1, 1), dtype=torch.float32, device=opt_dev)
        mean_spec_f = target_full.sum(dim=0).mean(dim=-1)  # [F]
        bg_spec_f = inter_bg_act.sum(dim=0).mean(dim=-1)   # [F]
        net_spec_f = torch.clamp(mean_spec_f - bg_spec_f, min=0.0)
        for k in range(k_slots):
            f0_k = float(refined_f0[k])
            ratios: list[float] = []
            for hk in range(2, 9):
                f_center = hk * f0_k
                if f_center >= freqs_hz[-1] * 0.85:
                    break
                bc = int(round(f_center / bin_bw))
                rad = max(3, int(round(0.032 * f_center / bin_bw)))
                lo_b = max(0, bc - rad)
                hi_b = min(n_bins, bc + rad + 1)
                seg_b = net_spec_f[lo_b:hi_b]
                pk_b = float(seg_b.max().item())
                if pk_b > 1e-14:
                    above = (seg_b > 0.08 * pk_b).nonzero(as_tuple=False).view(-1)
                    if above.numel() >= 2:
                        span_hz = float((above[-1] - above[0]).item()) * bin_bw * 0.5
                        det_hz = max(0.0, span_hz - 1.0 * bin_bw)
                        ratios.append(det_hz / f_center)
            emp_w = float(np.median(ratios)) if ratios else 0.003
            emp_rel_widths[k, 0, 0] = min(0.018, max(0.002, emp_w))

        opt_rel = 0.003 + 0.020 * torch.sigmoid(detune_raw)
        rel_detune = torch.maximum(emp_rel_widths, 0.35 * opt_rel)
        # Prevent high-harmonic combs from exceeding 0.26 * f0 so inter-harmonic gaps remain open for buried voices!
        sigma_hz = torch.minimum(
            torch.sqrt((0.80 * bin_bw) ** 2 + (f_h * rel_detune) ** 2),
            torch.clamp(0.26 * f0_mean, min=1.2 * bin_bw),
        )

        diff = (freqs_1d[None, None, :] - f_h) / sigma_hz
        gauss_khf = torch.exp(-0.5 * torch.clamp(diff * diff, max=32.0)) * valid
        comb_gate_kf = torch.clamp(1.15 * gauss_khf.amax(dim=1), 0.0, 1.0)  # [K, F]

        # Full-rate Mid/Side temporal envelope via direct comb-weighted projection [K, 2, T_act]
        tonal_excess = torch.clamp(target_full - 0.30 * inter_bg_act, min=0.0)  # [2, F, T_act]
        tilt = torch.clamp(tilt_raw, 0.15, 2.5)
        w_spec_kf = (gauss_khf * torch.pow(h_full, -tilt)).sum(dim=1)  # [K, F]
        w_norm_kf = w_spec_kf / (w_spec_kf.sum(dim=1, keepdim=True) + 1e-12)
        env_full_kct = torch.einsum("kf,cft->kct", w_norm_kf, tonal_excess)  # [K, 2, T_act]

        # Channel-aware Mid/Side + temporal envelope gate [K, 2, T_act]:
        # Any channel carrying >= 8% of the voice's active energy gets full 1.0 gate (so wide stereo
        # supersaws capture both Mid & Side 100%), while genuinely absent channels (<8%, e.g. Side=0 for a
        # center Mid voice) are suppressed!
        frame_tot_kt = env_full_kct.sum(dim=1, keepdim=True) + 1e-15  # [K, 1, T_act]
        tot_kc = env_full_kct.sum(dim=2, keepdim=True)                # [K, 2, 1]
        global_ch_share = tot_kc / (tot_kc.sum(dim=1, keepdim=True) + 1e-15)
        ch_gate_kc = torch.where(
            global_ch_share < 0.08,
            global_ch_share * 2.0,
            torch.ones_like(global_ch_share),
        )  # [K, 2, 1]
        pk_env_k = frame_tot_kt.amax(dim=2, keepdim=True) + 1e-15
        temp_gate_kt = torch.where(
            frame_tot_kt > 0.04 * pk_env_k,
            torch.ones_like(frame_tot_kt),
            frame_tot_kt / (0.04 * pk_env_k + 1e-15),
        )
        env_gate_np = (ch_gate_kc * temp_gate_kt).cpu().numpy()       # [K, 2, T_act]

        fc_mean = torch.exp(torch.clamp(cutoff_start[:, 0, 0], math.log(120.0), math.log(19500.0)))[:, None]
        lp_kf = 1.0 / (1.0 + torch.pow(freqs_1d[None, :] / fc_mean, 4.0))

        # Voice-sharing weights across overlapping chord partials using peak-active channel amplitude
        ch_pk_kc = torch.quantile(env_full_kct, 0.80, dim=2)  # [K, 2]
        u_kcf = ch_pk_kc[:, :, None] * (w_spec_kf * lp_kf)[:, None, :] + 1e-12 * comb_gate_kf[:, None, :]
        share_kcf = u_kcf / (u_kcf.sum(dim=0, keepdim=True) + 1e-15)
        mask_kcf = (share_kcf * comb_gate_kf[:, None, :]).cpu().numpy()  # [K, 2, F]
        tonal_excess_np = tonal_excess.cpu().numpy()

        out = np.zeros((k_slots, 2, n_bins, n_frames), dtype=np.float32)
        for k in range(k_slots):
            rel_on = max(0, slot_onsets[k] - f_lo)
            out[k, :, :, f_lo + rel_on : f_hi] = (
                mask_kcf[k, :, :, None] * env_gate_np[k, :, None, rel_on:] * tonal_excess_np[:, :, rel_on:]
            )

    return out, [float(f) for f in refined_f0], slot_onsets


def detect_percussive_slots(
    power_ms: np.ndarray,
    freqs_hz: np.ndarray,
    anchor_frame: int,
    sample_rate_hz: int,
) -> list[tuple[str, str, np.ndarray, float | None, int]]:
    """Detect percussive transient + optional pitch-drop sub-body slots near anchor_frame."""
    n_bins, n_frames = power_ms.shape[1], power_ms.shape[2]
    total_p = power_ms[0] + power_ms[1]
    frame_ms = 1000.0 * HOP_LONG / sample_rate_hz

    # Compute fast HPSS only on a local 500 ms neighborhood around anchor_frame for sub-ms speed!
    loc_lo = max(0, anchor_frame - max(8, int(round(90.0 / frame_ms))))
    loc_hi = min(n_frames, anchor_frame + max(16, int(round(380.0 / frame_ms))))
    if loc_hi <= loc_lo + 2:
        return []
    perc_ratio_loc = _fast_hpss_perc_ratio(total_p[:, loc_lo:loc_hi])  # [F, T_loc]

    search_lo = max(loc_lo, anchor_frame - max(2, int(round(35.0 / frame_ms))))
    search_hi = min(loc_hi, anchor_frame + max(4, int(round(45.0 / frame_ms))))
    if search_hi <= search_lo:
        return []

    sub_bins = freqs_hz <= 175.0
    mid_bins = (freqs_hz > 175.0) & (freqs_hz <= 3500.0)
    hi_bins = freqs_hz > 3500.0

    perc_e_loc = np.sum(total_p[:, loc_lo:loc_hi] * perc_ratio_loc, axis=0)
    mix_max_t = float(np.max(np.sum(total_p, axis=0))) + 1e-16
    p_onset = search_lo + int(np.argmax(perc_e_loc[search_lo - loc_lo : search_hi - loc_lo]))

    pre_lo = max(0, p_onset - max(2, int(round(40.0 / frame_ms))))
    pre_e = float(np.median(np.sum(total_p[:, pre_lo : max(pre_lo + 1, p_onset)], axis=0))) if p_onset > 0 else 0.0
    atk_win_hi = min(loc_hi, p_onset + max(3, int(round(35.0 / frame_ms))))
    atk_e = float(np.max(np.sum(total_p[:, p_onset:atk_win_hi], axis=0)))

    if atk_e < 0.015 * mix_max_t or atk_e < 1.8 * pre_e:
        return []

    results: list[tuple[str, str, np.ndarray, float | None, int]] = []

    sub_pre = float(np.median(np.sum(total_p[sub_bins, pre_lo : max(pre_lo + 1, p_onset)], axis=0))) if p_onset > 0 else 0.0
    sub_body_hi = min(loc_hi, p_onset + max(6, int(round(240.0 / frame_ms))))
    sub_env = np.sum(total_p[sub_bins, p_onset:sub_body_hi], axis=0)
    sub_pk = float(np.max(sub_env)) if sub_env.size > 0 else 0.0

    if sub_pk > 0.04 * mix_max_t and sub_pk > 2.2 * sub_pre:
        kick_v = np.zeros_like(power_ms, dtype=np.float32)
        click_frames = max(3, int(round(42.0 / frame_ms)))
        c_hi = min(loc_hi, p_onset + click_frames)
        t_decay_click = np.exp(-np.linspace(0.0, 2.5, c_hi - p_onset, dtype=np.float32))[None, None, :]
        p_slice = perc_ratio_loc[:, p_onset - loc_lo : c_hi - loc_lo]
        kick_v[:, :, p_onset:c_hi] += power_ms[:, :, p_onset:c_hi] * p_slice[None, :, :] * t_decay_click

        body_frames = max(8, int(round(320.0 / frame_ms)))
        b_hi = min(loc_hi, p_onset + body_frames)
        lp_sub = (1.0 / (1.0 + np.power(freqs_hz / 165.0, 5.0))).astype(np.float32)
        sub_curve = np.sum(total_p[sub_bins, p_onset:b_hi], axis=0)
        for idx_b in range(3, len(sub_curve) - 1):
            if sub_curve[idx_b] < 0.06 * sub_pk:
                b_hi = p_onset + idx_b + 1
                break
            if idx_b > 5 and sub_curve[idx_b + 1] > 2.8 * sub_curve[idx_b]:
                b_hi = p_onset + idx_b + 1
                break
        kick_v[:, :, p_onset:b_hi] = np.maximum(
            kick_v[:, :, p_onset:b_hi],
            power_ms[:, :, p_onset:b_hi] * lp_sub[None, :, None],
        )
        results.append(("kick_sub", "Drum / Kick", kick_v, None, p_onset))

    p_atk_slice = perc_ratio_loc[:, p_onset - loc_lo : atk_win_hi - loc_lo]
    hi_perc_pk = float(np.max(np.sum((total_p[:, p_onset:atk_win_hi] * p_atk_slice)[hi_bins], axis=0)))
    mid_perc_pk = float(np.max(np.sum((total_p[:, p_onset:atk_win_hi] * p_atk_slice)[mid_bins], axis=0)))
    upper_thr = 0.08 * mix_max_t if results else 0.045 * mix_max_t
    if (hi_perc_pk + mid_perc_pk) > upper_thr:
        dur_ms = 140.0 if hi_perc_pk > mid_perc_pk else 210.0
        p_hi = min(loc_hi, p_onset + max(4, int(round(dur_ms / frame_ms))))
        perc_v = np.zeros_like(power_ms, dtype=np.float32)
        hp = (1.0 / (1.0 + np.power(220.0 / np.maximum(freqs_hz, 20.0), 4.0))).astype(np.float32)
        env_decay = np.exp(-np.linspace(0.0, 3.2, p_hi - p_onset, dtype=np.float32))[None, None, :]
        p_dur_slice = perc_ratio_loc[:, p_onset - loc_lo : p_hi - loc_lo]
        perc_v[:, :, p_onset:p_hi] = (
            power_ms[:, :, p_onset:p_hi] * p_dur_slice[None, :, :] * hp[None, :, None] * env_decay
        )
        lbl = "Hi-Hat / Cymbal" if hi_perc_pk > 1.3 * mid_perc_pk else "Snare / Clap"
        results.append(("perc", lbl, perc_v, None, p_onset))

    return results


def build_contrastive_span_slot(
    power_ms: np.ndarray,
    parametric_sum_ms: np.ndarray,
    *,
    onset_frame: int,
    end_frame: int,
    pre_bg_frames: int,
    post_bg_frames: int,
    use_post_bg: bool = False,
) -> tuple[np.ndarray, str]:
    """Contrastive Onset-to-Span Non-Parametric Subspace Slot (zero harmonicity assumption)."""
    n_bins, n_frames = power_ms.shape[1], power_ms.shape[2]
    f_lo = clamp_int(onset_frame, 0, n_frames - 1)
    f_hi = clamp_int(end_frame, f_lo + 1, n_frames)

    span_p = power_ms[:, :, f_lo:f_hi]
    span_tot = float(np.sum(span_p)) + 1e-16

    param_span = parametric_sum_ms[:, :, f_lo:f_hi]
    explained_p = float(np.sum(np.minimum(span_p, param_span)))
    explained_ratio = explained_p / span_tot

    if explained_ratio > 0.45:
        wiener_rem = np.clip((span_p - 0.94 * param_span) / (span_p + 1e-16), 0.0, 1.0)
        work_p = np.clip(power_ms - 0.94 * parametric_sum_ms, 0.0, None)
        work_span = span_p * wiener_rem
        label = "Formant / Synth Texture"
    else:
        work_p = power_ms
        work_span = span_p
        label = "Vocal / Lead / FX Layer"

    bg_slices: list[np.ndarray] = []
    if f_lo >= 2:
        b_lo = max(0, f_lo - max(3, pre_bg_frames))
        bg_slices.append(work_p[:, :, b_lo:f_lo])
    if use_post_bg and f_hi + 2 <= n_frames:
        b_hi = min(n_frames, f_hi + max(3, post_bg_frames))
        bg_slices.append(work_p[:, :, f_hi:b_hi])

    if bg_slices:
        bg_concat = np.concatenate(bg_slices, axis=2)
        bg_sub = bg_concat[:, :, :: max(1, bg_concat.shape[2] // 24)]
        bg_prof = np.percentile(bg_sub, 65, axis=2, keepdims=True).astype(np.float32)
    else:
        sp_sub = work_span[:, :, :: max(1, work_span.shape[2] // 24)]
        bg_prof = np.percentile(sp_sub, 15, axis=2, keepdims=True).astype(np.float32)

    excess = np.maximum(work_span - np.float32(1.10) * bg_prof, np.float32(0.0))
    if float(np.sum(excess)) < 0.02 * float(np.sum(work_span)):
        excess = work_span

    c_flat = excess.reshape(2 * n_bins, f_hi - f_lo) + np.float32(1e-12)
    rank = min(2, c_flat.shape[1])
    nmf_stride = max(1, c_flat.shape[1] // 64)
    c_sub = c_flat[:, ::nmf_stride]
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

    # Project full-rate span onto learned spectral-spatial basis w_mat in one pass
    w_norm = w_mat / (np.sum(w_mat * w_mat, axis=0, keepdims=True) + np.float32(1e-12))
    h_full = np.maximum(w_norm.T @ c_flat, np.float32(0.0))
    recon = (w_mat @ h_full).reshape(2, n_bins, f_hi - f_lo)
    smooth_gain = _fast_smooth_2d(recon / (recon + bg_prof + 1e-14))
    v_out = np.zeros_like(power_ms, dtype=np.float32)
    v_out[:, :, f_lo:f_hi] = np.maximum(work_span * smooth_gain, excess * 0.85)
    return v_out, label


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
) -> list[ProposedSlot]:
    """Decompose a parent candidate's masked complex STFT into finer pitch/transient/Mid-Side/NMF sublayers."""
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
        (f_hi - f_lo) * HOP_LONG,
        max_polyphony=4,
        min_rel_salience=0.12,
    )

    sub_slots: list[ProposedSlot] = []

    if len(pitches) >= 2:
        v_voices, ref_f0s, voice_onsets = fit_batched_tonal_slots_pytorch(
            power_ms, freqs_hz, pitches, f_lo, f_hi, device=device
        )
        v_sum = np.sum(v_voices, axis=0) + 1e-14
        for idx, f0 in enumerate(ref_f0s):
            v_on = voice_onsets[idx]
            w_k = v_voices[idx] / (v_sum + 0.02 * power_ms + 1e-14)
            m_k = np.clip(avail_weight * w_k, 0.0, 1.0).astype(np.float32)
            slot_e = np.sum(power_ms * (m_k * m_k), axis=(0, 1))
            s_us, e_us, ek, ancs = _estimate_span_and_anchors(
                slot_e,
                total_t,
                anchor_frame=v_on,
                base_frame=base_frame,
                sample_rate_hz=sample_rate_hz,
                duration_us=duration_us,
                win_start_us=win_start_us,
                win_end_us=win_end_us,
                clamped_start_us=clamped_start_us,
                clamped_end_us=clamped_end_us,
                local_landmarks=local_landmarks,
                has_pitch=True,
            )
            ch = compute_characteristics(power_ms * (m_k * m_k), freqs_hz, f_lo, f_hi, f0)
            note = hz_to_note_name(f0)
            sub_slots.append(
                ProposedSlot(
                    slot_key=f"sub_voice_{idx}",
                    family="sublayer",
                    label=f"Voice {idx + 1} ({note}, {f0:.0f} Hz)",
                    mask_ms=m_k,
                    raw_power_ms=v_voices[idx],
                    start_us=s_us,
                    end_us=e_us,
                    end_kind=ek,
                    anchors=ancs,
                    pitch_hz=ch["pitchHz"],
                    brightness=ch["brightness"],
                    loudness_db=ch["loudnessDb"],
                    confidence=round(max(0.35, min(0.96, 0.90 - 0.08 * idx)), 4),
                    can_split_sublayers=False,
                    onset_frame=v_on,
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

    raw_parts: list[tuple[str, np.ndarray, float | None]] = []
    p0 = pitches[0][0] if len(pitches) == 1 else None

    if 0.14 <= side_share <= 0.86:
        m_mid = np.zeros_like(avail_weight, dtype=np.float32)
        m_side = np.zeros_like(avail_weight, dtype=np.float32)
        m_mid[0] = avail_weight[0]
        m_side[1] = avail_weight[1]
        raw_parts.append(("Center Mid Sub-Layer", m_mid, p0))
        raw_parts.append(("Wide Stereo Side Sub-Layer", m_side, p0))
    elif 0.10 <= perc_frac <= 0.90:
        m_tr = np.clip(avail_weight * p_share[None, :, :], 0.0, 1.0).astype(np.float32)
        m_sus = np.clip(avail_weight * (1.0 - p_share[None, :, :]), 0.0, 1.0).astype(np.float32)
        sus_lbl = f"Sustained Body ({hz_to_note_name(p0)})" if p0 else "Sustained / Sub Body Layer"
        raw_parts.append(("Transient Attack Layer", m_tr, None))
        raw_parts.append((sus_lbl, m_sus, p0))
    else:
        spec_cum = np.cumsum(np.sum(power_ms[:, :, f_lo:f_hi], axis=(0, 2)))
        split_bin = clamp_int(int(np.searchsorted(spec_cum, 0.5 * spec_cum[-1])), 4, n_bins - 5)
        split_hz = max(120.0, float(freqs_hz[split_bin]))
        lp = (1.0 / (1.0 + np.power(freqs_hz / split_hz, 4.0))).astype(np.float32)[None, :, None]
        raw_parts.append(("Lower Body Sub-Layer", np.clip(avail_weight * lp, 0.0, 1.0), p0))
        raw_parts.append(("Upper Harmonic / Air Sub-Layer", np.clip(avail_weight * (1.0 - lp), 0.0, 1.0), None))

    for idx, (lbl, m_part, p_hz) in enumerate(raw_parts):
        slot_e = np.sum(power_ms * (m_part * m_part), axis=(0, 1))
        s_us, e_us, ek, ancs = _estimate_span_and_anchors(
            slot_e,
            total_t,
            anchor_frame=f_lo,
            base_frame=base_frame,
            sample_rate_hz=sample_rate_hz,
            duration_us=duration_us,
            win_start_us=win_start_us,
            win_end_us=win_end_us,
            clamped_start_us=clamped_start_us,
            clamped_end_us=clamped_end_us,
            local_landmarks=local_landmarks,
            has_pitch=p_hz is not None,
        )
        ch = compute_characteristics(power_ms * (m_part * m_part), freqs_hz, f_lo, f_hi, p_hz)
        sub_slots.append(
            ProposedSlot(
                slot_key=f"sub_part_{idx}",
                family="sublayer",
                label=lbl,
                mask_ms=m_part,
                raw_power_ms=power_ms * m_part,
                start_us=s_us,
                end_us=e_us,
                end_kind=ek,
                anchors=ancs,
                pitch_hz=ch["pitchHz"],
                brightness=ch["brightness"],
                loudness_db=ch["loudnessDb"],
                confidence=round(0.84 - 0.08 * idx, 4),
                can_split_sublayers=False,
                onset_frame=f_lo,
            )
        )
    return sub_slots


def _fast_max_filter_1d_np(arr: np.ndarray, width: int) -> np.ndarray:
    n = arr.size
    w = min(n, max(1, int(width) | 1))
    if n == 0 or w <= 1:
        return arr.copy()
    pad_l = (w - 1) // 2
    pad_r = w // 2
    padded = np.pad(arr, (pad_l, pad_r), mode="edge")
    return np.max(np.lib.stride_tricks.sliding_window_view(padded, w), axis=-1)


def synthesize_constructive_pattern_lr(
    power_span_ms: np.ndarray,
    mask_span_ms: np.ndarray,
    freqs_hz: np.ndarray,
    *,
    sample_rate_hz: int,
    span_samples: int,
    kind: str,
    label: str,
    pitch_hz: float | None,
    target_rms: float,
) -> np.ndarray:
    """Phase-2 constructive unoccluded source pattern synthesis at native sample rate.

    Constructs a clean stereo [2, span_samples] float32 waveform from parametric harmonic
    oscillators (with occlusion-bridged smooth envelopes & stereo width) or percussive
    pitch-drop + modal resonators + shaped transient bursts, rather than destructive filtering.
    """
    n_samples = max(1, int(span_samples))
    sr = max(8000, int(sample_rate_hz))
    masked_p = np.maximum(power_span_ms * (mask_span_ms * mask_span_ms), 0.0)
    n_bins, n_frames = masked_p.shape[1], masked_p.shape[2]
    if n_frames == 0 or float(np.sum(masked_p)) <= 1e-18:
        return np.zeros((2, n_samples), dtype=np.float32)

    t_sec = np.arange(n_samples, dtype=np.float64) / float(sr)
    frame_centers = np.linspace(0.0, max(0.0, (n_samples - 1) / float(sr)), max(1, n_frames), dtype=np.float64)
    sample_idx_f = np.arange(n_samples, dtype=np.float64) / float(sr)

    e_mid = float(np.sum(masked_p[0]))
    e_side = float(np.sum(masked_p[1]))
    side_ratio = float(np.clip(math.sqrt(e_side / max(e_mid + e_side, 1e-16)), 0.0, 0.82))

    lbl_lower = label.lower()
    is_perc = kind == "percussive" or any(
        k in lbl_lower for k in ("kick", "drum", "snare", "clap", "hi-hat", "cymbal", "percussive")
    )

    if is_perc and (pitch_hz is None or pitch_hz < 110.0):
        total_2d = masked_p[0] + masked_p[1]
        sub_mask = freqs_hz <= 180.0
        body_mask = (freqs_hz > 180.0) & (freqs_hz <= 1400.0)
        air_mask = freqs_hz > 1400.0

        def _interp_env(band_m: np.ndarray, decay_tau: float) -> np.ndarray:
            if not np.any(band_m):
                return np.zeros(n_samples, dtype=np.float64)
            f_env = np.sqrt(np.maximum(np.sum(total_2d[band_m, :], axis=0), 0.0))
            if f_env.size >= 3:
                f_env = np.maximum(
                    f_env,
                    np.convolve(np.pad(f_env, (1, 1), mode="edge"), np.array([0.25, 0.5, 0.25]), mode="valid"),
                )
            raw_e = np.interp(sample_idx_f, frame_centers, f_env)
            pk = float(np.max(raw_e))
            if pk <= 1e-9:
                return np.zeros(n_samples, dtype=np.float64)
            pk_pos = int(np.argmax(raw_e))
            t_rel = np.maximum(0.0, t_sec - t_sec[pk_pos])
            ideal = pk * np.exp(-t_rel / max(0.015, decay_tau))
            if pk_pos > 0:
                ideal[:pk_pos] = np.linspace(0.0, pk, pk_pos)
            return 0.65 * raw_e + 0.35 * ideal

        env_sub = _interp_env(sub_mask, 0.14)
        env_body = _interp_env(body_mask, 0.075)
        env_air = _interp_env(air_mask, 0.045)

        f_inst = 52.0 + 95.0 * np.exp(-t_sec / 0.028)
        phase_sub = 2.0 * np.pi * np.cumsum(f_inst) / float(sr)
        sig_sub = env_sub * np.sin(phase_sub)

        sig_body = env_body * (
            0.62 * np.sin(2.0 * np.pi * 192.0 * t_sec)
            + 0.38 * np.sin(2.0 * np.pi * 318.0 * t_sec + 0.4)
        )

        rng = np.random.default_rng(abs(hash((label, n_samples))) & 0xFFFFFFFF)
        n_l = rng.standard_normal(n_samples)
        n_r = rng.standard_normal(n_samples)
        hp_l = np.concatenate(([n_l[0]], np.diff(n_l)))
        hp_r = np.concatenate(([n_r[0]], np.diff(n_r)))
        mid_sig = sig_sub + sig_body + 0.55 * env_air * hp_l
        side_sig = side_ratio * (0.35 * sig_body + 0.65 * env_air * hp_r)
        left = mid_sig + side_sig
        right = mid_sig - side_sig
    else:
        bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4
        total_2d = masked_p[0] + masked_p[1]
        mean_spec = np.mean(total_2d, axis=1)

        f0 = float(pitch_hz) if (pitch_hz is not None and pitch_hz >= 32.0) else None
        if f0 is None:
            valid_bins = np.where((freqs_hz >= 55.0) & (freqs_hz <= 2400.0))[0]
            if valid_bins.size > 0:
                pk_b = int(valid_bins[int(np.argmax(mean_spec[valid_bins]))])
                f0 = max(55.0, float(freqs_hz[pk_b]))
            else:
                f0 = 220.0

        frame_rms = np.sqrt(np.maximum(np.sum(total_2d, axis=0), 0.0))
        if frame_rms.size >= 5:
            bridge_w = min(frame_rms.size, 7)
            dilated = _fast_max_filter_1d_np(frame_rms, bridge_w)
            ker = np.hanning(min(frame_rms.size, 5) + 2)[1:-1]
            ker = ker / np.sum(ker)
            bridged_env_f = np.convolve(
                np.pad(dilated, (len(ker) // 2, len(ker) - 1 - len(ker) // 2), mode="edge"),
                ker,
                mode="valid",
            )
        else:
            bridged_env_f = frame_rms
        env_t = np.interp(sample_idx_f, frame_centers, bridged_env_f)

        max_h = min(24, max(1, int(0.46 * sr / f0)))
        mid_wave = np.zeros(n_samples, dtype=np.float64)
        side_wave = np.zeros(n_samples, dtype=np.float64)
        detune_cents = 7.5 if side_ratio > 0.22 else 2.5
        detune_ratio = 2.0 ** (detune_cents / 1200.0)

        harm_amps = np.zeros(max_h, dtype=np.float64)
        for h in range(1, max_h + 1):
            fh = f0 * h
            bc = int(round(fh / max(bin_bw, 1e-6)))
            lo_b = max(0, bc - 2)
            hi_b = min(n_bins, bc + 3)
            if hi_b > lo_b:
                harm_amps[h - 1] = math.sqrt(max(float(np.percentile(total_2d[lo_b:hi_b, :], 75)), 0.0))
        if float(np.max(harm_amps)) <= 1e-9:
            harm_amps = 1.0 / (np.arange(1, max_h + 1, dtype=np.float64) ** 0.85)
        else:
            natural = float(np.max(harm_amps)) * (0.82 / (np.arange(1, max_h + 1, dtype=np.float64) ** 0.95))
            harm_amps = 0.78 * harm_amps + 0.22 * natural

        for h in range(1, max_h + 1):
            amp_h = float(harm_amps[h - 1])
            if amp_h <= 1e-9:
                continue
            fh = f0 * h
            ph0 = 0.37 * h
            c_osc = np.sin(2.0 * np.pi * fh * t_sec + ph0)
            if side_ratio > 0.08:
                u_up = np.sin(2.0 * np.pi * (fh * detune_ratio) * t_sec + ph0 + 0.6)
                u_dn = np.sin(2.0 * np.pi * (fh / detune_ratio) * t_sec + ph0 - 0.6)
                mid_wave += amp_h * (0.68 * c_osc + 0.16 * (u_up + u_dn))
                side_wave += amp_h * side_ratio * 0.52 * (u_up - u_dn)
            else:
                mid_wave += amp_h * c_osc

        left = env_t * (mid_wave + side_wave)
        right = env_t * (mid_wave - side_wave)

    out = np.stack([left, right], axis=0).astype(np.float32)

    fade = min(n_samples // 3, max(8, int(round(0.0025 * sr))))
    if fade > 1:
        ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fade, dtype=np.float32))).astype(np.float32)
        out[:, :fade] *= ramp[None, :]
        out[:, -fade:] *= ramp[::-1][None, :]

    cur_rms = math.sqrt(float(np.mean(out * out)) + 1e-18)
    if cur_rms > 1e-9 and target_rms > 1e-9:
        gain = float(target_rms) / cur_rms
        out *= gain
        pk = float(np.max(np.abs(out)))
        if pk > 0.92:
            out *= 0.92 / pk

    return np.ascontiguousarray(out, dtype=np.float32)
