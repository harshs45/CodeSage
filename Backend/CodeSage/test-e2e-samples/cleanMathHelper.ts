// Harmless clean utility fixture for Phase 3 E2E verification (unused by runtime).

export function clampRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError('Numeric bounds must be finite.');
  }
  if (min > max) {
    throw new RangeError('Minimum bound cannot exceed maximum bound.');
  }
  return Math.min(Math.max(value, min), max);
}
