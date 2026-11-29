"""Frame-exact dual-resolution Mid/Side complex STFT and COLA phase-preserving Wiener audition."""

from __future__ import annotations

from dataclasses import dataclass
import io
import math

import numpy as np
import soundfile as sf
import torch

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


def invert_masked_ms_to_lr_slice(
    track: TrackEntry,
    cand: CandidateRecord,
    render_start_sample: int,
    render_end_sample: int,
    sound_start_sample: int,
    sound_end_sample: int,
) -> np.ndarray:
    """Reconstruct solo stereo PCM [2, L] over [render_start_sample, render_end_sample) via COLA iSTFT."""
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

    masked_ms = spec_ms * torch.from_numpy(mask_grid)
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

    rel_start = render_start_sample - pcm_pad_start
    solo_slice = np.zeros((2, target_len), dtype=np.float32)
    src_lo = max(0, rel_start)
    src_hi = min(pcm_pad_len, rel_start + target_len)
    if src_hi > src_lo:
        dst_lo = src_lo - rel_start
        solo_slice[:, dst_lo : dst_lo + (src_hi - src_lo)] = solo_pad[:, src_lo:src_hi]

    # Smooth sample-exact support envelope over [sound_start_sample, sound_end_sample] so outside
    # the sound span solo is zero and boundary transitions are click-free (~1.5 ms cosine taper).
    s_lo = sound_start_sample - render_start_sample
    s_hi = sound_end_sample - render_start_sample
    env = np.zeros(target_len, dtype=np.float32)
    c_lo = max(0, min(target_len, s_lo))
    c_hi = max(c_lo, min(target_len, s_hi))
    if c_hi > c_lo:
        env[c_lo:c_hi] = 1.0
        fade = min(max(8, int(round(0.0015 * track.sample_rate_hz))), (c_hi - c_lo) // 3)
        if fade > 1:
            ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fade, dtype=np.float32))).astype(
                np.float32
            )
            if s_lo >= 0:
                env[c_lo : c_lo + fade] *= ramp
            if s_hi <= target_len:
                env[c_hi - fade : c_hi] *= ramp[::-1]
    solo_slice *= env[None, :]
    return solo_slice


def encode_wav_float_bytes(pcm_lr: np.ndarray, sample_rate_hz: int) -> bytes:
    """Encode stereo [2, L] float32 PCM into standard RIFF IEEE FLOAT WAV bytes."""
    buf = io.BytesIO()
    sf.write(buf, np.ascontiguousarray(pcm_lr.T, dtype=np.float32), int(sample_rate_hz), format="WAV", subtype="FLOAT")
    return buf.getvalue()
