"""Phase-2 Constructive Source Pattern Synthesis (unmasked generator reconstruction at native rate)."""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

from .audio_store import CandidateRecord, TrackEntry
from .landmarks import _fast_running_median_1d, refine_subms_causal_onset_sample
from .stft import (
    HOP_SHORT,
    INV_SQRT2,
    N_FFT_SHORT,
    compute_audibility_floor_rms,
    extract_padded_pcm,
    get_hann_window,
    lr_to_ms_np,
    ms_to_lr_np,
)
from .time_utils import clamp_int, hz_to_note_name, safe_float, sample_to_us, us_to_sample

VALID_SOURCE_ROLES = ("percussive", "bass", "harmony", "vocal_lead")


@dataclass
class SynthesizedPatternResult:
    synth_pcm_lr: np.ndarray  # float32 [2, L_span] at track.sample_rate_hz
    source_role: str
    label: str
    pattern: dict[str, Any]


def _estimate_attack_decay_ms(env_1d: np.ndarray, hop_samples: int, sample_rate_hz: int) -> tuple[float, float]:
    """Measure 10%->90% attack time (ms) and peak->-20dB decay/sustain time (ms)."""
    if env_1d.size < 2:
        return 1.5, 40.0
    pk_idx = int(np.argmax(env_1d))
    pk = float(env_1d[pk_idx])
    if pk <= 1e-12:
        return 1.5, 40.0

    lo_idx = pk_idx
    while lo_idx > 0 and float(env_1d[lo_idx - 1]) > 0.10 * pk:
        lo_idx -= 1
    hi_idx = lo_idx
    while hi_idx < pk_idx and float(env_1d[hi_idx]) < 0.90 * pk:
        hi_idx += 1
    atk_ms = max(0.4, (max(1, hi_idx - lo_idx) * hop_samples * 1000.0) / sample_rate_hz)

    tail = env_1d[pk_idx:]
    below = np.where(tail <= 0.10 * pk)[0]
    if below.size > 0:
        dec_frames = max(2, int(below[0]))
    else:
        dec_frames = max(2, len(tail) - 1)
    dec_ms = max(8.0, (dec_frames * hop_samples * 1000.0) / sample_rate_hz)
    return float(atk_ms), float(dec_ms)


