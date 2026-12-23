/**
 * What a person is sending to each room, and what else is in that room's message box: the quote, files and documents
 * beside its text, and the text of a send that failed while the box was not on screen. It is kept here, not in the
 * chat, so that it stays with its room when the person goes to another one or to another page and back. In memory
 * only, for one session: what a session left running changes nothing after its end.
 */
import type { JSONContent } from '@tiptap/core';
import { beginSend, endSend, type BeforeSend, type PendingSend } from './pending-sends';
import { onSessionEnd } from './session-local-data';

export type OutboxRow = Parameters<typeof beginSend>[0];
type Row = OutboxRow;
export type BoxQuote = { userName: string; content: string };
export type BoxFile = { id: string; url: string; name: string; type: string; size: number };
export type BoxDocument = { id: string; title: string };
/** Text that was not sent, and why. */
export type ReturnedText = { doc: JSONContent; error: string };

/** What goes with a message's text. */
type Attached = { quote: BoxQuote | null; files: readonly BoxFile[]; documents: readonly BoxDocument[] };
type RoomSend<T extends Row> = PendingSend<T> & { attached: Attached; body: string };

export type RoomOutboxState<T extends Row> = {
  sends: readonly RoomSend<T>[];
  /** The first is in the box. Another was chosen while a quoted message was being sent that then failed: it is next. */
  quotes: readonly BoxQuote[];
  files: readonly BoxFile[];
  documents: readonly BoxDocument[];
  returned: ReturnedText | null;
  /** The last send that failed. The server may have saved it: the same message sent again is that one. */
  tried: (BeforeSend & { body: string }) | null;
};

const EMPTY: RoomOutboxState<never> = { sends: [], quotes: [], files: [], documents: [], returned: null, tried: null };

type Listener = { room: string; changed: () => void; sent: (message: unknown, documentIds: string[]) => void };

const rooms = new Map<string, RoomOutboxState<Row>>();
const listeners = new Set<Listener>();
let session = 0;

onSessionEnd(() => {
  session += 1;
  rooms.clear();
  for (const listener of [...listeners]) listener.changed();
});

export type RoomOutbox<T extends Row> = {
  read(): RoomOutboxState<T>;
  change(next: (state: RoomOutboxState<T>) => Partial<RoomOutboxState<T>>): void;
  /** Shows `message` as being sent, and takes what goes with it out of the box. `body`: what is posted. */
  begin(message: T, body: string, attached: Attached, shown: readonly T[]): void;
  /** The server saved it as `saved`. */
  accept(id: string, saved: T): void;
  /** It was not sent, as far as is known: what went with it is in the box again. */
  fail(id: string): void;
  /** Hears of changes, and of each message the server accepted with the documents posted in it. */
  listen(changed: () => void, sent: (message: T, documentIds: string[]) => void): () => void;
};

/** One room's, for the session that asks. */
export function roomOutbox<T extends Row>(scope: string | null, spaceId: string): RoomOutbox<T> {
  const room = JSON.stringify([scope, spaceId]);
  const asked = session;
  const read = () => (asked === session ? rooms.get(room) ?? EMPTY : EMPTY) as RoomOutboxState<T>;
  const change: RoomOutbox<T>['change'] = (next) => {
    if (asked !== session) return;
    const state = read();
    rooms.set(room, { ...state, ...next(state) } as unknown as RoomOutboxState<Row>);
    for (const listener of [...listeners]) if (listener.room === room) listener.changed();
  };
  return {
    read,
    change,
    begin(message, body, attached, shown) {
      change((state) => {
        const again = state.tried?.body === body ? state.tried : undefined;
        return {
          sends: [...state.sends, { ...beginSend(message, shown, again), attached, body }],
          quotes: attached.quote ? state.quotes.filter((quote) => quote !== attached.quote) : state.quotes,
          files: state.files.filter((file) => !attached.files.some((sent) => sent.id === file.id)),
          documents: state.documents.filter((doc) => !attached.documents.some((sent) => sent.id === doc.id)),
          tried: null,
        };
      });
    },
    accept(id, saved) {
      const send = read().sends.find((one) => one.message.id === id);
      if (!send) return;
      change((state) => ({ sends: endSend<T, RoomSend<T>>(state.sends, id, saved.id) }));
      for (const listener of [...listeners]) if (listener.room === room) listener.sent(saved, send.attached.documents.map((doc) => doc.id));
    },
    fail(id) {
      const send = read().sends.find((one) => one.message.id === id);
      if (!send) return;
      const { quote, files, documents } = send.attached;
      change((state) => ({
        sends: endSend<T, RoomSend<T>>(state.sends, id),
        quotes: quote ? [quote, ...state.quotes] : state.quotes,
        files: [...files, ...state.files],
        documents: [...documents, ...state.documents.filter((doc) => !documents.some((back) => back.id === doc.id))],
        tried: { body: send.body, known: send.known, since: send.since },
      }));
    },
    listen(changed, sent) {
      const listener = { room, changed, sent: sent as Listener['sent'] };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** Moves on when a session ends: what was asked for before is of no use after. */
export const outboxSession = () => session;
