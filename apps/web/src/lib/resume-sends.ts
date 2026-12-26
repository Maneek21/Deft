/** After a reload: posts what the page before it was sending, once more and under the same keys, or puts it back into its box. */
import { chatDraftKey, draftWaitsForItsPerson } from './chat-drafts';
import { giveBack, keptDraft, NOT_SENT, takePlace } from './composer-text';
import { keptSends, type KeptSend } from './kept-sends';
import { knowsKept, postMessage, roomOutbox, SavedThenDeletedError, type OutboxRow, type RoomKept } from './room-outbox';


/** What is older is not sent by itself any more. */
export const SEND_AGAIN_MS = 5 * 60_000;

/** `scope`: as the chat names its outboxes. `avatar`: the person's own, for what is drawn while it is on its way. */
export function resumeKeptSends(who: { orgId: string; userId: string }, scope: string | null, avatar: string | null): void {
  const mine = chatDraftKey(who, '-')?.slice(0, -1);
  if (!mine || !scope) return;
  const boxes = new Map<string, Array<{ name: string; send: KeptSend }>>();
  for (const one of keptSends(mine)) if (!knowsKept(one.name)) boxes.set(one.send.draftKey, [...boxes.get(one.send.draftKey) ?? [], one]);
  for (const [draftKey, kept] of boxes) void resumeBox(draftKey, kept as Array<{ name: string; send: RoomKept }>, scope, avatar);
}

async function resumeBox(draftKey: string, kept: Array<{ name: string; send: RoomKept }>, scope: string, avatar: string | null) {
  const outbox = roomOutbox<OutboxRow>(scope, kept[0]!.send.room);
  // Their places come first: what is sent from now on goes after them.
  const line = kept.map(({ name, send }) => {
    const place = takePlace(draftKey);
    const row = send.row && { ...send.row, ...('user_avatar' in send.row ? { user_avatar: avatar } : {}) };
    return { send, place, id: outbox.resume({ ...send, row }, name, place.at) };
  });
  const inBox = line.filter(({ send }) => send.failed);
  // Its text is in the kept draft, unless that was too long for one.
  if (inBox.length > 0 && !keptDraft(draftKey)) giveBack(draftKey, inBox.map(({ send }) => send.doc), '', inBox[0]!.place);
  for (const { place } of inBox) place.leave();

  const going = line.filter(({ send }) => !send.failed);
  while (going.length > 0) {
    const { send, place, id } = going[0]!;
    try {
      await place.turn;
      const age = Date.now() - send.time;
      if (!(age >= 0 && age <= SEND_AGAIN_MS)) throw new Error(NOT_SENT);
      const { key } = outbox.leave(id, []);
      const response = await postMessage(send.path, send.post, key, true);
      if (!response.ok) throw new Error((await response.json().catch(() => null) as { error?: string } | null)?.error || NOT_SENT);
      outbox.accept(id, await response.json() as OutboxRow);
    } catch (error) {
      if (error instanceof SavedThenDeletedError) outbox.accept(id, null);
      else {
        // Nor do those after it go: they were written to follow it.
        for (const { id: back, send: { key } } of going) outbox.fail(back, key);
        const why = !(error instanceof Error) ? NOT_SENT : error.name === 'TimeoutError' ? 'The server did not answer.' : error.message;
        if (!place.over || draftWaitsForItsPerson(draftKey)) giveBack(draftKey, going.map(({ send: { doc } }) => doc), why, place);
        for (const one of going) one.place.leave();
        return;
      }
    }
    place.leave();
    going.shift();
  }
}
