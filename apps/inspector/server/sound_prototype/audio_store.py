"""Persistent native-rate stereo track cache, 100 Hz log-Mel frontend, and LRU AuditionStore."""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, field
import hashlib
import io
import os
import shutil
import subprocess
from typing import Any

import numpy as np
import soundfile as sf
import torch

from .time_utils import sample_to_us


@dataclass
class TrackEntry:
    audio_hash: str
    audio_path: str
    sample_rate_hz: int
    sample_count: int
    channels: int
    duration_us: int
    pcm: np.ndarray          # float32 [2, N], native sample rate
    log_mel: np.ndarray      # float32 [n_mels, mel_frames], 100 Hz (10 ms hop, internal analysis ONLY)
    mel_frame_count: int


@dataclass
class CandidateRecord:
    candidate_id: str
    audio_hash: str
    label: str
    kind: str
    start_us: int
    end_us: int
    end_kind: str
    anchors: list[dict[str, Any]]
    characteristics: dict[str, float | None]
    can_split_sublayers: bool
    base_frame: int          # global frame index in HOP_LONG grid
    hop_length: int          # HOP_LONG (512)
    n_fft: int               # N_FFT_LONG (2048)
    mask_ms: np.ndarray      # float32 [2, F_long, T_mask] in [0, 1] unitary Mid/Side space
    source_role: str = "vocal_lead"  # "percussive" | "bass" | "harmony" | "vocal_lead"
    pitch_hz: float | None = None
    band_center_hz: float | None = None
    voice_f0s: list[float] = field(default_factory=list)
    preserve_transient_short: bool = False
    sub_candidate_ids: list[str] = field(default_factory=list)
    synth_pcm_lr: np.ndarray | None = None
    synth_pattern: dict[str, Any] | None = None
    synth_candidate_id: str | None = None


def _compute_file_sha256(audio_path: str) -> str:
    h = hashlib.sha256()
    with open(audio_path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def decode_audio_native(audio_path: str) -> tuple[np.ndarray, int]:
    """Decode audio once at native source sample rate as stereo float32 [2, N].

    Uses soundfile natively for WAV/FLAC/OGG/MP3 and falls back to ffmpeg PCM float32 WAV
    pipe for codecs outside libsndfile without altering the source sample rate.
    """
    if not os.path.isfile(audio_path):
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    data_nc: np.ndarray | None = None
    sr: int | None = None

    try:
        arr, rate = sf.read(audio_path, dtype="float32", always_2d=True)
        if arr.ndim == 2 and arr.shape[0] > 0 and rate > 0:
            data_nc = arr
            sr = int(rate)
    except Exception:
        data_nc = None

    if data_nc is None or sr is None:
        ffmpeg_bin = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        if not os.path.exists(ffmpeg_bin):
            raise RuntimeError(f"Failed to decode {audio_path} with soundfile and ffmpeg is unavailable")
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-v",
                "error",
                "-i",
                audio_path,
                "-vn",
                "-f",
                "wav",
                "-c:a",
                "pcm_f32le",
                "-",
            ],
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            stderr = proc.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"ffmpeg failed to decode {audio_path}: {stderr}")
        arr, rate = sf.read(io.BytesIO(proc.stdout), dtype="float32", always_2d=True)
        data_nc = arr
        sr = int(rate)

    if data_nc.shape[0] == 0:
        raise ValueError(f"Decoded empty audio stream from {audio_path}")

    # Transpose [N, C] -> [C, N] and promote mono [1, N] cleanly to stereo [2, N]
    pcm_cn = np.ascontiguousarray(data_nc.T, dtype=np.float32)
    if pcm_cn.shape[0] == 1:
        pcm_stereo = np.repeat(pcm_cn, 2, axis=0)
    elif pcm_cn.shape[0] == 2:
        pcm_stereo = pcm_cn
    else:
        pcm_stereo = np.ascontiguousarray(pcm_cn[:2], dtype=np.float32)

    return pcm_stereo, sr


def _hz_to_mel(hz: np.ndarray | float) -> np.ndarray | float:
    return 2595.0 * np.log10(1.0 + np.asarray(hz) / 700.0)


def _mel_to_hz(mel: np.ndarray) -> np.ndarray:
    return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)


