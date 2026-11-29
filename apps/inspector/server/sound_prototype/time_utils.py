"""Sample-exact microsecond conversions and musical pitch formatting utilities."""

from __future__ import annotations

from fractions import Fraction
import math

US_PER_SEC = 1_000_000

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")


def sample_to_us(sample: int, sample_rate_hz: int) -> int:
    """Convert a sample index to microseconds with 1-sample round-trip exactness."""
    if sample_rate_hz <= 0:
        raise ValueError(f"sample_rate_hz must be positive, got {sample_rate_hz}")
    s = int(sample)
    if s < 0:
        raise ValueError(f"sample must be non-negative, got {s}")
    return int(round(Fraction(s * US_PER_SEC, int(sample_rate_hz))))


def us_to_sample(at_us: int, sample_rate_hz: int) -> int:
    """Convert microseconds to the nearest sample index."""
    if sample_rate_hz <= 0:
        raise ValueError(f"sample_rate_hz must be positive, got {sample_rate_hz}")
    t = int(at_us)
    if t < 0:
        raise ValueError(f"at_us must be non-negative, got {t}")
    return int(round(Fraction(t * int(sample_rate_hz), US_PER_SEC)))


def clamp_int(val: int, lo: int, hi: int) -> int:
    if val < lo:
        return lo
    if val > hi:
        return hi
    return int(val)


def safe_float(val: float | None, *, default: float | None = None, digits: int = 4) -> float | None:
    if val is None:
        return default
    f = float(val)
    if not math.isfinite(f):
        return default
    return round(f, digits)


def hz_to_note_name(freq_hz: float) -> str:
    """Format a fundamental frequency in Hz as a concise musical pitch label (e.g., 'A4')."""
    if not math.isfinite(freq_hz) or freq_hz <= 16.0:
        return f"{max(0.0, float(freq_hz)):.0f} Hz"
    midi = int(round(69.0 + 12.0 * math.log2(freq_hz / 440.0)))
    midi = max(0, min(127, midi))
    note = _NOTE_NAMES[midi % 12]
    octave = (midi // 12) - 1
    return f"{note}{octave}"
