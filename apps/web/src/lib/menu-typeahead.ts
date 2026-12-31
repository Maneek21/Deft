export type MenuTypeaheadEntry = {
  label: string;
  disabled?: boolean;
};

export type MenuTypeaheadState = {
  query: string;
  lastTypedAt: number;
};

export type MenuTypeaheadResult = {
  index: number | null;
  state: MenuTypeaheadState;
  handled: boolean;
};

export const MENU_TYPEAHEAD_TIMEOUT_MS = 500;
export const EMPTY_TYPEAHEAD_STATE: MenuTypeaheadState = { query: '', lastTypedAt: 0 };

const COMBINING_DIACRITICS = /[\u0300-\u036f]+/g;
// Leading spaces, channel '#', and emoji/symbol decorations that sit before a label's words.
const LEADING_DECORATION = /^[\s#\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\p{So}\uFE0E\uFE0F\u200D]+/u;
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

export function foldMenuText(text: string): string {
  return text.normalize('NFD').replace(COMBINING_DIACRITICS, '').normalize('NFC').toLowerCase();
}

/**
 * Strips leading spaces, '#', and emoji/icon characters before folding case and accents.
 * Path labels (such as "Engineering / Backend") keep all segments from the visible start.
 */
export function normalizeMenuLabel(label: string): string {
  const stripped = label.replace(LEADING_DECORATION, '');
  return foldMenuText(stripped.length > 0 ? stripped : label.trim());
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (selector: string) => unknown };
  if (el.isContentEditable) return true;
  if (typeof el.tagName === 'string' && /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) return true;
  return typeof el.closest === 'function' && el.closest(EDITABLE_SELECTOR) !== null;
}

function matchesPrefix(label: string, foldedQuery: string, rawPrefixFallback: boolean): boolean {
  if (normalizeMenuLabel(label).startsWith(foldedQuery)) return true;
  return rawPrefixFallback && foldMenuText(label.trimStart()).startsWith(foldedQuery);
}

function findMatch(
  entries: readonly MenuTypeaheadEntry[],
  foldedQuery: string,
  startAt: number,
  rawPrefixFallback: boolean,
): number | null {
  const count = entries.length;
  if (count === 0) return null;
  const first = ((startAt % count) + count) % count;
  for (let offset = 0; offset < count; offset += 1) {
    const index = (first + offset) % count;
    const entry = entries[index];
    if (entry && !entry.disabled && matchesPrefix(entry.label, foldedQuery, rawPrefixFallback)) {
      return index;
    }
  }
  return null;
}

function allSameCharacter(text: string): boolean {
  if (text.length < 2) return false;
  const first = text[0];
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] !== first) return false;
  }
  return true;
}

export function nextMenuTypeaheadMatch(
  entries: readonly MenuTypeaheadEntry[],
  currentIndex: number,
  typed: string,
  state: MenuTypeaheadState,
  now: number,
  timeoutMs = MENU_TYPEAHEAD_TIMEOUT_MS,
): MenuTypeaheadResult {
  if (typed.length !== 1) {
    return { index: null, state, handled: false };
  }
  const active = state.query.length > 0 && now - state.lastTypedAt <= timeoutMs;
  if (typed === ' ' && !active) {
    return { index: null, state: EMPTY_TYPEAHEAD_STATE, handled: false };
  }

  const nextQuery = (active ? state.query : '') + typed;
  const foldedNext = foldMenuText(nextQuery);
  const rawFallback = LEADING_DECORATION.test(nextQuery);

  if (nextQuery.length === 1) {
    const startAt = currentIndex >= 0 ? currentIndex + 1 : 0;
    const index = findMatch(entries, foldedNext, startAt, rawFallback);
    // A sign that finds nothing keeps what it means elsewhere on the page ("?" opens the list of shortcuts).
    if (index === null && !/[\p{L}\p{N}]/u.test(typed)) return { index, state: EMPTY_TYPEAHEAD_STATE, handled: false };
    return { index, state: { query: nextQuery, lastTypedAt: now }, handled: true };
  }

  // The same letter again goes on to the next entry that starts with it, also past one that starts with it twice,
  // as in the browser's own lists. The word goes on all the same: "a", "a", "r" ends on "Aaron".
  if (allSameCharacter(foldedNext)) {
    const cycleStart = currentIndex >= 0 ? currentIndex + 1 : 0;
    const cycled = findMatch(entries, foldMenuText(typed), cycleStart, LEADING_DECORATION.test(typed));
    return { index: cycled, state: { query: nextQuery, lastTypedAt: now }, handled: true };
  }

  const startAt = currentIndex >= 0 ? currentIndex : 0;
  const index = findMatch(entries, foldedNext, startAt, rawFallback);
  return { index, state: { query: nextQuery, lastTypedAt: now }, handled: true };
}
