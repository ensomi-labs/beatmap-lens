"""Frame-exact multi-resolution Mid/Side STFT, transient-preserving solo, and audibility floor."""

from __future__ import annotations

from dataclasses import dataclass
import io
import math

import numpy as np
import soundfile as sf
import torch
import torch.nn.functional as F

from .audio_store import CandidateRecord, TrackEntry

N_FFT_LONG = 2048
HOP_LONG = 512
MARGIN_LONG = N_FFT_LONG  # 4 frames of exact track margin so interior STFT frames are global-invariant

N_FFT_HARM = 1024
HOP_HARM = 512

N_FFT_SHORT = 256
WIN_SHORT = 256
HOP_SHORT = 64

INV_SQRT2 = 0.7071067811865475

_WIN_CACHE: dict[int, torch.Tensor] = {}


def get_hann_window(win_length: int) -> torch.Tensor:
    w = _WIN_CACHE.get(win_length)
    if w is None:
        w = torch.hann_window(win_length, periodic=True, dtype=torch.float32)
        _WIN_CACHE[win_length] = w
    return w


def lr_to_ms_np(pcm_lr: np.ndarray) -> np.ndarray:
    """Unitary Left/Right [2, L] -> Mid/Side [2, L] preserving |M|^2 + |S|^2 == |L|^2 + |R|^2."""
    out = np.empty_like(pcm_lr, dtype=np.float32)
    out[0] = (pcm_lr[0] + pcm_lr[1]) * INV_SQRT2
    out[1] = (pcm_lr[0] - pcm_lr[1]) * INV_SQRT2
    return out


def ms_to_lr_np(pcm_ms: np.ndarray) -> np.ndarray:
    """Unitary Mid/Side [2, L] -> Left/Right [2, L]."""
    out = np.empty_like(pcm_ms, dtype=np.float32)
    out[0] = (pcm_ms[0] + pcm_ms[1]) * INV_SQRT2
    out[1] = (pcm_ms[0] - pcm_ms[1]) * INV_SQRT2
    return out


def ms_to_lr_torch(spec_ms: torch.Tensor) -> torch.Tensor:
    """Unitary Mid/Side [2, ...] -> Left/Right [2, ...]."""
    mid = spec_ms[0]
    side = spec_ms[1]
    return torch.stack([(mid + side) * INV_SQRT2, (mid - side) * INV_SQRT2], dim=0)


def lr_to_ms_torch(spec_lr: torch.Tensor) -> torch.Tensor:
    left = spec_lr[0]
    right = spec_lr[1]
    return torch.stack([(left + right) * INV_SQRT2, (left - right) * INV_SQRT2], dim=0)


def extract_padded_pcm(pcm: np.ndarray, start_sample: int, end_sample: int) -> np.ndarray:
    """Extract [start_sample, end_sample) from [2, N] with exact zero-padding outside [0, N)."""
    length = max(0, int(end_sample - start_sample))
    out = np.zeros((2, length), dtype=np.float32)
    n = pcm.shape[1]
    src_lo = max(0, int(start_sample))
    src_hi = min(n, int(end_sample))
    if src_hi > src_lo:
        dst_lo = src_lo - int(start_sample)
        dst_hi = dst_lo + (src_hi - src_lo)
        out[:, dst_lo:dst_hi] = pcm[:, src_lo:src_hi]
    return out


@dataclass
class AlignedLongSTFT:
    base_frame: int          # global frame index of frame 0 (sample = base_frame * HOP_LONG)
    num_frames: int          # T_long
    sample_rate_hz: int
    spec_ms: torch.Tensor    # complex64 [2, F_long, T_long] in unitary Mid/Side space
    pcm_start_sample: int    # base_frame * HOP_LONG
    pcm_end_sample: int      # (base_frame + num_frames - 1) * HOP_LONG


