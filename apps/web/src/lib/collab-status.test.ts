import assert from 'node:assert/strict';
import test from 'node:test';
import { collabStatusFromClose, collabUrl, createDocumentProvider, QUIET_GONE_MS, SHORT_GAP_MS, type CollabStatus } from './collab-provider';

// The live-editing client (plan Task F12): how each /collab close code
// (F7's COLLAB_CLOSE) turns into what the document page shows, and what the
// provider does next. The provider runs against an in-memory WebSocket, so
// each test can read the token the client sent and close the socket with the
// server's code.

const jwt = (who: string, jti: string) => `h.${btoa(JSON.stringify({ id: who, org_id: 'org', sid: `${who}-1`, jti }))}.s`;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads a lib0 varUint. */
function readVarUint(bytes: Uint8Array, at: { pos: number }): number {
  let value = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[at.pos++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value;
    shift += 7;
  }
}

function readVarString(bytes: Uint8Array, at: { pos: number }): string {
  const length = readVarUint(bytes, at);
  const text = new TextDecoder().decode(bytes.subarray(at.pos, at.pos + length));
  at.pos += length;
  return text;
}

/** The document name and token of a Hocuspocus authentication frame, or null for any other frame. */
function authFrame(bytes: Uint8Array): { name: string; token: string } | null {
  const at = { pos: 0 };
  const name = readVarString(bytes, at);
  if (readVarUint(bytes, at) !== 2) return null; // MessageType.Auth
  if (readVarUint(bytes, at) !== 0) return null; // AuthMessageType.Token
  return { name, token: readVarString(bytes, at) };
}

type Listener = (event: unknown) => void;

class FakeSocket {
  readyState = 0;
  binaryType = 'blob';
  sent: Uint8Array[] = [];
  private listeners = new Map<string, Set<Listener>>();

  constructor(readonly url: string) {}

  addEventListener(name: string, listener: Listener) {
    const bucket = this.listeners.get(name) ?? new Set<Listener>();
    bucket.add(listener);
    this.listeners.set(name, bucket);
  }

  removeEventListener(name: string, listener: Listener) {
    this.listeners.get(name)?.delete(listener);
  }

  send(data: ArrayBufferLike | Uint8Array) {
    this.sent.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  }

  /** The client closing: the close event comes later, as in a browser. */
  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    setTimeout(() => this.closed(code, reason), 0);
  }

  /** The server accepting the upgrade. */
  open() {
    this.readyState = 1;
    this.dispatch('open', {});
  }

  /** A frame of the server. */
  receive(bytes: Uint8Array) {
    this.dispatch('message', { data: bytes.slice().buffer });
  }

  /** The server closing the socket with its code. */
  serverClose(code: number, reason: string) {
    this.closed(code, reason);
  }

  async token(): Promise<{ name: string; token: string }> {
    for (let waited = 0; waited < 2000; waited += 2) {
      for (const frame of this.sent) {
        const auth = authFrame(frame);
        if (auth) return auth;
      }
      await delay(2);
    }
    throw new Error('the client sent no token');
  }

  private closed(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch('close', { code, reason });
  }

  private dispatch(name: string, event: unknown) {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
  }
}

/** Every socket the client opens, in order. */
function fakeServer() {
  const sockets: FakeSocket[] = [];
  class Socket extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  return {
    Socket,
    sockets,
    async socket(index: number): Promise<FakeSocket> {
      for (let waited = 0; waited < 2000; waited += 2) {
        if (sockets[index]) return sockets[index]!;
        await delay(2);
      }
      throw new Error(`the client opened no socket #${index + 1}`);
    },
  };
}

function session(
  server: ReturnType<typeof fakeServer>,
  token: { current: string },
  options: { page?: Window; readOnlyRetryMs?: number; tokenSyncMs?: number; refresh?: () => Promise<string | null> } = {},
) {
  const statuses: CollabStatus[] = [];
  const created = createDocumentProvider({
    documentId: 'doc-1',
    onStatus: (status) => statuses.push(status),
    seams: {
      url: 'ws://collab.test/collab',
      WebSocketPolyfill: server.Socket,
      getAccessToken: () => token.current,
      refreshAccessToken: options.refresh ?? (async () => token.current),
      reconnectDelayMs: 5,
      readOnlyRetryMs: options.readOnlyRetryMs ?? 60_000,
      tokenSyncMs: options.tokenSyncMs,
      page: options.page,
    },
  });
  return { statuses, ydoc: created.ydoc, provider: created.provider, destroy: () => created.destroy() };
}

