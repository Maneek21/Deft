/**
 * Which messages a read of a room's receipts asks about
 * (`/api/agent/actions/settled-by-space`, hooks/use-room-receipts.ts): those
 * the channel and its thread panel show when the read goes out, and the
 * requests their agent messages name (lib/approval-place.ts draws a receipt
 * under such a message when the request itself is not loaded).
 */
export type ReceiptMessage = { id: string; metadata?: unknown };

/** The most ids one address holds, as the server takes them (apps/api/src/routes/agent.ts). */
export const RECEIPT_MESSAGES_PER_READ = 150;
/** The most addresses one read is split over; a list longer than that asks for the room's newest receipts. */
const PARTS_PER_READ = 3;

/** The ids to ask about, oldest first: a request that only an agent's message names is older than what is loaded. */
export function receiptMessageIds(messages: readonly ReceiptMessage[]): string[] {
  const requests = messages.flatMap(({ metadata }) => {
    const named = metadata as { agent_action_id?: unknown; source_message_id?: unknown } | null | undefined;
    return named?.agent_action_id && typeof named.source_message_id === 'string' && named.source_message_id ? [named.source_message_id] : [];
  });
  return [...new Set([...requests, ...messages.map((message) => message.id)])];
}

/** What each list on screen holds, by the room's receipts key; undefined for a list that does not say. */
const held = new Map<string, Set<{ ids: readonly string[] | undefined }>>();
/** The messages the last read of a key asked about; `ids` null when it asked for the room's newest receipts. */
const asked = new Map<string, { ids: ReadonlySet<string> | null }>();

/** A list on screen shows these messages now. Returns the release. */
export function holdReceiptMessages(key: string, ids: readonly string[] | undefined): () => void {
  const lists = held.get(key) ?? new Set();
  const list = { ids };
  held.set(key, lists.add(list));
  return () => {
    lists.delete(list);
    if (lists.size === 0 && held.get(key) === lists) held.delete(key);
  };
}

/** The messages a read of `key` asks about now, or null for the room's newest receipts. */
function wanted(key: string): string[] | null {
  const ids = new Set<string>();
  const lists = held.get(key);
  if (!lists) return null;
  for (const list of lists) {
    if (!list.ids) return null;
    for (const id of list.ids) ids.add(id);
  }
  return ids.size > RECEIPT_MESSAGES_PER_READ * PARTS_PER_READ ? null : [...ids];
}

/** The addresses that answer `key` now: the key itself, or one for each part of its messages (none for no message). */
export function receiptReadUrls(key: string): string[] {
  const ids = wanted(key);
  if (!ids) return [key];
  const urls: string[] = [];
  for (let from = 0; from < ids.length; from += RECEIPT_MESSAGES_PER_READ) {
    urls.push(`${key}&message_ids=${ids.slice(from, from + RECEIPT_MESSAGES_PER_READ).map(encodeURIComponent).join(',')}`);
  }
  return urls;
}

/** A read of `key` goes out, about what is on screen now. Returns how to take that back when the read brings nothing. */
export function noteReceiptsAsked(key: string): () => void {
  const ids = wanted(key);
  const before = asked.get(key);
  const now = { ids: ids && new Set(ids) };
  asked.set(key, now);
  return () => {
    if (asked.get(key) !== now) return;
    if (before) asked.set(key, before);
    else asked.delete(key);
  };
}

/** What the last read of `key` asked about: null for the newest receipts, undefined when none has gone out. */
export function askedAboutReceipts(key: string): ReadonlySet<string> | null | undefined {
  return asked.get(key)?.ids;
}

/**
 * Whether a list now holds messages from the history that the last read did
 * not ask about, so their receipts are missing. `before`: what the list held
 * until now, or null for a list just loaded. One message at the end is a new
 * one: what comes to it later has its own event or the next poll.
 */
export function messagesLoadedSince(
  ids: readonly string[], before: ReadonlySet<string> | null, askedAbout: ReadonlySet<string> | null | undefined,
): boolean {
  // Nothing has gone out yet (the first read asks about these), or the last read asked about no message in particular.
  if (!askedAbout) return false;
  const missing = ids.filter((id) => !askedAbout.has(id) && !before?.has(id));
  if (missing.length === 0) return false;
  if (!before) return true;
  // More than one at once, or one that does not stand at the end of what the list held.
  return missing.length > 1 || ids[ids.length - 1] !== missing[0] || !ids.some((id) => before.has(id));
}