def compute_aligned_long_stft(
    track: TrackEntry,
    start_sample: int,
    end_sample: int,
) -> AlignedLongSTFT:
    """Compute Mid/Side STFT aligned to global HOP_LONG frames with exact track-margin context."""
    lo_frame = max(0, int(start_sample) // HOP_LONG)
    hi_frame = max(lo_frame + 4, (int(end_sample) + HOP_LONG - 1) // HOP_LONG + 1)

    margin_frames = MARGIN_LONG // HOP_LONG
    pad_lo_sample = (lo_frame - margin_frames) * HOP_LONG
    pad_hi_sample = (hi_frame + margin_frames - 1) * HOP_LONG

    pcm_lr = extract_padded_pcm(track.pcm, pad_lo_sample, pad_hi_sample)
    pcm_ms = torch.from_numpy(lr_to_ms_np(pcm_lr))
    win = get_hann_window(N_FFT_LONG)
    spec_full = torch.stft(
        pcm_ms,
        n_fft=N_FFT_LONG,
        hop_length=HOP_LONG,
        win_length=N_FFT_LONG,
        window=win,
        center=True,
        pad_mode="reflect" if pcm_ms.shape[-1] > N_FFT_LONG // 2 else "constant",
        return_complex=True,
    )
    num_frames = hi_frame - lo_frame
    spec_ms = spec_full[:, :, margin_frames : margin_frames + num_frames].contiguous()
    return AlignedLongSTFT(
        base_frame=lo_frame,
        num_frames=num_frames,
        sample_rate_hz=track.sample_rate_hz,
        spec_ms=spec_ms,
        pcm_start_sample=lo_frame * HOP_LONG,
        pcm_end_sample=(hi_frame - 1) * HOP_LONG,
    )


def project_candidate_mask_to_grid(
    cand: CandidateRecord,
    base_frame: int,
    num_frames: int,
) -> np.ndarray:
    """Align a cached CandidateRecord mask [2, F, T_cand] onto [base_frame, base_frame + num_frames)."""
    n_bins = cand.mask_ms.shape[1]
    out = np.zeros((2, n_bins, num_frames), dtype=np.float32)
    cand_lo = cand.base_frame
    cand_hi = cand.base_frame + cand.mask_ms.shape[2]
    ov_lo = max(base_frame, cand_lo)
    ov_hi = min(base_frame + num_frames, cand_hi)
    if ov_hi > ov_lo:
        out[:, :, ov_lo - base_frame : ov_hi - base_frame] = cand.mask_ms[
            :, :, ov_lo - cand_lo : ov_hi - cand_lo
        ]
    return out


def build_span_envelope(
    target_len: int,
    render_start_sample: int,
    sound_start_sample: int,
    sound_end_sample: int,
    sample_rate_hz: int,
    fade_sec: float = 0.002,
) -> tuple[np.ndarray, int, int]:
    """Build click-free cosine-tapered support envelope over [sound_start_sample, sound_end_sample)."""
    s_lo = sound_start_sample - render_start_sample
    s_hi = sound_end_sample - render_start_sample
    env = np.zeros(target_len, dtype=np.float32)
    c_lo = max(0, min(target_len, s_lo))
    c_hi = max(c_lo, min(target_len, s_hi))
    if c_hi > c_lo:
        env[c_lo:c_hi] = 1.0
        fade = min(max(8, int(round(fade_sec * sample_rate_hz))), (c_hi - c_lo) // 3)
        if fade > 1:
            ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fade, dtype=np.float32))).astype(np.float32)
            if s_lo >= 0:
                env[c_lo : c_lo + fade] *= ramp
            if s_hi <= target_len:
                env[c_hi - fade : c_hi] *= ramp[::-1]
    return env, c_lo, c_hi


def compute_audibility_floor_rms(mix_span_lr: np.ndarray) -> float:
    """Compute perceptual audibility RMS floor max(mix_rms - 18 dB, -30 dBFS) on non-silent mixes."""
    if mix_span_lr.size == 0:
        return 0.0
    mix_rms = float(np.sqrt(np.mean(mix_span_lr.astype(np.float64) ** 2)))
    if mix_rms <= 1e-4:
        return 0.0
    rel_floor = mix_rms * (10.0 ** (-18.0 / 20.0))
    abs_floor = 10.0 ** (-30.0 / 20.0)
    return float(min(mix_rms * 0.95, max(rel_floor, abs_floor)))


