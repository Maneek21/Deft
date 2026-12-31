import assert from 'node:assert/strict';
import net from 'node:net';
import test, { before } from 'node:test';
import type { Socket } from 'socket.io-client';
import * as apiModule from './api';
import { api, sendFile, SessionRefreshUnavailableError } from './api';
import { createDocumentProvider, type CollabStatus } from './collab-provider';

let socketModule!: typeof import('./socket');

before(async () => {
  // Bind and close an ephemeral localhost port so real socket.io-client tests hit a guaranteed-closed port.
  const closedPort = await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
  process.env.NEXT_PUBLIC_WS_URL = `http://127.0.0.1:${closedPort}`;
  socketModule = await import('./socket');
});

const jwt = (who: string, sid: string, jti: string) =>
  `header.${btoa(JSON.stringify({ id: who, org_id: 'org-1', sid, jti }))}.signature`;

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

function installBrowser(t: test.TestContext, pathname = '/d/doc1') {
  const originals = ['window', 'localStorage', 'sessionStorage'].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ] as const);
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const events = new EventTarget();
  let href = pathname;
  let redirects = 0;
  const location = {
    pathname,
    get href() { return href; },
    set href(next: string) {
      href = next;
      redirects += 1;
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location,
      localStorage: local,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    },
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session });
  t.after(() => {
    // Store a token briefly to clear leavingForLogin before resetting storage, so tests stay independent.
    local.setItem('deft-access-token', jwt('reset', 'reset', 'reset'));
    (apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.();
    api.clearTokens();
    socketModule?.disconnectSocket();
    for (const [name, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });
  return { local, session, location, get redirects() { return redirects; } };
}

test('once the page starts leaving for /login, fetch, upload, and sendFile stop asking and login redirects once', async (t) => {
  const browser = installBrowser(t, '/d/doc1');
  const realFetch = globalThis.fetch;
  let resourceCalls = 0;
  let refreshCalls = 0;
  let loginCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return Response.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, { status: 401 });
    }
    if (url.endsWith('/api/auth/login')) {
      loginCalls += 1;
      return Response.json({ accessToken: jwt('bob', 's2', 'a1'), refreshToken: jwt('bob', 's2', 'r1') }, { status: 200 });
    }
    resourceCalls += 1;
    return Response.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, { status: 401 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  t.mock.method(console, 'warn', () => {});

  let xhrSent = 0;
  class FakeXhr {
    status = 401; responseText = ''; upload = {}; onload = () => {};
    open() {}
    setRequestHeader() {}
    send() { xhrSent += 1; setImmediate(() => this.onload()); }
  }
  const origXhr = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: FakeXhr });
  t.after(() => {
    if (origXhr) Object.defineProperty(globalThis, 'XMLHttpRequest', origXhr);
    else delete (globalThis as Record<string, unknown>).XMLHttpRequest;
  });

  api.setTokens(jwt('ana', 's1', 'a1'), jwt('ana', 's1', 'r1'));
  const first = await api.get('/api/documents/doc1');
  assert.equal(first.status, 401);
  assert.equal(resourceCalls, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(browser.redirects, 1);
  assert.equal(browser.location.href, '/login?expired=1');

  // Further reads, uploads, and raw file uploads send nothing and never re-trigger navigation.
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await api.get(`/api/documents/doc1?n=${i}`)).status, 401);
  }
  assert.equal((await api.upload('/api/upload', new File(['x'], 'x.txt'))).status, 401);
  assert.equal((await sendFile('/api/drives/file', new Blob(['x']))).status, 401);
  assert.equal(resourceCalls, 1, 'no resource requests while leaving for /login');
  assert.equal(refreshCalls, 1, 'no extra refresh requests while leaving for /login');
  assert.equal(xhrSent, 0, 'no raw file upload while leaving for /login');
  assert.equal(browser.redirects, 1, 'only one redirect to /login');

  // Login itself still works, and storing a new session in this or another tab clears the guard at once.
  assert.equal((await api.post('/api/auth/login', { email: 'bob@example.test', password: 'pw' })).status, 200);
  assert.equal(loginCalls, 1);
  browser.local.setItem('deft-access-token', jwt('bob', 's2', 'a1'));
  browser.local.setItem('deft-refresh-token', jwt('bob', 's2', 'r1'));
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), false, 'stored session immediately clears leaving state');
  await api.get('/api/documents/doc1');
  assert.equal(resourceCalls, 2, 'requests resume once a session is stored');
});

