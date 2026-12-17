/** Per-reply stage timings.
 *
 *  The deployed schema is version-locked, so success metrics store their
 *  timing in the existing nullable `error_code` text column as a short
 *  `lat c=...,m=...,t=...` marker (milliseconds). Failure rows keep their real
 *  error code and are never parsed as timings. Admin stats decode the markers
 *  to show average total, model and classifier time. */
export type StageTimings = { classify: number; model: number; total: number };

const MAX_MS = 999999;
const clamp = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_MS, Math.round(n)) : 0;
};

export function encodeTimings(t: Partial<StageTimings>): string {
  const classify = clamp(t.classify);
  const model = clamp(t.model);
  const total = Math.max(clamp(t.total), classify + model);
  return `lat c=${classify},m=${model},t=${total}`.slice(0, 35);
}

export function decodeTimings(code: unknown): StageTimings | null {
  const m = /^lat c=(\d+),m=(\d+),t=(\d+)$/.exec(String(code ?? ""));
  if (!m) return null;
  return { classify: Number(m[1]), model: Number(m[2]), total: Number(m[3]) };
}

/** Milliseconds from a Date.now() mark, never negative. */
export function since(start: number, now = Date.now()): number {
  return Math.max(0, now - start);
}
