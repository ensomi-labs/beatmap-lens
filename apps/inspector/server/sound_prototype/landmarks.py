"""Sub-2ms tempo-free acoustic landmark localization, minimal anchor selection, and semantic bar snaps."""

from __future__ import annotations

import bisect
import math
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

from .stft import (
    HOP_HARM,
    HOP_SHORT,
    N_FFT_HARM,
    N_FFT_SHORT,
    WIN_SHORT,
    get_hann_window,
)
from .time_utils import clamp_int, sample_to_us

DEDUP_SAME_ROLE_US = 4_000  # <= 4 ms identical-role micro-peak deduplication


def _fast_max_filter_1d(arr: np.ndarray, size: int) -> np.ndarray:
    n = len(arr)
    if n == 0:
        return arr.copy()
    w = min(n, max(1, int(size) | 1))
    pad_l = (w - 1) // 2
    pad_r = w // 2
    t = torch.from_numpy(np.ascontiguousarray(arr, dtype=np.float32))[None, None, :]
    out = F.max_pool1d(F.pad(t, (pad_l, pad_r), mode="replicate"), kernel_size=w, stride=1)
    return out.view(-1).numpy()


def _fast_running_median_1d(arr: np.ndarray, win: int) -> np.ndarray:
    """Sub-millisecond 1D running median via strided block quantiles + linear interpolation."""
    n = len(arr)
    if n == 0 or win <= 1:
        return arr.copy()
    w = min(n, max(1, int(win) | 1))
    if n <= 64 or w <= 7:
        pad_l = (w - 1) // 2
        pad_r = w // 2
        padded = np.pad(arr, (pad_l, pad_r), mode="edge")
        windows = np.lib.stride_tricks.sliding_window_view(padded, w)
        return np.median(windows, axis=-1).astype(np.float32)

    stride = max(2, w // 7)
    sub = arr[::stride]
    sub_w = min(len(sub), max(1, int(round(w / stride)) | 1))
    pad_l = (sub_w - 1) // 2
    pad_r = sub_w // 2
    padded = np.pad(sub, (pad_l, pad_r), mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, sub_w)
    sub_med = np.median(windows, axis=-1).astype(np.float32)
    x_sub = np.arange(len(sub_med), dtype=np.float32) * stride
    x_full = np.arange(n, dtype=np.float32)
    return np.interp(x_full, x_sub, sub_med).astype(np.float32)


def _parabolic_peak_offset(y_prev: float, y_curr: float, y_next: float) -> float:
    denom = y_prev - 2.0 * y_curr + y_next
    if abs(denom) < 1e-12:
        return 0.0
    delta = 0.5 * (y_prev - y_next) / denom
    return float(max(-0.5, min(0.5, delta)))


def _deduplicate_same_role(
    candidates: list[dict[str, Any]],
    dedup_us: int = DEDUP_SAME_ROLE_US,
) -> list[dict[str, Any]]:
    """Greedy highest-confidence NMS within each role separately; distinct roles coexist < 8 ms."""
    by_role: dict[str, list[dict[str, Any]]] = {}
    for c in candidates:
        by_role.setdefault(c["role"], []).append(c)

    kept: list[dict[str, Any]] = []
    for _role, items in by_role.items():
        items_sorted = sorted(items, key=lambda x: (-float(x["confidence"]), int(x["atUs"])))
        accepted_times: list[int] = []
        for item in items_sorted:
            t = int(item["atUs"])
            pos = bisect.bisect_left(accepted_times, t)
            if (pos > 0 and t - accepted_times[pos - 1] <= dedup_us) or (
                pos < len(accepted_times) and accepted_times[pos] - t <= dedup_us
            ):
                continue
            accepted_times.insert(pos, t)
            kept.append(item)

    kept.sort(key=lambda x: (int(x["atUs"]), str(x["role"])))
    return kept


def _fast_median_1d(arr: np.ndarray) -> float:
    m = arr.size
    if m == 0:
        return 0.0
    if m == 1:
        return float(arr[0])
    mid = m // 2
    if m & 1:
        return float(np.partition(arr, mid)[mid])
    p = np.partition(arr, (mid - 1, mid))
    return 0.5 * (float(p[mid - 1]) + float(p[mid]))


def _precompute_subms_block_energies(pcm_lr: np.ndarray, sample_rate_hz: int) -> tuple[np.ndarray, np.ndarray, int]:
    blk = max(4, int(round(0.00018 * sample_rate_hz)))  # ~8 samples (~0.17 ms at 48 kHz)
    n = pcm_lr.shape[1]
    n_blocks = (n - 1) // blk
    if n_blocks < 4:
        return np.empty(0, dtype=np.float32), np.empty(0, dtype=np.float32), blk
    trim = n_blocks * blk
    raw_sq = (pcm_lr[0, :trim] ** 2 + pcm_lr[1, :trim] ** 2).reshape(n_blocks, blk).mean(axis=1)
    diff = pcm_lr[:, 1 : trim + 1] - pcm_lr[:, :trim]
    hf_sq = (diff[0] ** 2 + diff[1] ** 2).reshape(n_blocks, blk).mean(axis=1)
    return raw_sq, hf_sq, blk


def refine_subms_causal_onset_sample(
    pcm_lr: np.ndarray,
    est_rel_sample: int,
    sample_rate_hz: int,
    *,
    precomputed: tuple[np.ndarray, np.ndarray, int] | None = None,
) -> int:
    """Refine a sharp transient's causal onset sample to sub-millisecond accuracy on stereo PCM.

    Eliminates the +1.5..2.8 ms Hann-window / quarter-wave peak lag of short-STFT flux by finding
    the exact causal knee on 8-sample (~0.17 ms) broadband + 1st-difference transient energy.
    """
    n = pcm_lr.shape[1]
    if n < 64:
        return clamp_int(est_rel_sample, 0, max(0, n - 1))

    win_pre = int(round(0.022 * sample_rate_hz))
    win_back = int(round(0.0065 * sample_rate_hz))
    win_fwd = int(round(0.0045 * sample_rate_hz))

    if precomputed is not None:
        raw_all, hf_all, blk = precomputed
        total_blocks = raw_all.size
        if total_blocks < 6:
            return clamp_int(est_rel_sample, 0, n - 1)
        b_lo = max(0, (est_rel_sample - win_pre) // blk)
        b_hi = min(total_blocks, (est_rel_sample + win_fwd) // blk)
        if b_hi - b_lo < 6:
            return clamp_int(est_rel_sample, 0, n - 1)
        s_lo = b_lo * blk
        raw_sq = raw_all[b_lo:b_hi]
        hf_sq = hf_all[b_lo:b_hi]
        n_blocks = b_hi - b_lo
    else:
        blk = max(4, int(round(0.00018 * sample_rate_hz)))  # ~8 samples (~0.17 ms at 48 kHz)
        s_lo = max(0, est_rel_sample - win_pre)
        s_hi = min(n, est_rel_sample + win_fwd)
        if s_hi - s_lo < blk * 6:
            return clamp_int(est_rel_sample, 0, n - 1)

        seg = pcm_lr[:, s_lo:s_hi]
        n_blocks = (seg.shape[1] - 1) // blk
        if n_blocks < 4:
            return clamp_int(est_rel_sample, 0, n - 1)

        trim = n_blocks * blk
        raw_sq = (seg[0, :trim] ** 2 + seg[1, :trim] ** 2).reshape(n_blocks, blk).mean(axis=1)
        diff = seg[:, 1 : trim + 1] - seg[:, :trim]
        hf_sq = (diff[0] ** 2 + diff[1] ** 2).reshape(n_blocks, blk).mean(axis=1)

    # Normalize and fuse broadband & 1st-difference transient power (both anti-phase safe!)
    raw_ref = float(raw_sq.max()) + 1e-18
    hf_ref = float(hf_sq.max()) + 1e-18
    cue = 0.45 * (raw_sq / raw_ref) + 0.55 * (hf_sq / hf_ref)

    pre_end_blk = max(1, (est_rel_sample - win_back - s_lo) // blk)
    search_lo_blk = max(0, (est_rel_sample - win_back - s_lo) // blk)
    search_hi_blk = min(n_blocks, max(search_lo_blk + 2, (est_rel_sample + win_fwd - s_lo) // blk))

    pre_slice = cue[:pre_end_blk]
    base_med = _fast_median_1d(pre_slice) if pre_slice.size > 0 else 0.0
    base_mad = _fast_median_1d(np.abs(pre_slice - base_med)) if pre_slice.size > 0 else 0.0

    burst_slice = cue[search_lo_blk:search_hi_blk]
    if burst_slice.size == 0:
        return clamp_int(est_rel_sample, 0, n - 1)

    pk_rel = int(np.argmax(burst_slice))
    pk_blk = search_lo_blk + pk_rel
    pk_val = float(cue[pk_blk])
    jump = pk_val - base_med

    if jump <= max(4.5 * 1.4826 * base_mad, 0.04 * pk_val, 1e-9):
        return clamp_int(est_rel_sample, 0, n - 1)

    knee_thresh = base_med + max(0.06 * jump, 3.0 * 1.4826 * base_mad)
    lookahead = max(4, int(round(0.0022 * sample_rate_hz)) // blk)
    k_blk = pk_blk
    for cand_k in range(search_lo_blk, pk_blk + 1):
        if float(cue[cand_k]) > knee_thresh:
            hi_chk = min(n_blocks, cand_k + lookahead)
            if float(cue[cand_k:hi_chk].max()) >= base_med + 0.22 * jump:
                k_blk = cand_k
                break

    refined = s_lo + k_blk * blk
    return clamp_int(refined, 0, n - 1)


def detect_landmarks_on_pcm(
    pcm_lr: np.ndarray,
    *,
    slice_start_sample: int,
    sample_rate_hz: int,
    range_start_us: int,
    range_end_us: int,
    sensitivity: float = 1.0,
    fast_mode: bool = False,
) -> list[dict[str, Any]]:
    """Detect transient_attack, p_center, harmonic_change, and release landmarks on stereo PCM.

    Uses total stereo power |L|^2 + |R|^2 (= |M|^2 + |S|^2) so anti-phase stereo (x, -x) is
    preserved with identical SNR and zero mono-sum cancellation.
    """
    if pcm_lr.shape[1] < 32 or range_end_us < range_start_us:
        return []

    x_lr = np.ascontiguousarray(pcm_lr, dtype=np.float32)
    inv_s2 = np.float32(0.70710678)
    x_ms = torch.from_numpy(np.stack([(x_lr[0] + x_lr[1]) * inv_s2, (x_lr[0] - x_lr[1]) * inv_s2], axis=0))
    win_short = get_hann_window(WIN_SHORT)
    spec_s = torch.stft(
        x_ms,
        n_fft=N_FFT_SHORT,
        hop_length=HOP_SHORT,
        win_length=WIN_SHORT,
        window=win_short,
        center=True,
        pad_mode="reflect" if x_ms.shape[-1] > N_FFT_SHORT // 2 else "constant",
        return_complex=True,
    )
    p_mid_ft = spec_s[0].real.square() + spec_s[0].imag.square()
    p_side_ft = spec_s[1].real.square() + spec_s[1].imag.square()
    power_s_t = p_mid_ft + p_side_ft
    t_s = int(power_s_t.shape[1])
    if t_s < 6:
        return []

    p_mid_t = p_mid_ft.sum(dim=0)
    p_side_t = p_side_ft.sum(dim=0)
    total_e_t = p_mid_t + p_side_t
    rms_env_t = torch.sqrt(torch.clamp(total_e_t, min=0.0))
    peak_rms = float(rms_env_t.max().item())
    if peak_rms < 1e-7:
        return []

    mag_s_t = torch.sqrt(torch.clamp(power_s_t, min=0.0))
    freqs_s_t = torch.linspace(0.0, sample_rate_hz * 0.5, power_s_t.shape[0], dtype=torch.float32)
    hf_weight_t = (1.0 + 0.65 * torch.clamp(freqs_s_t / 3000.0, 0.0, 2.5)).unsqueeze(1)

    lin_flux_t = torch.zeros(t_s, dtype=torch.float32)
    lin_flux_t[1:] = (torch.clamp(mag_s_t[:, 1:] - mag_s_t[:, :-1], min=0.0) * hf_weight_t).sum(dim=0)

    gamma = 100.0 / max(float(power_s_t.mean().item()), 1e-9)
    log_p_t = torch.log1p(power_s_t * gamma)
    log_flux_t = torch.zeros(t_s, dtype=torch.float32)
    log_flux_t[1:] = torch.clamp(log_p_t[:, 1:] - log_p_t[:, :-1], min=0.0).mean(dim=0)

    phase_dev_t = torch.zeros(t_s, dtype=torch.float32)
    if t_s >= 4 and not fast_mode:
        p_bins = min(int(power_s_t.shape[0]), 80)
        sr_sub = spec_s.real[:, :p_bins, :]
        si_sub = spec_s.imag[:, :p_bins, :]
        u1_r = sr_sub[:, :, 1:] * sr_sub[:, :, :-1] + si_sub[:, :, 1:] * si_sub[:, :, :-1]
        u1_i = si_sub[:, :, 1:] * sr_sub[:, :, :-1] - sr_sub[:, :, 1:] * si_sub[:, :, :-1]
        v2_r = u1_r[:, :, 1:] * u1_r[:, :, :-1] + u1_i[:, :, 1:] * u1_i[:, :, :-1]
        v2_i = u1_i[:, :, 1:] * u1_r[:, :, :-1] - u1_r[:, :, 1:] * u1_i[:, :, :-1]
        inv_abs = torch.rsqrt(v2_r * v2_r + v2_i * v2_i + 1e-24)
        one_minus_cos = torch.clamp(1.0 - v2_r * inv_abs, 0.0, 2.0).mean(dim=0)
        w_mag = mag_s_t[:p_bins, 2:]
        phase_dev_t[2:] = (one_minus_cos * w_mag).sum(dim=0) / (w_mag.sum(dim=0) + 1e-8)

    side_ratio_t = p_side_t / (total_e_t + 1e-9 * peak_rms * peak_rms + 1e-12)
    spatial_jump_t = torch.zeros(t_s, dtype=torch.float32)
    spatial_jump_t[1:] = torch.abs(side_ratio_t[1:] - side_ratio_t[:-1]) * (rms_env_t[1:] / (peak_rms + 1e-9))

    rms_env = rms_env_t.numpy()
    lin_flux = lin_flux_t.numpy()
    log_flux = log_flux_t.numpy()
    phase_dev = phase_dev_t.numpy()
    spatial_jump = spatial_jump_t.numpy()

    def _norm_cue(v: np.ndarray) -> np.ndarray:
        mx = float(np.percentile(v, 99.5)) if v.size > 0 else 0.0
        if mx <= 1e-12:
            mx = float(np.max(v))
        return v / max(mx, 1e-12)

    novelty = (
        0.52 * _norm_cue(lin_flux)
        + 0.33 * _norm_cue(log_flux)
        + 0.10 * _norm_cue(phase_dev * (rms_env / (peak_rms + 1e-9)))
        + 0.05 * _norm_cue(spatial_jump)
    )

    hop_ms = 1000.0 * HOP_SHORT / sample_rate_hz
    med_win = max(7, int(round(90.0 / hop_ms)) | 1)
    local_med = _fast_running_median_1d(novelty, med_win)
    mad = _fast_running_median_1d(np.abs(novelty - local_med), med_win)
    thresh = local_med + max(1.8 / max(sensitivity, 0.25), 0.8) * (1.4826 * mad) + (0.045 / max(sensitivity, 0.5))

    nms_win = max(3, int(round(4.5 / hop_ms)) | 1)
    local_max = _fast_max_filter_1d(novelty, nms_win)
    peak_idxs = np.where((novelty >= local_max) & (novelty > thresh) & (rms_env > peak_rms * 0.012))[0]

    results: list[dict[str, Any]] = []

    env_slope = np.zeros(t_s, dtype=np.float32)
    env_slope[1:] = np.maximum(rms_env[1:] - rms_env[:-1], 0.0)
    attack_pulse = 0.65 * lin_flux / max(float(np.max(lin_flux)), 1e-12) + 0.35 * env_slope / max(
        float(np.max(env_slope)), 1e-12
    )

    pulse_base_arr = _fast_running_median_1d(attack_pulse, max(7, int(round(45.0 / hop_ms)) | 1)) * 0.75
    max_nov = max(float(np.max(novelty)), 1e-9)
    subms_precomputed = _precompute_subms_block_energies(x_lr, sample_rate_hz) if peak_idxs.size > 0 else None

    for idx in peak_idxs:
        i = int(idx)
        lo_p = max(1, i - 3)
        hi_p = min(t_s - 2, i + 3)
        p_idx = lo_p + int(np.argmax(attack_pulse[lo_p : hi_p + 1]))
        peak_h = float(attack_pulse[p_idx])

        pre_ref_idx = max(0, p_idx - int(round(12.0 / hop_ms)))
        baseline_pulse = float(pulse_base_arr[pre_ref_idx])
        half_level = baseline_pulse + 0.5 * max(peak_h - baseline_pulse, 0.0)

        left_w = p_idx
        max_back = max(1, p_idx - int(round(60.0 / hop_ms)))
        while left_w > max_back and attack_pulse[left_w - 1] >= half_level:
            left_w -= 1
        right_w = p_idx
        max_fwd = min(t_s - 1, p_idx + int(round(40.0 / hop_ms)))
        while right_w < max_fwd and attack_pulse[right_w + 1] >= half_level:
            right_w += 1

        fwhm_ms = (right_w - left_w) * hop_ms

        if fwhm_ms <= 8.5:
            sub = (
                _parabolic_peak_offset(
                    float(attack_pulse[p_idx - 1]),
                    float(attack_pulse[p_idx]),
                    float(attack_pulse[p_idx + 1]),
                )
                if 0 < p_idx < t_s - 1
                else 0.0
            )
            exact_frame = float(p_idx) + sub
            est_rel_samp = int(round(exact_frame * HOP_SHORT))
            refined_rel_samp = refine_subms_causal_onset_sample(
                x_lr, est_rel_samp, sample_rate_hz, precomputed=subms_precomputed
            )
            atk_sample = slice_start_sample + refined_rel_samp
            exact_frame = refined_rel_samp / float(HOP_SHORT)
        else:
            foot_level = baseline_pulse + 0.18 * max(peak_h - baseline_pulse, 0.0)
            knee = left_w
            while knee > max_back and attack_pulse[knee - 1] > foot_level:
                knee -= 1
            denom = float(attack_pulse[knee] - attack_pulse[max(0, knee - 1)])
            frac = float((foot_level - attack_pulse[max(0, knee - 1)]) / denom) if denom > 1e-9 else 0.0
            exact_frame = max(0.0, float(max(0, knee - 1)) + min(1.0, max(0.0, frac)) + 0.65)
            atk_sample = slice_start_sample + int(round(exact_frame * HOP_SHORT))

        atk_us = sample_to_us(max(0, atk_sample), sample_rate_hz)
        conf = float(min(1.0, max(0.08, 0.25 + 0.75 * (float(novelty[i]) / max_nov))))

        if range_start_us <= atk_us <= range_end_us:
            results.append(
                {
                    "role": "transient_attack",
                    "atUs": int(atk_us),
                    "confidence": round(conf, 4),
                }
            )

        # Compute P-center (perceptual attack center: rising-slope centroid up to envelope peak)
        pk_search_hi = min(t_s, int(round(exact_frame)) + max(4, int(round(75.0 / hop_ms))))
        atk_i = clamp_int(int(round(exact_frame)), 0, t_s - 1)
        if pk_search_hi > atk_i + 2:
            seg_rms = rms_env[atk_i:pk_search_hi]
            env_pk_rel = int(np.argmax(seg_rms))
            if env_pk_rel >= 2:
                weights = np.maximum(attack_pulse[atk_i : atk_i + env_pk_rel + 1] - baseline_pulse, 0.0)
                w_tot = float(np.sum(weights))
                if w_tot > 1e-9:
                    pc_frame = float(atk_i) + float(np.sum(np.arange(len(weights)) * weights) / w_tot)
                    pc_frame = max(exact_frame + 1.25, pc_frame)
                    pc_sample = slice_start_sample + int(round(pc_frame * HOP_SHORT))
                    pc_us = sample_to_us(max(0, pc_sample), sample_rate_hz)
                    if range_start_us <= pc_us <= range_end_us and pc_us > atk_us:
                        results.append(
                            {
                                "role": "p_center",
                                "atUs": int(pc_us),
                                "confidence": round(max(0.08, min(1.0, conf * 0.92)), 4),
                            }
                        )

    # Harmonic change detection on medium window (N_FFT_HARM = 1024, HOP_HARM = 512)
    if pcm_lr.shape[1] >= N_FFT_HARM // 2:
        win_h = get_hann_window(N_FFT_HARM)
        spec_h = torch.stft(
            x_ms,
            n_fft=N_FFT_HARM,
            hop_length=HOP_HARM,
            win_length=N_FFT_HARM,
            window=win_h,
            center=True,
            pad_mode="reflect" if x_ms.shape[-1] > N_FFT_HARM // 2 else "constant",
            return_complex=True,
        )
        pow_h = (
            spec_h[0].real.square()
            + spec_h[0].imag.square()
            + spec_h[1].real.square()
            + spec_h[1].imag.square()
        ).numpy()
        t_h = pow_h.shape[1]
        if t_h >= 6:
            freqs_h = np.linspace(0.0, sample_rate_hz * 0.5, pow_h.shape[0], dtype=np.float32)
            harm_bins = np.where((freqs_h >= 75.0) & (freqs_h <= 4200.0))[0]
            if harm_bins.size >= 8:
                sub_p_t = torch.sqrt(torch.clamp(torch.from_numpy(pow_h[harm_bins]), min=0.0))
                geo_t = torch.exp(torch.mean(torch.log(sub_p_t + 1e-9), dim=0))
                arith_t = torch.mean(sub_p_t, dim=0) + 1e-9
                tonality = torch.clamp(1.0 - (geo_t / arith_t), 0.0, 1.0).numpy()
                sub_p = sub_p_t.numpy()

                norms = np.linalg.norm(sub_p, axis=0, keepdims=True) + np.float32(1e-9)
                unit_p = sub_p / norms
                step = 1
                harm_nov = np.zeros(t_h, dtype=np.float32)
                if t_h > 2 * step:
                    cos_sim = np.sum(unit_p[:, step:] * unit_p[:, :-step], axis=0)
                    e_gate = np.minimum(norms[0, step:], norms[0, :-step]) / (float(np.max(norms)) + 1e-9)
                    harm_nov[step:] = (
                        np.clip(1.0 - cos_sim, 0.0, 1.0)
                        * np.minimum(tonality[step:], tonality[:-step])
                        * np.sqrt(np.clip(e_gate, 0.0, 1.0))
                    )
                hop_h_ms = 1000.0 * HOP_HARM / sample_rate_hz
                h_med = _fast_running_median_1d(harm_nov, max(7, int(round(120.0 / hop_h_ms)) | 1))
                h_thresh = h_med + np.float32(0.085 / max(sensitivity, 0.5))
                h_max = _fast_max_filter_1d(harm_nov, max(3, int(round(12.0 / hop_h_ms)) | 1))
                h_peaks = np.where((harm_nov >= h_max) & (harm_nov > h_thresh))[0]
                max_h = max(float(np.max(harm_nov)), 1e-9)
                for hi in h_peaks:
                    idx_h = int(hi)
                    center_frame = max(0.0, float(idx_h) - 0.5 * step)
                    h_sample = slice_start_sample + int(round(center_frame * HOP_HARM))
                    h_us = sample_to_us(max(0, h_sample), sample_rate_hz)
                    if range_start_us <= h_us <= range_end_us:
                        h_conf = float(min(1.0, max(0.10, 0.20 + 0.75 * (float(harm_nov[idx_h]) / max_h))))
                        results.append(
                            {
                                "role": "harmonic_change",
                                "atUs": int(h_us),
                                "confidence": round(h_conf, 4),
                            }
                        )

    # Release landmarks (sharp negative log-energy drops from sustained energy)
    step_r = max(2, int(round(6.0 / hop_ms)))
    if t_s > 2 * step_r + 2:
        log_rms = np.log(rms_env + 1e-7 * peak_rms + 1e-12)
        rel_curve = np.zeros(t_s, dtype=np.float32)
        drop = np.maximum(log_rms[:-step_r] - log_rms[step_r:], 0.0)
        prior_gate = (rms_env[:-step_r] > peak_rms * 0.06).astype(np.float32)
        rel_curve[step_r // 2 : step_r // 2 + len(drop)] = drop * prior_gate

        r_med = _fast_running_median_1d(rel_curve, med_win)
        r_thresh = np.maximum(r_med + np.float32(0.9), np.float32(1.1 / max(sensitivity, 0.5)))
        r_max = _fast_max_filter_1d(rel_curve, max(5, int(round(15.0 / hop_ms)) | 1))
        r_peaks = np.where((rel_curve >= r_max) & (rel_curve > r_thresh))[0]
        max_r = max(float(np.max(rel_curve)), 1e-9)
        win_r_chk = max(4, int(round(25.0 / hop_ms)))
        for ri in r_peaks:
            idx_r = int(ri)
            post_hi = min(t_s, idx_r + win_r_chk)
            pre_lo = max(0, idx_r - win_r_chk)
            if float(np.mean(rms_env[idx_r:post_hi])) < 0.48 * float(np.mean(rms_env[pre_lo : idx_r + 1])):
                r_sample = slice_start_sample + int(round(idx_r * HOP_SHORT))
                r_us = sample_to_us(max(0, r_sample), sample_rate_hz)
                if range_start_us <= r_us <= range_end_us:
                    r_conf = float(min(1.0, max(0.08, 0.20 + 0.70 * (float(rel_curve[idx_r]) / max_r))))
                    results.append(
                        {
                            "role": "release",
                            "atUs": int(r_us),
                            "confidence": round(r_conf, 4),
                        }
                    )

    return _deduplicate_same_role(results, dedup_us=DEDUP_SAME_ROLE_US)


def select_minimal_anchors(
    start_us: int,
    end_us: int,
    end_kind: str,
    local_landmarks: list[dict[str, Any]],
    *,
    is_percussive: bool = False,
) -> list[dict[str, Any]]:
    """Select at most 2-3 semantic structural anchors strictly inside [start_us, end_us].

    1. Onset anchor (`transient_attack` at/near `start_us`).
    2. Optional distinct `p_center` strictly inside `[start_us + 18ms, start_us + 160ms]` for slow-swell attacks.
    3. Optional `release` at/near `end_us` when `end_kind == "observed"`.
    """
    s_us = int(start_us)
    e_us = max(s_us + 1, int(end_us))
    anchors: list[dict[str, Any]] = []

    best_atk: dict[str, Any] | None = None
    for lm in local_landmarks:
        if lm["role"] == "transient_attack":
            at = int(lm["atUs"])
            if s_us <= at <= min(e_us, s_us + 12_000):
                if best_atk is None or float(lm["confidence"]) > float(best_atk["confidence"]):
                    best_atk = {"role": "transient_attack", "atUs": at, "confidence": round(float(lm["confidence"]), 4)}

    if best_atk is None:
        anchors.append({"role": "transient_attack", "atUs": s_us, "confidence": 0.85 if is_percussive else 0.78})
    else:
        anchors.append(best_atk)

    if not is_percussive and (e_us - s_us) >= 60_000:
        atk_at = int(anchors[0]["atUs"])
        best_pc: dict[str, Any] | None = None
        for lm in local_landmarks:
            if lm["role"] == "p_center":
                at = int(lm["atUs"])
                if max(s_us, atk_at) + 18_000 <= at <= min(e_us - 18_000, s_us + 160_000):
                    if best_pc is None or float(lm["confidence"]) > float(best_pc["confidence"]):
                        best_pc = {"role": "p_center", "atUs": at, "confidence": round(float(lm["confidence"]), 4)}
        if best_pc is not None:
            anchors.append(best_pc)

    if end_kind == "observed" and (e_us - s_us) >= 18_000:
        best_rel: dict[str, Any] | None = None
        for lm in local_landmarks:
            if lm["role"] == "release":
                at = int(lm["atUs"])
                if max(s_us + 8_000, e_us - 20_000) <= at <= e_us:
                    if best_rel is None or float(lm["confidence"]) > float(best_rel["confidence"]):
                        best_rel = {"role": "release", "atUs": at, "confidence": round(float(lm["confidence"]), 4)}
        if best_rel is None:
            anchors.append({"role": "release", "atUs": e_us, "confidence": 0.72})
        else:
            anchors.append(best_rel)

    anchors.sort(key=lambda a: (int(a["atUs"]), str(a["role"])))
    dedup: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, int]] = set()
    for a in anchors:
        key = (str(a["role"]), int(a["atUs"]))
        if key not in seen_keys:
            seen_keys.add(key)
            dedup.append(a)
    return dedup[:3]


_BAR_ALLOWED_ROLES: dict[str, tuple[str, ...]] = {
    "sound_start": ("transient_attack", "p_center", "harmonic_change"),
    "sound_end": ("release", "harmonic_change", "transient_attack"),
    "beat": ("transient_attack", "p_center", "harmonic_change"),
    "boundary": ("harmonic_change", "transient_attack", "release", "p_center"),
}

_BAR_ROLE_WEIGHTS: dict[str, dict[str, float]] = {
    "sound_start": {"transient_attack": 1.0, "p_center": 0.90, "harmonic_change": 0.84},
    "sound_end": {"release": 1.0, "harmonic_change": 0.90, "transient_attack": 0.82},
    "beat": {"transient_attack": 1.0, "p_center": 0.94, "harmonic_change": 0.80},
    "boundary": {"harmonic_change": 1.0, "transient_attack": 0.95, "release": 0.88, "p_center": 0.78},
}


def _semantic_snap_label(bar_kind: str, role: str, direction: str) -> str:
    if bar_kind == "sound_start":
        if role == "transient_attack":
            return "Prev attack" if direction == "before" else "Attack transient"
        if role == "p_center":
            return "Swell entry"
        return "Chord onset"
    if bar_kind == "sound_end":
        if role == "release":
            return "Decay end" if direction == "before" else "Release tail"
        if role == "harmonic_change":
            return "Harmonic change"
        return "Prev transient" if direction == "before" else "Next transient"
    if bar_kind == "beat":
        if role == "transient_attack":
            return "Transient onset"
        if role == "p_center":
            return "Beat P-center"
        return "Chord change"
    # boundary
    if role == "harmonic_change":
        return "Section chord change"
    if role == "transient_attack":
        return "Downbeat attack"
    if role == "release":
        return "Phrase release"
    return "Swell peak"


def select_semantic_bar_snaps(
    landmarks: list[dict[str, Any]],
    *,
    bar_kind: str,
    at_us: int,
    duration_us: int,
    sound_start_us: int | None = None,
    sound_end_us: int | None = None,
    max_before: int = 2,
    max_after: int = 2,
    window_us: int = 300_000,
    min_sep_us: int = 15_000,
) -> list[dict[str, Any]]:
    """Filter and rank <= max_before preceding and <= max_after succeeding semantic bar snaps."""
    if bar_kind not in _BAR_ALLOWED_ROLES:
        raise ValueError(f"Unsupported bar_kind: {bar_kind!r}")

    dur = max(1, int(duration_us))
    origin_us = clamp_int(int(at_us), 0, dur)
    win = max(1_000, int(window_us))
    sep = max(1, int(min_sep_us))
    lim_before = max(0, int(max_before))
    lim_after = max(0, int(max_after))

    lo_bound = 0
    hi_bound = dur
    if bar_kind == "sound_start" and sound_end_us is not None:
        hi_bound = min(hi_bound, max(0, int(sound_end_us) - 1))
    elif bar_kind == "sound_end" and sound_start_us is not None:
        lo_bound = max(lo_bound, min(dur, int(sound_start_us) + 1))
    elif bar_kind == "boundary":
        lo_bound = max(1, lo_bound)
        hi_bound = min(max(1, dur - 1), hi_bound)

    if hi_bound < lo_bound:
        return []

    allowed = set(_BAR_ALLOWED_ROLES[bar_kind])
    weights = _BAR_ROLE_WEIGHTS[bar_kind]

    atk_times = sorted(int(lm["atUs"]) for lm in landmarks if lm["role"] == "transient_attack")

    before_pool: list[dict[str, Any]] = []
    after_pool: list[dict[str, Any]] = []
    for lm in landmarks:
        role = str(lm["role"])
        if role not in allowed:
            continue
        t = int(lm["atUs"])
        if t < lo_bound or t > hi_bound:
            continue
        # Suppress micro-offset p_center twins (<15ms from a sharp transient_attack)
        if role == "p_center" and atk_times:
            pos = bisect.bisect_left(atk_times, t)
            if (pos > 0 and abs(t - atk_times[pos - 1]) < sep) or (
                pos < len(atk_times) and abs(atk_times[pos] - t) < sep
            ):
                continue

        if t < origin_us and (origin_us - t) <= win:
            before_pool.append(lm)
        elif t > origin_us and (t - origin_us) <= win:
            after_pool.append(lm)

    def _pick_side(pool: list[dict[str, Any]], limit: int, direction: str) -> list[dict[str, Any]]:
        if limit <= 0 or not pool:
            return []

        def _score(item: dict[str, Any]) -> tuple[float, int, int]:
            dist = abs(int(item["atUs"]) - origin_us)
            w = weights.get(str(item["role"]), 0.7)
            sc = 0.65 * float(item["confidence"]) * w + 0.35 * (1.0 - dist / float(win))
            return (-sc, dist, int(item["atUs"]))

        ranked = sorted(pool, key=_score)
        chosen: list[dict[str, Any]] = []
        for cand in ranked:
            t_cand = int(cand["atUs"])
            if any(abs(int(x["atUs"]) - t_cand) < sep for x in chosen):
                continue
            role_str = str(cand["role"])
            chosen.append(
                {
                    "atUs": t_cand,
                    "deltaUs": int(t_cand - origin_us),
                    "direction": direction,
                    "role": role_str,
                    "semanticLabel": _semantic_snap_label(bar_kind, role_str, direction),
                    "confidence": round(float(cand["confidence"]), 4),
                }
            )
            if len(chosen) >= limit:
                break
        chosen.sort(key=lambda x: abs(int(x["deltaUs"])))
        return chosen

    before_snaps = _pick_side(before_pool, lim_before, "before")
    after_snaps = _pick_side(after_pool, lim_after, "after")
    return before_snaps + after_snaps
