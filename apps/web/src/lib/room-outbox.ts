/**
 * What a person is sending to each room or thread, and what else is in its message box: the quote, files and documents
 * beside the text (the text is the box's own, lib/composer-text.ts). It is kept here, not in the chat, so that it stays
 * with its room when the person goes to another one or to another page and back. In memory, for one session: what a
 * session left running changes nothing after its end. A message that left the box is also kept for the next page
 * (lib/kept-sends.ts).
 */
import type { JSONContent } from '@tiptap/core';
import { api } from '@/lib/api';
import { draftSpace, draftThread } from './chat-drafts';
import { tryChatWrite } from './chat-write';
import { isBlank, keptDraft } from './composer-text';
import { dropSend, failSend, keepSend, type KeptSend } from './kept-sends';
import { beginSend, endSend, ownIds, type BeforeSend, type PendingSend } from './pending-sends';
import { onSessionEnd } from './session-local-data';
import { onUnsavedAsked } from './unsaved-changes';

export type OutboxRow = Parameters<typeof beginSend>[0];
type Row = OutboxRow;
export type BoxQuote = { userName: string; content: string };
export type BoxFile = { id: string; url: string; name: string; type: string; size: number };
export type BoxDocument = { id: string; title: string };

/** What goes with a message's text. */
type Attached = { quote: BoxQuote | null; files: readonly BoxFile[]; documents: readonly BoxDocument[] };
/** `at`: its place among the messages sent (lib/composer-text.ts). `key`: its Idempotency-Key. `draftKey`: its box, and whether a text left it. */
type Sent = { attached: Attached; body: string; at: number; key: string; draftKey: string | null; hasText: boolean };
type RoomSend<T extends Row> = PendingSend<T> & Sent;
/** `posted`: the server may have it. `kept`: its name in the tab's storage (lib/kept-sends.ts). */
type Tried = BeforeSend & { body: string; key: string; posted: boolean; attached: Attached; kept: string | null; draftKey: string | null; hasText: boolean };
export type RoomKept = KeptSend<Row, Attached>;

