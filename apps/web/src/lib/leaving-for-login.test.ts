import assert from 'node:assert/strict';
import test from 'node:test';
import type { Socket } from 'socket.io-client';
import * as apiModule from './api';
import { api, sendFile, SessionRefreshUnavailableError } from './api';
import { createDocumentProvider, type CollabStatus } from './collab-provider';
import { disconnectSocket, prepareSocketForUse, reconnectAfterRefusal } from './socket';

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
    disconnectSocket();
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
  reconnectAfterRefusal(fakeIoSocket, 'Workspace access changed; reconnect', () => true, 50);
  collabSockets[0]!.serverClose(4429);
  assert.equal(collabSockets.length, 1);

  // Now the session expires and the page starts leaving for /login.
  api.setTokens(docToken, jwt('ana', 's1', 'r1'));
  await api.get('/api/documents/doc1');
  assert.equal((apiModule as { isLeavingForLogin?: () => boolean }).isLeavingForLogin?.(), true);

  // Neither the already-planned timers nor explicit calls start any new connection.
  prepareSocketForUse(fakeIoSocket, docToken);
  provider.retry();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(socketConnects, 0, 'planned and new Socket.IO reconnects stay quiet');
  assert.equal(collabSockets.length, 1, 'planned and explicit live-document retries stay quiet');
});
