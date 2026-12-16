/**
 * Names for the mentions in a preview (an Inbox row's body, a DM's last
 * message): plain text, where a stored mention `[[deft:kind:id]]` would
 * otherwise show as it is stored.
 *
 * Each token becomes the name its READER may be told, by the same rules as the
 * chip in the chat (resolveNativeMentions: a guest's people, task and document
 * visibility, an agent's boundary), or its kind (`@Person`, `@Task`,
 * `@Document`, `@Wiki`) for anything else. A preview therefore never tells a
 * reader a name the chat would not, and never shows the stored token.
 *
 * Names are looked up when the preview is read, so a rename or a lost access
 * shows at once and nothing is stored.
 */
import { NATIVE_MENTION_LIMIT, nativeMentionKey, nativeMentionTextRefs, nativeMentionTokensToText, wholeCharacterEnd, type NativeMentionRef } from '@deft/shared';

export type MentionPreviewReader = { orgId: string; userId: string };
export type MentionLabelResolver = (reader: MentionPreviewReader, refs: NativeMentionRef[]) =>
  Promise<Array<{ ref: NativeMentionRef; state: 'available' | 'unavailable'; label?: string }>>;

/**
 * How a text is shown once named:
 * - `html`: the text is HTML text (a notification's body), and each name is
 *   written escaped, so it reads as the name when read as HTML once;
 * - `limit`: at most this many characters as shown, names included, cut on
 *   whole names and whole characters, ending in "…" when cut.
 */
export type NamedTextShape = { html?: boolean; limit?: number };

/** A mention's Inbox text: at most this many characters as shown, its names included. */
export const MENTION_BODY_MAX_CHARS = 200;

/** A notification's body (HTML), and a mention's at most MENTION_BODY_MAX_CHARS. */
export function notificationBodyShape(isMention: boolean): NamedTextShape {
  return isMention ? { html: true, limit: MENTION_BODY_MAX_CHARS } : { html: true };
}

/** The most references named for one reader in one call; the rest show their kind. */
export const MENTION_PREVIEW_REF_LIMIT = 200;
/** A resolver given by the caller is asked this many references at a time. */
const RESOLVE_BATCH = 25;
/**
 * The live resolver reads each kind of reference in one statement, so it is
 * asked as many as it takes in one call (NATIVE_MENTION_LIMIT): two calls for
 * MENTION_PREVIEW_REF_LIMIT references.
 */
const LIVE_RESOLVE_BATCH = NATIVE_MENTION_LIMIT;

// lib/native-mentions.ts imports lib/attention.ts, which uses this module, so
// the resolver is loaded on first use and not when this module is.
const liveResolver: MentionLabelResolver = async (reader, refs) =>
  (await import('./native-mentions.js')).resolveNativeMentions(reader, refs);

/** Text that may hold a token, whole or cut off: anything else is returned untouched. */
function mayHoldToken(text: string | null | undefined): text is string {
  return typeof text === 'string' && text.includes('[[');
}

/**
 * The names `reader` may be told for the mentions in `texts`, by reference
 * key: one lookup for all of them, in small batches. A lookup that fails
 * keeps what it has; the rest show their kinds. It never fails the read.
 */
async function mentionLabels(
  reader: MentionPreviewReader, texts: ReadonlyArray<string | null>, resolve: MentionLabelResolver,
): Promise<Map<string, string>> {
  const wanted = new Map<string, NativeMentionRef>();
  for (const text of texts) {
    if (!mayHoldToken(text)) continue;
    for (const ref of nativeMentionTextRefs(text)) {
      if (wanted.size < MENTION_PREVIEW_REF_LIMIT) wanted.set(nativeMentionKey(ref), ref);
    }
  }
  const labels = new Map<string, string>();
  const refs = [...wanted.values()];
  const batch = resolve === liveResolver ? LIVE_RESOLVE_BATCH : RESOLVE_BATCH;
  try {
    for (let at = 0; at < refs.length; at += batch) {
      const asked = refs.slice(at, at + batch);
      const askedKeys = new Set(asked.map(nativeMentionKey));
      for (const shown of await resolve(reader, asked)) {
        const key = nativeMentionKey(shown.ref);
        // Only an answer to what was asked, and only a name the reader may be told.
        if (askedKeys.has(key) && shown.state === 'available' && typeof shown.label === 'string') labels.set(key, shown.label);
      }
    }
  } catch {
    console.warn('[mention-preview] names could not be looked up; showing kinds');
  }
  return labels;
}

function namedText(text: string, label: (ref: NativeMentionRef) => string | undefined, shape: NamedTextShape = {}): string {
  const options = { html: shape.html === true };
  const whole = nativeMentionTokensToText(text, label, undefined, options);
  if (shape.limit === undefined) return whole;
  if (nativeMentionTokensToText(text, label, shape.limit, options) === whole) return whole;
  return `${nativeMentionTokensToText(text, label, Math.max(0, shape.limit - 1), options)}…`;
}