export type RoomOutboxState<T extends Row> = {
  sends: readonly RoomSend<T>[];
  /** Those on their way to be sent later: nothing is drawn of them. */
  scheduling: readonly (Sent & { id: string })[];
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

const EMPTY: RoomOutboxState<never> = { sends: [], scheduling: [], quotes: [], files: [], documents: [], tried: [] };

/** A message post without an answer after this long failed: those that wait for it go on. */
export const MESSAGE_POST_TIMEOUT_MS = 60_000;
/** A browser finishes 64 KB of requests in all after their page has gone; one for more is refused at once. */
const KEEPALIVE_MAX_BYTES = 16_000;
const fitsKeepalive = (post: unknown) => new TextEncoder().encode(JSON.stringify(post)).byteLength < KEEPALIVE_MAX_BYTES;
/** The browser asks the page whether it may go, cuts its requests off, and only then says that it goes. */
const LEAVING_MS = 1_000;
/** Most messages are answered long before. One that is not may never be, also when the browser goes on with it after its page. */
const SLOW_SEND_MS = 3_000;

let mayGo = -Infinity;
let gone = false;
const heard = new Set<() => void>();
/** The page goes: what fails now failed because of that. A page brought back as it was starts afresh when a message was on its way. */
export function watchPage(page: Window): void {
  page.addEventListener('beforeunload', (event) => {
    mayGo = Date.now();
    if (!goesWithTab()) return;
    // The browser asks the person. The page waits for the answer, however long that takes, and goes only then.
    event.preventDefault();
    event.returnValue = '';
    mayGo = Infinity;
    setTimeout(() => { mayGo = Date.now(); });
  });
  page.addEventListener('pagehide', () => {
    gone = true;
    for (const tell of [...heard]) tell();
  });
  page.addEventListener('pageshow', (event) => {
    gone = false;
    if (event.persisted && [...underway.values()].some(({ kept }) => kept)) page.location.reload();
  });
}

/** Whether the page is going, also when it says so only a moment from now. */
async function pageGoes(): Promise<boolean> {
  if (!gone) {
    let tell = () => {};
    await new Promise<void>((resolve) => {
      tell = resolve;
      heard.add(tell);
      setTimeout(tell, Date.now() - mayGo < 10_000 ? LEAVING_MS : 0);
    });
    heard.delete(tell);
  }
  return gone;
}

/** The message was saved under this key before, and deleted since: the key is used up. */
export class SavedThenDeletedError extends Error {}
const DELETED = 'The previously created resource is no longer available'; // apps/api/src/lib/native-create.ts
const NO_PARENT = 'Parent message not found'; // apps/api/src/routes/messages.ts

/**
 * Posts one message, or one to be sent later. One that is `kept` never fails because the page goes: the next page asks
 * again under the same key, whether the server has it or not.
 */
export async function postMessage(path: string, body: unknown, intentKey: string, kept = false): Promise<Response> {
  const asked = session;
  let response: Response;
  let text: string;
  try {
    response = await api.post(path, body, {
      headers: { 'Idempotency-Key': intentKey }, requestTimeoutMs: MESSAGE_POST_TIMEOUT_MS,
      // Without one kept, what the browser finished would also be in the box.
      keepalive: kept && fitsKeepalive(body),
    });
    text = await response.text();
  } catch (error) {
    if (kept && await pageGoes()) return new Promise(() => {});
    throw error;
  }
  if (response.status === 404 && text.includes(DELETED)) throw new SavedThenDeletedError('Failed to send message');
  const parent = (body as { parent_id?: string } | null)?.parent_id;
  if (response.status === 404 && parent && text.includes(NO_PARENT)) messageDeleted(parent, asked);
  // Read to its end: what is left to do with it does not depend on the page.
  return new Response(text || null, { status: response.status, headers: response.headers });
}

type Listener = { room: string; changed: () => void; sent: (message: unknown, documentIds: string[]) => void };

const rooms = new Map<string, RoomOutboxState<Row>>();
const listeners = new Set<Listener>();
let session = 0;
/** What this page is sending, by room and id, also after its session: the answer may still come. `goesOn`: the browser finishes it once `posted`. */
const underway = new Map<string, { key: string; kept: string | null; begun: number; goesOn: boolean; posted?: true }>();
/** The kept ones this page knows of already, in this session. */
const known = new Set<string>();
/** For what came back beside a box: the place of the message it went with. */
const wentWith = new WeakMap<object, number>();

/** Puts what went with the message of place `at` in the box again: after what older messages brought back, before the rest. */
function putBack<I extends object>(list: readonly I[], items: readonly I[], at: number): I[] {
  const newer = list.findIndex((item) => (wentWith.get(item) ?? Infinity) > at);
  for (const item of items) wentWith.set(item, at);
  return newer < 0 ? [...list, ...items] : [...list.slice(0, newer), ...items, ...list.slice(newer)];
}

onSessionEnd(() => {
  session += 1;
  rooms.clear();
  known.clear();
  for (const listener of [...listeners]) listener.changed();
});

/** The rooms the person is in, as they were listed last; null before that. */
let listed: ReadonlySet<string> | null = null;
export const roomsListed = (ids: ReadonlySet<string>): void => { listed = ids; };
export const roomLost = (id: string): void => { listed = listed && new Set([...listed].filter((other) => other !== id)); };
/** The messages that the server says are deleted, for good: nothing is written in their threads any more, nor in them. */
const deleted = new Set<string>();
onSessionEnd(() => { listed = null; deleted.clear(); });
const inDeletedThread = (draftKey: string | null) => Boolean(draftKey && deleted.has(draftThread(draftKey) ?? ''));
/** As the server answers them. A page hears of a deletion only from the room that is open. */
export function messagesRead(rows: readonly { id: string; is_deleted?: boolean }[]): void {
  for (const { id, is_deleted } of rows) if (is_deleted) messageDeleted(id);
}
/** The server says so, in the session `asked`. The replies that could not be sent there do not come back after a reload. */
export function messageDeleted(id: string, asked = session): void {
  if (asked !== session) return;
  deleted.add(id);
  for (const [room, state] of rooms) {
    const over = state.tried.filter((send) => send.kept && inDeletedThread(send.draftKey));
    for (const send of over) dropSend(send.kept!);
    if (over.length > 0) rooms.set(room, { ...state, tried: state.tried.map((send) => (over.includes(send) ? { ...send, kept: null } : send)) });
  }
}
/** Deletes a message. True too when it was gone already, but only an answer that says it worked is remembered. */
export function deleteMessage(id: string) {
  const asked = session;
  return tryChatWrite(async () => {
    const response = await api.delete(`/api/messages/${id}`);
    if (response.ok) messageDeleted(id, asked);
    return response;
  }, [404]);
}
/** Whether the person can still get to what is written in this room, and in these messages of it. */
export const canOpen = (spaceId: string, ...messageIds: Array<string | null | undefined>): boolean => (!listed || listed.has(spaceId))
  && !messageIds.some((id) => id && deleted.has(id));

/** Whether a message that failed still stands in its box, its text or what went with it, in a room and thread the person can open. */
const standsInBox = ({ attached: { quote, files, documents }, hasText, draftKey }: Tried, state: RoomOutboxState<Row>) => (!draftKey || canOpen(draftSpace(draftKey), draftThread(draftKey)))
  && (Boolean(quote && state.quotes.includes(quote)) || files.some(({ id }) => state.files.some((file) => file.id === id))
    || documents.some(({ id }) => state.documents.some((doc) => doc.id === id)) || Boolean(hasText && draftKey && keptDraft(draftKey)));
const failedInBox = (state: RoomOutboxState<Row>) => state.tried.some((send) => standsInBox(send, state));
onUnsavedAsked(() => ([...rooms.values()].some((state) => state.sends.length + state.scheduling.length > 0 || failedInBox(state))
  ? [{ kind: 'message' }] : []));
/** Whether a message is lost when the tab closes: it failed, waits behind another one, can't be finished by the browser, or is without an answer for too long. */
const goesWithTab = () => [...rooms].some(([room, state]) => failedInBox(state)
  || [...state.sends.map((send) => send.message.id), ...state.scheduling.map((send) => send.id)].some((id) => {
    const send = underway.get(`${room} ${id}`);
    return send && (!send.posted || !send.goesOn || Date.now() - send.begun > SLOW_SEND_MS);
  }));

/** For the tab's storage: where it is posted, and what stood in the box of this draft. `kept` is told when it was taken. */
export type Keep = { draftKey: string | null; path: string; post: unknown; doc: JSONContent; kept: () => void };

export type RoomOutbox<T extends Row> = {
  read(): RoomOutboxState<T>;
  change(next: (state: RoomOutboxState<T>) => Partial<RoomOutboxState<T>>): void;
  /**
   * Send was pressed: shows `message` as being sent, and takes what goes with it out of the box. `body`: what is posted.
   * Answers the key it was posted under before, if it was.
   */
  begin(message: T, body: string, attached: Attached, shown: readonly T[], at: number, keep?: Keep): string | undefined;
  /** The same for a message to be sent later, which is not shown. */
  schedule(id: string, body: string, attached: Attached, at: number, keep?: Keep): string | undefined;
  /** Its turn came, with `shown` on screen: from now on a saved message can be it. Answers what to post it with. */
  leave(id: string, shown: readonly T[]): { key: string; kept: boolean };
  /** The server saved it as `saved`, or had saved it and it was deleted since. */
  accept(id: string, saved: T | null): void;
  /**
   * It was not sent, as far as is known: what went with it is in the box again. `key`: what it was posted under, now or
   * before; null gives its key up. `savedId`: the saved message that stood for it, if one did, so that it stands for no
   * other.
   */
  fail(id: string, key?: string | null, savedId?: string): void;
  /** The text of the box was taken out by hand: what is written next is a new message. */
  emptied(): void;
  /** One kept by the page before this one, at place `at`: on its way again, or in the box. */
  resume(send: RoomKept, name: string, at: number): string;
  /** Hears of changes, and of each message the server accepted with the documents posted in it. */
  listen(changed: () => void, sent: (message: T, documentIds: string[]) => void): () => void;
};

/** Whether this page has it already, on its way or in the box. */
export const knowsKept = (name: string) => known.has(name);

const inBox = ({ quote, files, documents }: Attached, state: Pick<RoomOutboxState<never>, 'quotes' | 'files' | 'documents'>) => (!quote || state.quotes.includes(quote))
  && files.every(({ id }) => state.files.some((file) => file.id === id)) && documents.every(({ id }) => state.documents.some((doc) => doc.id === id));

/** One room's, for the session that asks. */
export function roomOutbox<T extends Row>(scope: string | null, spaceId: string): RoomOutbox<T> {
  const room = JSON.stringify([scope, spaceId]);
  const slot = (id: string) => `${room} ${id}`;
  const asked = session;
  const read = () => (asked === session ? rooms.get(room) ?? EMPTY : EMPTY) as RoomOutboxState<T>;
  const update: RoomOutbox<T>['change'] = (next) => {
    if (asked !== session) return;
    const state = read();
    rooms.set(room, { ...state, ...next(state) } as unknown as RoomOutboxState<Row>);
    for (const listener of [...listeners]) if (listener.room === room) listener.changed();
  };
  const forget = (tried: readonly Tried[]) => { for (const { kept } of tried) if (kept) dropSend(kept); };
  const take = (id: string, body: string, attached: Attached, at: number, message: { row: T; shown: readonly T[] } | null, keep?: Keep) => {
    const { tried } = read();
    // One that is neither posted nor kept is a new message, under a new key.
    const again = tried.find((send) => (send.posted || send.kept) && send.body === body);
    const before = again?.posted ? again : undefined;
    const key = again?.key ?? crypto.randomUUID();
    const sent: Sent = { attached, body, at, key, draftKey: keep?.draftKey ?? null, hasText: Boolean(keep && !isBlank(keep.doc)) };
    const send = message && { ...beginSend(message.row, message.shown, before), ...sent, waits: before ? undefined : true as const };
    // Its box is sent: nothing of what stood there comes back after a reload, unless this message does.
    forget(tried);
    const kept = keep?.draftKey ? keepSend({
      time: Date.now(), draftKey: keep.draftKey, room: spaceId, path: keep.path, post: keep.post, key, body, doc: keep.doc, attached,
      // A picture can be large, and the next page has it.
      row: message && { ...message.row, user_avatar: null }, known: [...send?.known ?? []], since: send?.since ?? 0,
    }) : null;
    underway.set(slot(id), { key, kept, begun: Date.now(), goesOn: Boolean(kept && fitsKeepalive(keep!.post)) });
    if (kept) known.add(kept);
    update((state) => {
      const quotes = attached.quote ? state.quotes.filter((quote) => quote !== attached.quote) : state.quotes;
      // What stays beside the box is newer than this message.
      for (const quote of quotes) wentWith.delete(quote);
      return {
        ...(send ? { sends: [...state.sends, send] } : { scheduling: [...state.scheduling, { ...sent, id }] }),
        quotes,
        files: state.files.filter((file) => !attached.files.some((one) => one.id === file.id)),
        documents: state.documents.filter((doc) => !attached.documents.some((one) => one.id === doc.id)),
        tried: again ? state.tried.filter((one) => one !== again).map((one) => ({ ...one, kept: null, hasText: false })) : [],
      };
    });
    if (kept) keep!.kept();
    return before?.key;
  };
  const back = (attached: Attached, at: number, state: RoomOutboxState<T>) => ({
    quotes: putBack(state.quotes, attached.quote ? [attached.quote] : [], at),
    files: putBack(state.files, attached.files, at),
    documents: putBack(state.documents.filter((doc) => !attached.documents.some((one) => one.id === doc.id)), attached.documents, at),
  });
  return {
    read,
    change(next) {
      update(next);
      const changed = read().tried.filter((send) => send.kept && !inBox(send.attached, read()));
      if (changed.length === 0) return;
      forget(changed);
      update((state) => ({ tried: state.tried.map((send) => (changed.includes(send) ? { ...send, kept: null } : send)) }));
    },
    begin: (message, body, attached, shown, at, keep) => take(message.id, body, attached, at, { row: message, shown }, keep),
    schedule: (id, body, attached, at, keep) => take(id, body, attached, at, null, keep),
    leave(id, shown) {
      update((state) => ({ sends: state.sends.map((send) => (send.message.id !== id ? send : {
        ...send, waits: undefined, known: send.waits ? new Set([...send.known, ...ownIds(shown, send.message.user_id)]) : send.known,
      })) }));
      const send = underway.get(slot(id))!;
      send.posted = true;
      return { key: send.key, kept: Boolean(send.kept) };
    },
    accept(id, saved) {
      const held = underway.get(slot(id));
      underway.delete(slot(id));
      if (held?.kept) dropSend(held.kept);
      const send = read().sends.find((one) => one.message.id === id);
      update((state) => ({
        sends: endSend<T, RoomSend<T>>(state.sends, id, saved?.id),
        scheduling: state.scheduling.filter((one) => one.id !== id),
        tried: saved && send ? state.tried.map((other) => ({ ...other, known: new Set([...other.known, saved.id]) })) : state.tried,
      }));
      if (!saved || !send) return;
      for (const listener of [...listeners]) if (listener.room === room) listener.sent(saved, send.attached.documents.map((doc) => doc.id));
    },
    fail(id, key, savedId) {
      const held = underway.get(slot(id));
      underway.delete(slot(id));
      const drawn = read().sends.find((one) => one.message.id === id);
      const send = drawn ?? read().scheduling.find((one) => one.id === id);
      const over = key === null || inDeletedThread(send?.draftKey ?? null);
      if (held?.kept && over) dropSend(held.kept);
      const kept = held?.kept && !over && failSend(held.kept) ? held.kept : null;
      if (!send) return;
      update((state) => ({
        sends: endSend<T, RoomSend<T>>(state.sends, id, savedId),
        scheduling: state.scheduling.filter((one) => one.id !== id),
        ...back(send.attached, send.at, state),
        tried: [...state.tried, {
          body: send.body, known: drawn?.known ?? new Set<string>(), since: drawn?.since ?? 0, key: key || send.key, posted: Boolean(key), attached: send.attached, kept, draftKey: send.draftKey, hasText: send.hasText,
        }],
      }));
    },
    emptied() {
      if (read().tried.length === 0) return;
      forget(read().tried);
      update(() => ({ tried: [] }));
    },
    resume(send, name, at) {
      const id = `sending:${at}`;
      const { attached, body, key, since, draftKey } = send;
      const hasText = !isBlank(send.doc);
      known.add(name);
      if (send.failed) {
        update((state) => ({
          ...back(attached, at, state),
          tried: [...state.tried, { body, known: new Set(send.known), since, key, posted: true, attached, kept: name, draftKey, hasText }],
        }));
        return id;
      }
      underway.set(slot(id), { key, kept: name, begun: Date.now(), goesOn: fitsKeepalive(send.post) });
      const sent: Sent = { attached, body, at, key, draftKey, hasText };
      const row = send.row && { ...send.row, id } as T;
      update((state) => (row
        ? { sends: [...state.sends, { ...beginSend(row, [], { known: new Set(send.known), since }), ...sent }] }
        : { scheduling: [...state.scheduling, { ...sent, id }] }));
      return id;
    },
    listen(changed, sent) {
      const listener = { room, changed, sent: sent as Listener['sent'] };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

if (typeof window !== 'undefined') watchPage(window);

/** Moves on when a session ends: what was asked for before is of no use after. */
export const outboxSession = () => session;
