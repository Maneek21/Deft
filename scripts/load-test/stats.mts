/** Statistics of the load test. Pure functions, tested in stats.test.mts. */

export type Summary = { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };

export const round = (value: number, digits = 1): number => Math.round(value * 10 ** digits) / 10 ** digits;

/** Nearest-rank percentile: always one of the measured values, null without any. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError('p must be between 0 and 100');
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export function summarize(values: readonly number[]): Summary {
  const at = (p: number) => {
    const value = percentile(values, p);
    return value === null ? null : round(value);
  };
  return { count: values.length, p50: at(50), p95: at(95), p99: at(99), max: at(100) };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export type Spread = { median: number; min: number; max: number; percent: number | null };

/** Several runs of one version: the middle, the ends, and (max - min) as a percentage of the median. */
export function spread(values: readonly number[]): Spread | null {
  const middle = median(values);
  if (middle === null) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return { median: middle, min, max, percent: middle === 0 ? null : ((max - min) / Math.abs(middle)) * 100 };
}

/** Change from a to b in percent; null when a is zero. */
export const changePercent = (a: number, b: number): number | null => (a === 0 ? null : ((b - a) / Math.abs(a)) * 100);

/** Whether two sets of runs do not overlap at all: only then is a difference more than the spread between runs. */
export function rangesApart(a: Spread, b: Spread): boolean {
  return a.max < b.min || b.max < a.min;
}

/** Every number in a nested object, by its dotted path. */
export function flattenNumbers(value: unknown, path = '', into = new Map<string, number>()): Map<string, number> {
  if (typeof value === 'number') into.set(path, value);
  else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) flattenNumbers(child, path ? `${path}.${key}` : key, into);
  }
  return into;
}
