// The command palette's message filters: From, In, Before and After, set with
// a button or typed as `from:`, `in:`, `before:` and `after:`.
//
// A filter is one of those words at the start of a word, a colon, and a value
// right after it (in quotes when it has spaces). Any other colon is ordinary
// text: "fix: login", "10:30", a web address.

export type FilterKey = 'from' | 'in' | 'before' | 'after';
export const FILTER_KEYS: readonly FilterKey[] = ['from', 'in', 'before', 'after'];
export const FILTER_LABEL: Record<FilterKey, string> = { from: 'From', in: 'In', before: 'Before', after: 'After' };

/** A filter that is set: a person's or space's id, or a day (YYYY-MM-DD), and how it is shown. */
export type SearchFilter = { key: FilterKey; value: string; label: string };

/** A person, space or day to choose, as GET /api/search/suggestions answers them. */
export type FilterSuggestion = { id: string; name: string; kind: string; detail: string | null; match: 'exact' | 'word' | 'part' };

export type FilterToken = { key: FilterKey; value: string; start: number; end: number };

/**
 * What the text asks for next: to suggest values for the filter being typed,
 * to look up one that is typed in full, to say a date is not one, or to
 * search.
 */
export type SearchStep = { kind: 'search' } | { kind: 'suggest' | 'resolve' | 'badDate'; token: FilterToken };

const TOKEN = /(^|\s)(from|in|before|after):(?:(["“”])([^"“”]*)(["“”]?)|(\S*))/gi;

/** A real day, written YYYY-MM-DD, in a year the server takes. */
export function isDay(value: string): boolean {
  if (!/^[12]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

const isDateKey = (key: FilterKey) => key === 'before' || key === 'after';

export function nextSearchStep(text: string, caret: number): SearchStep {
  let next: SearchStep = { kind: 'search' };
  for (const match of text.matchAll(TOKEN)) {
    const key = match[2]!.toLowerCase() as FilterKey;
    const start = match.index + match[1]!.length;
    const end = match.index + match[0].length;
    const token: FilterToken = { key, value: (match[4] ?? match[6] ?? '').trim(), start, end };
    const closed = Boolean(match[5]);
    const typing = !closed && caret > start + key.length && caret <= end;
    if (isDateKey(key) && isDay(token.value)) {
      if (next.kind === 'search') next = { kind: 'resolve', token };
    } else if (typing) {
      return { kind: 'suggest', token };
    } else if (!token.value || next.kind !== 'search') {
      continue;
    } else if (!isDateKey(key)) {
      next = { kind: 'resolve', token };
    } else if (/^\d/.test(token.value)) {
      next = { kind: 'badDate', token };
    }
  }
  return next;
}

/** The text without `token`, and where the caret goes. */
export function removeToken(text: string, token: FilterToken): { text: string; caret: number } {
  const before = text.slice(0, token.start).trimEnd();
  const left = before ? `${before} ` : '';
  return { text: left + text.slice(token.end).trimStart(), caret: left.length };
}

/** `filters` with `filter` in, in place of another of its kind, in the order they are shown. */
export function withFilter(filters: SearchFilter[], filter: SearchFilter): SearchFilter[] {
  return FILTER_KEYS.flatMap((key) => (key === filter.key ? [filter] : filters.filter((other) => other.key === key)));
}

/** The one a typed name fits: the only one called exactly that, or else the only one with it as a word. Null asks. */
export function chooseSuggestion(items: FilterSuggestion[]): FilterSuggestion | null {
  for (const match of ['exact', 'word'] as const) {
    const fits = items.filter((item) => item.match === match);
    if (fits.length > 0) return fits.length === 1 ? fits[0]! : null;
  }
  return null;
}

/** Days to choose for `before:` and `after:`; `today` is today's date where the person is. */
export function dateSuggestions(typed: string, today: string): FilterSuggestion[] {
  const from = Date.parse(`${today}T00:00:00Z`);
  return ([['Today', 0], ['Yesterday', 1], ['7 days ago', 7], ['30 days ago', 30]] as const)
    .map(([name, days]) => ({ id: new Date(from - days * 86_400_000).toISOString().slice(0, 10), name }))
    .filter((day) => day.id.startsWith(typed) || day.name.toLowerCase().startsWith(typed.toLowerCase()))
    .map((day) => ({ ...day, kind: 'day', detail: day.id, match: 'part' as const }));
}

const PARAM: Record<FilterKey, string> = { from: 'author_id', in: 'space_id', before: 'before', after: 'after' };

/** The filters as they follow `q=` in a search address. Days are the person's own, so their time zone goes with them. */
export function filterParams(filters: SearchFilter[], timezone: string): string {
  const parts = filters.map((filter) => `&${PARAM[filter.key]}=${encodeURIComponent(filter.value)}`);
  if (filters.some((filter) => isDateKey(filter.key))) parts.push(`&tz=${encodeURIComponent(timezone)}`);
  return parts.join('');
}
