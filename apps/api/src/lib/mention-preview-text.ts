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
import { nativeMentionKey, nativeMentionTextRefs, nativeMentionTokensToText, type NativeMentionRef } from '@deft/shared';

export type MentionPreviewReader = { orgId: string; userId: string };
export type MentionLabelResolver = (reader: MentionPreviewReader, refs: NativeMentionRef[]) =>
  Promise<Array<{ ref: NativeMentionRef; state: 'available' | 'unavailable'; label?: string }>>;

/** The most references named for one reader in one call; the rest show their kind. */
export const MENTION_PREVIEW_REF_LIMIT = 200;
/** The resolver runs one query per reference, side by side: this many at a time. */
const RESOLVE_BATCH = 25;

// lib/native-mentions.ts imports lib/attention.ts, which uses this module, so
// the resolver is loaded on first use and not when this module is.
const liveResolver: MentionLabelResolver = async (reader, refs) =>
  (await import('./native-mentions.js')).resolveNativeMentions(reader, refs);

/** Text that may hold a token, whole or cut off: anything else is returned untouched. */
function mayHoldToken(text: string | null | undefined): text is string {
  return typeof text === 'string' && text.includes('[[');
}

/**
 * `texts` for one reader, each with its mentions named. A lookup that fails
 * leaves the kinds in place of the names; it never fails the read.
 */
export async function mentionPreviewTexts(
  reader: MentionPreviewReader, texts: ReadonlyArray<string | null>, resolve: MentionLabelResolver = liveResolver,
): Promise<Array<string | null>> {
  if (!texts.some(mayHoldToken)) return [...texts];
  const wanted = new Map<string, NativeMentionRef>();
  for (const text of texts) {
    if (!mayHoldToken(text)) continue;
    for (const ref of nativeMentionTextRefs(text)) {
      if (wanted.size < MENTION_PREVIEW_REF_LIMIT) wanted.set(nativeMentionKey(ref), ref);
    }
  }
  const labels = new Map<string, string>();
  const refs = [...wanted.values()];
  try {
    for (let at = 0; at < refs.length; at += RESOLVE_BATCH) {
      const asked = refs.slice(at, at + RESOLVE_BATCH);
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
  return texts.map((text) => mayHoldToken(text)
    ? nativeMentionTokensToText(text, (ref) => labels.get(nativeMentionKey(ref)))
    : text);
}

/**
 * `items` with the mentions in each body named for that item's own reader
 * (its `user_id` in its `org_id`): one lookup per reader, whatever the number
 * of items. Items with no token are returned as they are.
 */
export async function withMentionNames<T extends { org_id: string; user_id: string; body: string | null }>(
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
    const bodies = await mentionPreviewTexts(reader, at.map((index) => items[index]!.body), resolve);
    at.forEach((index, n) => { shown[index] = { ...items[index]!, body: bodies[n] ?? null }; });
  }
  return shown;
}
