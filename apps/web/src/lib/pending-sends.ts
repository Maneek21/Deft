/**
 * The person's own messages between Send and the server's answer. They are drawn in the chat's list but never put in
 * it: read markers, Knowledge marks, approvals and the edit-last-message shortcut only see what the server saved.
 *
 * The saved message can come before the answer (its live event, or a history read). Until the answer says which one it
 * is, the person's own new messages wait, and the row being sent stands where the first of them will be: there are
 * never two copies, and nothing changes place when the answer comes.
 */
type Row = { id: string; user_id: string; created_at: string };

export type PendingSend<T extends Row> = {
  message: T;
  spaceId: string;
  scope: string | null;
  /** The person's own messages shown when it was sent, and those answered for since: not this one. */
  known: ReadonlySet<string>;
  /** Own messages from before this time are older history. */
  since: number;
};

// With nothing shown to compare with, the server's clock may be this far behind the browser's.
const CLOCK_SLACK_MS = 60_000;

const timeOf = (row: { created_at: string }) => Date.parse(row.created_at) || 0;

export function beginSend<T extends Row>(message: T, shown: readonly T[], place: { spaceId: string; scope: string | null }): PendingSend<T> {
  const now = timeOf(message);
  const newest = shown.reduce((latest, row) => Math.max(latest, timeOf(row)), 0);
  return {
    ...place,
    // Never above, or a day before, what it is sent after.
    message: newest > now ? { ...message, created_at: new Date(newest).toISOString() } : message,
    known: new Set(shown.filter((row) => row.user_id === message.user_id).map((row) => row.id)),
    since: newest || now - CLOCK_SLACK_MS,
  };
}

/** The answer came (`savedId`), or the send failed. */
export function endSend<T extends Row>(sends: readonly PendingSend<T>[], id: string, savedId?: string): PendingSend<T>[] {
  return sends.filter((send) => send.message.id !== id)
    .map((send) => (savedId ? { ...send, known: new Set([...send.known, savedId]) } : send));
}

/** The list as it is drawn: the saved messages with the ones being sent. */
export function withPendingSends<T extends Row>(messages: readonly T[], sends: readonly PendingSend<T>[]): readonly T[] {
  if (sends.length === 0) return messages;
  const waiting = [...sends];
  const drawn: T[] = [];
  for (const row of messages) {
    const own = sends.some((send) => row.user_id === send.message.user_id && !send.known.has(row.id) && timeOf(row) >= send.since);
    if (!own) { drawn.push(row); continue; }
    const next = waiting.shift();
    if (next) drawn.push(next.message);
  }
  return [...drawn, ...waiting.map((send) => send.message)];
}
