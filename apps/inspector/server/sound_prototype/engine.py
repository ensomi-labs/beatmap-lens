"""SoundPrototypeEngine implementing the exact Ensomi model-side interactive sound contract."""

from __future__ import annotations

import math
import time
from typing import Any

import numpy as np
import torch

from .audio_store import AuditionStore, CandidateRecord, TrackCache, TrackEntry
from .decomposition import (
    ProposedSlot,
    _estimate_span_and_anchors,
    build_contrastive_span_slot,
    compute_characteristics,
    decompose_sublayers,
    detect_multif0_klapuri,
    detect_percussive_slots,
    fit_batched_tonal_slots_pytorch,
    synthesize_constructive_pattern_lr,
)
from .landmarks import detect_landmarks_on_pcm
from .stft import (
    HOP_LONG,
    N_FFT_LONG,
    compute_aligned_long_stft,
    encode_wav_float_bytes,
    extract_padded_pcm,
    get_hann_window,
    invert_masked_ms_to_lr_slice,
    ms_to_lr_torch,
    project_candidate_mask_to_grid,
)
from .time_utils import clamp_int, hz_to_note_name, safe_float, sample_to_us, us_to_sample


class SoundPrototypeEngine:
    """Interactive sound-source guessing, multi-round peeling, and sub-5ms span localization."""

    def __init__(
        self,
        *,
        device: str | None = None,
        max_cached_tracks: int = 3,
        max_cached_candidates: int = 256,
    ) -> None:
        if device is not None:
            self.device = torch.device(device)
        elif torch.backends.mps.is_available():
            self.device = torch.device("mps")
        elif torch.cuda.is_available():
            self.device = torch.device("cuda")
        else:
            self.device = torch.device("cpu")

        self._tracks = TrackCache(max_cached_tracks=max_cached_tracks)
        self._audition = AuditionStore(max_cached_candidates=max_cached_candidates)

    def _get_track(self, audio_path: str, audio_hash: str | None) -> TrackEntry:
        return self._tracks.get_or_load(audio_path, audio_hash=audio_hash, device=self.device)

    def prepare_track(self, audio_path: str, *, audio_hash: str | None = None) -> dict[str, Any]:
        track = self._get_track(audio_path, audio_hash=audio_hash)
        return {
            "audioHash": str(track.audio_hash),
            "sampleRateHz": int(track.sample_rate_hz),
            "sampleCount": int(track.sample_count),
            "channels": int(track.channels),
            "durationUs": int(track.duration_us),
            "melFrameCount": int(track.mel_frame_count),
        }

    def suggest_landmarks(
        self,
        audio_path: str,
        *,
        start_us: int,
        end_us: int,
        audio_hash: str | None = None,
    ) -> list[dict[str, Any]]:
        track = self._get_track(audio_path, audio_hash=audio_hash)
        s_us = clamp_int(int(start_us), 0, track.duration_us)
        e_us = clamp_int(int(end_us), s_us, track.duration_us)
        if e_us <= s_us or track.sample_count == 0:
            return []

        pad_us = 65_000
        lo_sample = max(0, us_to_sample(max(0, s_us - pad_us), track.sample_rate_hz))
        hi_sample = min(
            track.sample_count,
            us_to_sample(min(track.duration_us, e_us + pad_us), track.sample_rate_hz),
        )
        pcm_slice = track.pcm[:, lo_sample:hi_sample]
        return detect_landmarks_on_pcm(
            pcm_slice,
            slice_start_sample=lo_sample,
            sample_rate_hz=track.sample_rate_hz,
            range_start_us=s_us,
            range_end_us=e_us,
        )

    def _build_avail_weight(
        self,
        track: TrackEntry,
        base_frame: int,
        num_frames: int,
        power_raw_ms: np.ndarray,
        freqs_hz: np.ndarray,
        *,
        accepted_sounds: list[dict[str, Any]] | None,
        rejected_candidate_ids: list[str] | None,
        parent_candidate_id: str | None,
        clamped_start_us: int | None,
        clamped_end_us: int | None,
    ) -> np.ndarray:
        """Compute available spectro-spatial mask W_avail in [0, 1]^{2 x F x T}."""
        avail = np.ones((2, len(freqs_hz), num_frames), dtype=np.float32)

        if parent_candidate_id is not None:
            parent_rec = self._audition.get(parent_candidate_id)
            if parent_rec is None:
                raise KeyError(f"Unknown parent_candidate_id: {parent_candidate_id}")
            avail *= project_candidate_mask_to_grid(parent_rec, base_frame, num_frames)

        # Project out accepted_sounds
        if accepted_sounds:
            acc_mask = np.zeros_like(avail)
            bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4
            for snd in accepted_sounds:
                cid = snd.get("candidateId")
                if cid:
                    rec = self._audition.get(str(cid))
                    if rec is not None:
                        acc_mask = np.maximum(
                            acc_mask, project_candidate_mask_to_grid(rec, base_frame, num_frames)
                        )
                        continue
                # Fallback when accepted_sounds entry has no cached candidateId:
                s_u = int(snd.get("startUs", 0))
                e_u = int(snd.get("endUs", 0))
                if e_u <= s_u:
                    continue
                f0 = snd.get("pitchHz")
                s_fr = clamp_int(us_to_sample(max(0, s_u), track.sample_rate_hz) // HOP_LONG - base_frame, 0, num_frames)
                e_fr = clamp_int(
                    (us_to_sample(min(track.duration_us, e_u), track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame,
                    s_fr,
                    num_frames,
                )
                if e_fr <= s_fr:
                    continue
                if f0 is not None and float(f0) > 20.0:
                    f0_v = float(f0)
                    comb = np.zeros(len(freqs_hz), dtype=np.float32)
                    for h in range(1, 24):
                        fh = h * f0_v
                        if fh >= freqs_hz[-1]:
                            break
                        sig = max(1.1 * bin_bw, 0.015 * fh)
                        comb = np.maximum(comb, np.exp(-0.5 * ((freqs_hz - fh) / sig) ** 2).astype(np.float32))
                    acc_mask[:, :, s_fr:e_fr] = np.maximum(acc_mask[:, :, s_fr:e_fr], 0.92 * comb[None, :, None])
                else:
                    # Contrastive span suppression for unpitched/unknown accepted sound
                    span_p = power_raw_ms[:, :, s_fr:e_fr]
                    ext_slices = []
                    if s_fr >= 2:
                        ext_slices.append(power_raw_ms[:, :, max(0, s_fr - 12) : s_fr])
                    if e_fr + 2 <= num_frames:
                        ext_slices.append(power_raw_ms[:, :, e_fr : min(num_frames, e_fr + 12)])
                    if ext_slices:
                        bg = np.percentile(np.concatenate(ext_slices, axis=2), 60, axis=2, keepdims=True)
                        est_m = np.clip((span_p - 0.8 * bg) / (span_p + 1e-14), 0.25, 0.92).astype(np.float32)
                    else:
                        est_m = np.full_like(span_p, 0.85, dtype=np.float32)
                    acc_mask[:, :, s_fr:e_fr] = np.maximum(acc_mask[:, :, s_fr:e_fr], est_m)
            avail *= np.clip(1.0 - acc_mask, 0.0, 1.0)

        # Soft defeasible discovery weighting for rejected_candidate_ids (never spectral annihilation!)
        if rejected_candidate_ids:
            rej_sum = np.zeros_like(avail)
            for r_id in rejected_candidate_ids:
                rec = self._audition.get(str(r_id))
                if rec is not None:
                    rej_sum += project_candidate_mask_to_grid(rec, base_frame, num_frames)
            rej_clamped = np.clip(rej_sum, 0.0, 1.0)
            eff_rej = np.clip(0.72 * rej_clamped, 0.0, 0.72)
            avail *= np.clip(1.0 - eff_rej, 0.28, 1.0)

        # Apply temporal span clamping when clamped_start_us / clamped_end_us are provided
        if clamped_start_us is not None or clamped_end_us is not None:
            c_lo_us = clamp_int(int(clamped_start_us) if clamped_start_us is not None else 0, 0, track.duration_us)
            c_hi_us = clamp_int(
                int(clamped_end_us) if clamped_end_us is not None else track.duration_us,
                c_lo_us,
                track.duration_us,
            )
            lo_fr = clamp_int(us_to_sample(c_lo_us, track.sample_rate_hz) // HOP_LONG - base_frame, 0, num_frames)
            hi_fr = clamp_int(
                (us_to_sample(c_hi_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 1,
                min(num_frames, lo_fr + 1),
                num_frames,
            )
            temporal_gate = np.zeros(num_frames, dtype=np.float32)
            temporal_gate[lo_fr:hi_fr] = 1.0
            avail *= temporal_gate[None, None, :]

        return avail

    def _register_slot(self, audio_hash: str, base_frame: int, slot: ProposedSlot) -> CandidateRecord:
        cid = self._audition.next_id("cand")
        rec = CandidateRecord(
            candidate_id=cid,
            audio_hash=audio_hash,
            label=slot.label,
            kind=slot.family,
            start_us=int(slot.start_us),
            end_us=int(slot.end_us),
            end_kind=str(slot.end_kind),
            anchors=list(slot.anchors),
            characteristics={
                "pitchHz": slot.pitch_hz,
                "brightness": slot.brightness,
                "loudnessDb": slot.loudness_db,
            },
            can_split_sublayers=bool(slot.can_split_sublayers),
            base_frame=int(base_frame),
            hop_length=HOP_LONG,
            n_fft=N_FFT_LONG,
            mask_ms=np.ascontiguousarray(slot.mask_ms, dtype=np.float32),
            pitch_hz=slot.pitch_hz,
        )
        self._audition.put(rec)
        return rec

    @staticmethod
    def _record_to_item_dict(rec: CandidateRecord) -> dict[str, Any]:
        return {
            "candidateId": str(rec.candidate_id),
            "label": str(rec.label),
            "startUs": int(rec.start_us),
            "endUs": int(rec.end_us),
            "endKind": str(rec.end_kind),
            "anchors": [
                {
                    "role": str(a["role"]),
                    "atUs": int(a["atUs"]),
                    "confidence": float(a["confidence"]),
                }
                for a in rec.anchors
            ],
            "characteristics": {
                "pitchHz": safe_float(rec.characteristics.get("pitchHz"), digits=2)
                if rec.characteristics.get("pitchHz") is not None
                else None,
                "brightness": safe_float(rec.characteristics.get("brightness"), digits=4)
                if rec.characteristics.get("brightness") is not None
                else None,
                "loudnessDb": safe_float(rec.characteristics.get("loudnessDb"), digits=2)
                if rec.characteristics.get("loudnessDb") is not None
                else None,
            },
            "canSplitSublayers": bool(rec.can_split_sublayers),
        }

    def _register_combined_record(
        self,
        audio_hash: str,
        base_frame: int,
        label: str,
        kind: str,
        records: list[CandidateRecord],
        power_raw_ms: np.ndarray,
        freqs_hz: np.ndarray,
    ) -> CandidateRecord:
        mask_sum = np.zeros_like(records[0].mask_ms, dtype=np.float32)
        for r in records:
            mask_sum += r.mask_ms
        mask_sum = np.clip(mask_sum, 0.0, 1.0)

        s_us = min(r.start_us for r in records)
        e_us = max(r.end_us for r in records)
        end_kinds = {r.end_kind for r in records}
        ek = "right_censored" if "right_censored" in end_kinds else ("estimated" if "estimated" in end_kinds else "observed")

        anc_all: list[dict[str, Any]] = []
        for r in records:
            for a in r.anchors:
                if s_us <= int(a["atUs"]) <= e_us:
                    anc_all.append(dict(a))
        anc_all.sort(key=lambda x: (int(x["atUs"]), str(x["role"])))
        # Deduplicate identical role within 4ms
        dedup_anc: list[dict[str, Any]] = []
        for a in anc_all:
            if not any(d["role"] == a["role"] and abs(int(d["atUs"]) - int(a["atUs"])) <= 4_000 for d in dedup_anc):
                dedup_anc.append(a)

        f_lo = clamp_int(0, 0, mask_sum.shape[2] - 1)
        f_hi = mask_sum.shape[2]
        ch = compute_characteristics(power_raw_ms * (mask_sum * mask_sum), freqs_hz, f_lo, f_hi, None)

        cid = self._audition.next_id("cand")
        comb = CandidateRecord(
            candidate_id=cid,
            audio_hash=audio_hash,
            label=label,
            kind=kind,
            start_us=int(s_us),
            end_us=int(e_us),
            end_kind=ek,
            anchors=dedup_anc,
            characteristics=ch,
            can_split_sublayers=True,
            base_frame=int(base_frame),
            hop_length=HOP_LONG,
            n_fft=N_FFT_LONG,
            mask_ms=mask_sum,
            pitch_hz=None,
            sub_candidate_ids=[r.candidate_id for r in records],
        )
        self._audition.put(comb)
        return comb

    def guess_sounds(
        self,
        audio_path: str,
        *,
        click_us: int,
        window_start_us: int | None = None,
        window_end_us: int | None = None,
        clamped_start_us: int | None = None,
        clamped_end_us: int | None = None,
        accepted_sounds: list[dict[str, Any]] | None = None,
        rejected_candidate_ids: list[str] | None = None,
        parent_candidate_id: str | None = None,
        refine_mode: str | None = None,
        audio_hash: str | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        if refine_mode not in (None, "other_source", "peel_residual", "split_sublayers", "refit_span"):
            raise ValueError(f"Unsupported refine_mode: {refine_mode!r}")

        track = self._get_track(audio_path, audio_hash=audio_hash)
        dur_us = max(1, track.duration_us)
        c_us = clamp_int(int(click_us), 0, dur_us)

        # Resolve query window [win_start_us, win_end_us] wide enough for sustained harmonies starting < click_us
        default_lo = max(0, c_us - 1_800_000)
        default_hi = min(dur_us, c_us + 2_800_000)
        if parent_candidate_id is not None:
            p_rec = self._audition.get(parent_candidate_id)
            if p_rec is None:
                raise KeyError(f"Unknown parent_candidate_id: {parent_candidate_id}")
            default_lo = max(0, p_rec.start_us - 250_000)
            default_hi = min(dur_us, p_rec.end_us + 250_000)

        w_lo = clamp_int(int(window_start_us) if window_start_us is not None else default_lo, 0, max(0, dur_us - 1))
        w_hi = clamp_int(int(window_end_us) if window_end_us is not None else default_hi, w_lo + 1, dur_us)

        # Ensure clamped bounds fit inside the analysis STFT window with pre/post background margin
        eff_c_lo = clamped_start_us
        eff_c_hi = clamped_end_us
        if parent_candidate_id is not None:
            p_rec = self._audition.get(parent_candidate_id)
            assert p_rec is not None
            eff_c_lo = p_rec.start_us if eff_c_lo is None else max(p_rec.start_us, int(eff_c_lo))
            eff_c_hi = p_rec.end_us if eff_c_hi is None else min(p_rec.end_us, int(eff_c_hi))
            if eff_c_hi <= eff_c_lo:
                eff_c_hi = min(dur_us, eff_c_lo + 1)

        stft_lo_us = w_lo
        stft_hi_us = w_hi
        if eff_c_lo is not None:
            stft_lo_us = min(stft_lo_us, max(0, int(eff_c_lo) - 300_000))
        if eff_c_hi is not None:
            stft_hi_us = max(stft_hi_us, min(dur_us, int(eff_c_hi) + 300_000))

        lo_sample = us_to_sample(stft_lo_us, track.sample_rate_hz)
        hi_sample = max(lo_sample + 64, us_to_sample(stft_hi_us, track.sample_rate_hz))
        stft_grid = compute_aligned_long_stft(track, lo_sample, hi_sample)
        base_frame = stft_grid.base_frame
        num_frames = stft_grid.num_frames
        spec_raw_ms = stft_grid.spec_ms
        power_raw_ms = (spec_raw_ms.real.square() + spec_raw_ms.imag.square()).numpy()
        freqs_hz = np.linspace(0.0, track.sample_rate_hz * 0.5, N_FFT_LONG // 2 + 1, dtype=np.float32)

        #Note: For peel_residual / accepted_sounds, apply W_avail WITHOUT hard temporal zeroing first so
        # background estimation in [start - B, start) can still observe stationary background if clamped!
        avail_unclamped = self._build_avail_weight(
            track,
            base_frame,
            num_frames,
            power_raw_ms,
            freqs_hz,
            accepted_sounds=accepted_sounds,
            rejected_candidate_ids=rejected_candidate_ids,
            parent_candidate_id=parent_candidate_id,
            clamped_start_us=None,
            clamped_end_us=None,
        )

        # If refine_mode in ("peel_residual", "other_source") was invoked WITHOUT explicit rejected_candidate_ids or accepted_sounds,
        # softly attenuate the dominant foreground layer during discovery so inner layers surface!
        if refine_mode in ("peel_residual", "other_source") and not rejected_candidate_ids and not accepted_sounds:
            click_fr_tmp = clamp_int(
                us_to_sample(c_us, track.sample_rate_hz) // HOP_LONG - base_frame, 0, num_frames - 1
            )
            win_t = get_hann_window(N_FFT_LONG)
            pcm_tmp = torch.istft(
                spec_raw_ms, n_fft=N_FFT_LONG, hop_length=HOP_LONG, win_length=N_FFT_LONG, window=win_t, center=True
            ).numpy()
            fg_pitches = detect_multif0_klapuri(
                pcm_tmp, track.sample_rate_hz, click_fr_tmp * HOP_LONG, int(0.4 * track.sample_rate_hz), max_polyphony=1
            )
            fg_perc = detect_percussive_slots(power_raw_ms, freqs_hz, click_fr_tmp, track.sample_rate_hz)
            auto_peel_v = np.zeros_like(power_raw_ms)
            if fg_pitches:
                vt, _, _ = fit_batched_tonal_slots_pytorch(
                    power_raw_ms, freqs_hz, fg_pitches[:1], max(0, click_fr_tmp - 8), num_frames, self.device
                )
                if len(vt) > 0:
                    auto_peel_v += vt[0]
            if fg_perc:
                auto_peel_v += fg_perc[0][2]
            if float(np.sum(auto_peel_v)) > 1e-12:
                auto_m = auto_peel_v / (auto_peel_v + 0.02 * power_raw_ms + 1e-14)
                avail_unclamped *= np.clip(1.0 - 0.72 * auto_m, 0.28, 1.0)

        temporal_gate_weight = self._build_avail_weight(
            track,
            base_frame,
            num_frames,
            power_raw_ms,
            freqs_hz,
            accepted_sounds=None,
            rejected_candidate_ids=None,
            parent_candidate_id=None,
            clamped_start_us=eff_c_lo,
            clamped_end_us=eff_c_hi,
        )
        avail_weight = avail_unclamped * temporal_gate_weight
        # Extraction weight excludes rejected_candidate_ids so candidate masks never collapse into silence!
        extract_unclamped = self._build_avail_weight(
            track,
            base_frame,
            num_frames,
            power_raw_ms,
            freqs_hz,
            accepted_sounds=accepted_sounds,
            rejected_candidate_ids=None,
            parent_candidate_id=parent_candidate_id,
            clamped_start_us=None,
            clamped_end_us=None,
        )
        extract_weight = np.maximum(extract_unclamped, 0.35 * temporal_gate_weight) * temporal_gate_weight

        spec_active_unclamped = spec_raw_ms * torch.from_numpy(avail_unclamped)
        spec_active_ms = spec_raw_ms * torch.from_numpy(avail_weight)
        power_active_unclamped = (spec_active_unclamped.real.square() + spec_active_unclamped.imag.square()).numpy()
        power_active_ms = (spec_active_ms.real.square() + spec_active_ms.imag.square()).numpy()

        # Reconstruct active stereo time-domain signal for sub-5ms short-window landmark & multi-f0 analysis
        win_long = get_hann_window(N_FFT_LONG)
        pcm_active_ms_t = torch.istft(
            spec_active_ms,
            n_fft=N_FFT_LONG,
            hop_length=HOP_LONG,
            win_length=N_FFT_LONG,
            window=win_long,
            center=True,
        )
        pcm_active_ms = pcm_active_ms_t.numpy()
        pcm_active_lr = ms_to_lr_torch(pcm_active_ms_t).numpy()

        lm_sensitivity = 1.35 if (rejected_candidate_ids or refine_mode in ("peel_residual", "other_source")) else 1.0
        lm_range_lo = eff_c_lo if eff_c_lo is not None else max(w_lo, c_us - 1_800_000)
        lm_range_hi = eff_c_hi if eff_c_hi is not None else min(w_hi, c_us + 2_000_000)
        lm_samp_lo = clamp_int(
            us_to_sample(max(0, lm_range_lo - 50_000), track.sample_rate_hz) - stft_grid.pcm_start_sample,
            0,
            pcm_active_lr.shape[1],
        )
        lm_samp_hi = clamp_int(
            us_to_sample(min(dur_us, lm_range_hi + 50_000), track.sample_rate_hz) - stft_grid.pcm_start_sample,
            lm_samp_lo,
            pcm_active_lr.shape[1],
        )
        local_landmarks = detect_landmarks_on_pcm(
            pcm_active_lr[:, lm_samp_lo:lm_samp_hi],
            slice_start_sample=stft_grid.pcm_start_sample + lm_samp_lo,
            sample_rate_hz=track.sample_rate_hz,
            range_start_us=lm_range_lo,
            range_end_us=lm_range_hi,
            sensitivity=lm_sensitivity,
        )

        # Sublayer split mode: decompose parent (or dominant region) directly into constituent sublayers
        if refine_mode == "split_sublayers" or parent_candidate_id is not None:
            sub_slots = decompose_sublayers(
                spec_active_ms,
                avail_weight,
                freqs_hz,
                base_frame=base_frame,
                sample_rate_hz=track.sample_rate_hz,
                duration_us=dur_us,
                win_start_us=w_lo,
                win_end_us=w_hi,
                clamped_start_us=eff_c_lo,
                clamped_end_us=eff_c_hi,
                local_landmarks=local_landmarks,
                device=self.device,
            )
            if sub_slots:
                sub_recs = [self._register_slot(track.audio_hash, base_frame, s) for s in sub_slots]
                versions_out: list[dict[str, Any]] = []
                # Multi-item chord_split / sublayer group version
                comb_rec = self._register_combined_record(
                    track.audio_hash,
                    base_frame,
                    f"Split Sub-Layers ({len(sub_recs)} parts)",
                    "chord_split",
                    sub_recs,
                    power_raw_ms,
                    freqs_hz,
                )
                versions_out.append(
                    {
                        "versionId": self._audition.next_id("ver"),
                        "label": f"Sub-Layer Split ({len(sub_recs)} layers)",
                        "kind": "chord_split",
                        "confidence": round(float(max(s.confidence for s in sub_slots)), 4),
                        "auditionCandidateId": comb_rec.candidate_id,
                        "startUs": comb_rec.start_us,
                        "endUs": comb_rec.end_us,
                        "items": [self._record_to_item_dict(r) for r in sub_recs],
                    }
                )
                for s, r in zip(sub_slots, sub_recs):
                    versions_out.append(
                        {
                            "versionId": self._audition.next_id("ver"),
                            "label": r.label,
                            "kind": "single",
                            "confidence": round(float(s.confidence), 4),
                            "auditionCandidateId": r.candidate_id,
                            "startUs": r.start_us,
                            "endUs": r.end_us,
                            "items": [self._record_to_item_dict(r)],
                        }
                    )
                elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)
                return {
                    "query": {"clickUs": int(c_us), "windowStartUs": int(w_lo), "windowEndUs": int(w_hi)},
                    "elapsedMs": elapsed_ms,
                    "versions": versions_out,
                }

        # Causal onset anchor localization around click_us in [click_us - 120_000, click_us + 60_000]
        search_lo_us = max(w_lo, c_us - 120_000)
        search_hi_us = min(w_hi, c_us + 60_000)
        if eff_c_lo is not None:
            search_lo_us = max(search_lo_us, int(eff_c_lo))
        if eff_c_hi is not None:
            search_hi_us = min(search_hi_us, int(eff_c_hi))

        anchor_us = int(eff_c_lo) if (eff_c_lo is not None and refine_mode == "refit_span") else c_us
        best_lm_score = -1.0
        for lm in local_landmarks:
            if lm["role"] == "transient_attack":
                at = int(lm["atUs"])
                if search_lo_us <= at <= search_hi_us:
                    # Causal asymmetric proximity score: clicks slightly after attack are very common
                    dt_ms = (c_us - at) / 1000.0
                    prox = math.exp(-0.5 * (dt_ms / (55.0 if dt_ms >= 0 else 28.0)) ** 2)
                    sc = float(lm["confidence"]) * (0.45 + 0.55 * prox)
                    if sc > best_lm_score:
                        best_lm_score = sc
                        anchor_us = at

        if eff_c_lo is not None:
            anchor_us = max(int(eff_c_lo), anchor_us)
        if eff_c_hi is not None:
            anchor_us = min(int(eff_c_hi) - 1, anchor_us)
        anchor_us = clamp_int(anchor_us, 0, max(0, dur_us - 1))

        click_frame_rel = clamp_int(
            us_to_sample(c_us, track.sample_rate_hz) // HOP_LONG - base_frame,
            0,
            num_frames - 1,
        )
        anchor_frame = clamp_int(
            us_to_sample(anchor_us, track.sample_rate_hz) // HOP_LONG - base_frame,
            0,
            num_frames - 1,
        )
        end_search_us = int(eff_c_hi) if eff_c_hi is not None else w_hi
        end_frame_bound = clamp_int(
            (us_to_sample(end_search_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 1,
            min(num_frames, anchor_frame + 2),
            num_frames,
        )

        # Family B first: Percussive / Transient + Pitch-Drop Sub-Body Slots
        perc_raw_list = detect_percussive_slots(
            power_active_ms,
            freqs_hz,
            anchor_frame,
            track.sample_rate_hz,
        )

        # Family A: Multi-f0 Harmonic / Unison / Filter-Sweep Tonal Slots
        # Skip initial 35 ms drum click when a strong kick transient hits at anchor_frame so sub-kick
        # impulse does not hallucinate fake sub-octave pitches!
        pitch_offset_frames = (
            min(max(0, end_frame_bound - anchor_frame - 4), max(2, int(round(0.035 * track.sample_rate_hz / HOP_LONG))))
            if perc_raw_list
            else 0
        )
        onset_rel_sample = max(0, (anchor_frame + pitch_offset_frames) * HOP_LONG)
        span_samples = max(2048, (end_frame_bound - anchor_frame - pitch_offset_frames) * HOP_LONG)
        pitch_proposals = detect_multif0_klapuri(
            pcm_active_ms,
            track.sample_rate_hz,
            onset_rel_sample,
            span_samples,
            max_polyphony=4,
            min_rel_salience=0.14,
        )
        tonal_v_list, refined_f0s, tonal_onsets = fit_batched_tonal_slots_pytorch(
            power_active_ms,
            freqs_hz,
            pitch_proposals,
            anchor_frame,
            end_frame_bound,
            device=self.device,
        )

        # Joint Wiener Partition among structured parametric candidates (Tonal + Percussive)
        structured_entries: list[tuple[str, str, np.ndarray, float | None, int]] = []
        for idx, f0 in enumerate(refined_f0s):
            note = hz_to_note_name(f0)
            v_k = tonal_v_list[idx]
            e_side = float(np.sum(v_k[1]))
            e_tot = float(np.sum(v_k)) + 1e-16
            if f0 < 135.0:
                timbre = "Bass Note"
            elif (e_side / e_tot) > 0.32:
                timbre = "Sustained Pad / Synth"
            elif 185.0 <= f0 <= 980.0 and tonal_onsets[idx] + 3 < anchor_frame:
                timbre = "Sustained Harmony"
            elif 210.0 <= f0 <= 1150.0:
                timbre = "Vocal / Lead Phrase"
            else:
                timbre = "Harmonic Synth / Keys"
            lbl = f"{timbre} ({note}, {f0:.0f} Hz)"
            structured_entries.append(("tonal", lbl, v_k, f0, tonal_onsets[idx]))

        for _subtype, p_lbl, p_v, p_f0, p_on in perc_raw_list:
            structured_entries.append(("percussive", p_lbl, p_v, p_f0, p_on))

        # Re-scale parametric variance back onto un-annihilated power_raw_ms so Wiener masks preserve full source fidelity!
        inv_disc = 1.0 / np.maximum(avail_weight * avail_weight, 0.08)
        raw_structured_entries: list[tuple[str, str, np.ndarray, float | None, int]] = [
            (fam, lbl, np.minimum(v_arr * inv_disc, power_raw_ms), f0, on_fr)
            for fam, lbl, v_arr, f0, on_fr in structured_entries
        ]

        parametric_sum = np.zeros_like(power_raw_ms, dtype=np.float32)
        for _fam, _lbl, v_arr, _f0, _on in raw_structured_entries:
            parametric_sum += v_arr

        # Estimate background floor outside structured parametric templates so Wiener masks are clean & sharp
        residual_floor = np.maximum(power_raw_ms * (extract_weight * extract_weight) - parametric_sum, 0.0)
        denom_struct = parametric_sum + residual_floor + 1e-15

        total_mix_t = np.sum(power_raw_ms, axis=(0, 1))
        active_span_e = float(np.sum(power_raw_ms[:, :, anchor_frame:end_frame_bound])) + 1e-16

        tonal_slots: list[ProposedSlot] = []
        perc_slots: list[ProposedSlot] = []

        for idx, (fam, lbl, v_arr, f0, on_fr) in enumerate(raw_structured_entries):
            wiener_k = v_arr / denom_struct
            m_k = np.clip(extract_weight * wiener_k, 0.0, 1.0).astype(np.float32)
            masked_p = power_raw_ms * (m_k * m_k)
            slot_e_t = np.sum(masked_p, axis=(0, 1))
            share = float(np.sum(masked_p[:, :, on_fr:end_frame_bound])) / active_span_e
            if share < 0.004:
                continue

            s_us, e_us, ek, ancs = _estimate_span_and_anchors(
                slot_e_t,
                total_mix_t,
                anchor_frame=on_fr,
                click_frame=click_frame_rel,
                base_frame=base_frame,
                sample_rate_hz=track.sample_rate_hz,
                duration_us=dur_us,
                win_start_us=w_lo,
                win_end_us=w_hi,
                clamped_start_us=eff_c_lo,
                clamped_end_us=eff_c_hi,
                local_landmarks=local_landmarks,
                has_pitch=f0 is not None,
            )
            if refine_mode == "refit_span" and eff_c_lo is not None and eff_c_hi is not None:
                ek = "observed"

            # Zero mask strictly outside the candidate's finalized [s_us, e_us] frame support
            s_fr_fin = clamp_int(us_to_sample(s_us, track.sample_rate_hz) // HOP_LONG - base_frame - 1, 0, num_frames)
            e_fr_fin = clamp_int(
                (us_to_sample(e_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 2,
                min(num_frames, s_fr_fin + 1),
                num_frames,
            )
            gate_fin = np.zeros(num_frames, dtype=np.float32)
            gate_fin[s_fr_fin:e_fr_fin] = 1.0
            m_k = m_k * gate_fin[None, None, :]

            ch = compute_characteristics(power_raw_ms * (m_k * m_k), freqs_hz, max(0, s_fr_fin), e_fr_fin, f0)
            conf = float(min(0.98, max(0.25, 0.48 + 0.50 * math.sqrt(min(1.0, share * 2.2)))))
            slot_obj = ProposedSlot(
                slot_key=f"{fam}_{idx}",
                family=fam,
                label=lbl,
                mask_ms=m_k,
                raw_power_ms=v_arr,
                start_us=s_us,
                end_us=e_us,
                end_kind=ek,
                anchors=ancs,
                pitch_hz=ch["pitchHz"],
                brightness=ch["brightness"],
                loudness_db=ch["loudnessDb"],
                confidence=round(conf, 4),
                can_split_sublayers=True,
                onset_frame=on_fr,
            )
            if fam == "tonal":
                tonal_slots.append(slot_obj)
            else:
                perc_slots.append(slot_obj)

        # Family C: Contrastive Onset-to-Span Non-Parametric Subspace Slot ("contrastive_span")
        pre_bg_frames = max(6, int(round(0.25 * track.sample_rate_hz / HOP_LONG)))
        v_contrast, c_lbl = build_contrastive_span_slot(
            power_active_unclamped,
            parametric_sum,
            onset_frame=anchor_frame,
            end_frame=end_frame_bound,
            pre_bg_frames=pre_bg_frames,
            post_bg_frames=pre_bg_frames,
            use_post_bg=(eff_c_lo is not None and eff_c_hi is not None),
        )
        m_contrast_raw = v_contrast / (power_active_unclamped + 1e-15)
        m_contrast = np.clip(extract_weight * np.maximum(m_contrast_raw, 0.25 * (v_contrast > 0).astype(np.float32)), 0.0, 1.0).astype(np.float32)
        c_slot_e = np.sum(power_raw_ms * (m_contrast * m_contrast), axis=(0, 1))
        cs_us, ce_us, cek, cancs = _estimate_span_and_anchors(
            c_slot_e,
            total_mix_t,
            anchor_frame=anchor_frame,
            click_frame=click_frame_rel,
            base_frame=base_frame,
            sample_rate_hz=track.sample_rate_hz,
            duration_us=dur_us,
            win_start_us=w_lo,
            win_end_us=w_hi,
            clamped_start_us=eff_c_lo,
            clamped_end_us=eff_c_hi,
            local_landmarks=local_landmarks,
            has_pitch=False,
        )
        if refine_mode == "refit_span" and eff_c_lo is not None and eff_c_hi is not None:
            cek = "observed"
        cs_fr = clamp_int(us_to_sample(cs_us, track.sample_rate_hz) // HOP_LONG - base_frame - 1, 0, num_frames)
        ce_fr = clamp_int(
            (us_to_sample(ce_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 2,
            min(num_frames, cs_fr + 1),
            num_frames,
        )
        c_gate = np.zeros(num_frames, dtype=np.float32)
        c_gate[cs_fr:ce_fr] = 1.0
        m_contrast = m_contrast * c_gate[None, None, :]
        c_share = float(np.sum((power_raw_ms * (m_contrast * m_contrast))[:, :, cs_fr:ce_fr])) / active_span_e
        c_ch = compute_characteristics(power_raw_ms * (m_contrast * m_contrast), freqs_hz, cs_fr, ce_fr, None)
        contrastive_slot = ProposedSlot(
            slot_key="contrastive_0",
            family="contrastive_span",
            label=c_lbl,
            mask_ms=m_contrast,
            raw_power_ms=v_contrast,
            start_us=cs_us,
            end_us=ce_us,
            end_kind=cek,
            anchors=cancs,
            pitch_hz=None,
            brightness=c_ch["brightness"],
            loudness_db=c_ch["loudnessDb"],
            confidence=round(float(min(0.92, max(0.22, 0.40 + 0.50 * math.sqrt(min(1.0, c_share * 3.0))))), 4),
            can_split_sublayers=True,
            onset_frame=anchor_frame,
        )

        # Register individual candidate records and assemble versions
        tonal_recs = [self._register_slot(track.audio_hash, base_frame, s) for s in tonal_slots]
        perc_recs = [self._register_slot(track.audio_hash, base_frame, s) for s in perc_slots]
        contrast_rec = self._register_slot(track.audio_hash, base_frame, contrastive_slot)

        versions: list[dict[str, Any]] = []

        # 1. Cohesive Sustained Chord or Foreground Stack when multiple foreground-tier structured layers coexist
        all_struct_pairs = list(zip(perc_slots, perc_recs)) + list(zip(tonal_slots, tonal_recs))
        if len(all_struct_pairs) >= 2:
            max_loud = max(
                float(s.loudness_db) if s.loudness_db is not None else -100.0 for s, _ in all_struct_pairs
            )
            fg_pairs = [
                (s, r)
                for s, r in all_struct_pairs
                if (float(s.loudness_db) if s.loudness_db is not None else -100.0) >= max_loud - 9.0
            ]
        else:
            fg_pairs = []

        if len(fg_pairs) >= 2:
            fg_slots = [s for s, _ in fg_pairs]
            fg_recs = [r for _, r in fg_pairs]
            has_p = any(s.family == "percussive" for s in fg_slots)
            has_t = any(s.family == "tonal" for s in fg_slots)
            if has_p and has_t:
                p_first = next(r for s, r in fg_pairs if s.family == "percussive")
                t_slot_first, t_first = next((s, r) for s, r in fg_pairs if s.family == "tonal")
                note_tag = f" ({hz_to_note_name(t_slot_first.pitch_hz)})" if t_slot_first.pitch_hz else ""
                comp_lbl = f"{p_first.label.split(' (')[0]} + {t_first.label.split(' (')[0]}{note_tag}"
            else:
                notes_str = " + ".join(
                    hz_to_note_name(s.pitch_hz) for s in fg_slots[:3] if s.pitch_hz is not None
                )
                comp_lbl = f"Sustained Chord ({notes_str})" if notes_str else "Cohesive Synth Layer"

            comp_rec = self._register_combined_record(
                track.audio_hash,
                base_frame,
                comp_lbl,
                "compound",
                fg_recs,
                power_raw_ms,
                freqs_hz,
            )
            max_conf = max(s.confidence for s in fg_slots)
            versions.append(
                {
                    "versionId": self._audition.next_id("ver"),
                    "label": comp_lbl,
                    "kind": "compound",
                    "confidence": round(min(0.99, max_conf + 0.02), 4),
                    "auditionCandidateId": comp_rec.candidate_id,
                    "startUs": comp_rec.start_us,
                    "endUs": comp_rec.end_us,
                    "items": [self._record_to_item_dict(comp_rec)],
                }
            )

        # 2. Individual Cohesive Source Hypotheses (drums, bass notes, sustained pads, vocal/lead phrases)
        single_pairs = list(zip(tonal_slots, tonal_recs)) + list(zip(perc_slots, perc_recs))
        single_pairs.sort(key=lambda pair: float(pair[0].confidence), reverse=True)
        for s_slot, s_rec in single_pairs[:3]:
            versions.append(
                {
                    "versionId": self._audition.next_id("ver"),
                    "label": s_rec.label,
                    "kind": "single",
                    "confidence": round(float(s_slot.confidence), 4),
                    "auditionCandidateId": s_rec.candidate_id,
                    "startUs": s_rec.start_us,
                    "endUs": s_rec.end_us,
                    "items": [self._record_to_item_dict(s_rec)],
                }
            )

        # 3. Chord Split Version when >= 2 coexisting tonal voices are detected!
        if len(tonal_recs) >= 2:
            notes_list = ", ".join(
                hz_to_note_name(s.pitch_hz) for s in tonal_slots if s.pitch_hz is not None
            )
            chord_lbl = f"Chord Voices ({notes_list})"
            chord_comb = self._register_combined_record(
                track.audio_hash,
                base_frame,
                chord_lbl,
                "chord_split",
                tonal_recs,
                power_raw_ms,
                freqs_hz,
            )
            versions.append(
                {
                    "versionId": self._audition.next_id("ver"),
                    "label": chord_lbl,
                    "kind": "chord_split",
                    "confidence": round(float(max(s.confidence for s in tonal_slots)), 4),
                    "auditionCandidateId": chord_comb.candidate_id,
                    "startUs": chord_comb.start_us,
                    "endUs": chord_comb.end_us,
                    "items": [self._record_to_item_dict(r) for r in tonal_recs],
                }
            )

        # 4. Contrastive Vocal / Formant / FX Layer (never residual garbage!)
        if c_share >= 0.012 or len(versions) < 3:
            versions.append(
                {
                    "versionId": self._audition.next_id("ver"),
                    "label": contrast_rec.label,
                    "kind": "contrastive_span",
                    "confidence": round(float(contrastive_slot.confidence), 4),
                    "auditionCandidateId": contrast_rec.candidate_id,
                    "startUs": contrast_rec.start_us,
                    "endUs": contrast_rec.end_us,
                    "items": [self._record_to_item_dict(contrast_rec)],
                }
            )

        # Defeasible re-ranking for "Other Source / Not This": penalize hypotheses overlapping rejected_candidate_ids
        # without destroying their masks or loudness!
        if rejected_candidate_ids:
            rej_recs = [
                r for r in (self._audition.get(str(rid)) for rid in rejected_candidate_ids) if r is not None
            ]
            if rej_recs:
                rej_grids = [project_candidate_mask_to_grid(r, base_frame, num_frames) for r in rej_recs]
                rej_norms = [float(np.linalg.norm(rg)) + 1e-9 for rg in rej_grids]
                for ver in versions:
                    v_rec = self._audition.get(str(ver["auditionCandidateId"]))
                    if v_rec is None:
                        continue
                    vg = project_candidate_mask_to_grid(v_rec, base_frame, num_frames)
                    vn = float(np.linalg.norm(vg)) + 1e-9
                    penalty = 1.0
                    for idx_r, (rg, rn, rr) in enumerate(zip(rej_grids, rej_norms, rej_recs)):
                        cos_sim = float(np.sum(vg * rg)) / (vn * rn)
                        same_pitch = (
                            v_rec.pitch_hz is not None
                            and rr.pitch_hz is not None
                            and abs(1200.0 * math.log2(max(v_rec.pitch_hz, 1.0) / max(rr.pitch_hz, 1.0))) < 75.0
                        )
                        if cos_sim > 0.42 or same_pitch or v_rec.label == rr.label:
                            recency_w = 0.38 if idx_r == len(rej_recs) - 1 else 0.56
                            penalty *= recency_w
                    ver["confidence"] = round(max(0.12, float(ver["confidence"]) * penalty), 4)

        versions.sort(key=lambda v: float(v["confidence"]), reverse=True)
        ordered_versions = versions[:5]

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        return {
            "query": {
                "clickUs": int(c_us),
                "windowStartUs": int(w_lo),
                "windowEndUs": int(w_hi),
            },
            "elapsedMs": elapsed_ms,
            "versions": ordered_versions,
        }

    def refit_sound_span(
        self,
        audio_path: str,
        *,
        sound_id: str,
        start_us: int,
        end_us: int,
        source_candidate_id: str | None = None,
        accepted_sounds: list[dict[str, Any]] | None = None,
        audio_hash: str | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        track = self._get_track(audio_path, audio_hash=audio_hash)
        dur_us = max(1, track.duration_us)
        s_us = clamp_int(int(start_us), 0, max(0, dur_us - 1))
        e_us = clamp_int(int(end_us), s_us + 1, dur_us)

        ctx_us = 220_000
        lo_sample = us_to_sample(max(0, s_us - ctx_us), track.sample_rate_hz)
        hi_sample = max(lo_sample + 64, us_to_sample(min(dur_us, e_us + ctx_us), track.sample_rate_hz))

        stft_grid = compute_aligned_long_stft(track, lo_sample, hi_sample)
        base_frame = stft_grid.base_frame
        num_frames = stft_grid.num_frames
        spec_raw_ms = stft_grid.spec_ms
        power_raw_ms = (spec_raw_ms.real.square() + spec_raw_ms.imag.square()).numpy()
        freqs_hz = np.linspace(0.0, track.sample_rate_hz * 0.5, N_FFT_LONG // 2 + 1, dtype=np.float32)

        filtered_accepted = [
            a for a in (accepted_sounds or []) if str(a.get("id", "")) != str(sound_id)
        ]
        avail_unclamped = self._build_avail_weight(
            track,
            base_frame,
            num_frames,
            power_raw_ms,
            freqs_hz,
            accepted_sounds=filtered_accepted,
            rejected_candidate_ids=None,
            parent_candidate_id=None,
            clamped_start_us=None,
            clamped_end_us=None,
        )

        s_fr = clamp_int(us_to_sample(s_us, track.sample_rate_hz) // HOP_LONG - base_frame, 0, num_frames - 1)
        e_fr = clamp_int(
            (us_to_sample(e_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 1,
            min(num_frames, s_fr + 1),
            num_frames,
        )

        src_rec = self._audition.get(source_candidate_id) if source_candidate_id else None
        p_active = power_raw_ms * (avail_unclamped * avail_unclamped)

        # Estimate exterior background [start - B, start) and (end, end + B]
        bg_parts: list[np.ndarray] = []
        if s_fr >= 2:
            bg_parts.append(p_active[:, :, max(0, s_fr - 16) : s_fr])
        if e_fr + 2 <= num_frames:
            bg_parts.append(p_active[:, :, e_fr : min(num_frames, e_fr + 16)])
        if bg_parts:
            bg_prof = np.percentile(np.concatenate(bg_parts, axis=2), 60, axis=2, keepdims=True).astype(np.float32)
        else:
            bg_prof = np.percentile(p_active[:, :, s_fr:e_fr], 15, axis=2, keepdims=True).astype(np.float32)

        span_p = p_active[:, :, s_fr:e_fr]
        wiener_contrast = np.clip((span_p - 0.9 * bg_prof) / (span_p + 0.15 * bg_prof + 1e-15), 0.05, 1.0).astype(
            np.float32
        )

        pitch_hz: float | None = None
        if src_rec is not None:
            # Blend source candidate's spectral-spatial profile with refitted contrastive Wiener mask
            src_proj = project_candidate_mask_to_grid(src_rec, base_frame, num_frames)
            src_spec_prior = np.mean(src_rec.mask_ms, axis=2, keepdims=True)  # [2, F, 1]
            prior_max = float(np.max(src_spec_prior))
            if prior_max > 1e-6:
                src_spec_prior = src_spec_prior / prior_max
            blend_span = np.clip(0.55 * wiener_contrast * np.sqrt(np.clip(src_spec_prior, 0.04, 1.0)) + 0.45 * src_proj[:, :, s_fr:e_fr], 0.0, 1.0)
            wiener_span = blend_span.astype(np.float32)
            pitch_hz = src_rec.pitch_hz
            lbl = src_rec.label
        else:
            wiener_span = wiener_contrast
            lbl = "Refitted Sound Span"

        mask_ms = np.zeros_like(avail_unclamped, dtype=np.float32)
        mask_ms[:, :, s_fr:e_fr] = np.clip(avail_unclamped[:, :, s_fr:e_fr] * wiener_span, 0.0, 1.0)

        # Estimate pitch quickly if unknown
        if pitch_hz is None:
            win_t = get_hann_window(N_FFT_LONG)
            pcm_ref = torch.istft(
                spec_raw_ms * torch.from_numpy(mask_ms),
                n_fft=N_FFT_LONG,
                hop_length=HOP_LONG,
                win_length=N_FFT_LONG,
                window=win_t,
                center=True,
            ).numpy()
            p_found = detect_multif0_klapuri(
                pcm_ref,
                track.sample_rate_hz,
                s_fr * HOP_LONG,
                max(1024, (e_fr - s_fr) * HOP_LONG),
                max_polyphony=1,
            )
            if p_found:
                pitch_hz = float(p_found[0][0])

        # Landmarks strictly inside [s_us, e_us]
        s_samp = us_to_sample(s_us, track.sample_rate_hz)
        e_samp = max(s_samp + 32, us_to_sample(e_us, track.sample_rate_hz))
        pcm_span = extract_padded_pcm(track.pcm, max(0, s_samp - 1024), min(track.sample_count, e_samp + 1024))
        lms = detect_landmarks_on_pcm(
            pcm_span,
            slice_start_sample=max(0, s_samp - 1024),
            sample_rate_hz=track.sample_rate_hz,
            range_start_us=s_us,
            range_end_us=e_us,
        )
        if not any(a["role"] == "transient_attack" for a in lms):
            lms.append({"role": "transient_attack", "atUs": int(s_us), "confidence": 0.80})
        if not any(a["role"] == "release" for a in lms) and (e_us - s_us) >= 15_000:
            lms.append({"role": "release", "atUs": int(e_us), "confidence": 0.72})
        lms.sort(key=lambda a: (int(a["atUs"]), str(a["role"])))

        ch = compute_characteristics(power_raw_ms * (mask_ms * mask_ms), freqs_hz, s_fr, e_fr, pitch_hz)
        cid = self._audition.next_id("cand")
        rec = CandidateRecord(
            candidate_id=cid,
            audio_hash=track.audio_hash,
            label=lbl,
            kind="refit",
            start_us=int(s_us),
            end_us=int(e_us),
            end_kind="observed",
            anchors=lms,
            characteristics=ch,
            can_split_sublayers=True,
            base_frame=base_frame,
            hop_length=HOP_LONG,
            n_fft=N_FFT_LONG,
            mask_ms=mask_ms,
            pitch_hz=pitch_hz,
        )
        self._audition.put(rec)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)

        return {
            "candidateId": str(cid),
            "startUs": int(s_us),
            "endUs": int(e_us),
            "endKind": "observed",
            "anchors": [
                {"role": str(a["role"]), "atUs": int(a["atUs"]), "confidence": float(a["confidence"])}
                for a in lms
            ],
            "characteristics": {
                "pitchHz": safe_float(ch["pitchHz"], digits=2) if ch["pitchHz"] is not None else None,
                "brightness": safe_float(ch["brightness"], digits=4) if ch["brightness"] is not None else None,
                "loudnessDb": safe_float(ch["loudnessDb"], digits=2) if ch["loudnessDb"] is not None else None,
            },
            "elapsedMs": elapsed_ms,
        }

    def _build_or_get_synth_pcm(self, track: TrackEntry, cand: CandidateRecord) -> np.ndarray:
        """Build or retrieve cached Phase-2 constructive unoccluded stereo PCM [2, L_span] for cand."""
        sr = track.sample_rate_hz
        s_samp = clamp_int(us_to_sample(cand.start_us, sr), 0, max(0, track.sample_count - 1))
        e_samp = clamp_int(
            max(s_samp + 1, us_to_sample(cand.end_us, sr)),
            s_samp + 1,
            track.sample_count,
        )
        span_len = max(1, e_samp - s_samp)
        if cand.synth_pcm is not None and cand.synth_pcm.shape == (2, span_len):
            return cand.synth_pcm

        mix_span = track.pcm[:, s_samp:e_samp]
        mix_rms = math.sqrt(float(np.mean(mix_span * mix_span)) + 1e-18)
        loud_db = cand.characteristics.get("loudnessDb")
        cand_rms = (10.0 ** (float(loud_db) / 20.0)) if loud_db is not None else (0.35 * mix_rms)
        audibility_floor_rms = max(0.24 * mix_rms, 0.045 if mix_rms > 1e-4 else 0.0)
        target_rms = min(0.45, max(cand_rms, audibility_floor_rms))

        if cand.sub_candidate_ids:
            sub_waves: list[np.ndarray] = []
            for sub_id in cand.sub_candidate_ids:
                sub_rec = self._audition.get(sub_id)
                if sub_rec is None:
                    continue
                sub_pcm = self._build_or_get_synth_pcm(track, sub_rec)
                sub_s0 = clamp_int(us_to_sample(sub_rec.start_us, sr), 0, max(0, track.sample_count - 1))
                sub_s1 = sub_s0 + sub_pcm.shape[1]
                ov0 = max(s_samp, sub_s0)
                ov1 = min(e_samp, sub_s1)
                if ov1 > ov0:
                    canvas = np.zeros((2, span_len), dtype=np.float32)
                    canvas[:, ov0 - s_samp : ov1 - s_samp] = sub_pcm[:, ov0 - sub_s0 : ov1 - sub_s0]
                    sub_waves.append(canvas)
            if sub_waves:
                summed = np.sum(np.stack(sub_waves, axis=0), axis=0)
                cur_r = math.sqrt(float(np.mean(summed * summed)) + 1e-18)
                if cur_r > 1e-9 and target_rms > 1e-9:
                    summed *= float(target_rms) / cur_r
                    pk = float(np.max(np.abs(summed)))
                    if pk > 0.92:
                        summed *= 0.92 / pk
                cand.synth_pcm = np.ascontiguousarray(summed, dtype=np.float32)
                return cand.synth_pcm

        stft_grid = compute_aligned_long_stft(track, max(0, s_samp - HOP_LONG), min(track.sample_count, e_samp + HOP_LONG))
        power_ms = (stft_grid.spec_ms.real.square() + stft_grid.spec_ms.imag.square()).numpy()
        mask_grid = project_candidate_mask_to_grid(cand, stft_grid.base_frame, stft_grid.num_frames)
        freqs_hz = np.linspace(0.0, sr * 0.5, N_FFT_LONG // 2 + 1, dtype=np.float32)

        synth = synthesize_constructive_pattern_lr(
            power_ms,
            mask_grid,
            freqs_hz,
            sample_rate_hz=sr,
            span_samples=span_len,
            kind=cand.kind,
            label=cand.label,
            pitch_hz=cand.pitch_hz,
            target_rms=target_rms,
        )
        cand.synth_pcm = synth
        return synth

    def reconstruct_sound_pattern(
        self,
        audio_path: str,
        *,
        candidate_id: str | None = None,
        sound_id: str | None = None,
        start_us: int | None = None,
        end_us: int | None = None,
        accepted_sounds: list[dict[str, Any]] | None = None,
        audio_hash: str | None = None,
    ) -> dict[str, Any]:
        """Phase 2: Reconstruct & cache unoccluded constructive pattern for a candidate or accepted Sound."""
        t0 = time.perf_counter()
        track = self._get_track(audio_path, audio_hash=audio_hash)
        cand = self._audition.get(candidate_id) if candidate_id else None

        if cand is None or (
            start_us is not None
            and end_us is not None
            and (abs(cand.start_us - int(start_us)) > 1_000 or abs(cand.end_us - int(end_us)) > 1_000)
        ):
            s_u = int(start_us) if start_us is not None else (cand.start_us if cand is not None else 0)
            e_u = int(end_us) if end_us is not None else (cand.end_us if cand is not None else min(track.duration_us, s_u + 250_000))
            refit = self.refit_sound_span(
                audio_path,
                sound_id=str(sound_id or candidate_id or "synth"),
                start_us=s_u,
                end_us=e_u,
                source_candidate_id=candidate_id,
                accepted_sounds=accepted_sounds,
                audio_hash=audio_hash,
            )
            cand = self._audition.get(str(refit["candidateId"]))
            assert cand is not None

        synth_pcm = self._build_or_get_synth_pcm(track, cand)
        synth_rms = math.sqrt(float(np.mean(synth_pcm * synth_pcm)) + 1e-18)
        synth_db = round(max(-72.0, min(6.0, 20.0 * math.log10(max(synth_rms, 1e-6)))), 2)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)

        return {
            "soundId": str(sound_id) if sound_id else None,
            "candidateId": str(cand.candidate_id),
            "auditionCandidateId": str(cand.candidate_id),
            "label": str(cand.label),
            "startUs": int(cand.start_us),
            "endUs": int(cand.end_us),
            "endKind": str(cand.end_kind),
            "anchors": [
                {"role": str(a["role"]), "atUs": int(a["atUs"]), "confidence": float(a["confidence"])}
                for a in cand.anchors
            ],
            "characteristics": {
                "pitchHz": safe_float(cand.characteristics.get("pitchHz"), digits=2)
                if cand.characteristics.get("pitchHz") is not None
                else None,
                "brightness": safe_float(cand.characteristics.get("brightness"), digits=4)
                if cand.characteristics.get("brightness") is not None
                else None,
                "loudnessDb": synth_db,
            },
            "hasSynthPattern": True,
            "elapsedMs": elapsed_ms,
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
    ) -> dict[str, Any]:
        if mode not in ("span", "solo", "synth", "mix", "residual"):
            raise ValueError(
                f"Unsupported audition mode: {mode!r}; expected 'span', 'solo', 'synth', 'mix', or 'residual'"
            )

        cand = self._audition.get(candidate_id)
        if cand is None:
            raise KeyError(f"Unknown candidate_id: {candidate_id!r}")

        track = self._get_track(audio_path, audio_hash=audio_hash)
        sr = track.sample_rate_hz

        sound_start_sample = clamp_int(us_to_sample(cand.start_us, sr), 0, max(0, track.sample_count - 1))
        sound_end_sample = clamp_int(
            max(sound_start_sample + 1, us_to_sample(cand.end_us, sr)),
            sound_start_sample + 1,
            track.sample_count,
        )

        req_start_us = max(0, cand.start_us - max(0, int(pad_before_us)))
        req_end_us = min(track.duration_us, cand.end_us + max(0, int(pad_after_us)))
        render_start_sample = clamp_int(us_to_sample(req_start_us, sr), 0, max(0, track.sample_count - 1))
        render_end_sample = clamp_int(
            max(render_start_sample + 1, us_to_sample(req_end_us, sr)),
            render_start_sample + 1,
            track.sample_count,
        )

        mix_slice = np.ascontiguousarray(track.pcm[:, render_start_sample:render_end_sample], dtype=np.float32)
        target_len = mix_slice.shape[1]
        rel_s0 = clamp_int(sound_start_sample - render_start_sample, 0, target_len)
        rel_s1 = clamp_int(sound_end_sample - render_start_sample, rel_s0, target_len)

        if mode == "mix":
            out_pcm = mix_slice
        elif mode == "span":
            out_pcm = np.zeros_like(mix_slice, dtype=np.float32)
            if rel_s1 > rel_s0:
                seg = mix_slice[:, rel_s0:rel_s1].copy()
                fade = min((rel_s1 - rel_s0) // 3, max(8, int(round(0.002 * sr))))
                if fade > 1:
                    ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fade, dtype=np.float32))).astype(np.float32)
                    seg[:, :fade] *= ramp[None, :]
                    seg[:, -fade:] *= ramp[::-1][None, :]
                out_pcm[:, rel_s0:rel_s1] = seg
        elif mode == "synth":
            synth_span = self._build_or_get_synth_pcm(track, cand)
            out_pcm = np.zeros_like(mix_slice, dtype=np.float32)
            ov0 = max(render_start_sample, sound_start_sample)
            ov1 = min(render_end_sample, sound_start_sample + synth_span.shape[1])
            if ov1 > ov0:
                out_pcm[:, ov0 - render_start_sample : ov1 - render_start_sample] = synth_span[
                    :, ov0 - sound_start_sample : ov1 - sound_start_sample
                ]
        else:
            solo_slice = invert_masked_ms_to_lr_slice(
                track,
                cand,
                render_start_sample=render_start_sample,
                render_end_sample=render_end_sample,
                sound_start_sample=sound_start_sample,
                sound_end_sample=sound_end_sample,
            )
            # Enforce strict audibility floor on solo focus so human ear check never vanishes into silence!
            if rel_s1 > rel_s0:
                mix_sub = mix_slice[:, rel_s0:rel_s1]
                solo_sub = solo_slice[:, rel_s0:rel_s1]
                mix_rms = math.sqrt(float(np.mean(mix_sub * mix_sub)) + 1e-18)
                solo_rms = math.sqrt(float(np.mean(solo_sub * solo_sub)) + 1e-18)
                min_audible_rms = 0.18 * mix_rms
                if mix_rms > 1e-4 and 1e-7 < solo_rms < min_audible_rms:
                    boost = min(4.0, min_audible_rms / solo_rms)
                    pk_after = float(np.max(np.abs(solo_slice))) * boost
                    if pk_after > 0.94:
                        boost *= 0.94 / pk_after
                    solo_slice = (solo_slice * boost).astype(np.float32)

            if mode == "solo":
                out_pcm = solo_slice
            else:
                # Exact sample-by-sample conservation: solo + residual == mix
                out_pcm = (mix_slice - solo_slice).astype(np.float32)

        wav_bytes = encode_wav_float_bytes(out_pcm, sr)
        return {
            "wavBytes": wav_bytes,
            "mode": mode,
            "candidateId": str(candidate_id),
            "startUs": int(sample_to_us(render_start_sample, sr)),
            "endUs": int(sample_to_us(render_end_sample, sr)),
            "soundStartUs": int(cand.start_us),
            "soundEndUs": int(cand.end_us),
            "sampleRateHz": int(sr),
            "sampleCount": int(out_pcm.shape[1]),
        }
