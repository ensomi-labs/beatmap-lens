"""Pure-NumPy DSP fallback implementing the ``SoundPrototypeEngine`` contract.

Provides real STFT/HPSS/spectral-peak source decomposition, hierarchical layer peeling,
sub-layer chord/voice splitting, span-clamped mask refitting, and phase-coherent
``solo`` / ``residual`` / ``mix`` WAV audition rendering with zero ``scipy`` imports.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import io
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import threading
import time
import uuid
import wave

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

US_PER_SEC = 1_000_000
SNAP_ROLES = ("transient_attack", "p_center", "harmonic_change", "release")
SOUND_AUDITION_MODES = ("span", "solo", "synth", "mix", "residual")
MAX_FALLBACK_TRACKS = 3
MAX_CACHED_CANDIDATES = 512


def _tool(name: str) -> str:
    found = shutil.which(name)
    if not found:
        raise FileNotFoundError(f"Required system binary not found on PATH: {name}")
    return found


def _probe_audio(path: Path) -> dict:
    if path.suffix.lower() == ".wav":
        try:
            with wave.open(str(path), "rb") as handle:
                sampwidth = handle.getsampwidth()
                if handle.getcomptype() == "NONE" and sampwidth in (2, 4):
                    frames = int(handle.getnframes())
                    sr = int(handle.getframerate())
                    channels = int(handle.getnchannels())
                    if sr > 0 and channels > 0:
                        return {
                            "sampleRate": sr,
                            "channels": channels,
                            "frames": frames,
                            "durationS": frames / float(sr),
                        }
        except (wave.Error, EOFError, OSError):
            pass

    res = subprocess.run(
        [
            _tool("ffprobe"),
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=sample_rate,channels:format=duration",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    import json

    payload = json.loads(res.stdout)
    stream = payload["streams"][0]
    sr = int(stream["sample_rate"])
    dur = float(payload["format"]["duration"])
    return {
        "sampleRate": sr,
        "channels": int(stream["channels"]),
        "frames": max(1, int(round(dur * sr))),
        "durationS": dur,
    }


def _decode_pcm(path: Path, channels: int) -> np.ndarray:
    if path.suffix.lower() == ".wav":
        try:
            with wave.open(str(path), "rb") as handle:
                sampwidth = handle.getsampwidth()
                if handle.getcomptype() == "NONE" and sampwidth in (2, 4):
                    ch = handle.getnchannels()
                    raw = handle.readframes(handle.getnframes())
                    if sampwidth == 2:
                        arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
                    else:
                        arr = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
                    return arr.reshape(-1, ch)
        except (wave.Error, EOFError, OSError):
            pass

    cmd = [
        _tool("ffmpeg"),
        "-v",
        "error",
        "-nostdin",
        "-i",
        str(path),
        "-map",
        "0:a:0",
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "-",
    ]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype="<f4").reshape(-1, channels).astype(np.float32)


def _encode_wav_float32(samples: np.ndarray, sample_rate: int) -> bytes:
    """Encode [N, C] float32 PCM into standard RIFF IEEE FLOAT (wFormatTag=3) WAV bytes."""
    arr = np.asarray(samples, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    arr = np.ascontiguousarray(arr, dtype="<f4")
    n_frames, n_channels = int(arr.shape[0]), max(1, int(arr.shape[1]))
    sr = max(1, int(sample_rate))
    bytes_per_sample = 4
    block_align = n_channels * bytes_per_sample
    byte_rate = sr * block_align
    data_bytes = arr.tobytes()
    data_size = len(data_bytes)
    fmt_chunk = struct.pack("<4sIHHIIHH", b"fmt ", 16, 3, n_channels, sr, byte_rate, block_align, 32)
    data_header = struct.pack("<4sI", b"data", data_size)
    riff_size = 4 + len(fmt_chunk) + len(data_header) + data_size
    return struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE") + fmt_chunk + data_header + data_bytes


def _sample_to_us(sample: int, sr: int) -> int:
    whole = sample // sr
    rem = sample - whole * sr
    return int(whole * US_PER_SEC + round((rem * US_PER_SEC) / float(sr)))


def _us_to_sample(at_us: int, sr: int, max_samples: int | None = None) -> int:
    t = max(0, int(at_us))
    whole = t // US_PER_SEC
    rem = t - whole * US_PER_SEC
    idx = int(whole * sr + round((rem * sr) / float(US_PER_SEC)))
    if max_samples is not None:
        return max(0, min(max_samples, idx))
    return max(0, idx)


def _median_2d(values: np.ndarray, kernel: int, axis: int) -> np.ndarray:
    if values.size == 0:
        return values.copy()
    work = np.moveaxis(values, axis, 1).astype(np.float32)
    length = work.shape[1]
    if length <= 1 or kernel <= 1:
        return np.moveaxis(work, 1, axis)
    half = min(kernel // 2, length - 1)
    eff_k = 2 * half + 1
    pad_mode = "reflect" if length > half else "edge"
    padded = np.pad(work, ((0, 0), (half, half)), mode=pad_mode)
    med = np.median(sliding_window_view(padded, eff_k, axis=1), axis=-1)
    return np.moveaxis(med, 1, axis)


def _parabolic_offset(values: np.ndarray, idx: int) -> float:
    if 0 < idx < values.size - 1:
        a, b, c = float(values[idx - 1]), float(values[idx]), float(values[idx + 1])
        curv = a - 2.0 * b + c
        if curv < -1e-12:
            return float(np.clip(0.5 * (a - c) / curv, -0.5, 0.5))
    return 0.0


def _note_label_for_hz(hz: float | None) -> str:
    if hz is None or not math.isfinite(hz) or hz < 25.0 or hz > 8000.0:
        return ""
    names = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
    midi = int(round(69.0 + 12.0 * math.log2(hz / 440.0)))
    if midi < 12 or midi > 120:
        return f"{int(round(hz))} Hz"
    octave = (midi // 12) - 1
    return f"{names[midi % 12]}{octave} · {int(round(hz))} Hz"


@dataclass
class _FallbackTrack:
    path: str
    audio_hash: str
    sample_rate: int
    channels: int
    pcm: np.ndarray
    duration_us: int


@dataclass
class _StoredCandidate:
    candidate_id: str
    audio_path: str
    audio_hash: str
    label: str
    kind: str
    component_mode: str  # "percussive" | "harmonic" | "compound" | "contrastive" | "residual"
    freq_weights: np.ndarray | None  # [n_bins] in [0, 1] for n_fft
    n_fft: int
    start_us: int
    end_us: int
    end_kind: str
    anchors: list[dict]
    characteristics: dict
    can_split_sublayers: bool
    child_candidate_ids: tuple[str, ...] = ()
    excluded_candidate_ids: tuple[str, ...] = ()
    source_role: str = "vocal_lead"
    synth_pcm: np.ndarray | None = None


class FallbackSoundPrototypeEngine:
    """Real STFT/HPSS/harmonic-voice fallback matching ``SoundPrototypeEngine``."""

    def __init__(self, track_cache=None) -> None:
        self._external_cache = track_cache
        self._lock = threading.Lock()
        self._tracks: OrderedDict[tuple, _FallbackTrack] = OrderedDict()
        self._candidates: OrderedDict[str, _StoredCandidate] = OrderedDict()

    def _get_track(self, audio_path: str, audio_hash: str | None = None) -> _FallbackTrack:
        resolved = Path(audio_path).resolve()
        norm_hash = str(audio_hash).strip().lower() if audio_hash else ""
        if self._external_cache is not None:
            entry = self._external_cache.get_or_load(resolved, audio_sha256=norm_hash or None)
            sr = int(entry.sample_rate)
            n_samples = int(entry.pcm.shape[0])
            return _FallbackTrack(
                path=str(resolved),
                audio_hash=norm_hash or str(entry.mtime_ns),
                sample_rate=sr,
                channels=int(entry.channels),
                pcm=entry.pcm,
                duration_us=max(1, _sample_to_us(n_samples, sr)),
            )

        st = resolved.stat()
        key = (
            (str(resolved), norm_hash)
            if norm_hash
            else (str(resolved), st.st_size, st.st_mtime_ns, st.st_ino)
        )
        with self._lock:
            hit = self._tracks.get(key)
            if hit is not None:
                self._tracks.move_to_end(key)
                return hit

        info = _probe_audio(resolved)
        pcm = _decode_pcm(resolved, info["channels"])
        sr = int(info["sampleRate"])
        n_samples = int(pcm.shape[0])
        track = _FallbackTrack(
            path=str(resolved),
            audio_hash=norm_hash or f"{st.st_size}:{st.st_mtime_ns}",
            sample_rate=sr,
            channels=int(pcm.shape[1]),
            pcm=pcm,
            duration_us=max(1, _sample_to_us(n_samples, sr)),
        )
        with self._lock:
            self._tracks[key] = track
            self._tracks.move_to_end(key)
            while len(self._tracks) > MAX_FALLBACK_TRACKS:
                self._tracks.popitem(last=False)
        return track

    def _store_candidate(self, cand: _StoredCandidate) -> None:
        with self._lock:
            self._candidates[cand.candidate_id] = cand
            self._candidates.move_to_end(cand.candidate_id)
            while len(self._candidates) > MAX_CACHED_CANDIDATES:
                self._candidates.popitem(last=False)

    def _get_candidate(self, candidate_id: str) -> _StoredCandidate | None:
        with self._lock:
            hit = self._candidates.get(candidate_id)
            if hit is not None:
                self._candidates.move_to_end(candidate_id)
            return hit

    def prepare_track(self, audio_path: str, *, audio_hash: str | None = None) -> dict:
        track = self._get_track(audio_path, audio_hash=audio_hash)
        return {
            "audioPath": track.path,
            "audioHash": track.audio_hash,
            "sampleRateHz": track.sample_rate,
            "sampleCount": int(track.pcm.shape[0]),
            "channels": track.channels,
            "durationUs": track.duration_us,
        }

    def suggest_landmarks(
        self,
        audio_path: str,
        *,
        start_us: int,
        end_us: int,
        audio_hash: str | None = None,
    ) -> list[dict]:
        track = self._get_track(audio_path, audio_hash=audio_hash)
        sr = track.sample_rate
        n_total = int(track.pcm.shape[0])
        dur_us = track.duration_us
        lo_us = max(0, min(dur_us, int(start_us)))
        hi_us = max(lo_us, min(dur_us, int(end_us)))
        if hi_us <= lo_us or n_total < 32:
            return []

        pad_us = 120_000
        s0 = _us_to_sample(max(0, lo_us - pad_us), sr, n_total)
        s1 = _us_to_sample(min(dur_us, hi_us + pad_us), sr, n_total)
        if s1 - s0 < 32:
            return []

        mono = track.pcm[s0:s1].mean(axis=1, dtype=np.float64)
        hop = max(1, int(round(sr * 0.0025)))
        n_fft = 1024 if sr >= 32000 else 512
        padded = np.pad(mono, n_fft // 2)
        n_frames = 1 + max(0, (padded.size - n_fft) // hop)
        if n_frames < 5:
            return []

        frames = sliding_window_view(padded, n_fft)[: n_frames * hop : hop]
        spec = np.fft.rfft(frames * np.hanning(n_fft), axis=1)
        mag = np.abs(spec)
        power = mag**2
        freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)

        harm_mag = _median_2d(mag, 11, axis=0).astype(np.float64)
        perc_mag = _median_2d(mag, 11, axis=1).astype(np.float64)
        denom = harm_mag**2 + perc_mag**2 + 1e-18
        perc_power = power * ((perc_mag**2) / denom)

        rms_tot = np.sqrt(power.sum(axis=1) + 1e-18)
        rms_perc = np.sqrt(perc_power.sum(axis=1) + 1e-18)
        peak_rms = float(rms_tot.max())
        if peak_rms <= 1e-7:
            return []

        frame_us = np.array(
            [_sample_to_us(s0 + int(k) * hop, sr) for k in range(n_frames)],
            dtype=np.int64,
        )
        in_win = (frame_us >= lo_us) & (frame_us <= hi_us)
        if not np.any(in_win):
            return []

        # 1. transient_attack
        log_perc = np.log1p(1000.0 * (rms_perc / peak_rms))
        log_tot = np.log1p(1000.0 * (rms_tot / peak_rms))
        atk_sig = 0.65 * np.concatenate(([0.0], np.maximum(0.0, np.diff(log_perc)))) + 0.35 * np.concatenate(
            ([0.0], np.maximum(0.0, np.diff(log_tot)))
        )

        # 2. p_center
        actual_hop_s = hop / float(sr)
        sigma_f = max(2.0, 0.014 / actual_hop_s)
        g_half = max(3, int(round(3.0 * sigma_f)))
        gx = np.arange(-g_half, g_half + 1, dtype=np.float64)
        gauss = np.exp(-0.5 * (gx / sigma_f) ** 2)
        gauss /= gauss.sum()
        smooth_env = np.convolve(np.pad(rms_tot / peak_rms, g_half, mode="edge"), gauss, mode="valid")[:n_frames]
        de_dt = np.gradient(smooth_env)

        # 3. harmonic_change
        h_win = max(3, int(round(0.032 / actual_hop_s)))
        pitch_mask = (freqs >= 50.0) & (freqs <= 5000.0)
        pitch_spec = harm_mag[:, pitch_mask] if np.any(pitch_mask) else harm_mag
        harm_nov = np.zeros(n_frames, dtype=np.float64)
        for k in range(h_win, n_frames - h_win):
            el = float(rms_tot[k - h_win : k].mean())
            er = float(rms_tot[k : k + h_win].mean())
            if el > 0.12 * peak_rms and er > 0.12 * peak_rms:
                bal = min(el, er) / max(el, er, 1e-12)
                if bal >= 0.38:
                    vl = pitch_spec[k - h_win : k].mean(axis=0)
                    vr = pitch_spec[k : k + h_win].mean(axis=0)
                    nl, nr = float(np.linalg.norm(vl)), float(np.linalg.norm(vr))
                    if nl > 1e-12 and nr > 1e-12:
                        harm_nov[k] = max(0.0, 1.0 - float(np.dot(vl, vr) / (nl * nr))) * bal

        # 4. release
        rel_win = max(3, int(round(0.030 / actual_hop_s)))
        rel_sig = np.zeros(n_frames, dtype=np.float64)
        neg_grad = np.maximum(0.0, -np.gradient(rms_tot / peak_rms))
        for k in range(rel_win, n_frames - rel_win):
            before_e = float(rms_tot[k - rel_win : k].mean())
            after_e = float(rms_tot[k + 1 : k + 1 + rel_win].mean())
            if before_e > 0.15 * peak_rms and after_e < 0.48 * before_e:
                rel_sig[k] = neg_grad[k] * (1.0 - after_e / max(before_e, 1e-12))

        min_sep = max(2, int(round(0.015 / actual_hop_s)))

        def _peaks(sig: np.ndarray, floor_val: float, rel_ratio: float) -> list[tuple[int, float]]:
            win_vals = sig[in_win]
            if win_vals.size == 0:
                return []
            mx = float(win_vals.max())
            thr = max(floor_val, rel_ratio * mx)
            if mx <= floor_val:
                return []
            pad_s = np.pad(sig, min_sep, constant_values=-np.inf)
            lmax = sliding_window_view(pad_s, 2 * min_sep + 1).max(axis=1)
            idx = np.flatnonzero((sig >= lmax) & (sig > thr) & in_win)
            if idx.size > 1:
                idx = idx[np.concatenate(([True], np.diff(idx) > min_sep))]
            return [(int(i), float(np.clip(0.35 + 0.65 * (sig[i] / max(mx, 1e-9)), 0.1, 1.0))) for i in idx]

        out: list[dict] = []
        for role, sig, flr, ratio in (
            ("transient_attack", atk_sig, 0.10, 0.25),
            ("p_center", de_dt, 0.005, 0.32),
            ("harmonic_change", harm_nov, 0.05, 0.35),
            ("release", rel_sig, 0.008, 0.32),
        ):
            for k, conf in _peaks(sig, flr, ratio):
                off = _parabolic_offset(sig, k)
                exact_sample = s0 + (k + off) * hop
                at_us = int(round((exact_sample * US_PER_SEC) / float(sr)))
                at_us = max(lo_us, min(hi_us, at_us))
                out.append(
                    {
                        "role": role,
                        "atUs": at_us,
                        "confidence": round(conf, 4),
                    }
                )

        # Deduplicate landmarks within 6 ms of the same role, keeping higher confidence.
        out.sort(key=lambda item: (-item["confidence"], item["atUs"]))
        deduped: list[dict] = []
        for item in out:
            if any(
                existing["role"] == item["role"] and abs(existing["atUs"] - item["atUs"]) < 6_000
                for existing in deduped
            ):
                continue
            deduped.append(item)
            if len(deduped) >= 12:
                break
        deduped.sort(key=lambda item: (-item["confidence"], item["atUs"]))
        return deduped

    def suggest_bar_snaps(
        self,
        audio_path: str,
        *,
        bar_kind: str,
        at_us: int,
        sound_start_us: int | None = None,
        sound_end_us: int | None = None,
        max_before: int = 2,
        max_after: int = 2,
        window_us: int = 300_000,
        audio_hash: str | None = None,
    ) -> list[dict]:
        if bar_kind not in ("sound_start", "sound_end", "beat", "boundary"):
            raise ValueError(f"Unsupported bar_kind: {bar_kind!r}")
        track = self._get_track(audio_path, audio_hash=audio_hash)
        dur = max(1, int(track.duration_us))
        origin_us = max(0, min(dur, int(at_us)))
        win = max(1_000, int(window_us))
        lms = self.suggest_landmarks(
            audio_path,
            start_us=max(0, origin_us - win),
            end_us=min(dur, origin_us + win),
            audio_hash=audio_hash,
        )
        allowed_map = {
            "sound_start": ("transient_attack", "p_center", "harmonic_change"),
            "sound_end": ("release", "harmonic_change", "transient_attack"),
            "beat": ("transient_attack", "p_center", "harmonic_change"),
            "boundary": ("harmonic_change", "transient_attack", "release", "p_center"),
        }
        allowed = set(allowed_map[bar_kind])
        lo_bound = 0
        hi_bound = dur
        if bar_kind == "sound_start" and sound_end_us is not None:
            hi_bound = min(hi_bound, max(0, int(sound_end_us) - 1))
        elif bar_kind == "sound_end" and sound_start_us is not None:
            lo_bound = max(lo_bound, min(dur, int(sound_start_us) + 1))

        before_pool = [
            lm
            for lm in lms
            if lm["role"] in allowed and lo_bound <= int(lm["atUs"]) < origin_us and origin_us - int(lm["atUs"]) <= win
        ]
        after_pool = [
            lm
            for lm in lms
            if lm["role"] in allowed and origin_us < int(lm["atUs"]) <= hi_bound and int(lm["atUs"]) - origin_us <= win
        ]

        def _pick(pool: list[dict], limit: int, direction: str) -> list[dict]:
            chosen: list[dict] = []
            for cand in sorted(pool, key=lambda x: (-float(x["confidence"]), abs(int(x["atUs"]) - origin_us))):
                t_c = int(cand["atUs"])
                if any(abs(int(existing["atUs"]) - t_c) < 15_000 for existing in chosen):
                    continue
                role_s = str(cand["role"])
                lbl = (
                    ("Prev attack" if direction == "before" else "Attack transient")
                    if role_s == "transient_attack"
                    else ("Decay end" if direction == "before" else "Release tail")
                    if role_s == "release"
                    else "Swell entry"
                    if role_s == "p_center"
                    else "Chord change"
                )
                chosen.append(
                    {
                        "atUs": t_c,
                        "deltaUs": int(t_c - origin_us),
                        "direction": direction,
                        "role": role_s,
                        "semanticLabel": lbl,
                        "confidence": round(float(cand["confidence"]), 4),
                    }
                )
                if len(chosen) >= max(0, int(limit)):
                    break
            chosen.sort(key=lambda x: abs(int(x["deltaUs"])))
            return chosen

        return _pick(before_pool, max_before, "before") + _pick(after_pool, max_after, "after")

    def _estimate_span_and_anchors(
        self,
        env: np.ndarray,
        s0: int,
        hop: int,
        sr: int,
        click_us: int,
        win_start_us: int,
        win_end_us: int,
        clamped_start_us: int | None,
        clamped_end_us: int | None,
        dur_us: int,
        is_percussive: bool,
    ) -> tuple[int, int, str, list[dict]]:
        n_frames = env.size
        if n_frames == 0:
            st_us = clamped_start_us if clamped_start_us is not None else max(0, min(dur_us - 10_000, click_us))
            en_us = clamped_end_us if clamped_end_us is not None else min(dur_us, st_us + 180_000)
            if en_us <= st_us:
                en_us = min(dur_us, st_us + 10_000)
            return st_us, en_us, "estimated", [{"role": "transient_attack", "atUs": st_us, "confidence": 0.7}]

        click_sample = _us_to_sample(click_us, sr)
        center_f = int(np.clip(round((click_sample - s0) / float(hop)), 0, n_frames - 1))
        search_r = max(2, int(round((0.09 if is_percussive else 0.16) * sr / hop)))
        lo_f = max(0, center_f - search_r)
        hi_f = min(n_frames, center_f + search_r + 1)
        peak_f = lo_f + int(np.argmax(env[lo_f:hi_f]))
        peak_val = max(float(env[peak_f]), float(env.max()) * 0.25, 1e-9)

        # Walk backward to onset floor (~14% of peak), allowing sustained chords up to 1.65s before click_us!
        onset_thr = 0.14 * peak_val
        start_f = peak_f
        max_back = max(3, int(round((0.12 if is_percussive else 1.65) * sr / hop)))
        while start_f > max(0, peak_f - max_back) and env[start_f - 1] > onset_thr:
            if is_percussive and env[start_f - 1] > env[start_f] * 1.18 and start_f < peak_f - 2:
                break
            start_f -= 1

        # Walk forward to release/decay (~16% of peak).
        rel_thr = (0.18 if is_percussive else 0.15) * peak_val
        end_f = peak_f + 1
        max_fwd = max(4, int(round((0.28 if is_percussive else 1.85) * sr / hop)))
        reached_drop = False
        while end_f < min(n_frames - 1, peak_f + max_fwd):
            if env[end_f] <= rel_thr:
                reached_drop = True
                break
            end_f += 1

        raw_start_us = _sample_to_us(s0 + start_f * hop, sr)
        raw_end_us = _sample_to_us(s0 + end_f * hop, sr)
        start_us = clamped_start_us if clamped_start_us is not None else max(win_start_us, raw_start_us)
        end_us = clamped_end_us if clamped_end_us is not None else min(win_end_us, raw_end_us)

        start_us = max(0, min(dur_us - 5_000, int(start_us)))
        min_len = 35_000 if is_percussive else 65_000
        if clamped_end_us is None and end_us - start_us < min_len:
            end_us = min(dur_us, start_us + min_len)
        if end_us <= start_us:
            end_us = min(dur_us, start_us + max(1_000, min(10_000, dur_us - start_us)))

        if clamped_end_us is not None or reached_drop:
            end_kind = "observed"
        elif end_us >= win_end_us - 5_000:
            end_kind = "right_censored"
        else:
            end_kind = "estimated"

        peak_us = _sample_to_us(s0 + peak_f * hop, sr)
        atk_us = max(start_us, min(end_us, raw_start_us if is_percussive else peak_us))
        primary_role = "transient_attack" if is_percussive else "p_center"
        anchors: list[dict] = [
            {
                "role": primary_role,
                "atUs": int(max(start_us, min(end_us, start_us if is_percussive else atk_us))),
                "confidence": 0.90 if is_percussive else 0.84,
            }
        ]
        if end_kind == "observed" and end_us - anchors[0]["atUs"] >= 15_000:
            anchors.append(
                {
                    "role": "release",
                    "atUs": int(end_us),
                    "confidence": 0.78,
                }
            )
        return start_us, end_us, end_kind, anchors

    def _compute_characteristics(
        self,
        mag: np.ndarray,
        freq_weights: np.ndarray | None,
        freqs: np.ndarray,
        s0: int,
        hop: int,
        sr: int,
        start_us: int,
        end_us: int,
    ) -> dict:
        if mag.shape[0] == 0:
            return {"pitchHz": None, "brightness": 0.5, "loudnessDb": -36.0}
        f0 = max(0, int(math.floor((_us_to_sample(start_us, sr) - s0) / float(hop))))
        f1 = min(mag.shape[0], max(f0 + 1, int(math.ceil((_us_to_sample(end_us, sr) - s0) / float(hop)))))
        sub = mag[f0:f1]
        if freq_weights is not None:
            sub = sub * freq_weights[None, :]
        mean_spec = sub.mean(axis=0) + 1e-12
        total_e = float(np.sum(mean_spec**2))
        rms = math.sqrt(total_e / max(1, mean_spec.size))
        loudness_db = round(float(np.clip(20.0 * math.log10(max(rms, 1e-6)), -72.0, 0.0)), 2)
        centroid = float(np.sum(freqs * mean_spec) / max(float(np.sum(mean_spec)), 1e-12))
        brightness = round(float(np.clip(centroid / max(sr * 0.22, 1000.0), 0.0, 1.0)), 4)

        musical = (freqs >= 45.0) & (freqs <= 4200.0)
        pitch_hz: float | None = None
        if np.any(musical):
            m_spec = mean_spec[musical]
            m_freqs = freqs[musical]
            pk_idx = int(np.argmax(m_spec))
            pk_val = float(m_spec[pk_idx])
            med_val = float(np.median(m_spec))
            if pk_val > max(1e-6, 2.6 * med_val):
                pitch_hz = round(float(m_freqs[pk_idx]), 2)
        return {
            "pitchHz": pitch_hz,
            "brightness": brightness,
            "loudnessDb": loudness_db,
        }

    def _build_harmonic_comb_weights(
        self,
        freqs: np.ndarray,
        f0_hz: float,
        bandwidth_ratio: float = 0.055,
        max_harmonics: int = 7,
    ) -> np.ndarray:
        weights = np.zeros_like(freqs, dtype=np.float64)
        for h in range(1, max_harmonics + 1):
            center = f0_hz * h
            if center >= freqs[-1]:
                break
            sigma = max(18.0, center * bandwidth_ratio)
            weights = np.maximum(weights, np.exp(-0.5 * ((freqs - center) / sigma) ** 2) * (0.94 ** (h - 1)))
        return np.clip(weights, 0.0, 1.0)

    def _build_band_weights(self, freqs: np.ndarray, lo_hz: float, hi_hz: float) -> np.ndarray:
        w = np.zeros_like(freqs, dtype=np.float64)
        inside = (freqs >= lo_hz) & (freqs <= hi_hz)
        w[inside] = 1.0
        # Soft cosine shoulders so ISTFT never rings.
        if lo_hz > 20.0:
            skirt = max(25.0, 0.25 * lo_hz)
            m = (freqs >= lo_hz - skirt) & (freqs < lo_hz)
            w[m] = 0.5 * (1.0 + np.cos(np.pi * (lo_hz - freqs[m]) / skirt))
        if hi_hz < freqs[-1]:
            skirt = max(60.0, 0.22 * hi_hz)
            m = (freqs > hi_hz) & (freqs <= hi_hz + skirt)
            w[m] = 0.5 * (1.0 + np.cos(np.pi * (freqs[m] - hi_hz) / skirt))
        return np.clip(w, 0.0, 1.0)

    def guess_sounds(
        self,
        audio_path: str,
        *,
        click_us: int,
        window_start_us: int | None = None,
        window_end_us: int | None = None,
        clamped_start_us: int | None = None,
        clamped_end_us: int | None = None,
        accepted_sounds: list[dict] | None = None,
        rejected_candidate_ids: list[str] | None = None,
        parent_candidate_id: str | None = None,
        refine_mode: str | None = None,
        audio_hash: str | None = None,
    ) -> dict:
        started = time.perf_counter()
        track = self._get_track(audio_path, audio_hash=audio_hash)
        sr = track.sample_rate
        n_total = int(track.pcm.shape[0])
        dur_us = track.duration_us

        q_click_us = max(0, min(dur_us - 1, int(click_us)))
        w_start_us = (
            max(0, min(dur_us - 1, int(window_start_us)))
            if window_start_us is not None
            else max(0, q_click_us - 1_600_000)
        )
        w_end_us = (
            max(w_start_us + 1, min(dur_us, int(window_end_us)))
            if window_end_us is not None
            else min(dur_us, max(w_start_us + 50_000, q_click_us + 2_200_000))
        )

        n_fft = 2048 if sr >= 32000 else 1024
        hop = n_fft // 4
        s0 = _us_to_sample(w_start_us, sr, n_total)
        s1 = _us_to_sample(w_end_us, sr, n_total)
        if s1 - s0 < 64:
            s0 = max(0, min(n_total - 64, s0))
            s1 = min(n_total, s0 + max(64, int(0.1 * sr)))

        mono = track.pcm[s0:s1].mean(axis=1, dtype=np.float64)
        padded = np.pad(mono, n_fft // 2)
        n_frames = 1 + max(0, (padded.size - n_fft) // hop)
        frames = sliding_window_view(padded, n_fft)[: n_frames * hop : hop]
        spec = np.fft.rfft(frames * np.hanning(n_fft), axis=1)
        mag = np.abs(spec)
        freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)

        harm_mag = _median_2d(mag, 15, axis=0).astype(np.float64)
        perc_mag = _median_2d(mag, 15, axis=1).astype(np.float64)
        denom = harm_mag**2 + perc_mag**2 + 1e-18
        mask_perc = (perc_mag**2) / denom
        mask_harm = (harm_mag**2) / denom

        # Subtract rejected candidates (Peel / Not This) and overlapping accepted sounds!
        rejected_ids = tuple(dict.fromkeys(str(cid) for cid in (rejected_candidate_ids or []) if cid))
        peel_suppression = np.zeros((n_frames, freqs.size), dtype=np.float64)

        for r_id in rejected_ids:
            rc = self._get_candidate(r_id)
            if rc is not None:
                rf0 = max(0, int(math.floor((_us_to_sample(rc.start_us, sr) - s0) / float(hop))))
                rf1 = min(n_frames, max(rf0 + 1, int(math.ceil((_us_to_sample(rc.end_us, sr) - s0) / float(hop)))))
                comp = (
                    mask_perc[rf0:rf1]
                    if rc.component_mode == "percussive"
                    else mask_harm[rf0:rf1]
                    if rc.component_mode == "harmonic"
                    else np.ones_like(mag[rf0:rf1])
                )
                fw = rc.freq_weights if (rc.freq_weights is not None and rc.freq_weights.size == freqs.size) else np.ones(freqs.size)
                peel_suppression[rf0:rf1] = np.maximum(peel_suppression[rf0:rf1], np.clip(comp * fw[None, :], 0.0, 0.92))

        for acc in accepted_sounds or []:
            a_st = int(acc.get("startUs", 0))
            a_en = int(acc.get("endUs", 0))
            if a_en <= w_start_us or a_st >= w_end_us:
                continue
            src_cid = acc.get("sourceCandidateId")
            af0 = max(0, int(math.floor((_us_to_sample(a_st, sr) - s0) / float(hop))))
            af1 = min(n_frames, max(af0 + 1, int(math.ceil((_us_to_sample(a_en, sr) - s0) / float(hop)))))
            rc = self._get_candidate(str(src_cid)) if src_cid else None
            if rc is not None and rc.freq_weights is not None and rc.freq_weights.size == freqs.size:
                peel_suppression[af0:af1] = np.maximum(peel_suppression[af0:af1], 0.85 * rc.freq_weights[None, :])
            else:
                chars = acc.get("characteristics") or {}
                p_hz = chars.get("pitchHz")
                if isinstance(p_hz, (int, float)) and p_hz > 30.0:
                    fw = self._build_harmonic_comb_weights(freqs, float(p_hz))
                    peel_suppression[af0:af1] = np.maximum(peel_suppression[af0:af1], 0.78 * fw[None, :])

        # Defeasible discovery weighting: never annihilate rejected candidates below 0.35 audibility floor!
        work_gain = np.clip(1.0 - 0.65 * peel_suppression, 0.35, 1.0)
        work_mag = mag * work_gain
        work_perc = work_mag * np.sqrt(mask_perc)
        work_harm = work_mag * np.sqrt(mask_harm)
        raw_perc = mag * np.sqrt(mask_perc)
        raw_harm = mag * np.sqrt(mask_harm)

        probe_tag = uuid.uuid4().hex[:8]
        versions: list[dict] = []

        def _make_item(
            slug: str,
            label: str,
            comp_mode: str,
            fw: np.ndarray | None,
            env_1d: np.ndarray,
            is_perc: bool,
            can_split: bool,
        ) -> tuple[dict, _StoredCandidate]:
            cid = f"cand_{probe_tag}_{slug}"
            st_u, en_u, end_kind, anchors = self._estimate_span_and_anchors(
                env_1d,
                s0,
                hop,
                sr,
                q_click_us,
                w_start_us,
                w_end_us,
                clamped_start_us,
                clamped_end_us,
                dur_us,
                is_percussive=is_perc,
            )
            src_mag = raw_perc if comp_mode == "percussive" else raw_harm if comp_mode == "harmonic" else mag
            chars = self._compute_characteristics(src_mag, fw, freqs, s0, hop, sr, st_u, en_u)
            p_hz_val = chars.get("pitchHz")
            src_role = (
                "percussive"
                if is_perc
                else "bass"
                if (isinstance(p_hz_val, (int, float)) and p_hz_val < 165.0)
                else "harmony"
                if comp_mode == "compound"
                else "vocal_lead"
            )
            stored = _StoredCandidate(
                candidate_id=cid,
                audio_path=track.path,
                audio_hash=track.audio_hash,
                label=label,
                kind="single",
                component_mode=comp_mode,
                freq_weights=fw,
                n_fft=n_fft,
                start_us=st_u,
                end_us=en_u,
                end_kind=end_kind,
                anchors=anchors,
                characteristics=chars,
                can_split_sublayers=can_split,
                excluded_candidate_ids=rejected_ids,
                source_role=src_role,
            )
            self._store_candidate(stored)
            item_dict = {
                "candidateId": cid,
                "sourceRole": src_role,
                "label": label,
                "startUs": st_u,
                "endUs": en_u,
                "endKind": end_kind,
                "anchors": anchors,
                "characteristics": chars,
                "canSplitSublayers": can_split,
            }
            return item_dict, stored

        # Discover top distinct harmonic spectral peaks around click_us.
        click_f = int(np.clip(round((_us_to_sample(q_click_us, sr) - s0) / float(hop)), 0, max(0, n_frames - 1)))
        f_lo = max(0, click_f - max(2, int(round(0.05 * sr / hop))))
        f_hi = min(n_frames, click_f + max(4, int(round(0.18 * sr / hop))))
        local_harm_profile = work_harm[f_lo:f_hi].mean(axis=0) if f_hi > f_lo else work_harm.mean(axis=0)

        def _pick_distinct_voices(base_weights: np.ndarray | None = None, max_voices: int = 3) -> list[tuple[float, np.ndarray, str]]:
            prof = local_harm_profile.copy()
            if base_weights is not None and base_weights.size == prof.size:
                prof *= base_weights
            valid = (freqs >= 45.0) & (freqs <= 4500.0)
            if not np.any(valid) or float(prof[valid].max()) <= 1e-8:
                # Fall back to low / mid / upper band split.
                return [
                    (110.0, self._build_band_weights(freqs, 30.0, 260.0), "Low register voice"),
                    (520.0, self._build_band_weights(freqs, 260.0, 1600.0), "Mid register voice"),
                    (2400.0, self._build_band_weights(freqs, 1600.0, min(8000.0, sr * 0.45)), "Upper register voice"),
                ][:max_voices]

            work_p = prof.copy()
            work_p[~valid] = 0.0
            picked: list[tuple[float, np.ndarray, str]] = []
            for v_idx in range(max_voices):
                b_i = int(np.argmax(work_p))
                if work_p[b_i] <= 1e-8:
                    break
                hz = float(freqs[b_i])
                comb = self._build_harmonic_comb_weights(freqs, hz, bandwidth_ratio=0.05, max_harmonics=6)
                note_tag = _note_label_for_hz(hz)
                role_prefix = (
                    "Low harmonic voice"
                    if hz < 240.0
                    else "Mid harmonic voice"
                    if hz < 950.0
                    else "Upper harmonic voice"
                )
                lbl = f"{role_prefix} ({note_tag})" if note_tag else role_prefix
                picked.append((hz, comb, lbl))
                # Suppress fundamental & harmonics so next voice finds an independent chord tone!
                work_p *= np.clip(1.0 - 0.92 * comb, 0.0, 1.0)
                suppress_near = np.abs(freqs - hz) < max(35.0, 0.14 * hz)
                work_p[suppress_near] = 0.0

            picked.sort(key=lambda item: item[0])
            if len(picked) < 2:
                return [
                    (130.0, self._build_band_weights(freqs, 35.0, 300.0), "Low register voice"),
                    (660.0, self._build_band_weights(freqs, 300.0, 2200.0), "Mid register voice"),
                ]
            return picked

        # Mode A: Split sub-layers of a parent candidate!
        parent = self._get_candidate(parent_candidate_id) if parent_candidate_id else None
        if refine_mode == "split_sublayers" and parent is not None:
            voices = _pick_distinct_voices(parent.freq_weights, max_voices=3)
            voice_items: list[dict] = []
            child_ids: list[str] = []
            for idx, (_hz, v_weights, v_label) in enumerate(voices):
                v_env = np.sqrt(np.sum((work_harm * work_harm) * v_weights[None, :], axis=1) + 1e-18)
                v_item, _ = _make_item(
                    f"sub_{idx + 1}",
                    v_label,
                    "harmonic" if parent.component_mode != "percussive" else "percussive",
                    v_weights,
                    v_env,
                    is_perc=(parent.component_mode == "percussive"),
                    can_split=False,
                )
                voice_items.append(v_item)
                child_ids.append(v_item["candidateId"])

            grp_st = min(it["startUs"] for it in voice_items)
            grp_en = max(it["endUs"] for it in voice_items)
            union_cid = f"cand_{probe_tag}_chord_union"
            union_weights = np.clip(np.max(np.stack([v[1] for v in voices], axis=0), axis=0), 0.0, 1.0)
            self._store_candidate(
                _StoredCandidate(
                    candidate_id=union_cid,
                    audio_path=track.path,
                    audio_hash=track.audio_hash,
                    label="Split sub-layer voices",
                    kind="chord_split",
                    component_mode=parent.component_mode,
                    freq_weights=union_weights,
                    n_fft=n_fft,
                    start_us=grp_st,
                    end_us=grp_en,
                    end_kind="estimated",
                    anchors=voice_items[0]["anchors"],
                    characteristics=voice_items[0]["characteristics"],
                    can_split_sublayers=False,
                    child_candidate_ids=tuple(child_ids),
                    excluded_candidate_ids=rejected_ids,
                )
            )
            versions.append(
                {
                    "versionId": f"ver_{probe_tag}_split_group",
                    "sourceRole": "harmony",
                    "label": f"Split into {len(voice_items)} voices",
                    "kind": "chord_split",
                    "confidence": 0.88,
                    "auditionCandidateId": union_cid,
                    "startUs": grp_st,
                    "endUs": grp_en,
                    "items": voice_items,
                }
            )
            for idx, v_item in enumerate(voice_items):
                versions.append(
                    {
                        "versionId": f"ver_{probe_tag}_sub_{idx + 1}",
                        "sourceRole": v_item["sourceRole"],
                        "label": v_item["label"],
                        "kind": "single",
                        "confidence": round(0.84 - 0.05 * idx, 3),
                        "auditionCandidateId": v_item["candidateId"],
                        "startUs": v_item["startUs"],
                        "endUs": v_item["endUs"],
                        "items": [v_item],
                    }
                )

            return {
                "query": {
                    "clickUs": q_click_us,
                    "windowStartUs": w_start_us,
                    "windowEndUs": w_end_us,
                },
                "elapsedMs": round((time.perf_counter() - started) * 1000.0, 3),
                "versions": versions,
            }

        # Standard / Peeled multi-hypothesis sound guessing:
        perc_env = np.sqrt((work_perc**2).sum(axis=1) + 1e-18)
        harm_env = np.sqrt((work_harm**2).sum(axis=1) + 1e-18)
        local_p = float(perc_env[f_lo:f_hi].max()) if f_hi > f_lo else float(perc_env.max())
        local_h = float(harm_env[f_lo:f_hi].max()) if f_hi > f_lo else float(harm_env.max())
        perc_first = local_p >= local_h * 0.92

        voices = _pick_distinct_voices(None, max_voices=3)
        dom_hz, dom_weights, dom_voice_label = voices[0]
        dom_note = _note_label_for_hz(dom_hz)
        harm_label = (
            f"Bass Note ({dom_note})"
            if dom_hz < 140.0 and dom_note
            else f"Sustained Harmony ({dom_note})"
            if dom_note
            else dom_voice_label
        )

        # Low vs high percussive characterization
        low_perc_w = self._build_band_weights(freqs, 25.0, 280.0)
        high_perc_w = self._build_band_weights(freqs, 280.0, min(12000.0, sr * 0.48))
        low_p_e = float(np.sum((work_perc[f_lo:f_hi] * low_perc_w[None, :]) ** 2)) if f_hi > f_lo else 0.0
        hi_p_e = float(np.sum((work_perc[f_lo:f_hi] * high_perc_w[None, :]) ** 2)) if f_hi > f_lo else 0.0
        perc_label = "Drum / Kick" if low_p_e > hi_p_e * 1.15 else "Snare / Percussive Hit"

        perc_item, _ = _make_item(
            "perc",
            perc_label,
            "percussive",
            None,
            perc_env,
            is_perc=True,
            can_split=True,
        )
        dom_harm_env = np.sqrt(np.sum((work_harm * work_harm) * dom_weights[None, :], axis=1) + 1e-18)
        harm_item, _ = _make_item(
            "harm",
            harm_label,
            "harmonic",
            dom_weights,
            dom_harm_env,
            is_perc=False,
            can_split=True,
        )

        ordered_singles = (
            [(perc_item, 0.91), (harm_item, 0.85)]
            if perc_first
            else [(harm_item, 0.91), (perc_item, 0.84)]
        )
        for idx, (s_item, conf) in enumerate(ordered_singles):
            versions.append(
                {
                    "versionId": f"ver_{probe_tag}_s{idx + 1}",
                    "sourceRole": s_item["sourceRole"],
                    "label": s_item["label"],
                    "kind": "single",
                    "confidence": conf,
                    "auditionCandidateId": s_item["candidateId"],
                    "startUs": s_item["startUs"],
                    "endUs": s_item["endUs"],
                    "items": [s_item],
                }
            )

        # Secondary harmonic voice (e.g., upper lead / inner voice) so Other Source cycles cleanly
        if len(voices) >= 2:
            sec_hz, sec_weights, sec_lbl = voices[1]
            sec_env = np.sqrt(np.sum((work_harm * work_harm) * sec_weights[None, :], axis=1) + 1e-18)
            sec_item, _ = _make_item(
                "harm_secondary",
                sec_lbl,
                "harmonic",
                sec_weights,
                sec_env,
                is_perc=False,
                can_split=False,
            )
            versions.append(
                {
                    "versionId": f"ver_{probe_tag}_s3",
                    "sourceRole": sec_item["sourceRole"],
                    "label": sec_item["label"],
                    "kind": "single",
                    "confidence": 0.81,
                    "auditionCandidateId": sec_item["candidateId"],
                    "startUs": sec_item["startUs"],
                    "endUs": sec_item["endUs"],
                    "items": [sec_item],
                }
            )

        # Multi-voice chord_split OfferGroup
        chord_items: list[dict] = []
        chord_cids: list[str] = []
        for idx, (_hz, vw, v_lbl) in enumerate(voices):
            venv = np.sqrt(np.sum((work_harm * work_harm) * vw[None, :], axis=1) + 1e-18)
            ci, _ = _make_item(
                f"chord_{idx + 1}",
                v_lbl,
                "harmonic",
                vw,
                venv,
                is_perc=False,
                can_split=False,
            )
            chord_items.append(ci)
            chord_cids.append(ci["candidateId"])

        c_st = min(it["startUs"] for it in chord_items)
        c_en = max(it["endUs"] for it in chord_items)
        chord_union_cid = f"cand_{probe_tag}_chord_all"
        chord_union_w = np.clip(np.max(np.stack([v[1] for v in voices], axis=0), axis=0), 0.0, 1.0)
        self._store_candidate(
            _StoredCandidate(
                candidate_id=chord_union_cid,
                audio_path=track.path,
                audio_hash=track.audio_hash,
                label="Chord Voices",
                kind="chord_split",
                component_mode="harmonic",
                freq_weights=chord_union_w,
                n_fft=n_fft,
                start_us=c_st,
                end_us=c_en,
                end_kind="estimated",
                anchors=chord_items[0]["anchors"],
                characteristics=chord_items[0]["characteristics"],
                can_split_sublayers=False,
                child_candidate_ids=tuple(chord_cids),
                excluded_candidate_ids=rejected_ids,
                source_role="harmony",
            )
        )
        versions.append(
            {
                "versionId": f"ver_{probe_tag}_chord",
                "sourceRole": "harmony",
                "label": f"Chord Voices ({len(chord_items)} parts)",
                "kind": "chord_split",
                "confidence": 0.79,
                "auditionCandidateId": chord_union_cid,
                "startUs": c_st,
                "endUs": c_en,
                "items": chord_items,
            }
        )

        # Cohesive sustained chord / full stack
        tot_env = np.sqrt((work_mag**2).sum(axis=1) + 1e-18)
        comp_item, _ = _make_item(
            "compound",
            "Sustained Chord + Attack",
            "compound",
            None,
            tot_env,
            is_perc=False,
            can_split=True,
        )
        versions.append(
            {
                "versionId": f"ver_{probe_tag}_compound",
                "sourceRole": "harmony",
                "label": comp_item["label"],
                "kind": "compound",
                "confidence": 0.76,
                "auditionCandidateId": comp_item["candidateId"],
                "startUs": comp_item["startUs"],
                "endUs": comp_item["endUs"],
                "items": [comp_item],
            }
        )

        # Defeasible re-ranking against rejected_ids so "Other Source / Not This" surfaces alternatives cleanly!
        if rejected_ids:
            rej_objs = [r for r in (self._get_candidate(rid) for rid in rejected_ids) if r is not None]
            for ver in versions:
                vc = self._get_candidate(str(ver["auditionCandidateId"]))
                if vc is None:
                    continue
                pen = 1.0
                for idx_r, rc in enumerate(rej_objs):
                    same_lbl = vc.label == rc.label
                    same_mode = vc.component_mode == rc.component_mode and (vc.freq_weights is None or rc.freq_weights is None)
                    fw_sim = 0.0
                    if vc.freq_weights is not None and rc.freq_weights is not None and vc.freq_weights.size == rc.freq_weights.size:
                        denom_fw = float(np.linalg.norm(vc.freq_weights) * np.linalg.norm(rc.freq_weights)) + 1e-9
                        fw_sim = float(np.dot(vc.freq_weights, rc.freq_weights)) / denom_fw
                    if same_lbl or same_mode or fw_sim > 0.65:
                        pen *= 0.42 if idx_r == len(rej_objs) - 1 else 0.62
                ver["confidence"] = round(max(0.14, float(ver["confidence"]) * pen), 3)

        versions.sort(key=lambda v: -float(v["confidence"]))
        versions = versions[:5]

        return {
            "query": {
                "clickUs": q_click_us,
                "windowStartUs": w_start_us,
                "windowEndUs": w_end_us,
            },
            "elapsedMs": round((time.perf_counter() - started) * 1000.0, 3),
            "versions": versions,
        }

    def refit_sound_span(
        self,
        audio_path: str,
        *,
        sound_id: str,
        start_us: int,
        end_us: int,
        source_candidate_id: str | None = None,
        accepted_sounds: list[dict] | None = None,
        audio_hash: str | None = None,
    ) -> dict:
        started = time.perf_counter()
        _ = accepted_sounds
        track = self._get_track(audio_path, audio_hash=audio_hash)
        sr = track.sample_rate
        n_total = int(track.pcm.shape[0])
        dur_us = track.duration_us

        st_us = max(0, min(dur_us - 1_000, int(start_us)))
        en_us = max(st_us + 1_000, min(dur_us, int(end_us)))

        src = self._get_candidate(source_candidate_id) if source_candidate_id else None
        if src is None:
            src = self._get_candidate(sound_id)

        n_fft = src.n_fft if src is not None else (2048 if sr >= 32000 else 1024)
        hop = n_fft // 4
        s0 = _us_to_sample(st_us, sr, n_total)
        s1 = _us_to_sample(en_us, sr, n_total)
        if s1 - s0 < 16:
            s1 = min(n_total, s0 + 16)

        mono = track.pcm[s0:s1].mean(axis=1, dtype=np.float64)
        padded = np.pad(mono, n_fft // 2)
        n_frames = 1 + max(0, (padded.size - n_fft) // hop)
        frames = sliding_window_view(padded, n_fft)[: n_frames * hop : hop]
        mag = np.abs(np.fft.rfft(frames * np.hanning(n_fft), axis=1))
        freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)

        comp_mode = src.component_mode if src is not None else "compound"
        fw = src.freq_weights if (src is not None and src.freq_weights is not None and src.freq_weights.size == freqs.size) else None
        label = src.label if src is not None else "Localized sound"
        can_split = src.can_split_sublayers if src is not None else True

        chars = self._compute_characteristics(mag, fw, freqs, s0, hop, sr, st_us, en_us)

        # Re-localize anchors strictly inside [st_us, en_us].
        landmarks = self.suggest_landmarks(
            audio_path,
            start_us=st_us,
            end_us=en_us,
            audio_hash=audio_hash,
        )
        anchors: list[dict] = []
        atk_cand = next(
            (lm for lm in landmarks if lm["role"] in ("transient_attack", "p_center") and lm["atUs"] <= st_us + 80_000),
            None,
        )
        if atk_cand is not None:
            anchors.append(
                {
                    "role": atk_cand["role"],
                    "atUs": int(max(st_us, min(en_us, atk_cand["atUs"]))),
                    "confidence": float(atk_cand["confidence"]),
                }
            )
        else:
            anchors.append(
                {
                    "role": "transient_attack" if comp_mode == "percussive" else "p_center",
                    "atUs": st_us,
                    "confidence": 0.85,
                }
            )

        if en_us - st_us >= 15_000:
            anchors.append({"role": "release", "atUs": en_us, "confidence": 0.85})

        src_role = src.source_role if src is not None else ("percussive" if comp_mode == "percussive" else "vocal_lead")
        new_cid = f"cand_refit_{uuid.uuid4().hex[:10]}"
        stored = _StoredCandidate(
            candidate_id=new_cid,
            audio_path=track.path,
            audio_hash=track.audio_hash,
            label=label,
            kind=src.kind if src is not None else "single",
            component_mode=comp_mode,
            freq_weights=fw,
            n_fft=n_fft,
            start_us=st_us,
            end_us=en_us,
            end_kind="observed",
            anchors=anchors,
            characteristics=chars,
            can_split_sublayers=can_split,
            excluded_candidate_ids=src.excluded_candidate_ids if src is not None else (),
            source_role=src_role,
        )
        self._store_candidate(stored)

        return {
            "soundId": sound_id,
            "candidateId": new_cid,
            "auditionCandidateId": new_cid,
            "sourceRole": src_role,
            "label": label,
            "startUs": st_us,
            "endUs": en_us,
            "endKind": "observed",
            "anchors": anchors,
            "characteristics": chars,
            "canSplitSublayers": can_split,
            "elapsedMs": round((time.perf_counter() - started) * 1000.0, 3),
        }

    def _synthesize_candidate_solo_slice(
        self,
        sub_pcm: np.ndarray,
        sr: int,
        cand: _StoredCandidate,
        sound_rel_s0: int,
        sound_rel_s1: int,
    ) -> np.ndarray:
        """Synthesize isolated stereo solo signal on ``sub_pcm`` with smooth cosine span gating."""
        n_samples, n_channels = sub_pcm.shape
        if n_samples == 0 or sound_rel_s1 <= sound_rel_s0:
            return np.zeros_like(sub_pcm, dtype=np.float64)

        n_fft = cand.n_fft
        hop = n_fft // 4
        window = np.hanning(n_fft)
        win_sq = window**2

        padded_len = n_samples + 2 * n_fft + hop
        frame_count = 1 + max(0, (padded_len - n_fft) // hop)
        weight = np.zeros(padded_len, dtype=np.float64)
        for idx in range(frame_count):
            st = idx * hop
            weight[st : st + n_fft] += win_sq
        denom_w = np.maximum(weight, 1e-8)

        # Build suppression frequency weights from any peeled/excluded candidates
        excl_w = np.zeros(n_fft // 2 + 1, dtype=np.float64)
        for ex_id in cand.excluded_candidate_ids:
            ex_c = self._get_candidate(ex_id)
            if ex_c is not None and ex_c.freq_weights is not None and ex_c.freq_weights.size == excl_w.size:
                excl_w = np.maximum(excl_w, 0.88 * ex_c.freq_weights)

        solo = np.zeros((n_samples, n_channels), dtype=np.float64)
        for ch in range(n_channels):
            padded = np.pad(sub_pcm[:, ch].astype(np.float64), (n_fft, n_fft + hop))
            frames = sliding_window_view(padded, n_fft)[::hop]
            spec = np.fft.rfft(frames * window, axis=1)
            mag = np.abs(spec)

            if cand.component_mode in ("percussive", "harmonic", "contrastive"):
                harm = _median_2d(mag, 15, axis=0).astype(np.float64)
                perc = _median_2d(mag, 15, axis=1).astype(np.float64)
                d = harm**2 + perc**2 + 1e-18
                tf_mask = (
                    (perc**2) / d
                    if cand.component_mode in ("percussive", "contrastive")
                    else (harm**2) / d
                )
            else:
                tf_mask = np.ones_like(mag, dtype=np.float64)

            if cand.freq_weights is not None and cand.freq_weights.size == spec.shape[1]:
                tf_mask = tf_mask * cand.freq_weights[None, :]
            if np.any(excl_w > 0):
                tf_mask = tf_mask * np.clip(1.0 - 0.55 * excl_w[None, :], 0.38, 1.0)

            pieces = np.fft.irfft(spec * tf_mask, n=n_fft, axis=1) * window
            sig = np.zeros(padded.size, dtype=np.float64)
            for idx, piece in enumerate(pieces):
                st = idx * hop
                sig[st : st + n_fft] += piece
            restored = (sig / denom_w)[n_fft : n_fft + n_samples]
            solo[:, ch] = restored

        # Apply smooth raised-cosine span gate strictly over [sound_rel_s0, sound_rel_s1].
        gate = np.zeros(n_samples, dtype=np.float64)
        g0 = max(0, min(n_samples, sound_rel_s0))
        g1 = max(g0, min(n_samples, sound_rel_s1))
        span_len = g1 - g0
        if span_len > 0:
            env = np.ones(span_len, dtype=np.float64)
            fade = min(span_len // 2, max(1, int(round(0.0025 * sr))))
            if fade > 1:
                ramp = 0.5 * (1.0 - np.cos(np.pi * np.arange(fade) / float(fade)))
                env[:fade] = ramp
                env[-fade:] = ramp[::-1]
            gate[g0:g1] = env

        gated = solo * gate[:, None]
        if span_len > 0:
            mix_rms = math.sqrt(float(np.mean(sub_pcm[g0:g1] ** 2)) + 1e-18)
            solo_rms = math.sqrt(float(np.mean(gated[g0:g1] ** 2)) + 1e-18)
            if mix_rms > 1e-4 and 1e-7 < solo_rms < 0.18 * mix_rms:
                boost = min(4.0, (0.18 * mix_rms) / solo_rms)
                pk_after = float(np.max(np.abs(gated))) * boost
                if pk_after > 0.94:
                    boost *= 0.94 / pk_after
                gated *= boost
        return gated

    def _synthesize_constructive_pattern(
        self,
        track: _FallbackTrack,
        cand: _StoredCandidate,
    ) -> np.ndarray:
        """Phase-2 constructive unoccluded source pattern synthesis [L_span, C] at native sample rate."""
        sr = track.sample_rate
        n_total = int(track.pcm.shape[0])
        s0 = _us_to_sample(cand.start_us, sr, n_total)
        s1 = max(s0 + 1, _us_to_sample(cand.end_us, sr, n_total))
        span_len = max(1, s1 - s0)
        if cand.synth_pcm is not None and cand.synth_pcm.shape == (span_len, track.channels):
            return cand.synth_pcm

        mix_span = track.pcm[s0:s1].astype(np.float64)
        mix_rms = math.sqrt(float(np.mean(mix_span**2)) + 1e-18)
        loud_db = (cand.characteristics or {}).get("loudnessDb")
        cand_rms = (10.0 ** (float(loud_db) / 20.0)) if isinstance(loud_db, (int, float)) else (0.32 * mix_rms)
        target_rms = min(0.45, max(cand_rms, 0.24 * mix_rms, 0.045 if mix_rms > 1e-4 else 0.0))

        t_sec = np.arange(span_len, dtype=np.float64) / float(sr)
        pitch_hz = (cand.characteristics or {}).get("pitchHz")
        if cand.component_mode == "percussive" and not isinstance(pitch_hz, (int, float)):
            f_inst = 54.0 + 92.0 * np.exp(-t_sec / 0.028)
            phase = 2.0 * np.pi * np.cumsum(f_inst) / float(sr)
            body = np.exp(-t_sec / 0.11) * np.sin(phase) + 0.45 * np.exp(-t_sec / 0.06) * np.sin(2.0 * np.pi * 195.0 * t_sec)
            rng = np.random.default_rng(abs(hash((cand.label, span_len))) & 0xFFFFFFFF)
            air = np.exp(-t_sec / 0.038) * np.concatenate(([0.0], np.diff(rng.standard_normal(span_len))))
            mono_wave = body + 0.35 * air
        else:
            f0 = float(pitch_hz) if isinstance(pitch_hz, (int, float)) and pitch_hz >= 32.0 else 220.0
            max_h = min(20, max(1, int(0.46 * sr / f0)))
            mono_wave = np.zeros(span_len, dtype=np.float64)
            for h in range(1, max_h + 1):
                mono_wave += (0.85 / (h**0.9)) * np.sin(2.0 * np.pi * (f0 * h) * t_sec + 0.31 * h)
            # Smooth occlusion-bridged envelope from local RMS
            win_s = max(16, int(round(0.025 * sr)))
            if span_len >= win_s:
                ker = np.ones(win_s, dtype=np.float64) / float(win_s)
                rms_curve = np.sqrt(np.convolve(np.pad(mix_span.mean(axis=1) ** 2, (win_s // 2, win_s - 1 - win_s // 2), mode="edge"), ker, mode="valid"))
                pk_r = max(float(np.max(rms_curve)), 1e-9)
                mono_wave *= np.maximum(rms_curve / pk_r, 0.35)

        fade = min(span_len // 3, max(4, int(round(0.0025 * sr))))
        if fade > 1:
            ramp = 0.5 * (1.0 - np.cos(np.pi * np.arange(fade) / float(fade)))
            mono_wave[:fade] *= ramp
            mono_wave[-fade:] *= ramp[::-1]

        out = np.repeat(mono_wave[:, None], track.channels, axis=1)
        cur_rms = math.sqrt(float(np.mean(out**2)) + 1e-18)
        if cur_rms > 1e-9 and target_rms > 1e-9:
            out *= target_rms / cur_rms
            pk = float(np.max(np.abs(out)))
            if pk > 0.92:
                out *= 0.92 / pk

        cand.synth_pcm = out.astype(np.float32)
        return cand.synth_pcm

    def reconstruct_sound_pattern(
        self,
        audio_path: str,
        *,
        source_candidate_id: str | None = None,
        candidate_id: str | None = None,
        sound_id: str | None = None,
        start_us: int | None = None,
        end_us: int | None = None,
        accepted_sounds: list[dict] | None = None,
        source_role: str | None = None,
        audio_hash: str | None = None,
    ) -> dict:
        started = time.perf_counter()
        eff_cid = source_candidate_id if source_candidate_id is not None else candidate_id
        track = self._get_track(audio_path, audio_hash=audio_hash)
        cand = self._get_candidate(eff_cid) if eff_cid else None
        if cand is None or (
            start_us is not None
            and end_us is not None
            and (abs(cand.start_us - int(start_us)) > 1_000 or abs(cand.end_us - int(end_us)) > 1_000)
        ):
            s_u = int(start_us) if start_us is not None else (cand.start_us if cand is not None else 0)
            e_u = int(end_us) if end_us is not None else (cand.end_us if cand is not None else min(track.duration_us, s_u + 250_000))
            refit = self.refit_sound_span(
                audio_path,
                sound_id=str(sound_id or eff_cid or "synth"),
                start_us=s_u,
                end_us=e_u,
                source_candidate_id=eff_cid,
                accepted_sounds=accepted_sounds,
                audio_hash=audio_hash,
            )
            cand = self._get_candidate(str(refit["candidateId"]))
            assert cand is not None

        if source_role:
            cand.source_role = source_role
        synth = self._synthesize_constructive_pattern(track, cand)
        synth_rms = math.sqrt(float(np.mean(synth.astype(np.float64) ** 2)) + 1e-18)
        synth_db = round(float(np.clip(20.0 * math.log10(max(synth_rms, 1e-6)), -72.0, 6.0)), 2)
        chars = dict(cand.characteristics or {})
        chars["loudnessDb"] = synth_db

        return {
            "soundId": str(sound_id) if sound_id else None,
            "candidateId": cand.candidate_id,
            "synthCandidateId": cand.candidate_id,
            "auditionCandidateId": cand.candidate_id,
            "sourceRole": cand.source_role,
            "label": cand.label,
            "startUs": cand.start_us,
            "endUs": cand.end_us,
            "endKind": cand.end_kind,
            "anchors": cand.anchors,
            "characteristics": chars,
            "pattern": {
                "kind": "percussive_hit" if cand.source_role == "percussive" else "tonal_note",
                "pitchHz": chars.get("pitchHz"),
                "attackMs": 2.5,
                "decayMs": max(10.0, (cand.end_us - cand.start_us) / 1000.0),
                "subEventsUs": [cand.start_us],
                "audibilityDb": synth_db,
            },
            "hasSynthPattern": True,
            "elapsedMs": round((time.perf_counter() - started) * 1000.0, 3),
        }

    def render_audition_wav(
        self,
        audio_path: str,
        *,
        candidate_id: str,
        mode: str = "solo",
        pad_before_us: int = 150_000,
        pad_after_us: int = 250_000,
        audio_hash: str | None = None,
    ) -> dict:
        if mode not in SOUND_AUDITION_MODES:
            raise ValueError(f"Unsupported audition mode '{mode}'; expected one of {SOUND_AUDITION_MODES}")

        track = self._get_track(audio_path, audio_hash=audio_hash)
        cand = self._get_candidate(candidate_id)
        if cand is None:
            raise KeyError(f"Sound audition candidate is no longer cached: {candidate_id}")

        sr = track.sample_rate
        n_total = int(track.pcm.shape[0])
        dur_us = track.duration_us

        sound_start_us = max(0, min(dur_us - 1, cand.start_us))
        sound_end_us = max(sound_start_us + 1, min(dur_us, cand.end_us))
        slice_start_us = max(0, sound_start_us - max(0, int(pad_before_us)))
        slice_end_us = min(dur_us, sound_end_us + max(0, int(pad_after_us)))

        s0 = _us_to_sample(slice_start_us, sr, n_total)
        s1 = _us_to_sample(slice_end_us, sr, n_total)
        if s1 <= s0:
            s1 = min(n_total, s0 + 1)

        sound_s0 = _us_to_sample(sound_start_us, sr, n_total)
        sound_s1 = max(sound_s0 + 1, _us_to_sample(sound_end_us, sr, n_total))

        mix_slice = track.pcm[s0:s1].astype(np.float64)
        if mode == "mix":
            out = mix_slice
        elif mode == "span":
            out = np.zeros_like(mix_slice, dtype=np.float64)
            rel0 = max(0, min(mix_slice.shape[0], sound_s0 - s0))
            rel1 = max(rel0, min(mix_slice.shape[0], sound_s1 - s0))
            if rel1 > rel0:
                seg = mix_slice[rel0:rel1].copy()
                fade = min((rel1 - rel0) // 3, max(4, int(round(0.002 * sr))))
                if fade > 1:
                    ramp = 0.5 * (1.0 - np.cos(np.pi * np.arange(fade) / float(fade)))
                    seg[:fade] *= ramp[:, None]
                    seg[-fade:] *= ramp[::-1][:, None]
                out[rel0:rel1] = seg
        elif mode == "synth":
            synth_span = self._synthesize_constructive_pattern(track, cand).astype(np.float64)
            out = np.zeros_like(mix_slice, dtype=np.float64)
            ov0 = max(s0, sound_s0)
            ov1 = min(s1, sound_s0 + synth_span.shape[0])
            if ov1 > ov0:
                out[ov0 - s0 : ov1 - s0] = synth_span[ov0 - sound_s0 : ov1 - sound_s0]
        else:
            solo_slice = self._synthesize_candidate_solo_slice(
                mix_slice,
                sr,
                cand,
                sound_rel_s0=sound_s0 - s0,
                sound_rel_s1=sound_s1 - s0,
            )
            out = solo_slice if mode == "solo" else (mix_slice - solo_slice)

        wav_bytes = _encode_wav_float32(out, sr)
        return {
            "wavBytes": wav_bytes,
            "mode": mode,
            "candidateId": candidate_id,
            "startUs": _sample_to_us(s0, sr),
            "endUs": _sample_to_us(s1, sr),
            "soundStartUs": sound_start_us,
            "soundEndUs": sound_end_us,
            "sampleRateHz": sr,
            "sampleCount": int(out.shape[0]),
        }
