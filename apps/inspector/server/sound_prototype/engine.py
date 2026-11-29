"""SoundPrototypeEngine implementing the Two-Phase Constructive Ensomi Sound Contract."""

from __future__ import annotations

import math
import time
from typing import Any

import numpy as np
import torch

from .audio_store import AuditionStore, CandidateRecord, TrackCache, TrackEntry
from .decomposition import (
    ProposedSlot,
    compute_characteristics,
    decompose_sublayers,
    detect_multif0_klapuri,
    discover_source_role_hypotheses,
    fit_batched_tonal_slots_pytorch,
)
from .landmarks import (
    detect_landmarks_on_pcm,
    select_minimal_anchors,
    select_semantic_bar_snaps,
)
from .stft import (
    HOP_LONG,
    N_FFT_LONG,
    build_span_envelope,
    compute_aligned_long_stft,
    encode_wav_float_bytes,
    enforce_audibility_floor_on_slice,
    extract_padded_pcm,
    get_hann_window,
    invert_masked_ms_to_lr_slice,
    lr_to_ms_np,
    project_candidate_mask_to_grid,
)
from .synthesis import reconstruct_pattern_for_span
from .time_utils import clamp_int, safe_float, sample_to_us, us_to_sample

# Non-cascading defeasible discovery floor (>= 0.25 ~ -12 dB): NEVER collapses to zero across rounds!
AVAIL_FLOOR = 0.28


