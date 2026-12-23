/**
 * What a person is sending to each room, and what else is in that room's message box: the quote, files and documents
 * beside its text (the text is the box's own, lib/composer-text.ts). It is kept here, not in the chat, so that it stays
 * with its room when the person goes to another one or to another page and back. In memory only, for one session: what a
 * session left running changes nothing after its end.
 */
import { beginSend, endSend, type BeforeSend, type PendingSend } from './pending-sends';
import { onSessionEnd } from './session-local-data';

export type OutboxRow = Parameters<typeof beginSend>[0];
type Row = OutboxRow;
export type BoxQuote = { userName: string; content: string };
export type BoxFile = { id: string; url: string; name: string; type: string; size: number };
export type BoxDocument = { id: string; title: string };

/** What goes with a message's text. */
type Attached = { quote: BoxQuote | null; files: readonly BoxFile[]; documents: readonly BoxDocument[] };
/** `at`: its place among the messages sent, which grows with each Send. */
type RoomSend<T extends Row> = PendingSend<T> & { attached: Attached; body: string; at: number; by?: object };
type Tried = BeforeSend & { body: string; key?: string };

export type RoomOutboxState<T extends Row> = {
  sends: readonly RoomSend<T>[];
  /** The first is in the box. Another was chosen while a quoted message was being sent that then failed: it is next. */
  quotes: readonly BoxQuote[];
  files: readonly BoxFile[];
  documents: readonly BoxDocument[];
  /**
   * The sends that failed since the last Send. The server may have saved them: the same message sent again is that one,
   * under the same `key` (its Idempotency-Key).
   */
  tried: readonly Tried[];
};

const EMPTY: RoomOutboxState<never> = { sends: [], quotes: [], files: [], documents: [], tried: [] };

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
  /**
   * Shows the messages that wait in the message box `by` for the one before them, in place of those it had waiting. What
   * goes with them is taken when they leave (`begin`, under the same `at`).
   */
  wait(by: object, waiting: ReadonlyArray<{ at: number; message: T }>): void;
  /**
   * Shows `message` as being sent, and takes what goes with it out of the box. `body`: what is posted. Those sent before
   * it (`at`) may begin after it, from a box that was closed meanwhile: they stand above it. Answers the key to post it
   * under, when it was tried before.
   */
  begin(message: T, body: string, attached: Attached, shown: readonly T[], at: number): string | undefined;
  /** The server saved it as `saved`. */
  accept(id: string, saved: T): void;
  /**
   * It was not sent, as far as is known: what went with it is in the box again. `key`: what it was posted under.
   * `savedId`: the saved message that stood for it, if one did, so that it stands for no other.
   */
  fail(id: string, key?: string, savedId?: string): void;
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
  /** In the order they were sent. */
  const inOrder = (sends: readonly RoomSend<T>[]) => [...sends].sort((a, b) => a.at - b.at);
  return {
    read,
    change,
    wait(by, waiting) {
      if (waiting.length === 0 && !read().sends.some((send) => send.by === by)) return;
      change((state) => ({ sends: inOrder([
        ...state.sends.filter((send) => send.by !== by && !waiting.some((one) => one.at === send.at)),
        ...waiting.map(({ at, message }): RoomSend<T> => ({ ...beginSend(message, []), attached: { quote: null, files: [], documents: [] }, body: '', at, by, waits: true })),
      ]) }));
    },
    begin(message, body, attached, shown, at) {
      const again = read().tried.find((send) => send.body === body);
      change((state) => {
        const send = { ...beginSend(message, shown, again), attached, body, at };
        return {
          sends: inOrder([...state.sends.filter((other) => !(other.waits && other.at === at)), send]),
          quotes: attached.quote ? state.quotes.filter((quote) => quote !== attached.quote) : state.quotes,
          files: state.files.filter((file) => !attached.files.some((sent) => sent.id === file.id)),
          documents: state.documents.filter((doc) => !attached.documents.some((sent) => sent.id === doc.id)),
          tried: [],
        };
      });
      return again?.key;
    },
    accept(id, saved) {
      const send = read().sends.find((one) => one.message.id === id);
      if (!send) return;
      change((state) => ({
        sends: endSend<T, RoomSend<T>>(state.sends, id, saved.id),
        tried: state.tried.map((other) => ({ ...other, known: new Set([...other.known, saved.id]) })),
      }));
      for (const listener of [...listeners]) if (listener.room === room) listener.sent(saved, send.attached.documents.map((doc) => doc.id));
    },
    fail(id, key, savedId) {
      const send = read().sends.find((one) => one.message.id === id);
      if (!send) return;
      const { quote, files, documents } = send.attached;
      change((state) => ({
        sends: endSend<T, RoomSend<T>>(state.sends, id, savedId),
        quotes: quote ? [quote, ...state.quotes] : state.quotes,
        files: [...files, ...state.files],
        documents: [...documents, ...state.documents.filter((doc) => !documents.some((back) => back.id === doc.id))],
        tried: [...state.tried, { body: send.body, known: send.known, since: send.since, key }],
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
