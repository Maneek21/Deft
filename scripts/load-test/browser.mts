/**
 * One person with one open tab: signed in, connected live, and asking the API what the web app asks.
 *
 * What a tab asks comes from a table per version, requests-<name>.json. For another version, copy the table and change
 * the entries its web app changed. This version (paths under apps/web/src; each entry of the table names its file):
 *
 *  - a page load: session, badge, modules, people, rooms, unread counts (lib/auth-context.tsx, app/(app)/layout.tsx,
 *    hooks/use-inbox-count.ts, hooks/use-modules.ts, components/sidebar.tsx);
 *  - opening a room: pins, people, read mark, history, the room's approvals and receipts, then once the live connection
 *    has joined the room the pins and a longer history again, a read mark, and the knowledge marks of the messages shown
 *    (components/space-chat.tsx, lib/space-socket.ts, hooks/use-pins.ts, hooks/use-room-receipts.ts, hooks/use-message-knowledge.ts);
 *  - opening the board: projects, people and labels (each asked for twice), saved views, velocity, the project's tasks
 *    (app/(app)/tasks/page.tsx, components/task-filters.tsx);
 *  - a message in the open room: the knowledge marks of every message shown, and at most one read mark a second while
 *    the person is there (hooks/use-message-knowledge.ts, lib/chat-read-while-open.ts);
 *  - a notice: that it was shown, when it popped up (app/(app)/layout.tsx); the badge, 400 ms after the first event that
 *    can change it (hooks/use-inbox-count.ts);
 *  - a changed task: the project's tasks, 250 ms after the last change (lib/task-event-refetch.ts);
 *  - focus: badge, modules, people and the room's lists (use of SWR's revalidateOnFocus, hooks/use-agent-status-poll.ts);
 *  - timers, only while the tab is visible: badge 90 s; agents, knowledge marks, approvals and receipts of the room 30 s.
 *
 * Fields of an entry:
 *   request   method and path. {room}, {project}, {me}, {newest} (last message shown), {event.<field>}, and {messageIds}:
 *             the sorted ids of the messages shown, one request per 100. A request whose value is not known is not sent.
 *   body      JSON body, with the same names.
 *   source    where the web app does this.
 *   id        a name for `after`; `after` waits for that entry, or for "joined" (the live connection is in the room).
 *   history   the answer holds the messages to show.  shows: the person sees the screen once this has arrived.
 *   from      openRoom only: "room" when another room was open, "elsewhere" when none was.
 *   view      "room" or "board": only while that is on screen.
 *   on, where, not   the live event, fields that must match, and fields that must not all match (null also matches a missing field).
 *   joinMs    wait this long, and let later events join.   pauseMs, maxMs: wait for a pause this long, at most maxMs.
 *   rateMs    at once, then at most once per rateMs.
 *   hidden    while the tab is hidden: "wait" keeps it for the return, "skip" drops it; without it, it is sent all the same.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { Socket as NetSocket } from 'node:net';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { packageOf, ROOT, type Row } from './common.mjs';

export type Entry = {
  request: string; source: string; body?: Row; id?: string; after?: string; history?: boolean; shows?: boolean;
  from?: 'room' | 'elsewhere'; view?: 'room' | 'board'; everyMs?: number; on?: string; where?: Row; not?: Row;
  joinMs?: number; pauseMs?: number; maxMs?: number; rateMs?: number; hidden?: 'wait' | 'skip';
};
/** `badge` starts the name of the request whose time is the Inbox badge's. */
export type Table = { version: string; badge: string; load: Entry[]; openRoom: Entry[]; openBoard: Entry[]; focus: Entry[]; timers: Entry[]; events: Entry[] };

export function readTable(name: string): Table {
  const table = JSON.parse(readFileSync(path.join(ROOT, 'scripts/load-test', `requests-${name}.json`), 'utf8')) as Table;
  const known = new Set(['request', 'source', 'body', 'id', 'after', 'history', 'shows', 'from', 'view', 'everyMs', 'on', 'where', 'not',
    'joinMs', 'pauseMs', 'maxMs', 'rateMs', 'hidden']);
  for (const list of [table.load, table.openRoom, table.openBoard, table.focus, table.timers, table.events]) {
    for (const entry of list) {
      for (const field of Object.keys(entry)) if (!known.has(field)) throw new Error(`Unknown field "${field}" in the request table`);
      if (entry.after && entry.after !== 'joined' && !list.some((other) => other.id === entry.after)) throw new Error(`Nothing is named "${entry.after}"`);
    }
  }
  return table;
}

