'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { chooseSuggestion, dateSuggestions, type FilterKey, type FilterSuggestion, type SearchFilter, type SearchStep } from '@/lib/search-filters';
import { dateKeyInUserTimezone } from '@/lib/time';

export type FilterChoices = {
  /** The people, spaces or days to choose from. */
  items: FilterSuggestion[];
  /** Why nothing could be taken for the person, or what to do. */
  message: string | null;
  loading: boolean;
  /** The typed name fits several: nothing is selected until the person moves to one. */
  ambiguous: boolean;
};

const DATE_HINT = 'Type a date as YYYY-MM-DD, for example 2026-12-31.';
const NONE: FilterChoices = { items: [], message: null, loading: false, ambiguous: false };

const isMe = (value: string) => 'me'.startsWith(value.trim().toLowerCase());

/** What to say over the list when a name was typed in full but not taken, or there is nothing to choose. */
function question(key: FilterKey, value: string, items: FilterSuggestion[]): string {
  if (items.length === 0 && !value) return key === 'from' ? 'No people to filter by.' : 'No spaces to filter by.';
  if (items.length === 0) return key === 'from' ? `No one is called “${value}”.` : `No space is called “${value}”.`;
  if (items.some((item) => item.match !== 'part')) {
    return key === 'from' ? `Several people fit “${value}”. Choose one.` : `Several spaces fit “${value}”. Choose one.`;
  }
  return key === 'from' ? `No one is called exactly “${value}”. Choose one.` : `No space is called exactly “${value}”. Choose one.`;
}

/**
 * The choices for the filter in `step`, asked of the server while it is
 * typed. A filter typed in full is looked up, and taken with `onResolved`
 * when it fits exactly one. `text` is the whole field: the same filter typed
 * twice is looked up again once the first is taken out of it.
 */
export function useFilterChoices(step: SearchStep, text: string, me: { id: string; name: string } | null, onResolved: (filter: SearchFilter) => void): FilterChoices {
  const token = step.kind === 'search' ? null : step.token;
  const kind = step.kind;
  const key = token?.key ?? null;
  const value = token?.value ?? '';
  const asked = `${kind}:${key}:${value}`;
  const [answer, setAnswer] = useState<{ asked: string; items: FilterSuggestion[] | null } | null>(null);
  const meId = me?.id ?? null;
  const resolving = kind === 'resolve' ? text : null;

  // The newest one, without asking the server again when only the caret moved.
  const resolved = useRef(onResolved);
  useLayoutEffect(() => { resolved.current = onResolved; }, [onResolved]);

  useEffect(() => {
    if (!key || kind === 'badDate') return;
    if (key === 'before' || key === 'after') {
      if (kind === 'resolve') resolved.current({ key, value, label: value });
      return;
    }
    if (kind === 'resolve' && key === 'from' && meId && value.toLowerCase() === 'me') {
      resolved.current({ key, value: meId, label: 'Me' });
      return;
    }
    let current = true;
    const timer = setTimeout(async () => {
      let items: FilterSuggestion[] | null = null;
      try {
        const res = await api.get(`/api/search/suggestions?kind=${key}&q=${encodeURIComponent(value.slice(0, 200))}`);
        const data = res.ok ? await res.json() : null;
        if (Array.isArray(data?.items)) items = data.items;
      } catch { /* said below */ }
      if (!current) return;
      const one = kind === 'resolve' && items ? chooseSuggestion(items) : null;
      if (one) resolved.current({ key, value: one.id, label: one.name });
      else setAnswer({ asked, items });
    }, kind === 'suggest' ? 120 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [asked, kind, key, value, meId, resolving]);

  return useMemo(() => {
    if (!key) return NONE;
    if (key === 'before' || key === 'after') {
      const items = dateSuggestions(value, dateKeyInUserTimezone(new Date()));
      if (kind === 'badDate') return { ...NONE, message: `“${value}” is not a date. ${DATE_HINT}` };
      return { ...NONE, items, message: items.length > 0 ? null : DATE_HINT };
    }
    const mine: FilterSuggestion[] = key === 'from' && kind === 'suggest' && me && isMe(value)
      ? [{ id: me.id, name: 'Me', kind: 'human', detail: me.name, match: 'exact' }] : [];
    if (answer?.asked !== asked) return { ...NONE, items: mine, loading: true };
    if (!answer.items) return { ...NONE, items: mine, message: 'Suggestions are unavailable. Please try again.' };
    const items = [...mine, ...answer.items.filter((item) => item.id !== mine[0]?.id)];
    const several = mine.length === 0 && value !== '' && answer.items.some((item) => item.match !== 'part') && !chooseSuggestion(answer.items);
    return {
      items, loading: false,
      message: kind === 'resolve' || several || items.length === 0 ? question(key, value, items) : null,
      ambiguous: kind === 'resolve' || several,
    };
  }, [key, kind, value, asked, answer, me]);
}
