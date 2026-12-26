/**
 * The person's own messages between Send and the server's answer. They are drawn in the chat's list but never put in
 * it: read markers, Knowledge marks, approvals and the edit-last-message shortcut only see what the server saved.
 *
 * The saved message can come before the answer (its live event, or a history read). Until the answer says which one it
 * is, a new message of the person's own with the same words and attachments stands for it: there are never two copies,
 * and nothing changes place when the answer comes. Any other message, as one sent from another tab, is drawn as it is.
 */
type Row = { id: string; user_id: string; created_at: string; content: string; file_ids?: string[]; metadata?: Record<string, unknown> | null };

/** What was there before a message was first tried: none of it is that message. */
export type BeforeSend = {
  /** The person's own messages shown, and those answered for since. */
  known: ReadonlySet<string>;
  /** Own messages from before this time are older history. */
  since: number;
};

export type PendingSend<T extends Row> = BeforeSend & {
  message: T;
  /** Own messages on screen when this try began: they stay as they are, also the one an earlier try left there. */
  shown: ReadonlySet<string>;
  /** Not posted yet, so no saved message is this one. */
  waits?: true;
};

// With nothing shown to compare with, the server's clock may be this far behind the browser's.
const CLOCK_SLACK_MS = 60_000;

const timeOf = (row: { created_at: string }) => Date.parse(row.created_at) || 0;

/** The person's own among the messages shown. */
export const ownIds = (shown: readonly Row[], userId: string) => new Set(shown.filter((row) => row.user_id === userId).map((row) => row.id));

/** `before`: from the first try, when this one repeats it (the same Idempotency-Key), so what that try saved is found. */
export function beginSend<T extends Row>(message: T, shown: readonly T[], before?: BeforeSend): PendingSend<T> {
  const now = timeOf(message);
  const newest = shown.reduce((latest, row) => Math.max(latest, timeOf(row)), 0);
  const own = ownIds(shown, message.user_id);
  return {
    // Never above, or a day before, what it is sent after.
    message: newest > now ? { ...message, created_at: new Date(newest).toISOString() } : message,
    known: before?.known ?? own,
    since: before?.since ?? (newest || now - CLOCK_SLACK_MS),
    shown: own,
  };
}

/** The answer came (`savedId`), or the send failed. */
export function endSend<T extends Row, S extends PendingSend<T>>(sends: readonly S[], id: string, savedId?: string): S[] {
  return sends.filter((send) => send.message.id !== id)
    .map((send) => (savedId ? { ...send, known: new Set([...send.known, savedId]) } : send));
}

const MENTION = /(<@[^>]*>|@[\p{L}\p{M}\p{N}_-]*[\p{L}\p{M}\p{N}_])/u;
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** Whether `saved` can be what the server made of `sent`: it keeps the words, and writes a typed @name as a mention. */
function sameWords(sent: string, saved: string): boolean {
  if (sent === saved) return true;
  if (!sent.includes('@')) return false;
  const pattern = sent.split(MENTION).map((part, at) => (at % 2 && !part.startsWith('<') ? `(?:${literal(part)}|<@[^>]*>)` : literal(part)));
  return new RegExp(`^${pattern.join('')}$`, 'u').test(saved);
}

const attached = (row: Row) => JSON.stringify([
  row.file_ids ?? [], (Array.isArray(row.metadata?.documents) ? row.metadata.documents as Array<{ id?: unknown } | null> : []).map((doc) => doc?.id),
]);

/** Which saved message (by id) stands for which one being sent, as far as can be told before the answer. */
export function savedForSends<T extends Row, S extends PendingSend<T>>(messages: readonly T[], sends: readonly S[]): Map<string, S> {
  const found = new Map<string, S>();
  const waiting = sends.filter((send) => !send.waits);
  for (const row of messages) {
    if (waiting.length === 0) break;
    const at = waiting.findIndex((send) => row.user_id === send.message.user_id && !send.known.has(row.id) && timeOf(row) >= send.since
      && sameWords(send.message.content, row.content) && attached(row) === attached(send.message));
    if (at >= 0) found.set(row.id, waiting.splice(at, 1)[0]!);
  }
  return found;
}

/** The list as it is drawn: every saved message, once, with the ones being sent. */
export function withPendingSends<T extends Row>(messages: readonly T[], sends: readonly PendingSend<T>[]): readonly T[] {
  if (sends.length === 0) return messages;
  const saved = savedForSends(messages, sends);
  const stood = new Set(saved.values());
  return [
    ...messages.map((row) => {
      const send = saved.get(row.id);
      return send && !send.shown.has(row.id) ? send.message : row;
    }),
    ...sends.filter((send) => !stood.has(send)).map((send) => send.message),
  ];
}