class SoundPrototypeEngine:
    """Two-phase interactive sound-source identification, semantic bar snapping, and synthesis."""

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

    def suggest_bar_snaps(
        self,
        audio_path: str,
        *,
        bar_kind: str,  # "sound_start" | "sound_end" | "beat" | "boundary"
        at_us: int,
        sound_start_us: int | None = None,
        sound_end_us: int | None = None,
        max_before: int = 2,
        max_after: int = 2,
        window_us: int = 300_000,
        audio_hash: str | None = None,
    ) -> list[dict[str, Any]]:
        """Suggest <= max_before preceding and <= max_after succeeding semantic bar snaps (>=15ms apart)."""
        if bar_kind not in ("sound_start", "sound_end", "beat", "boundary"):
            raise ValueError(f"Unsupported bar_kind: {bar_kind!r}")

        track = self._get_track(audio_path, audio_hash=audio_hash)
        if track.sample_count == 0 or track.duration_us <= 0:
            return []

        origin_us = clamp_int(int(at_us), 0, track.duration_us)
        win_us = max(1_000, int(window_us))
        s_search = max(0, origin_us - win_us)
        e_search = min(track.duration_us, origin_us + win_us)
        landmarks = self.suggest_landmarks(
            audio_path,
            start_us=s_search,
            end_us=e_search,
            audio_hash=track.audio_hash,
        )
        return select_semantic_bar_snaps(
            landmarks,
            bar_kind=bar_kind,
            at_us=origin_us,
            duration_us=track.duration_us,
            sound_start_us=sound_start_us,
            sound_end_us=sound_end_us,
            max_before=max_before,
            max_after=max_after,
            window_us=win_us,
            min_sep_us=15_000,
        )

    def _build_avail_and_discovery_weights(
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
        refine_mode: str | None,
        click_us: int,
        pcm_ms_full: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray, list[CandidateRecord]]:
        """Compute bounded non-cascading `avail_weight` and `discovery_weight` (floor >= AVAIL_FLOOR)."""
        avail = np.ones((2, len(freqs_hz), num_frames), dtype=np.float32)

        if parent_candidate_id is not None:
            parent_rec = self._audition.get(parent_candidate_id)
            if parent_rec is None:
                raise KeyError(f"Unknown parent_candidate_id: {parent_candidate_id}")
            avail *= project_candidate_mask_to_grid(parent_rec, base_frame, num_frames)

        fg_union = np.zeros_like(avail)
        bin_bw = float(freqs_hz[1] - freqs_hz[0]) if len(freqs_hz) > 1 else 23.4

        # Accepted sounds: de-emphasize softly above AVAIL_FLOOR (never zero-punch overlapping harmonics!)
        if accepted_sounds:
            for snd in accepted_sounds:
                cid = snd.get("candidateId")
                if cid:
                    rec = self._audition.get(str(cid))
                    if rec is not None:
                        fg_union = np.maximum(
                            fg_union, project_candidate_mask_to_grid(rec, base_frame, num_frames)
                        )
                        continue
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
                        sig = max(1.1 * bin_bw, 0.016 * fh)
                        comb = np.maximum(comb, np.exp(-0.5 * ((freqs_hz - fh) / sig) ** 2).astype(np.float32))
                    fg_union[:, :, s_fr:e_fr] = np.maximum(fg_union[:, :, s_fr:e_fr], 0.90 * comb[None, :, None])
                else:
                    span_p = power_raw_ms[:, :, s_fr:e_fr]
                    ext_slices = []
                    if s_fr >= 2:
                        ext_slices.append(power_raw_ms[:, :, max(0, s_fr - 12) : s_fr])
                    if e_fr + 2 <= num_frames:
                        ext_slices.append(power_raw_ms[:, :, e_fr : min(num_frames, e_fr + 12)])
                    if ext_slices:
                        bg = np.percentile(np.concatenate(ext_slices, axis=2), 60, axis=2, keepdims=True)
                        est_m = np.clip((span_p - 0.8 * bg) / (span_p + 1e-14), 0.20, 0.85).astype(np.float32)
                    else:
                        est_m = np.full_like(span_p, 0.70, dtype=np.float32)
                    fg_union[:, :, s_fr:e_fr] = np.maximum(fg_union[:, :, s_fr:e_fr], est_m)

        rejected_recs: list[CandidateRecord] = []
        if rejected_candidate_ids:
            for r_id in rejected_candidate_ids:
                rec = self._audition.get(str(r_id))
                if rec is not None:
                    rejected_recs.append(rec)
                    # Pointwise maximum (NEVER sum or multiplicative product!) bounded above AVAIL_FLOOR!
                    fg_union = np.maximum(fg_union, project_candidate_mask_to_grid(rec, base_frame, num_frames))

        if refine_mode in ("peel_residual", "other_source") and not rejected_recs and not accepted_sounds:
            click_fr = clamp_int(
                us_to_sample(click_us, track.sample_rate_hz) // HOP_LONG - base_frame, 0, num_frames - 1
            )
            fg_p = detect_multif0_klapuri(
                pcm_ms_full, track.sample_rate_hz, click_fr * HOP_LONG, int(0.36 * track.sample_rate_hz), max_polyphony=1
            )
            if fg_p:
                vt, _, _ = fit_batched_tonal_slots_pytorch(
                    power_raw_ms, freqs_hz, fg_p[:1], [(max(0, click_fr - 16), min(num_frames, click_fr + 32))], self.device
                )
                if len(vt) > 0:
                    auto_m = np.clip(vt[0] / (vt[0] + 0.04 * power_raw_ms + 1e-14), 0.0, 1.0)
                    fg_union = np.maximum(fg_union, auto_m)

        # Discovery & render weights both obey bounded floor AVAIL_FLOOR >= 0.28 (~ -11 dB) so secondary layers
        # pop out cleanly while NEVER compounding toward silence across 6+ dismissals!
        deemph_discovery = np.clip(1.0 - (1.0 - AVAIL_FLOOR) * fg_union, AVAIL_FLOOR, 1.0).astype(np.float32)
        deemph_avail = deemph_discovery if float(np.max(fg_union)) > 0.0 else np.ones_like(avail)

        discovery_weight = avail * deemph_discovery
        avail_weight = avail * deemph_avail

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
            avail_weight = avail_weight * temporal_gate[None, None, :]
            discovery_weight = discovery_weight * temporal_gate[None, None, :]

        return avail_weight, discovery_weight, rejected_recs

    @staticmethod
    def _rejection_penalty(
        slot: ProposedSlot,
        rejected_recs: list[CandidateRecord],
        base_frame: int,
        num_frames: int,
    ) -> float:
        """Compute defeasible multiplicative ranking weight in [0.08, 1.0] against rejected candidates."""
        if not rejected_recs:
            return 1.0
        penalty = 1.0
        s_flat = slot.mask_ms.reshape(-1)
        s_norm = float(np.linalg.norm(s_flat)) + 1e-12
        for r in rejected_recs:
            ov = max(0, min(slot.end_us, r.end_us) - max(slot.start_us, r.start_us))
            un = max(1, max(slot.end_us, r.end_us) - min(slot.start_us, r.start_us))
            iou = ov / float(un)
            same_role = slot.source_role == r.source_role

            pitch_match = False
            overtone_of_rejected = False
            if slot.pitch_hz is not None and r.pitch_hz is not None and slot.pitch_hz > 20.0 and r.pitch_hz > 20.0:
                pitch_match = abs(1200.0 * math.log2(slot.pitch_hz / r.pitch_hz)) <= 85.0
                m_ot = max(1, round(slot.pitch_hz / r.pitch_hz))
                if 2 <= m_ot <= 3 and iou >= 0.65 and abs(1200.0 * math.log2((slot.pitch_hz / r.pitch_hz) / m_ot)) <= 65.0:
                    overtone_of_rejected = True

            r_proj = project_candidate_mask_to_grid(r, base_frame, num_frames).reshape(-1)
            r_norm = float(np.linalg.norm(r_proj)) + 1e-12
            cos_mask = float(np.dot(s_flat, r_proj)) / (s_norm * r_norm)

            if (same_role and iou >= 0.30 and (pitch_match or overtone_of_rejected or slot.pitch_hz is None)) or cos_mask >= 0.62:
                penalty *= 0.24
            elif same_role and iou >= 0.15:
                penalty *= 0.58
        return max(0.08, penalty)

    def _register_slot(self, audio_hash: str, base_frame: int, slot: ProposedSlot) -> CandidateRecord:
        sub_ids: list[str] = []
        if slot.sub_slots:
            for s_sub in slot.sub_slots:
                r_sub = self._register_slot(audio_hash, base_frame, s_sub)
                sub_ids.append(r_sub.candidate_id)

        cid = self._audition.next_id("cand")
        rec = CandidateRecord(
            candidate_id=cid,
            audio_hash=audio_hash,
            label=slot.label,
            kind=slot.family,
            start_us=int(slot.start_us),
            end_us=int(slot.end_us),
            end_kind=str(slot.end_kind),
            anchors=list(slot.anchors[:3]),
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
            source_role=str(slot.source_role),
            pitch_hz=slot.pitch_hz,
            band_center_hz=slot.band_center_hz,
            voice_f0s=list(slot.voice_f0s),
            preserve_transient_short=bool(slot.preserve_transient_short),
            sub_candidate_ids=sub_ids,
        )
        self._audition.put(rec)
        return rec

    @staticmethod
    def _record_to_item_dict(rec: CandidateRecord) -> dict[str, Any]:
        return {
            "candidateId": str(rec.candidate_id),
            "sourceRole": str(rec.source_role),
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
                for a in rec.anchors[:3]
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
        source_role: str,
        records: list[CandidateRecord],
        power_raw_ms: np.ndarray,
        freqs_hz: np.ndarray,
    ) -> CandidateRecord:
        mask_sum = np.zeros_like(records[0].mask_ms, dtype=np.float32)
        for r in records:
            mask_sum = np.maximum(mask_sum, r.mask_ms)
        mask_sum = np.clip(mask_sum, 0.0, 1.0)

        s_us = min(r.start_us for r in records)
        e_us = max(r.end_us for r in records)
        end_kinds = {r.end_kind for r in records}
        ek = "right_censored" if "right_censored" in end_kinds else ("estimated" if "estimated" in end_kinds else "observed")

        anc_raw = [dict(a) for r in records for a in r.anchors if s_us <= int(a["atUs"]) <= e_us]
        dedup_anc = select_minimal_anchors(s_us, e_us, ek, anc_raw, is_percussive=(source_role == "percussive"))

        f_lo = clamp_int(0, 0, mask_sum.shape[2] - 1)
        f_hi = mask_sum.shape[2]
        voice_f0s = [float(r.pitch_hz) for r in records if r.pitch_hz is not None]
        ch = compute_characteristics(
            power_raw_ms * (mask_sum * mask_sum), freqs_hz, f_lo, f_hi, voice_f0s[0] if voice_f0s else None
        )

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
            source_role=source_role,
            pitch_hz=voice_f0s[0] if voice_f0s else None,
            voice_f0s=voice_f0s,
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

        # Wide bidirectional +-3.5s window so pre-existing sustained chords/basslines recover true startUs < clickUs!
        default_lo = max(0, c_us - 3_500_000)
        default_hi = min(dur_us, c_us + 3_500_000)
        if parent_candidate_id is not None:
            p_rec = self._audition.get(parent_candidate_id)
            if p_rec is None:
                raise KeyError(f"Unknown parent_candidate_id: {parent_candidate_id}")
            default_lo = max(0, p_rec.start_us - 250_000)
            default_hi = min(dur_us, p_rec.end_us + 250_000)

        w_lo = clamp_int(int(window_start_us) if window_start_us is not None else default_lo, 0, max(0, dur_us - 1))
        w_hi = clamp_int(int(window_end_us) if window_end_us is not None else default_hi, w_lo + 1, dur_us)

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

        pcm_pad_len = max(64, (num_frames - 1) * HOP_LONG)
        pcm_lr_full = extract_padded_pcm(track.pcm, stft_grid.pcm_start_sample, stft_grid.pcm_start_sample + pcm_pad_len)
        pcm_ms_full = lr_to_ms_np(pcm_lr_full)

        avail_weight, discovery_weight, rejected_recs = self._build_avail_and_discovery_weights(
            track,
            base_frame,
            num_frames,
            power_raw_ms,
            freqs_hz,
            accepted_sounds=accepted_sounds,
            rejected_candidate_ids=rejected_candidate_ids,
            parent_candidate_id=parent_candidate_id,
            clamped_start_us=eff_c_lo,
            clamped_end_us=eff_c_hi,
            refine_mode=refine_mode,
            click_us=c_us,
            pcm_ms_full=pcm_ms_full,
        )

        # Detect landmarks across the full bidirectional analysis window [w_lo, w_hi]
        lm_range_lo = eff_c_lo if eff_c_lo is not None else w_lo
        lm_range_hi = eff_c_hi if eff_c_hi is not None else w_hi
        local_landmarks = detect_landmarks_on_pcm(
            pcm_lr_full,
            slice_start_sample=stft_grid.pcm_start_sample,
            sample_rate_hz=track.sample_rate_hz,
            range_start_us=lm_range_lo,
            range_end_us=lm_range_hi,
            sensitivity=1.25 if (rejected_recs or refine_mode in ("peel_residual", "other_source")) else 1.0,
            fast_mode=True,
        )

        # Sublayer split mode: decompose parent candidate into constituent voices / sublayers
        if refine_mode == "split_sublayers" or parent_candidate_id is not None:
            # If parent already cached its chord voice sub-candidates, expose them directly & cleanly
            if parent_candidate_id is not None:
                p_rec = self._audition.get(parent_candidate_id)
                if p_rec is not None and len(p_rec.sub_candidate_ids) >= 2:
                    cached_subs = [self._audition.get(sid) for sid in p_rec.sub_candidate_ids]
                    valid_subs = [r for r in cached_subs if r is not None]
                    if len(valid_subs) >= 2:
                        versions_cached: list[dict[str, Any]] = [
                            {
                                "versionId": self._audition.next_id("ver"),
                                "sourceRole": p_rec.source_role,
                                "label": f"Sub-Layer Split ({len(valid_subs)} voices)",
                                "kind": "chord_split",
                                "confidence": 0.92,
                                "auditionCandidateId": p_rec.candidate_id,
                                "startUs": p_rec.start_us,
                                "endUs": p_rec.end_us,
                                "endKind": p_rec.end_kind,
                                "items": [self._record_to_item_dict(r) for r in valid_subs],
                            }
                        ]
                        for r in valid_subs[:4]:
                            versions_cached.append(
                                {
                                    "versionId": self._audition.next_id("ver"),
                                    "sourceRole": r.source_role,
                                    "label": r.label,
                                    "kind": "single",
                                    "confidence": 0.86,
                                    "auditionCandidateId": r.candidate_id,
                                    "startUs": r.start_us,
                                    "endUs": r.end_us,
                                    "endKind": r.end_kind,
                                    "items": [self._record_to_item_dict(r)],
                                }
                            )
                        return {
                            "query": {"clickUs": int(c_us), "windowStartUs": int(w_lo), "windowEndUs": int(w_hi)},
                            "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 3),
                            "versions": versions_cached[:5],
                        }

            spec_active_ms = spec_raw_ms * torch.from_numpy(avail_weight)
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
                comb_rec = self._register_combined_record(
                    track.audio_hash,
                    base_frame,
                    f"Split Sub-Layers ({len(sub_recs)} parts)",
                    "chord_split",
                    "harmony",
                    sub_recs,
                    power_raw_ms,
                    freqs_hz,
                )
                versions_out.append(
                    {
                        "versionId": self._audition.next_id("ver"),
                        "sourceRole": comb_rec.source_role,
                        "label": f"Sub-Layer Split ({len(sub_recs)} layers)",
                        "kind": "chord_split",
                        "confidence": round(float(max(s.confidence for s in sub_slots)), 4),
                        "auditionCandidateId": comb_rec.candidate_id,
                        "startUs": comb_rec.start_us,
                        "endUs": comb_rec.end_us,
                        "endKind": comb_rec.end_kind,
                        "items": [self._record_to_item_dict(r) for r in sub_recs],
                    }
                )
                for s, r in list(zip(sub_slots, sub_recs))[:4]:
                    versions_out.append(
                        {
                            "versionId": self._audition.next_id("ver"),
                            "sourceRole": r.source_role,
                            "label": r.label,
                            "kind": "single",
                            "confidence": round(float(s.confidence), 4),
                            "auditionCandidateId": r.candidate_id,
                            "startUs": r.start_us,
                            "endUs": r.end_us,
                            "endKind": r.end_kind,
                            "items": [self._record_to_item_dict(r)],
                        }
                    )
                return {
                    "query": {"clickUs": int(c_us), "windowStartUs": int(w_lo), "windowEndUs": int(w_hi)},
                    "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 3),
                    "versions": versions_out[:5],
                }

        rej_f0s: list[float] = []
        rej_kick = False
        for r in rejected_recs:
            if r.voice_f0s:
                rej_f0s.extend(float(f) for f in r.voice_f0s if f > 20.0)
            elif r.pitch_hz is not None and r.pitch_hz > 20.0:
                rej_f0s.append(float(r.pitch_hz))
            if r.source_role == "percussive" and (r.band_center_hz is None or r.band_center_hz < 250.0):
                if r.start_us - 50_000 <= c_us <= r.end_us + 80_000:
                    rej_kick = True

        # Discover cohesive source-role hypotheses active across click_us
        proposed_slots = discover_source_role_hypotheses(
            pcm_lr_full,
            pcm_ms_full,
            spec_raw_ms=spec_raw_ms,
            pcm_start_sample=stft_grid.pcm_start_sample,
            power_raw_ms=power_raw_ms,
            avail_weight=avail_weight,
            discovery_weight=discovery_weight,
            freqs_hz=freqs_hz,
            base_frame=base_frame,
            click_us=c_us,
            sample_rate_hz=track.sample_rate_hz,
            duration_us=dur_us,
            win_start_us=w_lo,
            win_end_us=w_hi,
            clamped_start_us=eff_c_lo,
            clamped_end_us=eff_c_hi,
            local_landmarks=local_landmarks,
            device=self.device,
            rejected_f0s=rej_f0s,
            rejected_kick_near_click=rej_kick,
        )

        if refine_mode == "refit_span" and eff_c_lo is not None and eff_c_hi is not None:
            for sl in proposed_slots:
                sl.start_us = int(eff_c_lo)
                sl.end_us = int(eff_c_hi)
                sl.end_kind = "observed"
                sl.anchors = select_minimal_anchors(
                    sl.start_us, sl.end_us, "observed", local_landmarks, is_percussive=(sl.source_role == "percussive")
                )

        # Apply defeasible rejection re-ranking (penalizes rejected signatures without zeroing spectrum!)
        scored_slots: list[tuple[float, ProposedSlot]] = []
        for sl in proposed_slots:
            pen = self._rejection_penalty(sl, rejected_recs, base_frame, num_frames)
            # In peel_residual / other_source without explicit rejected IDs, boost quieter/inner layers
            peel_bonus = (
                1.18
                if (refine_mode in ("peel_residual", "other_source") and not rejected_recs and sl.source_role == "vocal_lead")
                else 1.0
            )
            eff_conf = round(float(min(0.99, max(0.05, sl.confidence * pen * peel_bonus))), 4)
            sl.confidence = eff_conf
            scored_slots.append((eff_conf, sl))

        scored_slots.sort(key=lambda pair: pair[0], reverse=True)

        versions: list[dict[str, Any]] = []
        for eff_conf, sl in scored_slots[:5]:
            rec = self._register_slot(track.audio_hash, base_frame, sl)
            if sl.family == "chord_split" and rec.sub_candidate_ids:
                sub_items = [
                    self._record_to_item_dict(self._audition.get(sid))  # type: ignore[arg-type]
                    for sid in rec.sub_candidate_ids
                    if self._audition.get(sid) is not None
                ]
            else:
                sub_items = [self._record_to_item_dict(rec)]

            versions.append(
                {
                    "versionId": self._audition.next_id("ver"),
                    "sourceRole": str(rec.source_role),
                    "label": str(rec.label),
                    "kind": str(rec.kind),
                    "confidence": float(eff_conf),
                    "auditionCandidateId": str(rec.candidate_id),
                    "startUs": int(rec.start_us),
                    "endUs": int(rec.end_us),
                    "endKind": str(rec.end_kind),
                    "items": sub_items,
                }
            )

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        return {
            "query": {
                "clickUs": int(c_us),
                "windowStartUs": int(w_lo),
                "windowEndUs": int(w_hi),
            },
            "elapsedMs": elapsed_ms,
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
        pcm_pad_len = max(64, (num_frames - 1) * HOP_LONG)
        pcm_ms_full = lr_to_ms_np(
            extract_padded_pcm(track.pcm, stft_grid.pcm_start_sample, stft_grid.pcm_start_sample + pcm_pad_len)
        )

        filtered_accepted = [
            a for a in (accepted_sounds or []) if str(a.get("id", "")) != str(sound_id)
        ]
        avail_unclamped, _, _ = self._build_avail_and_discovery_weights(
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
            refine_mode=None,
            click_us=s_us,
            pcm_ms_full=pcm_ms_full,
        )

        s_fr = clamp_int(us_to_sample(s_us, track.sample_rate_hz) // HOP_LONG - base_frame, 0, num_frames - 1)
        e_fr = clamp_int(
            (us_to_sample(e_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG - base_frame + 1,
            min(num_frames, s_fr + 1),
            num_frames,
        )

        src_rec = self._audition.get(source_candidate_id) if source_candidate_id else None
        p_active = power_raw_ms * (avail_unclamped * avail_unclamped)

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
        wiener_contrast = np.clip((span_p - 0.85 * bg_prof) / (span_p + 0.15 * bg_prof + 1e-15), 0.12, 1.0).astype(
            np.float32
        )

        pitch_hz: float | None = None
        source_role = "vocal_lead"
        voice_f0s: list[float] = []
        if src_rec is not None:
            src_proj = project_candidate_mask_to_grid(src_rec, base_frame, num_frames)
            src_spec_prior = np.mean(src_rec.mask_ms, axis=2, keepdims=True)
            prior_max = float(np.max(src_spec_prior))
            if prior_max > 1e-6:
                src_spec_prior = src_spec_prior / prior_max
            blend_span = np.clip(
                0.55 * wiener_contrast * np.sqrt(np.clip(src_spec_prior, 0.08, 1.0)) + 0.45 * src_proj[:, :, s_fr:e_fr],
                0.0,
                1.0,
            )
            wiener_span = blend_span.astype(np.float32)
            pitch_hz = src_rec.pitch_hz
            source_role = src_rec.source_role
            voice_f0s = list(src_rec.voice_f0s)
            lbl = src_rec.label
        else:
            wiener_span = wiener_contrast
            lbl = "Refitted Sound Span"

        mask_ms = np.zeros_like(avail_unclamped, dtype=np.float32)
        mask_ms[:, :, s_fr:e_fr] = np.clip(avail_unclamped[:, :, s_fr:e_fr] * wiener_span, 0.0, 1.0)

        if pitch_hz is None and source_role != "percussive":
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
                voice_f0s = [pitch_hz]
                if src_rec is None:
                    source_role = "bass" if pitch_hz < 165.0 else "vocal_lead"

        s_samp = us_to_sample(s_us, track.sample_rate_hz)
        e_samp = max(s_samp + 32, us_to_sample(e_us, track.sample_rate_hz))
        pcm_span = extract_padded_pcm(track.pcm, max(0, s_samp - 1024), min(track.sample_count, e_samp + 1024))
        raw_lms = detect_landmarks_on_pcm(
            pcm_span,
            slice_start_sample=max(0, s_samp - 1024),
            sample_rate_hz=track.sample_rate_hz,
            range_start_us=s_us,
            range_end_us=e_us,
        )
        minimal_lms = select_minimal_anchors(
            s_us, e_us, "observed", raw_lms, is_percussive=(source_role == "percussive")
        )

        ch = compute_characteristics(power_raw_ms * (mask_ms * mask_ms), freqs_hz, s_fr, e_fr, pitch_hz)
        cid = self._audition.next_id("cand")
        rec = CandidateRecord(
            candidate_id=cid,
            audio_hash=track.audio_hash,
            label=lbl,
            kind="single",
            start_us=int(s_us),
            end_us=int(e_us),
            end_kind="observed",
            anchors=minimal_lms,
            characteristics=ch,
            can_split_sublayers=True,
            base_frame=base_frame,
            hop_length=HOP_LONG,
            n_fft=N_FFT_LONG,
            mask_ms=mask_ms,
            source_role=source_role,
            pitch_hz=pitch_hz,
            voice_f0s=voice_f0s,
            preserve_transient_short=(source_role == "percussive"),
        )
        self._audition.put(rec)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)

        return {
            "soundId": str(sound_id),
            "candidateId": str(cid),
            "auditionCandidateId": str(cid),
            "sourceRole": str(source_role),
            "label": str(lbl),
            "startUs": int(s_us),
            "endUs": int(e_us),
            "endKind": "observed",
            "anchors": [
                {"role": str(a["role"]), "atUs": int(a["atUs"]), "confidence": float(a["confidence"])}
                for a in minimal_lms
            ],
            "characteristics": {
                "pitchHz": safe_float(ch["pitchHz"], digits=2) if ch["pitchHz"] is not None else None,
                "brightness": safe_float(ch["brightness"], digits=4) if ch["brightness"] is not None else None,
                "loudnessDb": safe_float(ch["loudnessDb"], digits=2) if ch["loudnessDb"] is not None else None,
            },
            "canSplitSublayers": True,
            "elapsedMs": elapsed_ms,
        }

    def reconstruct_sound_pattern(
        self,
        audio_path: str,
        *,
        start_us: int | None = None,
        end_us: int | None = None,
        source_candidate_id: str | None = None,
        candidate_id: str | None = None,
        sound_id: str | None = None,
        accepted_sounds: list[dict[str, Any]] | None = None,
        source_role: str | None = None,
        audio_hash: str | None = None,
    ) -> dict[str, Any]:
        """Phase-2 constructive unmasked source synthesis over [start_us, end_us] at native sample rate."""
        t0 = time.perf_counter()
        track = self._get_track(audio_path, audio_hash=audio_hash)
        dur_us = max(1, track.duration_us)

        eff_cand_id = source_candidate_id if source_candidate_id is not None else candidate_id
        src_rec: CandidateRecord | None = None
        if eff_cand_id is not None:
            src_rec = self._audition.get(str(eff_cand_id))
            if src_rec is None and (start_us is None or end_us is None):
                raise KeyError(f"Unknown source_candidate_id: {eff_cand_id!r}")

        if start_us is None or end_us is None:
            if src_rec is None:
                raise ValueError("start_us and end_us are required when no cached candidate is provided")
            raw_start = int(start_us) if start_us is not None else src_rec.start_us
            raw_end = int(end_us) if end_us is not None else src_rec.end_us
        else:
            raw_start = int(start_us)
            raw_end = int(end_us)

        s_us = clamp_int(raw_start, 0, max(0, dur_us - 1))
        e_us = clamp_int(raw_end, s_us + 1, dur_us)

        # If reconstructing a persisted sound after a cold restart or with accepted_sounds context
        # when src_rec is not in memory, materialize a clean Wiener mask via refit_sound_span.
        if src_rec is None and (eff_cand_id is not None or accepted_sounds):
            refit_res = self.refit_sound_span(
                audio_path,
                sound_id=str(sound_id or eff_cand_id or "synth"),
                start_us=s_us,
                end_us=e_us,
                accepted_sounds=accepted_sounds,
                audio_hash=track.audio_hash,
            )
            src_rec = self._audition.get(str(refit_res["candidateId"]))
            if eff_cand_id is None and src_rec is not None:
                eff_cand_id = src_rec.candidate_id

        detected_f0s: list[float] | None = None
        eff_role = source_role or (src_rec.source_role if src_rec is not None else None)
        has_seed_f0 = src_rec is not None and (
            bool(src_rec.voice_f0s) or (src_rec.pitch_hz is not None and src_rec.pitch_hz > 20.0)
        )
        if eff_role != "percussive" and not has_seed_f0:
            s_samp = us_to_sample(s_us, track.sample_rate_hz)
            e_samp = max(s_samp + 256, us_to_sample(e_us, track.sample_rate_hz))
            pcm_ms_sp = lr_to_ms_np(extract_padded_pcm(track.pcm, s_samp, e_samp))
            p_list = detect_multif0_klapuri(
                pcm_ms_sp,
                track.sample_rate_hz,
                0,
                pcm_ms_sp.shape[1],
                max_polyphony=4 if eff_role == "harmony" else 2,
                suppress_percussive=True,
            )
            detected_f0s = [p[0] for p in p_list]

        syn = reconstruct_pattern_for_span(
            track,
            start_us=s_us,
            end_us=e_us,
            source_role=source_role,
            src_rec=src_rec,
            detected_f0s=detected_f0s,
        )

        synth_cid = self._audition.next_id("synth")
        if src_rec is not None and src_rec.start_us == s_us and src_rec.end_us == e_us and src_rec.anchors:
            ancs = list(src_rec.anchors[:3])
        else:
            seed_lms = [
                {"role": "transient_attack" if syn.source_role == "percussive" else "p_center", "atUs": int(u), "confidence": 0.90}
                for u in (syn.pattern.get("subEventsUs") or [])
                if s_us <= int(u) <= e_us
            ]
            ancs = select_minimal_anchors(
                s_us, e_us, "observed", seed_lms, is_percussive=(syn.source_role == "percussive")
            )

        if src_rec is not None:
            rec_base_frame = src_rec.base_frame
            rec_mask_ms = src_rec.mask_ms
            raw_bright = src_rec.characteristics.get("brightness")
            preserve_tr = src_rec.preserve_transient_short
        else:
            rec_base_frame = us_to_sample(s_us, track.sample_rate_hz) // HOP_LONG
            end_frame = max(
                rec_base_frame + 1,
                (us_to_sample(e_us, track.sample_rate_hz) + HOP_LONG - 1) // HOP_LONG + 1,
            )
            rec_mask_ms = np.ones((2, N_FFT_LONG // 2 + 1, end_frame - rec_base_frame), dtype=np.float32)
            raw_bright = 0.5
            preserve_tr = syn.source_role == "percussive"

        chars_out = {
            "pitchHz": safe_float(syn.pattern["pitchHz"], digits=2) if syn.pattern["pitchHz"] is not None else None,
            "brightness": safe_float(raw_bright, digits=4) if raw_bright is not None else 0.5,
            "loudnessDb": safe_float(syn.pattern["audibilityDb"], digits=2)
            if syn.pattern["audibilityDb"] is not None
            else None,
        }

        synth_rec = CandidateRecord(
            candidate_id=synth_cid,
            audio_hash=track.audio_hash,
            label=syn.label,
            kind="synth",
            start_us=int(s_us),
            end_us=int(e_us),
            end_kind="observed",
            anchors=ancs,
            characteristics=chars_out,
            can_split_sublayers=False,
            base_frame=rec_base_frame,
            hop_length=HOP_LONG,
            n_fft=N_FFT_LONG,
            mask_ms=rec_mask_ms,
            source_role=syn.source_role,
            pitch_hz=syn.pattern["pitchHz"],
            preserve_transient_short=preserve_tr,
            synth_pcm_lr=syn.synth_pcm_lr,
            synth_pattern=syn.pattern,
            synth_candidate_id=synth_cid,
        )
        self._audition.put(synth_rec)

        if src_rec is not None:
            src_rec.synth_candidate_id = synth_cid
            if src_rec.start_us == s_us and src_rec.end_us == e_us:
                src_rec.synth_pcm_lr = syn.synth_pcm_lr
                src_rec.synth_pattern = syn.pattern

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        return {
            "soundId": str(sound_id) if sound_id is not None else None,
            "candidateId": str(eff_cand_id if eff_cand_id is not None else synth_cid),
            "synthCandidateId": str(synth_cid),
            "auditionCandidateId": str(synth_cid),
            "sourceRole": str(syn.source_role),
            "label": str(syn.label),
            "startUs": int(s_us),
            "endUs": int(e_us),
            "endKind": "observed",
            "anchors": [
                {"role": str(a["role"]), "atUs": int(a["atUs"]), "confidence": float(a["confidence"])}
                for a in ancs[:3]
            ],
            "characteristics": chars_out,
            "pattern": dict(syn.pattern),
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
        if mode not in ("span", "solo", "synth", "residual", "mix"):
            raise ValueError(
                f"Unsupported audition mode: {mode!r}; expected 'span', 'solo', 'synth', 'residual', or 'mix'"
            )

        cand = self._audition.get(candidate_id)
        if cand is None:
            raise KeyError(f"Unknown candidate_id: {candidate_id!r}")
        if mode == "synth" and cand.synth_candidate_id and cand.synth_candidate_id != cand.candidate_id:
            linked_synth = self._audition.get(cand.synth_candidate_id)
            if linked_synth is not None:
                cand = linked_synth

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
        target_len = max(1, render_end_sample - render_start_sample)

        mix_slice = np.ascontiguousarray(track.pcm[:, render_start_sample:render_end_sample], dtype=np.float32)

        if mode == "mix":
            out_pcm = mix_slice
        elif mode == "span":
            env, _, _ = build_span_envelope(
                target_len, render_start_sample, sound_start_sample, sound_end_sample, sr, fade_sec=0.002
            )
            out_pcm = (mix_slice * env[None, :]).astype(np.float32)
        elif mode == "synth":
            if cand.synth_pcm_lr is None:
                syn = reconstruct_pattern_for_span(
                    track,
                    start_us=cand.start_us,
                    end_us=cand.end_us,
                    source_role=cand.source_role,
                    src_rec=cand,
                )
                cand.synth_pcm_lr = syn.synth_pcm_lr
                cand.synth_pattern = syn.pattern

            out_pcm = np.zeros((2, target_len), dtype=np.float32)
            s_rel = sound_start_sample - render_start_sample
            c_lo = max(0, min(target_len, s_rel))
            c_hi = max(c_lo, min(target_len, sound_end_sample - render_start_sample))
            if c_hi > c_lo:
                syn_lo = max(0, c_lo - s_rel)
                copy_len = min(c_hi - c_lo, cand.synth_pcm_lr.shape[1] - syn_lo)
                if copy_len > 0:
                    out_pcm[:, c_lo : c_lo + copy_len] = cand.synth_pcm_lr[:, syn_lo : syn_lo + copy_len]
            out_pcm = enforce_audibility_floor_on_slice(
                out_pcm,
                mix_slice,
                render_start_sample=render_start_sample,
                sound_start_sample=sound_start_sample,
                sound_end_sample=sound_end_sample,
                sample_rate_hz=sr,
            )
        else:
            raw_solo = invert_masked_ms_to_lr_slice(
                track,
                cand,
                render_start_sample=render_start_sample,
                render_end_sample=render_end_sample,
                sound_start_sample=sound_start_sample,
                sound_end_sample=sound_end_sample,
            )
            if mode == "solo":
                out_pcm = enforce_audibility_floor_on_slice(
                    raw_solo,
                    mix_slice,
                    render_start_sample=render_start_sample,
                    sound_start_sample=sound_start_sample,
                    sound_end_sample=sound_end_sample,
                    sample_rate_hz=sr,
                )
            else:
                # Bounded residual: subtracts raw [0, 1] masked source without amplifying residual
                out_pcm = (mix_slice - raw_solo).astype(np.float32)

        wav_bytes = encode_wav_float_bytes(out_pcm, sr)
        return {
            "wavBytes": wav_bytes,
            "startUs": int(sample_to_us(render_start_sample, sr)),
            "endUs": int(sample_to_us(render_end_sample, sr)),
            "soundStartUs": int(cand.start_us),
            "soundEndUs": int(cand.end_us),
            "sampleRateHz": int(sr),
            "sampleCount": int(out_pcm.shape[1]),
        }
