"""Sub-5ms tempo-free acoustic landmark and anchor localization."""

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


DEDUP_SAME_ROLE_US = 4_000  # <= 4 ms identical-role micro-peak deduplication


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


def detect_landmarks_on_pcm(
    pcm_lr: np.ndarray,
    *,
    slice_start_sample: int,
    sample_rate_hz: int,
    range_start_us: int,
    range_end_us: int,
    sensitivity: float = 1.0,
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
        return_complex=True,
    )
    # Unitary Mid/Side preserves total stereo power |M|^2 + |S|^2 == |L|^2 + |R|^2 (anti-phase safe!)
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

    # Fused torch pass for ~1.3 ms flux, log-flux, 2nd-order phase deviation & Mid/Side jump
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
    if t_s >= 4:
        p_bins = min(int(power_s_t.shape[0]), 80)
        sr_sub = spec_s.real[:, :p_bins, :]
        si_sub = spec_s.imag[:, :p_bins, :]
        # u1 = s[:, :, 1:] * conj(s[:, :, :-1])
        u1_r = sr_sub[:, :, 1:] * sr_sub[:, :, :-1] + si_sub[:, :, 1:] * si_sub[:, :, :-1]
        u1_i = si_sub[:, :, 1:] * sr_sub[:, :, :-1] - sr_sub[:, :, 1:] * si_sub[:, :, :-1]
        # v2 = u1[:, :, 1:] * conj(u1[:, :, :-1])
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

    # Combined detection novelty (normalize each cue robustly)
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

    # Envelope slope for exact sharp-vs-soft onset localization and P-center calculation
    env_slope = np.zeros(t_s, dtype=np.float32)
    env_slope[1:] = np.maximum(rms_env[1:] - rms_env[:-1], 0.0)
    # Combine broadband positive magnitude flux & RMS slope so new notes over pads localize cleanly
    attack_pulse = 0.65 * lin_flux / max(float(np.max(lin_flux)), 1e-12) + 0.35 * env_slope / max(
        float(np.max(env_slope)), 1e-12
    )

    # Precompute smooth baseline of attack_pulse once (avoids per-peak np.percentile inside loop!)
    pulse_base_arr = _fast_running_median_1d(attack_pulse, max(7, int(round(45.0 / hop_ms)) | 1)) * 0.75
    max_nov = max(float(np.max(novelty)), 1e-9)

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

        if fwhm_ms <= 4.8:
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
        else:
            # Soft attack: trace backward from left_w to causal onset knee (18% above pre-onset baseline)
            foot_level = baseline_pulse + 0.18 * max(peak_h - baseline_pulse, 0.0)
            knee = left_w
            while knee > max_back and attack_pulse[knee - 1] > foot_level:
                knee -= 1
            # Compensate 0.35 * half-window smearing (~0.9 ms)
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
                    # Ensure perceptual center follows physical attack onset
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
                    # Center between [idx_h - step, idx_h]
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