test('a 503 during refresh or a valid renewal is unaffected', async (t) => {
  const browser = installBrowser(t, '/d/doc1');
  const realFetch = globalThis.fetch;
  let refreshStatus = 503;
  let refreshCalls = 0;
  let docCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      if (refreshStatus === 503) return new Response(null, { status: 503 });
      return Response.json({ accessToken: jwt('ana', 's1', 'a2'), refreshToken: jwt('ana', 's1', 'r2') }, { status: 200 });
    }
    docCalls += 1;
    return docCalls <= 2 ? Response.json({ code: 'INVALID_TOKEN' }, { status: 401 }) : Response.json({ ok: true }, { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  api.setTokens(jwt('ana', 's1', 'a1'), jwt('ana', 's1', 'r1'));
  await assert.rejects(api.get('/api/documents/doc1'), SessionRefreshUnavailableError);
  assert.equal(browser.redirects, 0);
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), false);

  refreshStatus = 200;
  assert.equal((await api.get('/api/documents/doc1')).status, 200);
  assert.equal(refreshCalls, 2);
  assert.equal(browser.redirects, 0);
});

test('planned and new Socket.IO and live-document reconnects stay quiet while leaving for /login', async (t) => {
  installBrowser(t, '/d/doc1');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ code: 'INVALID_TOKEN' }, { status: 401 })) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  t.mock.method(console, 'warn', () => {});

  // Set up a live-document provider and schedule both planned timers right before expiry happens.
  let socketConnects = 0;
  const fakeIoSocket = {
    active: false,
    auth: { token: jwt('ana', 's1', 'a1') },
    connect() { socketConnects += 1; return fakeIoSocket; },
  } as unknown as Socket;

  const collabSockets: Array<{ open: () => void; serverClose: (code: number) => void; sent: Uint8Array[] }> = [];
  class FakeWs extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    readonly sent: Uint8Array[] = [];
    constructor(_url: string) { super(); collabSockets.push(this); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    send(data: ArrayBufferView | ArrayBuffer) {
      this.sent.push(data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason: '' }));
    }
    serverClose(code: number) { this.close(code); }
  }
  const statuses: CollabStatus[] = [];
  const docToken = jwt('ana', 's1', 'a1');
  const provider = createDocumentProvider({
    documentId: 'doc1',
    onStatus: (s) => statuses.push(s),
    seams: {
      url: 'ws://collab.test/api/collab',
      WebSocketPolyfill: FakeWs,
      getAccessToken: () => docToken,
      refreshAccessToken: async () => null,
      reconnectDelayMs: 5,
      readOnlyRetryMs: 50,
      page: new EventTarget() as unknown as Window,
    },
  });
  t.after(() => provider.destroy());
  await new Promise((r) => setTimeout(r, 15));
  collabSockets[0]!.open();
  await new Promise((r) => setTimeout(r, 15));
  // Schedule both planned timers (Socket.IO refusal backoff + collab 4429 retryLater) right before expiry.
  socketModule.reconnectAfterRefusal(fakeIoSocket, 'Workspace access changed; reconnect', () => true, 50);
  collabSockets[0]!.serverClose(4429);
  assert.equal(collabSockets.length, 1);

  // Now the session expires and the page starts leaving for /login.
  api.setTokens(docToken, jwt('ana', 's1', 'r1'));
  await api.get('/api/documents/doc1');
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), true);

  // Neither the already-planned timers nor explicit calls start any new connection.
  socketModule.prepareSocketForUse(fakeIoSocket, docToken);
  provider.retry();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(socketConnects, 0, 'planned and new Socket.IO reconnects stay quiet');
  assert.equal(collabSockets.length, 1, 'planned and explicit live-document retries stay quiet');
});