type LiveSocket = {
  connected: boolean;
  /** Connected, or connecting again by itself. */
  active: boolean;
  connect(): void;
  timeout(ms: number): { emit(event: string, ...values: unknown[]): void };
  io: { engine?: { transport?: { ws?: { _socket?: NetSocket } } } };
  on(event: string, listener: (payload: Row & string) => void): void;
  emit(event: string, ...values: unknown[]): void;
  onAny(listener: (event: string, payload: Row) => void): void;
  disconnect(): void;
};
type Answer = { status: number; ms: number; json: () => unknown };

const REQUEST_TIMEOUT_MS = 30_000;
/** SWR leaves out a focus or timer read when the same one started this recently. */
const SAME_READ_MS = 2_000;
const IDS_PER_READ = 100;
/** Answers kept to ask "has it changed?": many more than a tab asks for again. */
const KEPT_ANSWERS = 500;
/** A sign-in lasts 15 minutes; the next one is asked for earlier, and again soon when that fails. */
const RENEW_AFTER_MS = 12 * 60_000;
const RENEW_AGAIN_MS = 10_000;
/** The web app's wait after the server refused a live connection (lib/socket.ts). */
const CONNECT_AGAIN_MS = 2_000;

const { io } = packageOf<{ io(url: string, options: Row): LiveSocket }>('apps/web', 'socket.io-client');

/** `metadata.space_id` in a nested object. */
const field = (value: unknown, name: string): unknown => name.split('.').reduce<unknown>((at, key) => (at as Row | null | undefined)?.[key], value);

function body(chunks: Buffer[], encoding: string | undefined): Buffer {
  const bytes = Buffer.concat(chunks);
  if (encoding === 'gzip') return gunzipSync(bytes);
  if (encoding === 'br') return brotliDecompressSync(bytes);
  return encoding === 'deflate' ? inflateSync(bytes) : bytes;
}

export type Recorder = {
  /** Every finished request; `error` is a status or a network error. */
  request(name: string, startedAt: number, ms: number, error: string | null): void;
  /** Everything the live connection received. */
  event(tab: Tab, event: string, payload: Row): void;
};

export class Tab {
  readonly rooms: { id: string; name: string; type: string }[] = [];
  me = '';
  room: string | null = null;
  project: string | null = null;
  visible = true;
  private token = '';
  private refreshToken = '';
  private renewal: NodeJS.Timeout | undefined;
  private closed = false;
  private socket: LiveSocket | null = null;
  private messageIds: string[] = [];
  /** Counts screens: the answers of a screen that was left change nothing. */
  private screen = 0;
  private readonly agent = new http.Agent({ keepAlive: true });
  private readonly wires = new Map<NetSocket, number>();
  private readonly etags = new Map<string, { etag: string; answer: Buffer }>();
  private readonly lastRead = new Map<string, number>();
  private readonly waiting = new Map<Entry, { timer: NodeJS.Timeout; first: number; again: boolean }>();
  private readonly onReturn = new Map<Entry, Row>();
  private readonly timers: NodeJS.Timeout[] = [];
  private pending = 0;
  /** Messages that arrived since the open room was opened. */
  private arrivals: string[] = [];

  constructor(readonly index: number, private readonly origin: string, private readonly table: Table, private readonly recorder: Recorder) {}

  get view(): 'room' | 'board' | null { return this.room ? 'room' : this.project ? 'board' : null; }
  /** Requests on their way. */
  get inFlight(): number { return this.pending; }

  /** Bytes this tab received since the last call, headers and live connection included. */
  takeReceivedBytes(): number {
    const live = this.socket?.io.engine?.transport?.ws?._socket;
    if (live && !this.wires.has(live)) this.wires.set(live, 0);
    let bytes = 0;
    for (const [wire, before] of this.wires) {
      bytes += wire.bytesRead - before;
      if (wire.destroyed) this.wires.delete(wire); else this.wires.set(wire, wire.bytesRead);
    }
    return bytes;
  }