def _build_mel_filterbank(sample_rate_hz: int, n_fft: int, n_mels: int = 80) -> torch.Tensor:
    f_min = 20.0
    f_max = min(20000.0, 0.495 * sample_rate_hz)
    mels = np.linspace(_hz_to_mel(f_min), _hz_to_mel(f_max), n_mels + 2, dtype=np.float64)
    hz = _mel_to_hz(mels)
    freqs = np.linspace(0.0, sample_rate_hz * 0.5, n_fft // 2 + 1, dtype=np.float64)

    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(n_mels):
        left, center, right = hz[m], hz[m + 1], hz[m + 2]
        up = (freqs - left) / max(center - left, 1e-6)
        down = (right - freqs) / max(right - center, 1e-6)
        tri = np.maximum(0.0, np.minimum(up, down))
        enorm = 2.0 / max(right - left, 1e-6)
        fb[m] = (tri * enorm).astype(np.float32)
    return torch.from_numpy(fb)


def compute_100hz_log_mel(pcm_stereo: np.ndarray, sample_rate_hz: int, device: torch.device) -> np.ndarray:
    """Compute 100 Hz (10 ms hop) stereo-power log-Mel spectrogram preserving anti-phase energy."""
    hop = max(1, int(round(0.010 * sample_rate_hz)))
    n_fft = 2048 if sample_rate_hz >= 32000 else 1024
    win = torch.hann_window(n_fft, periodic=True, dtype=torch.float32)
    x_cpu = torch.from_numpy(pcm_stereo)
    spec = torch.stft(
        x_cpu,
        n_fft=n_fft,
        hop_length=hop,
        win_length=n_fft,
        window=win,
        center=True,
        pad_mode="reflect" if x_cpu.shape[-1] > n_fft // 2 else "constant",
        return_complex=True,
    )
    # Total stereo power |L|^2 + |R|^2: never cancels anti-phase (L, -L) signals
    power = (spec.real.square() + spec.imag.square()).sum(dim=0)  # [F, T]
    fb = _build_mel_filterbank(sample_rate_hz, n_fft, n_mels=80)
    if device.type == "mps":
        mel = torch.matmul(fb.to(device), power.to(device))
        log_mel = torch.log10(torch.clamp(mel, min=1e-10)).cpu().numpy()
    else:
        mel = torch.matmul(fb, power)
        log_mel = torch.log10(torch.clamp(mel, min=1e-10)).numpy()
    return np.ascontiguousarray(log_mel, dtype=np.float32)


class TrackCache:
    """LRU cache for decoded native-rate stereo tracks + 100 Hz log-Mel frontend."""

    def __init__(self, max_cached_tracks: int = 3) -> None:
        self.max_cached_tracks = max(1, int(max_cached_tracks))
        self._entries: OrderedDict[str, TrackEntry] = OrderedDict()
        self._stat_to_hash: dict[tuple[str, int, int], str] = {}

    def get_or_load(
        self,
        audio_path: str,
        *,
        audio_hash: str | None = None,
        device: torch.device,
    ) -> TrackEntry:
        abs_path = os.path.realpath(audio_path)
        if audio_hash is not None and audio_hash in self._entries:
            self._entries.move_to_end(audio_hash)
            return self._entries[audio_hash]

        st = os.stat(abs_path)
        stat_key = (abs_path, int(st.st_size), int(st.st_mtime_ns))

        resolved_hash = audio_hash
        if resolved_hash is None:
            resolved_hash = self._stat_to_hash.get(stat_key)
            if resolved_hash is not None and resolved_hash in self._entries:
                self._entries.move_to_end(resolved_hash)
                return self._entries[resolved_hash]
            resolved_hash = _compute_file_sha256(abs_path)

        if resolved_hash in self._entries:
            self._stat_to_hash[stat_key] = resolved_hash
            self._entries.move_to_end(resolved_hash)
            return self._entries[resolved_hash]

        pcm_stereo, sr = decode_audio_native(abs_path)
        sample_count = int(pcm_stereo.shape[1])
        duration_us = sample_to_us(sample_count, sr)
        log_mel = compute_100hz_log_mel(pcm_stereo, sr, device=device)

        entry = TrackEntry(
            audio_hash=resolved_hash,
            audio_path=abs_path,
            sample_rate_hz=sr,
            sample_count=sample_count,
            channels=int(pcm_stereo.shape[0]),
            duration_us=duration_us,
            pcm=pcm_stereo,
            log_mel=log_mel,
            mel_frame_count=int(log_mel.shape[1]),
        )
        self._entries[resolved_hash] = entry
        self._stat_to_hash[stat_key] = resolved_hash
        while len(self._entries) > self.max_cached_tracks:
            self._entries.popitem(last=False)
        return entry


class AuditionStore:
    """LRU store mapping candidate IDs to Mid/Side masks, synthesized buffers, and metadata."""

    def __init__(self, max_cached_candidates: int = 256) -> None:
        self.max_cached_candidates = max(16, int(max_cached_candidates))
        self._store: OrderedDict[str, CandidateRecord] = OrderedDict()
        self._seq: int = 0

    def next_id(self, prefix: str = "cand") -> str:
        self._seq += 1
        return f"{prefix}_{self._seq:06d}"

    def put(self, record: CandidateRecord) -> str:
        cid = record.candidate_id
        self._store[cid] = record
        self._store.move_to_end(cid)
        while len(self._store) > self.max_cached_candidates:
            self._store.popitem(last=False)
        return cid

    def get(self, candidate_id: str) -> CandidateRecord | None:
        rec = self._store.get(candidate_id)
        if rec is not None:
            self._store.move_to_end(candidate_id)
        return rec