test('a GET waiting for its second try after a network error stops once the page starts leaving for /login', async (t) => {
  installBrowser(t, '/d/doc1');
  const realFetch = globalThis.fetch;
  let retryPathCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/api/documents/retry-target')) {
      retryPathCalls += 1;
      throw new TypeError('network down');
    }
    return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  t.mock.method(console, 'warn', () => {});

  api.setTokens(jwt('ana', 's1', 'a1'), jwt('ana', 's1', 'r1'));
  // Starts the GET, hits TypeError on attempt 0, and sleeps ~1s before attempt 1.
  const waitingGet = api.get('/api/documents/retry-target');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(retryPathCalls, 1);

  // Meanwhile another request triggers session expiry and starts leaving for /login.
  await api.get('/api/documents/other');
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), true);

  const response = await waitingGet;
  assert.equal(response.status, 401);
  assert.equal(retryPathCalls, 1, 'no second try after leaving for /login');
});

test('real Socket.IO manager stops reconnecting when leaving for /login and new sockets do not auto-connect', async (t) => {
  installBrowser(t, '/d/doc1');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ code: 'INVALID_TOKEN' }, { status: 401 })) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  t.mock.method(console, 'warn', () => {});

  const docToken = jwt('ana', 's1', 'a1');
  api.setTokens(docToken, jwt('ana', 's1', 'r1'));
  const sock = socketModule.getSocket(docToken);
  sock.io.reconnectionDelay(40);
  sock.io.reconnectionDelayMax(40);

  let reconnectAttempts = 0;
  let sawAttempt!: () => void;
  const firstAttempt = new Promise<void>((resolve) => { sawAttempt = resolve; });
  sock.io.on('reconnect_attempt', () => {
    reconnectAttempts += 1;
    if (reconnectAttempts === 1) sawAttempt();
  });

  await Promise.race([
    firstAttempt,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for manager reconnect_attempt')), 2000)),
  ]);
  assert.ok(reconnectAttempts >= 1, 'manager is actively reconnecting before expiry');

  // Expiry starts leaving for /login: the active socket must be disconnected so its manager stops scheduling.
  await api.get('/api/documents/doc1');
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), true);
  assert.equal(sock.active, false, 'present socket disconnected when leaving for /login');
  const attemptsWhenLeft = reconnectAttempts;

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(reconnectAttempts, attemptsWhenLeft, 'manager plans no further reconnect attempts');

  // Creating a fresh socket while leaving must not connect by itself.
  socketModule.disconnectSocket();
  const second = socketModule.getSocket(docToken);
  second.io.reconnectionDelay(40);
  second.io.reconnectionDelayMax(40);
  let secondAttempts = 0;
  second.io.on('reconnect_attempt', () => { secondAttempts += 1; });
  second.on('connect_error', () => { secondAttempts += 1; });
  assert.equal(second.active, false, 'socket created while leaving does not auto-connect');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(secondAttempts, 0, 'socket created while leaving starts no connection attempts');
});

test('if the page stays open past 10 seconds after leaving starts, requests go out again and can redirect again', async (t) => {
  const browser = installBrowser(t, '/d/doc1');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realFetch = globalThis.fetch;
  let resourceCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/api/auth/refresh')) {
      return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
    }
    resourceCalls += 1;
    return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  t.mock.method(console, 'warn', () => {});

  api.setTokens(jwt('ana', 's1', 'a1'), jwt('ana', 's1', 'r1'));
  await api.get('/api/documents/doc1');
  assert.equal(resourceCalls, 1);
  assert.equal(browser.redirects, 1);
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), true);

  // Quiet while the browser is leaving (before 10 s).
  t.mock.timers.tick(9_000);
  assert.equal((await api.post('/api/documents/doc1', { content: 'draft' })).status, 401);
  assert.equal(resourceCalls, 1, 'still quiet before 10 seconds');
  assert.equal(browser.redirects, 1);

  // If the person chose to stay on the page, leaving expires at 10 s and the next save goes out again.
  t.mock.timers.tick(1_000);
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), false);
  assert.equal((await api.post('/api/documents/doc1', { content: 'draft' })).status, 401);
  assert.equal(resourceCalls, 2, 'request goes out to server again after 10 seconds');
  assert.equal(browser.redirects, 2, 'refused request leads to /login again');

  // Storing a new token before 10 s clears the timer and immediately allows requests again.
  t.mock.timers.tick(5_000);
  api.setTokens(jwt('bob', 's2', 'a1'), jwt('bob', 's2', 'r1'));
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), false);
  t.mock.timers.tick(10_000);
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), false);
});