def _synthesize_percussive_pattern(
    pcm_span_lr: np.ndarray,
    pcm_ctx_lr: np.ndarray,
    ctx_offset_samples: int,
    *,
    start_us: int,
    end_us: int,
    sample_rate_hz: int,
    src_rec: CandidateRecord | None,
) -> SynthesizedPatternResult:
    """Construct unmasked percussive audio: attack click + sweeping modal body + shaped noise bursts."""
    sr = sample_rate_hz
    n_span = max(16, pcm_span_lr.shape[1])
    ctx_ms = torch.from_numpy(lr_to_ms_np(pcm_ctx_lr))

    # Short-hop multi-band STFT (N_FFT=512, hop=64 -> ~93.75 Hz bins, 1.33 ms hop)
    n_fft_p = 512
    hop_p = HOP_SHORT
    win_p = get_hann_window(n_fft_p)
    spec_ctx = torch.stft(
        ctx_ms,
        n_fft=n_fft_p,
        hop_length=hop_p,
        win_length=n_fft_p,
        window=win_p,
        center=True,
        pad_mode="reflect" if ctx_ms.shape[-1] > n_fft_p // 2 else "constant",
        return_complex=True,
    )
    pow_mid = (spec_ctx[0].real.square() + spec_ctx[0].imag.square()).numpy()
    pow_side = (spec_ctx[1].real.square() + spec_ctx[1].imag.square()).numpy()
    pow_tot = pow_mid + pow_side
    freqs = np.linspace(0.0, sr * 0.5, pow_tot.shape[0], dtype=np.float32)

    # Strip stationary chord/pad partials via horizontal median along time (~85 ms window)
    med_frames = max(9, int(round(0.085 * sr / hop_p)) | 1)
    pad_m = med_frames // 2
    padded = np.pad(pow_tot, ((0, 0), (pad_m, pad_m)), mode="edge")
    # Strided median along time for speed
    stride_m = max(2, med_frames // 7)
    sub_t = padded[:, ::stride_m]
    sub_w = min(sub_t.shape[1], max(3, (med_frames // stride_m) | 1))
    win_view = np.lib.stride_tricks.sliding_window_view(
        np.pad(sub_t, ((0, 0), (sub_w // 2, sub_w - 1 - sub_w // 2)), mode="edge"), sub_w, axis=1
    )
    stat_sub = np.median(win_view, axis=-1).astype(np.float32)
    x_sub = np.arange(stat_sub.shape[1], dtype=np.float32) * stride_m
    x_full = np.arange(pow_tot.shape[1], dtype=np.float32) + pad_m
    stat_bg = np.vstack([np.interp(x_full, x_sub, row) for row in stat_sub]).astype(np.float32)

    perc_pow = np.maximum(pow_tot - 0.92 * stat_bg, 0.0)
    f_span_lo = clamp_int(ctx_offset_samples // hop_p, 0, perc_pow.shape[1] - 1)
    f_span_hi = clamp_int((ctx_offset_samples + n_span + hop_p - 1) // hop_p, f_span_lo + 1, perc_pow.shape[1])
    perc_span = perc_pow[:, f_span_lo:f_span_hi]
    if float(np.sum(perc_span)) <= 1e-14:
        perc_span = pow_tot[:, f_span_lo:f_span_hi]

    # Detect internal sub-events (single hit vs drum roll)
    flux = np.zeros(perc_span.shape[1], dtype=np.float32)
    if perc_span.shape[1] >= 2:
        mag_sp = np.sqrt(perc_span)
        flux[1:] = np.sum(np.maximum(mag_sp[:, 1:] - mag_sp[:, :-1], 0.0), axis=0)
    flux_pk = float(np.max(flux)) + 1e-12
    min_hit_gap_fr = max(4, int(round(0.024 * sr / hop_p)))
    hit_frames: list[int] = [0]
    for idx in range(min_hit_gap_fr, len(flux) - 1):
        if flux[idx] >= flux[idx - 1] and flux[idx] >= flux[idx + 1] and flux[idx] > 0.28 * flux_pk:
            if idx - hit_frames[-1] >= min_hit_gap_fr:
                hit_frames.append(idx)

    start_samp_global = us_to_sample(start_us, sr)
    sub_events_us: list[int] = []
    for hf in hit_frames:
        approx_rel = hf * hop_p
        ref_rel = refine_subms_causal_onset_sample(pcm_span_lr, approx_rel, sr) if hf > 0 else 0
        ev_us = clamp_int(sample_to_us(start_samp_global + ref_rel, sr), start_us, end_us)
        if not sub_events_us or ev_us - sub_events_us[-1] >= 18_000:
            sub_events_us.append(ev_us)
    if not sub_events_us:
        sub_events_us = [int(start_us)]

    # Measure stereo Mid/Side balance & signed pan coherence on percussive bins
    span_mid_e = float(np.sum(pow_mid[:, f_span_lo:f_span_hi])) + 1e-15
    span_side_e = float(np.sum(pow_side[:, f_span_lo:f_span_hi]))
    side_ratio = min(0.95, max(0.0, math.sqrt(span_side_e / (span_mid_e + span_side_e))))
    mid_ratio = math.sqrt(max(0.0, 1.0 - side_ratio * side_ratio))
    cross_re = float(
        torch.sum(
            spec_ctx[0, :, f_span_lo:f_span_hi].real * spec_ctx[1, :, f_span_lo:f_span_hi].real
            + spec_ctx[0, :, f_span_lo:f_span_hi].imag * spec_ctx[1, :, f_span_lo:f_span_hi].imag
        ).item()
    )
    side_sign = -1.0 if cross_re < -1e-9 else 1.0

    # Fit sweeping modal body + click + 6-band shaped noise across sub-events
    low_mask = (freqs >= 35.0) & (freqs <= 360.0)
    click_mask = (freqs > 500.0) & (freqs <= 4200.0)
    hi_mask = freqs > 3500.0

    e_low = float(np.sum(perc_span[low_mask]))
    e_click = float(np.sum(perc_span[click_mask]))
    e_hi = float(np.sum(perc_span[hi_mask]))
    e_all = e_low + e_click + e_hi + 1e-15

    # Estimate f_start -> f_end on low/body band
    low_idxs = np.where(low_mask)[0]
    early_fr = min(perc_span.shape[1], max(2, int(round(0.022 * sr / hop_p))))
    late_lo = min(perc_span.shape[1] - 1, early_fr)
    late_hi = min(perc_span.shape[1], max(late_lo + 1, int(round(0.110 * sr / hop_p))))
    if low_idxs.size > 0 and e_low > 0.08 * e_all:
        w_early = np.sum(perc_span[low_idxs, :early_fr], axis=1) + 1e-12
        w_late = np.sum(perc_span[low_idxs, late_lo:late_hi], axis=1) + 1e-12
        f_start = float(np.sum(freqs[low_idxs] * w_early) / np.sum(w_early))
        f_end = float(np.sum(freqs[low_idxs] * w_late) / np.sum(w_late))
        f_start = max(f_end, min(320.0, f_start * 1.15))
        f_end = max(42.0, min(280.0, f_end))
        body_pitch_hz: float | None = f_end if e_low > 0.22 * e_all else None
    else:
        f_start, f_end = 180.0, 110.0
        body_pitch_hz = None

    noise_bands = [
        (380.0, 850.0),
        (850.0, 1800.0),
        (1800.0, 3600.0),
        (3600.0, 7000.0),
        (7000.0, 12000.0),
        (12000.0, min(19000.0, 0.47 * sr)),
    ]

    rng = np.random.default_rng(1337 + (start_us & 0xFFFF))
    out_mid = np.zeros(n_span, dtype=np.float32)
    out_side = np.zeros(n_span, dtype=np.float32)

    ev_samples = [clamp_int(us_to_sample(u, sr) - start_samp_global, 0, n_span - 1) for u in sub_events_us]
    ev_bounds = ev_samples + [n_span]

    for ev_i, s0 in enumerate(ev_samples):
        s1 = max(s0 + 8, ev_bounds[ev_i + 1])
        seg_len = min(n_span - s0, s1 - s0)
        if seg_len < 8:
            continue
        fr0 = clamp_int(s0 // hop_p, 0, perc_span.shape[1] - 1)
        fr1 = clamp_int((s0 + seg_len + hop_p - 1) // hop_p, fr0 + 1, perc_span.shape[1])
        local_p = perc_span[:, fr0:fr1]

        t_sec = np.arange(seg_len, dtype=np.float64) / float(sr)
        atk_ramp = np.minimum(1.0, t_sec / 0.0008)

        # 1. Modal sweeping body oscillator
        low_env_fr = np.sqrt(np.sum(local_p[low_mask], axis=0) + 1e-16)
        _, body_dec_ms = _estimate_attack_decay_ms(low_env_fr, hop_p, sr)
        tau_body = max(0.018, min(0.24, body_dec_ms / 2300.0))
        inst_f = f_end + (f_start - f_end) * np.exp(-t_sec / 0.020)
        phi = 2.0 * math.pi * np.cumsum(inst_f) / float(sr)
        body_amp = math.sqrt(e_low / e_all)
        body_wave = body_amp * atk_ramp * np.exp(-t_sec / tau_body) * (np.sin(phi) + 0.14 * np.sin(2.0 * phi))

        # 2. Crisp transient beater/stick click impulse
        click_amp = 0.55 * math.sqrt((e_click + 0.5 * e_hi) / e_all)
        click_wave = (
            click_amp
            * atk_ramp
            * np.exp(-t_sec / 0.0032)
            * np.sin(2.0 * math.pi * 1750.0 * t_sec + 6.0 * np.sin(2.0 * math.pi * 390.0 * t_sec))
        )

        # 3. Shaped 6-band stereo noise burst (snare wires / clap / hi-hat sizzle)
        n_fft_syn = 1 << int(math.ceil(math.log2(max(64, seg_len))))
        f_syn = np.fft.rfftfreq(n_fft_syn, d=1.0 / sr)
        raw_nl = np.fft.rfft(rng.standard_normal(n_fft_syn))
        raw_ns = np.fft.rfft(rng.standard_normal(n_fft_syn))
        noise_mid = np.zeros(seg_len, dtype=np.float64)
        noise_side = np.zeros(seg_len, dtype=np.float64)

        for f_lo_b, f_hi_b in noise_bands:
            if f_hi_b <= f_lo_b:
                continue
            b_mask = (freqs >= f_lo_b) & (freqs < f_hi_b)
            if not np.any(b_mask):
                continue
            b_env_fr = np.sqrt(np.sum(local_p[b_mask], axis=0) + 1e-18)
            b_share = float(np.sum(local_p[b_mask])) / e_all
            if b_share < 0.015:
                continue
            _, b_dec_ms = _estimate_attack_decay_ms(b_env_fr, hop_p, sr)
            tau_b = max(0.010, min(0.28, b_dec_ms / 2300.0))
            bp = np.exp(-0.5 * ((f_syn - 0.5 * (f_lo_b + f_hi_b)) / (0.38 * (f_hi_b - f_lo_b))) ** 2)
            band_m = np.fft.irfft(raw_nl * bp, n=n_fft_syn)[:seg_len]
            band_s = np.fft.irfft(raw_ns * bp, n=n_fft_syn)[:seg_len]
            band_m /= math.sqrt(float(np.mean(band_m * band_m)) + 1e-12)
            band_s /= math.sqrt(float(np.mean(band_s * band_s)) + 1e-12)
            env_b = math.sqrt(b_share) * atk_ramp * np.exp(-t_sec / tau_b)
            noise_mid += env_b * band_m
            noise_side += env_b * band_s

        hit_mid = mid_ratio * (body_wave + click_wave + 0.85 * noise_mid)
        hit_side = side_ratio * (side_sign * (0.35 * body_wave + 0.65 * click_wave) + 0.85 * noise_side)
        out_mid[s0 : s0 + seg_len] += hit_mid.astype(np.float32)
        out_side[s0 : s0 + seg_len] += hit_side.astype(np.float32)

    synth_lr = ms_to_lr_np(np.stack([out_mid, out_side], axis=0))

    # Scale synthesized RMS to unoccluded percussive energy, obeying perceptual audibility floor
    perc_energy_ratio = min(1.0, max(0.15, float(np.sum(perc_span)) / (float(np.sum(pow_tot[:, f_span_lo:f_span_hi])) + 1e-15)))
    mix_rms = float(np.sqrt(np.mean(pcm_span_lr.astype(np.float64) ** 2)))
    floor_rms = compute_audibility_floor_rms(pcm_span_lr)
    target_rms = max(floor_rms * 1.05, mix_rms * math.sqrt(perc_energy_ratio))
    cur_rms = float(np.sqrt(np.mean(synth_lr.astype(np.float64) ** 2)))
    if cur_rms > 1e-9 and target_rms > 0.0:
        synth_lr *= np.float32(target_rms / cur_rms)

    # Click-free 1.5 ms boundary taper
    fade = min(max(8, int(round(0.0015 * sr))), n_span // 4)
    if fade > 1:
        ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fade, dtype=np.float32))).astype(np.float32)
        synth_lr[:, :fade] *= ramp[None, :]
        synth_lr[:, -fade:] *= ramp[::-1][None, :]

    tot_env = np.sqrt(np.sum(perc_span, axis=0) + 1e-16)
    atk_ms, dec_ms = _estimate_attack_decay_ms(tot_env, hop_p, sr)
    final_rms = float(np.sqrt(np.mean(synth_lr.astype(np.float64) ** 2)))
    aud_db = max(-100.0, 20.0 * math.log10(final_rms + 1e-12))

    if src_rec is not None and src_rec.label:
        base_lbl = src_rec.label
    elif e_low > 0.42 * e_all:
        base_lbl = "Kick Drum"
    elif e_hi > 0.55 * e_all:
        base_lbl = "Hi-Hat / Cymbal"
    else:
        base_lbl = "Snare / Percussive Hit"

    p_kind = "percussive_roll" if len(sub_events_us) >= 2 else "percussive_modal_noise"
    return SynthesizedPatternResult(
        synth_pcm_lr=np.ascontiguousarray(synth_lr, dtype=np.float32),
        source_role="percussive",
        label=f"Synthesized {base_lbl}",
        pattern={
            "kind": p_kind,
            "pitchHz": safe_float(body_pitch_hz, digits=2) if body_pitch_hz is not None else None,
            "attackMs": round(atk_ms, 2),
            "decayMs": round(dec_ms, 2),
            "subEventsUs": sub_events_us,
            "audibilityDb": round(aud_db, 2),
        },
    )


def _synthesize_tonal_or_formant_pattern(
    pcm_span_lr: np.ndarray,
    *,
    start_us: int,
    end_us: int,
    sample_rate_hz: int,
    source_role: str,
    seed_f0s: list[float],
    src_rec: CandidateRecord | None,
) -> SynthesizedPatternResult:
    """Construct unmasked tonal/bass/harmony/vocal-lead audio by harmonic trajectory inpainting."""
    sr = sample_rate_hz
    n_span = max(32, pcm_span_lr.shape[1])
    span_ms = torch.from_numpy(lr_to_ms_np(pcm_span_lr))

    n_fft = 2048 if n_span >= 1024 else 512
    hop = 256 if n_span >= 1024 else 64
    win = get_hann_window(n_fft)
    spec_ms = torch.stft(
        span_ms,
        n_fft=n_fft,
        hop_length=hop,
        win_length=n_fft,
        window=win,
        center=True,
        pad_mode="reflect" if span_ms.shape[-1] > n_fft // 2 else "constant",
        return_complex=True,
    )
    mag_mid = spec_ms[0].abs().numpy()
    mag_side = spec_ms[1].abs().numpy()
    pow_tot = mag_mid * mag_mid + mag_side * mag_side
    n_bins, t_frames = pow_tot.shape
    bin_hz = sr / float(n_fft)
    freqs = np.linspace(0.0, sr * 0.5, n_bins, dtype=np.float32)

    # Detect percussive/occluded frames via vertical broadband energy surge relative to running median
    broadband_e = np.sum(pow_tot, axis=0)
    med_e = _fast_running_median_1d(broadband_e, max(5, min(t_frames, 15) | 1))
    hf_bins = freqs > 2500.0
    hf_e = np.sum(pow_tot[hf_bins], axis=0) if np.any(hf_bins) else broadband_e
    med_hf = _fast_running_median_1d(hf_e, max(5, min(t_frames, 15) | 1))
    occluded = (t_frames >= 6) & ((hf_e > 2.6 * med_hf + 1e-12) | (broadband_e > 3.2 * med_e + 1e-12))
    # Never mark all frames occluded
    if int(np.sum(~occluded)) < max(2, t_frames // 4):
        occluded[:] = False

    # Measure signed Mid/Side stereo coherence
    cross_re = float(
        torch.sum(spec_ms[0].real * spec_ms[1].real + spec_ms[0].imag * spec_ms[1].imag).item()
    )
    side_sign = -1.0 if cross_re < -1e-9 else 1.0

    # Estimate inter-harmonic floor for clean harmonic amplitude extraction
    pow_t = torch.from_numpy(pow_tot)[None, None, :, :]
    eroded = -F.max_pool2d(F.pad(-pow_t, (0, 0, 5, 5), mode="replicate"), kernel_size=(11, 1), stride=1)
    bg_floor = F.avg_pool2d(F.pad(eroded, (0, 0, 3, 3), mode="replicate"), kernel_size=(7, 1), stride=1).squeeze().numpy()
    if bg_floor.ndim == 1:
        bg_floor = bg_floor[:, None]

    start_samp_global = us_to_sample(start_us, sr)

    if not seed_f0s:
        # Formant / unpitched breath / FM synthesis fallback (inpaints across occluded spikes!)
        clean_idxs = np.where(~occluded)[0]
        clean_p = pow_tot[:, clean_idxs] if clean_idxs.size > 0 else pow_tot
        spec_env = np.sqrt(np.percentile(clean_p, 70, axis=1))
        spec_env /= float(np.max(spec_env)) + 1e-12

        frame_mid = np.sqrt(np.sum(mag_mid * mag_mid, axis=0) + 1e-16)
        frame_side = np.sqrt(np.sum(mag_side * mag_side, axis=0) + 1e-16)
        if np.any(occluded) and clean_idxs.size >= 2:
            all_x = np.arange(t_frames, dtype=np.float32)
            frame_mid = np.interp(all_x, clean_idxs.astype(np.float32), frame_mid[clean_idxs]).astype(np.float32)
            frame_side = np.interp(all_x, clean_idxs.astype(np.float32), frame_side[clean_idxs]).astype(np.float32)

        rng = np.random.default_rng(4242 + (start_us & 0xFFFF))
        n_fft_syn = 1 << int(math.ceil(math.log2(max(128, n_span))))
        f_syn = np.fft.rfftfreq(n_fft_syn, d=1.0 / sr)
        env_syn = np.interp(f_syn, freqs, spec_env)
        shaped_m = np.fft.irfft(np.fft.rfft(rng.standard_normal(n_fft_syn)) * env_syn, n=n_fft_syn)[:n_span]
        shaped_s = np.fft.irfft(np.fft.rfft(rng.standard_normal(n_fft_syn)) * env_syn, n=n_fft_syn)[:n_span]
        shaped_m /= math.sqrt(float(np.mean(shaped_m * shaped_m)) + 1e-12)
        shaped_s /= math.sqrt(float(np.mean(shaped_s * shaped_s)) + 1e-12)

        env_m_samp = np.interp(
            np.linspace(0.0, max(0, t_frames - 1), n_span, dtype=np.float32),
            np.arange(t_frames, dtype=np.float32),
            frame_mid,
        )
        env_s_samp = np.interp(
            np.linspace(0.0, max(0, t_frames - 1), n_span, dtype=np.float32),
            np.arange(t_frames, dtype=np.float32),
            frame_side,
        )
        synth_lr = ms_to_lr_np(
            np.stack([(shaped_m * env_m_samp).astype(np.float32), (side_sign * shaped_s * env_s_samp).astype(np.float32)], axis=0)
        )
        primary_f0: float | None = None
        p_kind = "formant_noise_synth"
        env_for_stats = frame_mid + frame_side
    else:
        voices = seed_f0s[:4] if source_role == "harmony" else seed_f0s[:1]
        primary_f0 = float(voices[0])
        max_h = 24
        clean_idxs = np.where(~occluded)[0]
        all_t = np.arange(t_frames, dtype=np.float32)

        # Estimate stereo unison width on clean frames around harmonics 2..6
        mean_net = np.mean(np.maximum(pow_tot[:, clean_idxs] - bg_floor[:, clean_idxs], 0.0), axis=1)
        side_share = float(np.sum(mag_side * mag_side)) / (float(np.sum(pow_tot)) + 1e-15)
        detune_cents = 0.0
        ratios: list[float] = []
        for hk in range(2, 7):
            fc = hk * primary_f0
            if fc >= 0.42 * sr:
                break
            bc = int(round(fc / bin_hz))
            rad = max(2, int(round(0.03 * fc / bin_hz)))
            seg_b = mean_net[max(0, bc - rad) : min(n_bins, bc + rad + 1)]
            if seg_b.size >= 3 and float(np.max(seg_b)) > 1e-14:
                ab = np.where(seg_b > 0.12 * float(np.max(seg_b)))[0]
                if ab.size >= 2:
                    ratios.append(max(0.0, (float(ab[-1] - ab[0]) * 0.5 - 1.0) * bin_hz / fc))
        if ratios and float(np.median(ratios)) > 0.0065 and side_share > 0.18:
            detune_cents = min(22.0, max(9.0, 1200.0 * math.log2(1.0 + float(np.median(ratios)))))

        total_mid = torch.zeros(n_span, dtype=torch.float32)
        total_side = torch.zeros(n_span, dtype=torch.float32)
        env_sum_t = np.zeros(t_frames, dtype=np.float32)

        for v_idx, base_f0 in enumerate(voices):
            # Track continuous f0(t) on clean frames within +-65 cents (captures vibrato/glide, ignores drum spikes!)
            cents_grid = np.linspace(-65.0, 65.0, 27, dtype=np.float32)
            cand_f0s = base_f0 * (2.0 ** (cents_grid / 1200.0))
            h_track = np.arange(1, 9, dtype=np.float32)[None, :]
            track_bins = np.clip(np.rint((cand_f0s[:, None] * h_track) / bin_hz).astype(np.int32), 1, n_bins - 2)
            valid_tr = (cand_f0s[:, None] * h_track) < 0.46 * sr

            f0_traj = np.full(t_frames, base_f0, dtype=np.float32)
            net_mag = np.sqrt(np.maximum(pow_tot - 0.8 * bg_floor, 0.0))
            for t_i in clean_idxs:
                col = net_mag[:, t_i]
                scores = np.sum((col[track_bins] * valid_tr) / (h_track ** 0.5), axis=1)
                best_c = int(np.argmax(scores))
                if float(scores[best_c]) > 1e-6:
                    f0_traj[t_i] = float(cand_f0s[best_c])

            if np.any(occluded) and clean_idxs.size >= 2:
                f0_traj = np.interp(all_t, clean_idxs.astype(np.float32), f0_traj[clean_idxs]).astype(np.float32)
            if t_frames >= 5:
                k3 = np.array([0.25, 0.5, 0.25], dtype=np.float32)
                f0_traj = np.convolve(np.pad(f0_traj, (1, 1), mode="edge"), k3, mode="valid").astype(np.float32)

            # Extract & inpaint harmonic amplitudes A_mid[H, T] and A_side[H, T]
            h_nums = np.arange(1, max_h + 1, dtype=np.float32)
            active_h = h_nums[(h_nums * base_f0) < 0.475 * sr]
            n_h = len(active_h)
            if n_h == 0:
                continue

            amp_mid = np.zeros((n_h, t_frames), dtype=np.float32)
            amp_side = np.zeros((n_h, t_frames), dtype=np.float32)
            for h_i, h_val in enumerate(active_h):
                fh_t = h_val * f0_traj
                rad = max(1, int(round(0.022 * h_val * base_f0 / bin_hz)))
                for t_i in range(t_frames):
                    bc = clamp_int(int(round(float(fh_t[t_i]) / bin_hz)), 1, n_bins - 2)
                    lo_b = max(0, bc - rad)
                    hi_b = min(n_bins, bc + rad + 1)
                    # Peak magnitude inside harmonic lobe minus local background
                    m_pk = float(np.max(mag_mid[lo_b:hi_b, t_i]))
                    s_pk = float(np.max(mag_side[lo_b:hi_b, t_i]))
                    fl = math.sqrt(float(bg_floor[bc, t_i])) * 0.55
                    amp_mid[h_i, t_i] = max(0.0, m_pk - fl)
                    amp_side[h_i, t_i] = max(0.0, s_pk - fl)

                # Inpaint across occluded frames in log-amplitude space so drum hits leave zero hole or spike!
                if np.any(occluded) and clean_idxs.size >= 2:
                    log_m = np.log(amp_mid[h_i, clean_idxs] + 1e-7)
                    log_s = np.log(amp_side[h_i, clean_idxs] + 1e-7)
                    amp_mid[h_i] = np.maximum(0.0, np.exp(np.interp(all_t, clean_idxs.astype(np.float32), log_m)) - 1e-7)
                    amp_side[h_i] = np.maximum(0.0, np.exp(np.interp(all_t, clean_idxs.astype(np.float32), log_s)) - 1e-7)

                if t_frames >= 5:
                    k_sm = np.array([0.2, 0.6, 0.2], dtype=np.float32)
                    amp_mid[h_i] = np.convolve(np.pad(amp_mid[h_i], (1, 1), mode="edge"), k_sm, mode="valid")
                    amp_side[h_i] = np.convolve(np.pad(amp_side[h_i], (1, 1), mode="edge"), k_sm, mode="valid")

            env_sum_t += np.sqrt(np.sum(amp_mid * amp_mid + amp_side * amp_side, axis=0) + 1e-16)

            # Vectorized chunked native-rate phase-continuous synthesis (L2-cache friendly!)
            f0_samp = F.interpolate(
                torch.from_numpy(f0_traj)[None, None, :], size=n_span, mode="linear", align_corners=True
            ).view(-1)
            base_phase = torch.cumsum(f0_samp * (2.0 * math.pi / float(sr)), dim=0)
            h_tensor = torch.from_numpy(active_h)[:, None]  # [H, 1]
            init_phi = (torch.arange(1, n_h + 1, dtype=torch.float32) * (0.37 + 0.71 * v_idx))[:, None]

            amp_m_t = torch.from_numpy(amp_mid)[None, :, :]
            amp_s_t = torch.from_numpy(amp_side)[None, :, :]

            chunk = 32768
            for c0 in range(0, n_span, chunk):
                c1 = min(n_span, c0 + chunk)
                # Interpolate frame amplitudes smoothly onto chunk sample indices
                pos = torch.linspace(
                    (c0 / max(1, n_span - 1)) * 2.0 - 1.0,
                    ((c1 - 1) / max(1, n_span - 1)) * 2.0 - 1.0,
                    c1 - c0,
                    dtype=torch.float32,
                )
                grid = torch.stack([pos, torch.zeros_like(pos)], dim=-1)[None, None, :, :]  # [1, 1, Lc, 2]
                am_c = F.grid_sample(
                    amp_m_t.unsqueeze(2), grid.expand(1, -1, -1, -1), mode="bilinear", padding_mode="border", align_corners=True
                ).view(n_h, c1 - c0)
                as_c = F.grid_sample(
                    amp_s_t.unsqueeze(2), grid.expand(1, -1, -1, -1), mode="bilinear", padding_mode="border", align_corners=True
                ).view(n_h, c1 - c0)

                ph_c = h_tensor * base_phase[None, c0:c1] + init_phi
                if detune_cents > 0.0:
                    r_up = 2.0 ** (detune_cents / 1200.0)
                    r_dn = 2.0 ** (-detune_cents / 1200.0)
                    osc_m = 0.68 * torch.sin(ph_c) + 0.28 * (torch.sin(ph_c * r_up + 0.9) + torch.sin(ph_c * r_dn + 2.1))
                    osc_s = 0.58 * (torch.sin(ph_c * r_up + 0.4) - torch.sin(ph_c * r_dn + 1.7))
                    total_mid[c0:c1] += (am_c * osc_m).sum(dim=0)
                    total_side[c0:c1] += (as_c * osc_s).sum(dim=0)
                else:
                    osc = torch.sin(ph_c)
                    total_mid[c0:c1] += (am_c * osc).sum(dim=0)
                    total_side[c0:c1] += float(side_sign) * (as_c * osc).sum(dim=0)

        synth_lr = ms_to_lr_np(np.stack([total_mid.numpy(), total_side.numpy()], axis=0))
        p_kind = "chord_harmonic_synth" if len(voices) >= 2 else "harmonic_inpaint_synth"
        env_for_stats = env_sum_t

    # Detect internal articulated note sub-events on cleaned tonal envelope
    sub_events_us = [int(start_us)]
    if env_for_stats.size >= 8:
        d_env = np.zeros_like(env_for_stats)
        d_env[1:] = np.maximum(env_for_stats[1:] - env_for_stats[:-1], 0.0)
        d_pk = float(np.max(d_env)) + 1e-12
        gap_fr = max(4, int(round(0.065 * sr / hop)))
        last_fr = 0
        for idx in range(gap_fr, len(d_env) - 1):
            if d_env[idx] >= d_env[idx - 1] and d_env[idx] >= d_env[idx + 1] and d_env[idx] > 0.35 * d_pk:
                if float(env_for_stats[max(0, idx - 2)]) < 0.45 * float(np.max(env_for_stats)):
                    if idx - last_fr >= gap_fr:
                        ev_u = clamp_int(sample_to_us(start_samp_global + idx * hop, sr), start_us, end_us)
                        if ev_u - sub_events_us[-1] >= 50_000:
                            sub_events_us.append(ev_u)
                            last_fr = idx

    # Match target unoccluded source RMS while enforcing perceptual audibility floor
    clean_mask = ~occluded
    clean_mix_rms = (
        float(np.sqrt(np.mean(np.sum(pow_tot[:, clean_mask], axis=0)) / (0.375 * n_fft * n_fft)))
        if np.any(clean_mask)
        else float(np.sqrt(np.mean(pcm_span_lr.astype(np.float64) ** 2)))
    )
    if src_rec is not None and src_rec.characteristics.get("loudnessDb") is not None:
        est_src_rms = 10.0 ** (float(src_rec.characteristics["loudnessDb"]) / 20.0)
        target_rms = min(clean_mix_rms * 1.05, max(est_src_rms, 0.25 * clean_mix_rms))
    else:
        target_rms = clean_mix_rms * 0.85

    floor_rms = compute_audibility_floor_rms(pcm_span_lr)
    target_rms = max(floor_rms * 1.05, target_rms)
    cur_rms = float(np.sqrt(np.mean(synth_lr.astype(np.float64) ** 2)))
    if cur_rms > 1e-9 and target_rms > 0.0:
        synth_lr *= np.float32(target_rms / cur_rms)

    # Click-free 2 ms cosine boundary taper
    fade = min(max(8, int(round(0.002 * sr))), n_span // 4)
    if fade > 1:
        ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fade, dtype=np.float32))).astype(np.float32)
        synth_lr[:, :fade] *= ramp[None, :]
        synth_lr[:, -fade:] *= ramp[::-1][None, :]

    atk_ms, dec_ms = _estimate_attack_decay_ms(env_for_stats, hop, sr)
    final_rms = float(np.sqrt(np.mean(synth_lr.astype(np.float64) ** 2)))
    aud_db = max(-100.0, 20.0 * math.log10(final_rms + 1e-12))

    if src_rec is not None and src_rec.label:
        lbl = f"Synthesized {src_rec.label}"
    elif primary_f0 is not None:
        note = hz_to_note_name(primary_f0)
        role_title = {"bass": "Bass", "harmony": "Harmony", "vocal_lead": "Lead / Vocal"}.get(source_role, "Tone")
        lbl = f"Synthesized {role_title} ({note}, {primary_f0:.0f} Hz)"
    else:
        lbl = "Synthesized Formant / Lead Pattern"

    return SynthesizedPatternResult(
        synth_pcm_lr=np.ascontiguousarray(synth_lr, dtype=np.float32),
        source_role=source_role,
        label=lbl,
        pattern={
            "kind": p_kind,
            "pitchHz": safe_float(primary_f0, digits=2) if primary_f0 is not None else None,
            "attackMs": round(atk_ms, 2),
            "decayMs": round(dec_ms, 2),
            "subEventsUs": sub_events_us,
            "audibilityDb": round(aud_db, 2),
        },
    )


def reconstruct_pattern_for_span(
    track: TrackEntry,
    *,
    start_us: int,
    end_us: int,
    source_role: str | None = None,
    src_rec: CandidateRecord | None = None,
    detected_f0s: list[float] | None = None,
) -> SynthesizedPatternResult:
    """Entry point for Phase-2 constructive source pattern reconstruction."""
    if source_role is not None and source_role not in VALID_SOURCE_ROLES:
        raise ValueError(f"Unsupported source_role: {source_role!r}; expected one of {VALID_SOURCE_ROLES}")

    sr = track.sample_rate_hz
    s_samp = clamp_int(us_to_sample(start_us, sr), 0, max(0, track.sample_count - 1))
    e_samp = clamp_int(max(s_samp + 16, us_to_sample(end_us, sr)), s_samp + 1, max(1, track.sample_count))
    pcm_span_lr = extract_padded_pcm(track.pcm, s_samp, e_samp)

    seed_f0s: list[float] = []
    if detected_f0s:
        seed_f0s = [float(f) for f in detected_f0s if f is not None and f > 20.0]
    elif src_rec is not None:
        if src_rec.voice_f0s:
            seed_f0s = [float(f) for f in src_rec.voice_f0s if f > 20.0]
        elif src_rec.pitch_hz is not None and src_rec.pitch_hz > 20.0:
            seed_f0s = [float(src_rec.pitch_hz)]

    role = source_role or (src_rec.source_role if src_rec is not None else None)
    if role is None:
        span_ms_dur = (end_us - start_us) / 1000.0
        if not seed_f0s and span_ms_dur <= 320.0:
            role = "percussive"
        elif len(seed_f0s) >= 2:
            role = "harmony"
        elif len(seed_f0s) == 1 and seed_f0s[0] < 165.0:
            role = "bass"
        else:
            role = "vocal_lead"

    if role == "percussive":
        ctx_pad = int(round(0.090 * sr))
        ctx_lo = s_samp - ctx_pad
        ctx_hi = e_samp + ctx_pad
        pcm_ctx_lr = extract_padded_pcm(track.pcm, ctx_lo, ctx_hi)
        return _synthesize_percussive_pattern(
            pcm_span_lr,
            pcm_ctx_lr,
            s_samp - ctx_lo,
            start_us=start_us,
            end_us=end_us,
            sample_rate_hz=sr,
            src_rec=src_rec,
        )

    return _synthesize_tonal_or_formant_pattern(
        pcm_span_lr,
        start_us=start_us,
        end_us=end_us,
        sample_rate_hz=sr,
        source_role=role,
        seed_f0s=seed_f0s,
        src_rec=src_rec,
    )