def enforce_audibility_floor_on_slice(
    cand_slice_lr: np.ndarray,
    mix_slice_lr: np.ndarray,
    *,
    render_start_sample: int,
    sound_start_sample: int,
    sound_end_sample: int,
    sample_rate_hz: int,
) -> np.ndarray:
    """Ensure candidate span RMS never drops below max(mix_rms - 18 dB, -30 dBFS) when mix is non-silent."""
    target_len = cand_slice_lr.shape[1]
    env, c_lo, c_hi = build_span_envelope(
        target_len, render_start_sample, sound_start_sample, sound_end_sample, sample_rate_hz
    )
    if c_hi <= c_lo:
        return cand_slice_lr

    mix_span = mix_slice_lr[:, c_lo:c_hi]
    floor_rms = compute_audibility_floor_rms(mix_span)
    if floor_rms <= 0.0:
        return cand_slice_lr

    cand_span = cand_slice_lr[:, c_lo:c_hi]
    cand_rms = float(np.sqrt(np.mean(cand_span.astype(np.float64) ** 2)))
    if cand_rms >= floor_rms:
        return cand_slice_lr

    out = cand_slice_lr.copy()
    target_rms = floor_rms * 1.03
    if cand_rms > 1e-5:
        gain = min(8.0, target_rms / cand_rms)
        out *= np.float32(gain)
        new_rms = cand_rms * gain
    else:
        new_rms = cand_rms

    if new_rms < floor_rms:
        # Gently floor-blend faded native-rate span audio so output is never silent or noisy
        span_faded = mix_slice_lr * env[None, :]
        span_rms = float(np.sqrt(np.mean(span_faded[:, c_lo:c_hi].astype(np.float64) ** 2))) + 1e-12
        deficit_rms = math.sqrt(max(0.0, target_rms * target_rms - new_rms * new_rms))
        alpha = min(0.85, deficit_rms / span_rms)
        out = (out + np.float32(alpha) * span_faded).astype(np.float32)

    return out


def _smooth_mask_musical_noise_free(mask_grid: np.ndarray) -> np.ndarray:
    """Smooth isolated narrowband blips while preserving crisp harmonic peaks and Mid/Side balance."""
    t = torch.from_numpy(np.ascontiguousarray(mask_grid, dtype=np.float32)).unsqueeze(0)  # [1, 2, F, T]
    sm = F.avg_pool2d(F.pad(t, (1, 1, 1, 1), mode="replicate"), kernel_size=(3, 3), stride=1).squeeze(0).numpy()
    return np.clip(np.maximum(0.88 * mask_grid, 0.85 * sm), 0.0, 1.0).astype(np.float32)


