const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };

/** Parse "90s", "30m" or "2h" into milliseconds. Returns null for anything else. */
export function parseDuration(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d+)(s|m|h)$/.exec(value.trim());
  if (!m) return null;
  const ms = Number(m[1]) * UNITS[m[2]!]!;
  return ms > 0 ? ms : null;
}