test('collabStatusFromClose maps 4403→no_access, 4409→connecting, 4413→too_large, 4429→busy, 4430→crowded, 4503→live_off', () => {
  assert.equal(collabStatusFromClose(4403), 'no_access');
  assert.equal(collabStatusFromClose(4409), 'connecting');
  assert.equal(collabStatusFromClose(4413), 'too_large');
  assert.equal(collabStatusFromClose(4429), 'busy');
  assert.equal(collabStatusFromClose(4430), 'crowded');
  assert.equal(collabStatusFromClose(4503), 'live_off');
  assert.equal(collabStatusFromClose(4503, 'live_off'), 'live_off');
  // The server answers an address it won't serve as not found, and the socket
  // itself refuses a frame over 4 MiB with 1009.
  assert.equal(collabStatusFromClose(4404), 'no_access');
  assert.equal(collabStatusFromClose(1009), 'too_large');
  // A dropped network, or a close the server never sends, is just offline.
  assert.equal(collabStatusFromClose(1006), 'offline');
  assert.equal(collabStatusFromClose(1000), 'offline');
});

test('collabStatusFromClose maps 4401 to connecting after a refresh and 4503 paused to read_only', async () => {
  assert.equal(collabStatusFromClose(4401), 'connecting');
  assert.equal(collabStatusFromClose(4503, 'paused'), 'read_only');

  // 4401: the client refreshes its token and reconnects without a word.
  {
    const server = fakeServer();
    const token = { current: jwt('ana', 'stale') };
    let refreshes = 0;
    const s = session(server, token, { refresh: async () => { refreshes += 1; token.current = jwt('ana', 'fresh'); return token.current; } });
    try {
      const first = await server.socket(0);
      assert.equal(first.url, 'ws://collab.test/collab');
      first.open();
      assert.deepEqual(await first.token(), { name: 'doc:doc-1', token: jwt('ana', 'stale') });
      first.serverClose(4401, 'unauthenticated');
      assert.deepEqual(s.statuses, ['connecting']);
      const second = await server.socket(1);
      second.open();
      assert.deepEqual(await second.token(), { name: 'doc:doc-1', token: jwt('ana', 'fresh') });
      assert.equal(refreshes, 1, 'one refresh for one 4401');
      assert.deepEqual(s.statuses, ['connecting'], 'no offline or error state on the way');
    } finally {
      s.destroy();
    }
  }

  // 4503 paused: read-only, reports the pause, does not poll, and reconnects once on retry().
  {
    const server = fakeServer();
    const target = new EventTarget();
    const events: string[] = [];
    const { PAUSED_REFUSED_EVENT } = await import('./paused-notice');
    target.addEventListener(PAUSED_REFUSED_EVENT, (event) => events.push(event.type));
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = target;
    const statuses: CollabStatus[] = [];
    const created = createDocumentProvider({
      documentId: 'doc-1',
      onStatus: (status) => statuses.push(status),
      seams: {
        url: 'ws://collab.test/collab',
        WebSocketPolyfill: server.Socket,
        getAccessToken: () => 'token',
        refreshAccessToken: async () => 'token',
        reconnectDelayMs: 5,
        readOnlyRetryMs: 20,
      },
    });
    try {
      const socket = await server.socket(0);
      socket.open();
      await socket.token();
      socket.serverClose(4503, 'paused');
      assert.deepEqual(statuses, ['read_only']);
      assert.deepEqual(events, [PAUSED_REFUSED_EVENT]);
      await delay(80);
      assert.equal(server.sockets.length, 1, 'a paused workspace is not asked again');
      created.retry();
      const reopened = await server.socket(1);
      reopened.open();
      await reopened.token();
      assert.equal(server.sockets.length, 2, 'retry opens one fresh socket after reopen');
    } finally {
      created.destroy();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

/** Every token the client has sent on any of its connections. */
const tokensSent = (server: ReturnType<typeof fakeServer>) => server.sockets.flatMap((socket) => socket.sent.map((frame) => authFrame(frame)?.token).filter((token) => token !== undefined));

for (const [when, refresh] of [
  ['the renewal brings someone else’s token', async () => jwt('ben', 'fresh')],
  ['there is no renewal, and someone else is signed in', async () => null],
] as const) {
  test(`a document stops when, after a refused token, ${when}`, async () => {
    const server = fakeServer();
    const token = { current: jwt('ana', 'stale') };
    const s = session(server, token, { readOnlyRetryMs: 20, refresh });
    try {
      const first = await server.socket(0);
      first.open();
      await first.token();
      token.current = jwt('ben', 'theirs');
      first.serverClose(4401, 'unauthenticated');
      (await server.socket(1)).open();
      await delay(100);
      assert.deepEqual(tokensSent(server).filter(Boolean), [jwt('ana', 'stale')]);
      assert.equal(server.sockets.length, 2, 'it does not try again');
      assert.equal(s.statuses.at(-1), 'offline');
    } finally {
      s.destroy();
    }
  });
}

test('an open document does not send the token of someone who signed in since, and closes', async () => {
  const server = fakeServer();
  const token = { current: jwt('ana', 'first') };
  const s = session(server, token, { tokenSyncMs: 20 });
  try {
    const socket = await server.socket(0);
    socket.open();
    await socket.token();
    s.provider.isAuthenticated = true;
    await delay(50);
    assert.ok(tokensSent(server).length > 1, 'its own token is sent again and again');
    token.current = jwt('ben', 'theirs');
    await delay(80);
    assert.deepEqual([...new Set(tokensSent(server))], [jwt('ana', 'first')]);
    assert.equal(socket.readyState, 3);
    assert.equal(server.sockets.length, 1);
    assert.equal(s.statuses.at(-1), 'offline');
  } finally {
    s.destroy();
  }
});

test('busy, crowded and live_off try again on the read-only interval; no_access and too_large stop', async () => {
  for (const [code, reason, status] of [[4429, 'busy', 'busy'], [4430, 'crowded', 'crowded'], [4503, 'live_off', 'live_off']] as const) {
    const server = fakeServer();
    const s = session(server, { current: 'token' }, { readOnlyRetryMs: 40 });
    try {
      const socket = await server.socket(0);
      socket.open();
      await socket.token();
      socket.serverClose(code, reason);
      assert.deepEqual(s.statuses, [status]);
      await delay(15);
      assert.equal(server.sockets.length, 1, `${status}: no reconnect before the interval`);
      const again = await server.socket(1);
      again.open();
      await again.token();
      assert.deepEqual(s.statuses, [status], `${status}: the read-only copy stays while it tries again`);
    } finally {
      s.destroy();
    }
  }
  for (const [code, status] of [[4403, 'no_access'], [4404, 'no_access'], [4413, 'too_large'], [1009, 'too_large']] as const) {
    const server = fakeServer();
    const s = session(server, { current: 'token' }, { readOnlyRetryMs: 20 });
    try {
      const socket = await server.socket(0);
      socket.open();
      await socket.token();
      socket.serverClose(code, '');
      assert.deepEqual(s.statuses, [status]);
      await delay(80);
      assert.equal(server.sockets.length, 1, `${status}: the client stops`);
    } finally {
      s.destroy();
    }
  }
});

// Live editing must stay under /api/: a hosted install's proxy sends /api/* to the API and every other path to the
// web app, which never answers a WebSocket upgrade, so a bare /collab leaves every document on "Connecting…".
test('collabUrl opens live editing at /api/collab, keeping the host and choosing ws or wss from the scheme', () => {
  assert.equal(collabUrl('https://acme.deft.example'), 'wss://acme.deft.example/api/collab');
  assert.equal(collabUrl('http://localhost:3001'), 'ws://localhost:3001/api/collab');
  assert.equal(collabUrl('wss://acme.deft.example/socket.io/'), 'wss://acme.deft.example/api/collab');
  assert.equal(collabUrl('ws://127.0.0.1:3101/'), 'ws://127.0.0.1:3101/api/collab');
  for (const base of ['https://a.example', 'http://a.example:8080', 'ws://a.example', 'wss://a.example/x']) {
    assert.ok(new URL(collabUrl(base)).pathname.startsWith('/api/'), base);
  }
});

const DOC = new TextEncoder().encode('doc:doc-1');
const frame = (...rest: number[]) => Uint8Array.of(DOC.length, ...DOC, ...rest);
/** The server's part of a first sync: the token is good, and it holds nothing yet. */
const SYNCED = [frame(2, 2, 10, ...new TextEncoder().encode('read-write')), frame(0, 1, 2, 0, 0)];
/** Who is here, as the server passes it on. */
const HERE = frame(1, 1, 0);
const isQuestion = (bytes: Uint8Array) => bytes[DOC.length + 1] === 1;

/** A live document with the clock stopped. `questions` are how often it asked for a sign of life. */
async function liveDocument(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const server = fakeServer();
  const page = new EventTarget() as unknown as Window;
  const s = session(server, { current: 'token' }, { page });
  t.after(() => s.destroy());
  const turns = async () => { for (let n = 0; n < 20; n += 1) await Promise.resolve(); };
  const pass = async (ms: number) => { for (let at = 0; at < ms; at += 500) { t.mock.timers.tick(500); await turns(); } };
  const opens = async (at: number) => {
    server.sockets[at]!.open();
    await turns();
    for (const bytes of SYNCED) server.sockets[at]!.receive(bytes);
    await turns();
  };
  await turns();
  await opens(0);
  assert.deepEqual(s.statuses, ['live']);
  return { ...s, server, pass, opens, says: (name: string) => page.dispatchEvent(new Event(name)), questions: () => server.sockets.flatMap((one) => one.sent.filter(isQuestion)).length };
}

test('the browser says that it is offline: the document says so within five seconds, not for a short gap, and live again when the server answers', async (t) => {
  const { statuses, server, pass, says } = await liveDocument(t);
  says('offline');
  await pass(SHORT_GAP_MS - 1000);
  says('online');
  server.sockets[0]!.receive(HERE);
  await pass(3000);
  assert.deepEqual(statuses.filter((one) => one !== 'live'), [], 'a short gap');
  server.sockets[0]!.receive(HERE);
  says('offline');
  await pass(5000);
  assert.equal(statuses.at(-1), 'offline');
  says('online');
  assert.equal(statuses.at(-1), 'offline', 'not before the server answers');
  server.sockets[0]!.receive(HERE);
  assert.equal(statuses.at(-1), 'live');
});

test('a server that stops answering is offline within 15 seconds, one that is only quiet is not', async (t) => {
  const { statuses, server, pass, questions } = await liveDocument(t);
  for (let n = 0; n < 8; n += 1) {
    const asked = questions();
    await pass(8000);
    assert.ok(questions() > asked, 'it asks after a while of quiet');
    server.sockets[0]!.receive(HERE);
  }
  assert.deepEqual(statuses, ['live']);
  await pass(QUIET_GONE_MS - 1000);
  assert.equal(statuses.at(-1), 'live');
  await pass(4000);
  assert.equal(statuses.at(-1), 'offline');
  server.sockets[0]!.receive(HERE);
  assert.equal(statuses.at(-1), 'live');
});

test('a page that slept is not offline when it wakes', async (t) => {
  const { statuses, server, pass } = await liveDocument(t);
  t.mock.timers.setTime(1_000_000 + 3_600_000);
  await pass(3000);
  server.sockets[0]!.receive(HERE);
  assert.deepEqual(statuses, ['live']);
});

test('a connection that drops and is back at once shows no gap, a longer one does, and what was written is sent', async (t) => {
  const { statuses, server, pass, opens, ydoc } = await liveDocument(t);
  server.sockets[0]!.serverClose(1006, '');
  await pass(1000);
  assert.equal(server.sockets.length, 2);
  await opens(1);
  await pass(5000);
  assert.deepEqual(statuses, ['live', 'live']);
  server.sockets[1]!.receive(HERE);
  server.sockets[1]!.serverClose(1006, '');
  ydoc.getText('t').insert(0, 'Written meanwhile');
  await pass(4000);
  assert.equal(statuses.at(-1), 'offline');
  await opens(server.sockets.length - 1);
  assert.equal(statuses.at(-1), 'live');
  assert.equal(ydoc.getText('t').toString(), 'Written meanwhile');
});
