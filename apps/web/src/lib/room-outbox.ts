/**
 * What a person is sending to each room or thread, and what else is in its message box: the quote, files and documents
 * beside the text (the text is the box's own, lib/composer-text.ts). It is kept here, not in the chat, so that it stays
 * with its room when the person goes to another one or to another page and back. In memory only, for one session: what a
 * session left running changes nothing after its end.
 */
import { api } from '@/lib/api';
import { beginSend, endSend, ownIds, type BeforeSend, type PendingSend } from './pending-sends';
import { onSessionEnd } from './session-local-data';

export type OutboxRow = Parameters<typeof beginSend>[0];
type Row = OutboxRow;
export type BoxQuote = { userName: string; content: string };
export type BoxFile = { id: string; url: string; name: string; type: string; size: number };
export type BoxDocument = { id: string; title: string };

/** What goes with a message's text. */
type Attached = { quote: BoxQuote | null; files: readonly BoxFile[]; documents: readonly BoxDocument[] };
/** `at`: its place among the messages sent (lib/composer-text.ts). */
type RoomSend<T extends Row> = PendingSend<T> & { attached: Attached; body: string; at: number };
type Tried = BeforeSend & { body: string; key: string };

export type RoomOutboxState<T extends Row> = {
  sends: readonly RoomSend<T>[];
  /** The first is in the box. Another was chosen while a quoted message was being sent that then failed: it is next. */
  quotes: readonly BoxQuote[];
  files: readonly BoxFile[];
  documents: readonly BoxDocument[];
  /**
   * The sends that failed since a new message was sent. The server may have saved them: the same message sent again is
   * that one, under the same `key` (its Idempotency-Key).
   */
  tried: readonly Tried[];
};

const EMPTY: RoomOutboxState<never> = { sends: [], quotes: [], files: [], documents: [], tried: [] };

/** A message post without an answer after this long failed: those that wait for it go on. */
export const MESSAGE_POST_TIMEOUT_MS = 60_000;
/**
 * Posts one message. A reload does not cut it off: the browser finishes it, though the page hears that it failed, so
 * that failure is left aside and the sent text is not offered again. A browser finishes 64 KB in all; a longer message
 * is cut off, and its text comes back.
 */
export async function postMessage(path: string, body: unknown, intentKey: string): Promise<Response> {
  const keepalive = JSON.stringify(body).length < 10_000;
  let leaving = false;
  const leave = () => { leaving = true; };
  window.addEventListener('pagehide', leave);
  try {
    return await api.post(path, body, { headers: { 'Idempotency-Key': intentKey }, requestTimeoutMs: MESSAGE_POST_TIMEOUT_MS, keepalive });
  } catch (error) {
    // The failure can be heard just before the page hears that it goes.
    if (keepalive) await new Promise((resolve) => { setTimeout(resolve); });
    if (!leaving || !keepalive) throw error;
    // Only a page the browser brings back as it was goes on from here.
    return await new Promise((_, reject) => { window.addEventListener('pageshow', () => reject(error), { once: true }); });
  } finally {
    window.removeEventListener('pagehide', leave);
  }
}

type Listener = { room: string; changed: () => void; sent: (message: unknown, documentIds: string[]) => void };

const rooms = new Map<string, RoomOutboxState<Row>>();
const listeners = new Set<Listener>();
let session = 0;
/** Every key posted under in this session. */
const posted = new Set<string>();
/** For what came back beside a box: the place of the message it went with. */
const wentWith = new WeakMap<object, number>();

/** Puts what went with the message of place `at` in the box again: after what older messages brought back, before the rest. */
function putBack<I extends object>(list: readonly I[], items: readonly I[], at: number): I[] {
  const newer = list.findIndex((item) => (wentWith.get(item) ?? Infinity) > at);
  for (const item of items) wentWith.set(item, at);
  return newer < 0 ? [...list, ...items] : [...list.slice(0, newer), ...items, ...list.slice(newer)];
}

/** The files of a message of place `at` that was not scheduled, in the box again. */
export const filesBack = (files: readonly BoxFile[], at: number) => (state: { files: readonly BoxFile[] }) => (
  { files: putBack(state.files, files, at) }
);

onSessionEnd(() => {
  session += 1;
  rooms.clear();
  posted.clear();
  for (const listener of [...listeners]) listener.changed();
});

export type RoomOutbox<T extends Row> = {
  read(): RoomOutboxState<T>;
  change(next: (state: RoomOutboxState<T>) => Partial<RoomOutboxState<T>>): void;
  /**
   * Send was pressed: shows `message` as being sent, and takes what goes with it out of the box. `body`: what is posted.
   * Answers the key to post it under, when it was tried before.
   */
  begin(message: T, body: string, attached: Attached, shown: readonly T[], at: number): string | undefined;
  /**
   * Its turn came, with `shown` on screen: from now on a saved message can be it. Answers the key to post it under:
   * `key` from `begin`, or the stored one (`keyFor`, which outlives a reload), unless that is another message's.
   */
  leave(id: string, shown: readonly T[], key: string | undefined, keyFor: () => Promise<string>): Promise<string>;
  /** The server saved it as `saved`. */
  accept(id: string, saved: T): void;
  /**
   * It was not sent, as far as is known: what went with it is in the box again. `key`: what it was posted under, now or
   * before. `savedId`: the saved message that stood for it, if one did, so that it stands for no other.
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
  return {
    read,
    change,
    begin(message, body, attached, shown, at) {
      const again = read().tried.find((send) => send.body === body);
      change((state) => {
        const quotes = attached.quote ? state.quotes.filter((quote) => quote !== attached.quote) : state.quotes;
        // What stays beside the box is newer than this message.
        for (const quote of quotes) wentWith.delete(quote);
        return {
          sends: [...state.sends, { ...beginSend(message, shown, again), attached, body, at, waits: again ? undefined : true }],
          quotes,
          files: state.files.filter((file) => !attached.files.some((sent) => sent.id === file.id)),
          documents: state.documents.filter((doc) => !attached.documents.some((sent) => sent.id === doc.id)),
          tried: again ? state.tried.filter((send) => send !== again) : [],
        };
      });
      return again?.key;
    },
    async leave(id, shown, key, keyFor) {
      change((state) => ({ sends: state.sends.map((send) => (send.message.id !== id ? send : {
        ...send, waits: undefined, known: key ? send.known : new Set([...send.known, ...ownIds(shown, send.message.user_id)]),
      })) }));
      // One that failed meanwhile keeps the stored key: it may be sent again unchanged, also after a reload.
      let own = key ?? (read().tried.length > 0 ? crypto.randomUUID() : await keyFor());
      if (!key && posted.has(own)) own = crypto.randomUUID();
      posted.add(own);
      return own;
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
        quotes: putBack(state.quotes, quote ? [quote] : [], send.at),
        files: putBack(state.files, files, send.at),
        documents: putBack(state.documents.filter((doc) => !documents.some((back) => back.id === doc.id)), documents, send.at),
        // Without a key it was never posted.
        tried: key ? [...state.tried, { body: send.body, known: send.known, since: send.since, key }] : state.tried,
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