/**
 * `texts` for one reader, each with its mentions named, and shown as `shape`
 * says (one shape for all, or one per text). A lookup that fails leaves the
 * kinds in place of the names; it never fails the read.
 */
export async function mentionPreviewTexts(
  reader: MentionPreviewReader, texts: ReadonlyArray<string | null>, resolve: MentionLabelResolver = liveResolver,
  shape?: NamedTextShape | ReadonlyArray<NamedTextShape | undefined>,
): Promise<Array<string | null>> {
  if (!texts.some(mayHoldToken)) return [...texts];
  const labels = await mentionLabels(reader, texts, resolve);
  const label = (ref: NativeMentionRef) => labels.get(nativeMentionKey(ref));
  const shapeAt = (at: number): NamedTextShape | undefined =>
    (Array.isArray(shape) ? (shape as ReadonlyArray<NamedTextShape | undefined>)[at] : shape as NamedTextShape | undefined);
  return texts.map((text, at) => mayHoldToken(text) ? namedText(text, label, shapeAt(at)) : text);
}

/**
 * A preview of `limit` characters reads this many times the limit from the
 * start of its text: a stored token is longer than the name shown for it.
 */
const PREVIEW_START_FACTOR = 5;

/**
 * The start of `text` that a preview of `limit` characters reads. The read
 * may stop inside a token, which the naming then drops. Stopped between the
 * two brackets that open one, it would leave a bracket that reads as text,
 * and an "@" typed before it: it stops before them. A token escaped with a
 * backslash is literal text, so its first bracket is kept. It never stops
 * inside a character either (an emoji, a flag, a keycap).
 */
function previewStart(text: string, limit: number): string {
  let end = limit * PREVIEW_START_FACTOR;
  if (text.length <= end) return text;
  end = wholeCharacterEnd(text, end);
  if (text[end - 1] === '[' && text[end] === '[' && text[end - 2] !== '\\') end -= 1;
  if (text[end - 1] === '@' && text.startsWith('[[', end)) end -= 1;
  return text.slice(0, end);
}

/**
 * The start of each text as a preview of at most `limit` characters, for one
 * reader (the dashboard's Unread card: a chat's last message).
 *
 * The mentions are named first and the length is counted as shown, so a
 * stored token is never cut in half: a name is shown whole, or left out when
 * it would cross the limit. Only the start of a long text is read
 * (previewStart), so a message that opens with many mentions in a row can
 * preview shorter than the limit. Names and kinds are mentionPreviewTexts'.
 */
export async function mentionPreviewStarts(
  reader: MentionPreviewReader, texts: ReadonlyArray<string | null>, limit: number, resolve: MentionLabelResolver = liveResolver,
): Promise<Array<string | null>> {
  const starts = texts.map((text) => (typeof text === 'string' ? previewStart(text, limit) : null));
  const labels = starts.some(mayHoldToken) ? await mentionLabels(reader, starts, resolve) : new Map<string, string>();
  return starts.map((start, at) => {
    if (start === null) return null;
    const shown = nativeMentionTokensToText(start, (ref) => labels.get(nativeMentionKey(ref)), limit);
    // Text left unread leaves no space at the end of what is shown.
    return start.length < (texts[at] ?? '').length ? shown.trimEnd() : shown;
  });
}

/** A mention's row: a native mention's attention item, a mention notification. */
function isMentionRow(item: { type?: unknown; kind?: unknown; source_type?: unknown }): boolean {
  return item.source_type === 'native_mention' || item.type === 'mention' || item.kind === 'mention';
}

/**
 * `items` with the mentions in each body named for that item's own reader
 * (its `user_id` in its `org_id`): one lookup per reader, whatever the number
 * of items. A body is HTML (notificationBodyShape), so each name is written
 * escaped, and a mention's body is at most MENTION_BODY_MAX_CHARS as shown,
 * names included. Items with no token are returned as they are.
 */
export async function withMentionNames<T extends { org_id: string; user_id: string; body: string | null; type?: unknown; kind?: unknown; source_type?: unknown }>(
  items: readonly T[], resolve: MentionLabelResolver = liveResolver,
): Promise<T[]> {
  const readers = new Map<string, { reader: MentionPreviewReader; at: number[] }>();
  items.forEach((item, at) => {
    if (!mayHoldToken(item.body)) return;
    const key = JSON.stringify([item.org_id, item.user_id]);
    const group = readers.get(key) ?? { reader: { orgId: item.org_id, userId: item.user_id }, at: [] };
    group.at.push(at);
    readers.set(key, group);
  });
  const shown = [...items];
  for (const { reader, at } of readers.values()) {
    const bodies = await mentionPreviewTexts(reader, at.map((index) => items[index]!.body), resolve,
      at.map((index) => notificationBodyShape(isMentionRow(items[index]!))));
    at.forEach((index, n) => { shown[index] = { ...items[index]!, body: bodies[n] ?? null }; });
  }
  return shown;
}