def invert_masked_ms_to_lr_slice(
    track: TrackEntry,
    cand: CandidateRecord,
    render_start_sample: int,
    render_end_sample: int,
    sound_start_sample: int,
    sound_end_sample: int,
) -> np.ndarray:
    """Reconstruct high-fidelity multi-resolution solo stereo PCM [2, L] over [render_start, render_end)."""
    target_len = max(1, int(render_end_sample - render_start_sample))
    lo_sample = min(render_start_sample, sound_start_sample) - N_FFT_LONG
    hi_sample = max(render_end_sample, sound_end_sample) + N_FFT_LONG

    lo_frame = int(math.floor(lo_sample / HOP_LONG))
    hi_frame = int(math.ceil(hi_sample / HOP_LONG)) + 1
    num_frames = max(4, hi_frame - lo_frame)

    pcm_pad_start = lo_frame * HOP_LONG
    pcm_pad_len = (num_frames - 1) * HOP_LONG
    pcm_lr = extract_padded_pcm(track.pcm, pcm_pad_start, pcm_pad_start + pcm_pad_len)
    pcm_ms = torch.from_numpy(lr_to_ms_np(pcm_lr))

    win = get_hann_window(N_FFT_LONG)
    spec_ms = torch.stft(
        pcm_ms,
        n_fft=N_FFT_LONG,
        hop_length=HOP_LONG,
        win_length=N_FFT_LONG,
        window=win,
        center=True,
        pad_mode="reflect" if pcm_ms.shape[-1] > N_FFT_LONG // 2 else "constant",
        return_complex=True,
    )
    actual_frames = spec_ms.shape[-1]
    mask_grid = np.zeros((2, spec_ms.shape[1], actual_frames), dtype=np.float32)

    cand_lo = cand.base_frame
    cand_hi = cand.base_frame + cand.mask_ms.shape[2]
    ov_lo = max(lo_frame, cand_lo)
    ov_hi = min(lo_frame + actual_frames, cand_hi)
    if ov_hi > ov_lo:
        mask_grid[:, :, ov_lo - lo_frame : ov_hi - lo_frame] = cand.mask_ms[
            :, :, ov_lo - cand_lo : ov_hi - cand_lo
        ]

    mask_smooth = _smooth_mask_musical_noise_free(mask_grid)
    masked_ms = spec_ms * torch.from_numpy(mask_smooth)
    masked_lr = ms_to_lr_torch(masked_ms)
    solo_pad = torch.istft(
        masked_lr,
        n_fft=N_FFT_LONG,
        hop_length=HOP_LONG,
        win_length=N_FFT_LONG,
        window=win,
        center=True,
        length=pcm_pad_len,
    ).numpy()

    # Short-window N_FFT=256 transient preservation for percussive hits & sharp attacks
    if (cand.source_role == "percussive" or cand.preserve_transient_short) and cand.mask_ms.shape[2] > 0:
        tr_dur_samples = min(
            max(128, sound_end_sample - sound_start_sample),
            int(round(0.030 * track.sample_rate_hz)),
        )
        tr_lo = max(0, sound_start_sample - pcm_pad_start - N_FFT_SHORT)
        tr_hi = min(pcm_pad_len, sound_start_sample - pcm_pad_start + tr_dur_samples + N_FFT_SHORT)
        if tr_hi - tr_lo >= N_FFT_SHORT * 2:
            win_s = get_hann_window(N_FFT_SHORT)
            seg_ms_t = pcm_ms[:, tr_lo:tr_hi]
            spec_s = torch.stft(
                seg_ms_t,
                n_fft=N_FFT_SHORT,
                hop_length=HOP_SHORT,
                win_length=N_FFT_SHORT,
                window=win_s,
                center=True,
                return_complex=True,
            )
            # Project onset spectral-spatial profile onto 129 short-STFT bins smoothly
            onset_frames = min(4, cand.mask_ms.shape[2])
            prof_long = torch.from_numpy(np.max(cand.mask_ms[:, :, :onset_frames], axis=2))[None, :, :]  # [1, 2, F_long]
            prof_short = F.interpolate(
                prof_long, size=spec_s.shape[1], mode="linear", align_corners=True
            ).squeeze(0)  # [2, F_short]
            if cand.source_role == "percussive":
                # Preserve crisp initial beater/stick transient impulse without long-window attenuation
                prof_short = torch.clamp(prof_short, min=0.72)
            tr_lr = torch.istft(
                ms_to_lr_torch(spec_s * prof_short[:, :, None]),
                n_fft=N_FFT_SHORT,
                hop_length=HOP_SHORT,
                win_length=N_FFT_SHORT,
                window=win_s,
                center=True,
                length=tr_hi - tr_lo,
            ).numpy()
            atk_rel = max(0, sound_start_sample - pcm_pad_start)
            atk_end = min(pcm_pad_len, atk_rel + tr_dur_samples)
            if atk_end > atk_rel + 16:
                xfade_len = min(atk_end - atk_rel, max(16, int(round(0.006 * track.sample_rate_hz))))
                w_short = np.ones(atk_end - atk_rel, dtype=np.float32)
                w_short[-xfade_len:] = 0.5 + 0.5 * np.cos(np.linspace(0.0, math.pi, xfade_len, dtype=np.float32))
                s_off = atk_rel - tr_lo
                solo_pad[:, atk_rel:atk_end] = (
                    w_short[None, :] * tr_lr[:, s_off : s_off + (atk_end - atk_rel)]
                    + (1.0 - w_short[None, :]) * solo_pad[:, atk_rel:atk_end]
                )

    rel_start = render_start_sample - pcm_pad_start
    solo_slice = np.zeros((2, target_len), dtype=np.float32)
    src_lo = max(0, rel_start)
    src_hi = min(pcm_pad_len, rel_start + target_len)
    if src_hi > src_lo:
        dst_lo = src_lo - rel_start
        solo_slice[:, dst_lo : dst_lo + (src_hi - src_lo)] = solo_pad[:, src_lo:src_hi]

    env, _, _ = build_span_envelope(
        target_len,
        render_start_sample,
        sound_start_sample,
        sound_end_sample,
        track.sample_rate_hz,
        fade_sec=0.002,
    )
    solo_slice *= env[None, :]
    return solo_slice


def encode_wav_float_bytes(pcm_lr: np.ndarray, sample_rate_hz: int) -> bytes:
    """Encode stereo [2, L] float32 PCM into standard RIFF IEEE FLOAT WAV bytes."""
    buf = io.BytesIO()
    sf.write(buf, np.ascontiguousarray(pcm_lr.T, dtype=np.float32), int(sample_rate_hz), format="WAV", subtype="FLOAT")
    return buf.getvalue()
