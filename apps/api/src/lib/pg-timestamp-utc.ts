// Raw execute() bypasses Drizzle's UTC decoding for timestamp without time zone.
export function parsePgTimestampUtc(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text);
  const date = new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isFinite(date.getTime()) ? date : null;
}