  send(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const startedAt = performance.now();
    const text = payload === undefined ? undefined : JSON.stringify(payload);
    const known = method === 'GET' ? this.etags.get(url) : undefined;
    this.pending += 1;
    return new Promise<Answer>((resolve) => {
      let over = false;
      const finish = (status: number, error: string | null, json: () => unknown) => {
        if (over) return;
        over = true;
        this.pending -= 1;
        const ms = performance.now() - startedAt;
        this.recorder.request(`${method} ${requestName(url)}`, startedAt, ms, error ?? (status >= 400 ? String(status) : null));
        resolve({ status, ms, json });
      };
      const request = http.request(`${this.origin}${url}`, {
        method, agent: this.agent, timeout: REQUEST_TIMEOUT_MS,
        headers: {
          Accept: '*/*', 'Accept-Encoding': 'gzip, deflate, br', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) }),
          ...(known ? { 'If-None-Match': known.etag } : {}), ...headers,
        },
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', () => finish(0, 'connection', () => null));
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          const answer = status === 304 && known ? known.answer : null;
          const { etag } = response.headers;
          if (etag && status === 200 && method === 'GET') this.keep(url, { etag, answer: body(chunks, response.headers['content-encoding']) });
          else if (answer) this.keep(url, known!);
          finish(status, null, () => JSON.parse((answer ?? body(chunks, response.headers['content-encoding'])).toString('utf8')));
        });
      });
      request.on('socket', (wire: NetSocket) => { if (!this.wires.has(wire)) this.wires.set(wire, wire.bytesRead); });
      request.on('timeout', () => request.destroy(new Error('timeout')));
      request.on('error', (error) => finish(0, error.message === 'timeout' ? 'timeout' : 'connection', () => null));
      request.end(text);
    });
  }

  /** The most recently used answers stay. */
  private keep(url: string, answer: { etag: string; answer: Buffer }): void {
    this.etags.delete(url);
    this.etags.set(url, answer);
    if (this.etags.size > KEPT_ANSWERS) this.etags.delete(this.etags.keys().next().value!);
  }

  /** Asks for new tokens; the status of the answer. */
  private async session(url: string, payload: Row): Promise<number> {
    const answer = await this.send('POST', url, payload);
    if (answer.status !== 200) return answer.status;
    const session = answer.json() as { accessToken: string; refreshToken: string; user?: { id: string } };
    this.token = session.accessToken;
    this.refreshToken = session.refreshToken;
    if (session.user) this.me = session.user.id;
    return 200;
  }

  /** For a run longer than a sign-in lasts. When the renewal gets no answer its token may be used up: sign in anew. */
  keepSignedIn(email: string, password: string): void {
    const renew = async () => {
      const done = await this.session('/api/auth/refresh', { refreshToken: this.refreshToken }) === 200
        || await this.session('/api/auth/login', { email, password }) === 200;
      if (!this.closed) this.renewal = setTimeout(renew, done ? RENEW_AFTER_MS : RENEW_AGAIN_MS);
    };
    this.renewal = setTimeout(renew, RENEW_AFTER_MS);
  }

  async signIn(email: string, password: string): Promise<void> {
    const status = await this.session('/api/auth/login', { email, password });
    if (status !== 200) throw new Error(`Sign-in failed (${status})`);
    const rooms = await this.send('GET', '/api/spaces');
    this.rooms.push(...(rooms.json() as { id: string; name: string; type: string }[]));
  }

  async load(): Promise<void> {
    const socket = io(this.origin, { auth: (give: (auth: Row) => void) => give({ token: this.token }), transports: ['websocket'], forceNew: true });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No live connection')), 15_000);
      socket.on('presence:init', () => { clearTimeout(timer); resolve(); });
    });
    socket.onAny((event, payload) => this.received(event, payload));
    // The server ends a live connection with its sign-in, and a restart ends all: connect again as the web app does.
    socket.on('disconnect', (reason) => { if (reason === 'io server disconnect' && !this.closed) socket.connect(); });
    socket.on('connect_error', () => {
      setTimeout(() => { if (!this.closed && !socket.active) socket.connect(); }, CONNECT_AGAIN_MS);
    });
    socket.on('connect', () => this.reconnected());
    await this.run(this.table.load, 0);
    // Tabs were not opened at the same moment: the table's timers start at different times, the same in every run.
    for (const entry of this.table.timers) {
      const every = entry.everyMs!;
      this.timers.push(setTimeout(() => {
        const tick = () => { if (this.visible) this.read(entry); };
        tick();
        this.timers.push(setInterval(tick, every));
      }, (every * ((this.index * 7) % 25)) / 25));
    }
  }

  /** Milliseconds until the person sees the room, and until everything it asks for has arrived. */
  async openRoom(room: string): Promise<{ shown: number | null; settled: number }> {
    const from = this.room ? 'room' : 'elsewhere';
    if (this.room) this.socket!.emit('space:leave', this.room);
    this.project = null;
    this.room = room;
    const entries = this.table.openRoom.filter((entry) => !entry.from || entry.from === from);
    if (from === 'elsewhere') this.messageIds = [];
    return this.run(entries, this.screen += 1, this.join(room));
  }

  /** Until the live connection is in the room, or the answer is lost. */
  private join(room: string): Promise<void> {
    return new Promise((resolve) => { this.socket!.timeout(REQUEST_TIMEOUT_MS).emit('space:join', room, () => resolve()); });
  }

  /** Connected again: into the open room, what a join leads to there, and the badge. */
  private reconnected(): void {
    if (this.room) void this.run(this.table.openRoom.filter(({ after }) => after), this.screen, this.join(this.room));
    const badge = this.table.load.find(({ request }) => request.startsWith(this.table.badge));
    if (badge) void this.perform(badge);
  }

  async openBoard(project: string): Promise<{ shown: number | null; settled: number }> {
    if (this.room) this.socket!.emit('space:leave', this.room);
    this.room = null;
    this.messageIds = [];
    this.project = project;
    return this.run(this.table.openBoard, this.screen += 1);
  }

  hide(): void { this.visible = false; }

  /** The person is back at the tab. */
  show(): void {
    this.visible = true;
    for (const entry of this.table.focus) this.read(entry);
    for (const [entry, payload] of this.onReturn) this.begin(entry, payload);
    this.onReturn.clear();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.renewal);
    for (const timer of this.timers) clearTimeout(timer);
    for (const { timer } of this.waiting.values()) clearTimeout(timer);
    this.socket?.disconnect();
    this.agent.destroy();
  }

  private value(name: string, event?: Row): string | null {
    if (name === 'room') return this.room;
    if (name === 'project') return this.project;
    if (name === 'me') return this.me;
    if (name === 'newest') return this.messageIds.at(-1) ?? null;
    if (name.startsWith('event.')) return String(field(event, name.slice(6)) ?? '') || null;
    throw new Error(`Unknown name {${name}} in the request table`);
  }

  /** The text with its names filled in, or null when one is not known. */
  private fill(text: string, event?: Row): string | null {
    let complete = true;
    const filled = text.replace(/\{([^}]+)\}/g, (_match, name: string) => {
      const value = this.value(name, event);
      if (value === null) complete = false;
      return value ?? '';
    });
    return complete ? filled : null;
  }

  /** The requests of an entry now: none when a value is missing, several for many message ids. */
  private requests(entry: Entry, event?: Row): { method: string; url: string; body?: Row }[] {
    const [method, template] = entry.request.split(' ') as [string, string];
    const templates = !template.includes('{messageIds}') ? [template] : (() => {
      const ids = [...new Set(this.messageIds)].sort();
      return Array.from({ length: Math.ceil(ids.length / IDS_PER_READ) }, (_, index) => template
        .replace('{messageIds}', ids.slice(index * IDS_PER_READ, (index + 1) * IDS_PER_READ).join(',')));
    })();
    const filled = Object.entries(entry.body ?? {}).map(([key, value]) => [key, typeof value === 'string' ? this.fill(value, event) : value]);
    if (filled.some(([, value]) => value === null)) return [];
    return templates.flatMap((text) => {
      const url = this.fill(text, event);
      return url === null ? [] : [{ method, url, ...(entry.body ? { body: Object.fromEntries(filled) as Row } : {}) }];
    });
  }

  private async perform(entry: Entry, event?: Row, screen = this.screen): Promise<number | null> {
    const answers = await Promise.all(this.requests(entry, event).map(({ method, url, body: payload }) => this.send(method, url, payload)));
    if (entry.history && screen === this.screen && answers[0]?.status === 200) {
      const page = answers[0].json() as { messages: { id: string }[] };
      const loaded = page.messages.map(({ id }) => id);
      // Messages that arrived during the read are already here; those of the room before are not kept.
      const arrived = this.arrivals.filter((id) => !loaded.includes(id));
      this.messageIds = [...loaded, ...arrived];
    }
    return answers.every(({ status }) => status > 0 && status < 400) ? performance.now() : null;
  }

  private async run(entries: readonly Entry[], screen: number, joined: Promise<void> = Promise.resolve()): Promise<{ shown: number | null; settled: number }> {
    const startedAt = performance.now();
    this.arrivals = [];
    let shown: number | null = null;
    const done = new Map<string, Promise<unknown>>([['joined', joined]]);
    const all = entries.map((entry) => {
      const work = (async () => {
        // An entry that something waits for comes first in the list, so it is already here.
        if (entry.after) await done.get(entry.after);
        if (screen !== this.screen) return;
        const at = await this.perform(entry, undefined, screen);
        if (entry.shows && at !== null) shown = at - startedAt;
      })();
      if (entry.id) done.set(entry.id, work);
      return work;
    });
    await Promise.all(all);
    return { shown, settled: performance.now() - startedAt };
  }

  /** A focus or timer read. */
  private read(entry: Entry): void {
    if (entry.view && entry.view !== this.view) return;
    const last = this.lastRead.get(entry.request) ?? -Infinity;
    if (performance.now() - last < SAME_READ_MS) return;
    this.lastRead.set(entry.request, performance.now());
    void this.perform(entry);
  }

  private matches(wanted: Row, payload: Row): boolean {
    return Object.entries(wanted).every(([name, value]) => {
      const expected = typeof value === 'string' && value.startsWith('{') ? this.fill(value) : value;
      const actual = field(payload, name) ?? null;
      // A room or project that is not open matches nothing.
      return expected === null && value !== null ? false : actual === expected;
    });
  }

  private received(event: string, payload: Row): void {
    this.recorder.event(this, event, payload);
    if (event === 'message:new' && payload.space_id === this.room && !payload.parent_id) {
      this.messageIds.push(String(payload.id));
      this.arrivals.push(String(payload.id));
    }
    for (const entry of this.table.events) {
      if (entry.on !== event || (entry.view && entry.view !== this.view)) continue;
      if ((entry.where && !this.matches(entry.where, payload)) || (entry.not && this.matches(entry.not, payload))) continue;
      if (!this.visible && entry.hidden === 'skip') continue;
      if (!this.visible && entry.hidden === 'wait') this.onReturn.set(entry, payload);
      else this.begin(entry, payload);
    }
  }

  /** One timer per request, so events that lead to the same one share it. */
  private begin(entry: Entry, payload: Row): void {
    const key = this.table.events.find((other) => other.request === entry.request && other.joinMs === entry.joinMs) ?? entry;
    const held = this.waiting.get(key);
    const later = (ms: number, act: () => void, first = performance.now()) => {
      this.waiting.set(key, { timer: setTimeout(act, ms), first, again: false });
    };
    const now = () => { this.waiting.delete(key); if (!entry.view || entry.view === this.view) void this.perform(entry, payload); };
    if (entry.joinMs !== undefined) {
      if (!held) later(entry.joinMs, now);
    } else if (entry.pauseMs !== undefined) {
      if (held) clearTimeout(held.timer);
      const first = held?.first ?? performance.now();
      later(Math.min(entry.pauseMs, Math.max(0, first + (entry.maxMs ?? Infinity) - performance.now())), now, first);
    } else if (entry.rateMs !== undefined) {
      if (held) { held.again = true; return; }
      now();
      later(entry.rateMs, () => {
        const { again } = this.waiting.get(key)!;
        this.waiting.delete(key);
        if (again) this.begin(entry, payload);
      });
    } else now();
  }
}

/** The path without ids, as requests are grouped in the result. */
export function requestName(url: string): string {
  const [pathname, query] = url.split('?') as [string, string?];
  const shape = pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id');
  const keys = query ? [...new URLSearchParams(query)].map(([key, value]) => (/^[a-z0-9_]{1,12}$/.test(value) ? `${key}=${value}` : key)).join('&') : '';
  return keys ? `${shape}?${keys}` : shape;
}
