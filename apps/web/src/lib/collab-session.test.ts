import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import * as Y from 'yjs';
import type { CollabStatus } from './collab-provider';
import type { LostChanges } from './lost-changes';

// A document's live connection after its page has closed (lib/collab-session.ts), against an in-memory /collab server.
const stored = new Map<string, string>();
const page = new EventTarget();
const globals = { window: (globalThis as any).window, localStorage: (globalThis as any).localStorage };
(globalThis as any).window = page;
(globalThis as any).localStorage = {
  getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); },
};
after(() => { Object.assign(globalThis, globals); });

// Loaded once the window is there: the client reads it as it starts.
let api: typeof import('./api').api;
let openDocumentSession: typeof import('./collab-session').openDocumentSession;
let lost: LostChanges[] = [];
before(async () => {
  ({ api } = await import('./api'));
  ({ openDocumentSession } = await import('./collab-session'));
  (await import('./lost-changes')).onChangesLost((changes) => { lost.push(changes); });
});
beforeEach(() => { api.clearTokens(); lost = []; });

const jwt = (who: string) => `h.${btoa(JSON.stringify({ id: who, org_id: 'org', sid: `${who}-1` }))}.s`;
const signIn = (who: string) => api.setTokens(jwt(who), jwt(who));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string) {
  for (let waited = 0; !check(); waited += 5) {
    assert.ok(waited < 4000, what);
    await delay(5);
  }
}

const NAME = 'doc:doc-1';
const uint = (n: number): number[] => (n > 0x7f ? [(n & 0x7f) | 0x80, ...uint(Math.floor(n / 128))] : [n]);
const bytes = (value: Uint8Array) => [...uint(value.length), ...value];
const string = (value: string) => bytes(new TextEncoder().encode(value));
const frame = (...parts: number[][]) => Uint8Array.from([...string(NAME), ...parts.flat()]);
function reader(data: Uint8Array) {
  let at = 0;
  const next = () => { let value = 0; for (let shift = 0; ; shift += 7) { const byte = data[at++]!; value += (byte & 0x7f) * 2 ** shift; if (byte < 0x80) return value; } };
  const read = () => { const length = next(); at += length; return data.subarray(at - length, at); };
  return { next, read, string: () => new TextDecoder().decode(read()) };
}

/** The server: its copy of the document, whom it let in, and what its next connections meet. */
function collabServer() {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('Stored.')]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  const state = { down: null as null | { code: number; reason?: string }, scope: 'read-write' as 'read-write' | 'readonly' };
  const tokens: string[] = [];
  const sockets: Socket[] = [];
  class Socket {
    readyState = 0;
    private listeners = new Map<string, Set<(event: any) => void>>();
    constructor() {
      sockets.push(this);
      setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.tell('open', {}); } }, 0);
    }
    addEventListener(name: string, listener: (event: any) => void) { this.listeners.set(name, (this.listeners.get(name) ?? new Set()).add(listener)); }
    removeEventListener(name: string, listener: (event: any) => void) { this.listeners.get(name)?.delete(listener); }
    tell(name: string, event: unknown) { for (const listener of [...this.listeners.get(name) ?? []]) listener(event); }
    close(code = 1000, reason = '') { if (this.readyState < 2) { this.readyState = 2; setTimeout(() => this.end(code, reason), 0); } }
    end(code: number, reason = '') { if (this.readyState !== 3) { this.readyState = 3; this.tell('close', { code, reason }); } }
    private answer(...parts: number[][]) { setTimeout(() => { if (this.readyState === 1) this.tell('message', { data: frame(...parts).buffer }); }, 0); }
    send(data: Uint8Array) {
      const message = reader(new Uint8Array(data));
      message.string();
      const type = message.next();
      if (type === 2) {
        message.next();
        tokens.push(message.string());
        if (state.down) setTimeout(() => this.end(state.down!.code, state.down!.reason), 0);
        else this.answer([2], [2], string(state.scope));
      }
      if (type !== 0 || state.down) return;
      const step = message.next();
      if (step === 0) {
        this.answer([0], [1], bytes(Y.encodeStateAsUpdate(doc)));
        this.answer([0], [0], bytes(Y.encodeStateVector(doc)));
        return;
      }
      const update = message.read();
      if (state.scope === 'read-write') Y.applyUpdate(doc, update);
      const has = JSON.stringify(doc.getXmlFragment('default').toString());
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
      Y.applyUpdate(copy, update);
      this.answer([8], [JSON.stringify(copy.getXmlFragment('default').toString()) === has ? 1 : 0]);
    }
  }
  return { state, tokens, sockets, Socket, text: () => doc.getXmlFragment('default').toString() };
}

function open(server: ReturnType<typeof collabServer>) {
  const statuses: CollabStatus[] = [];
  const session = openDocumentSession({ scope: 'ana:org', documentId: 'doc-1', onStatus: (status) => statuses.push(status),
    seams: { url: 'ws://collab.test/collab', WebSocketPolyfill: server.Socket, refreshAccessToken: async () => api.getAccessToken(), reconnectDelayMs: 20, readOnlyRetryMs: 30 } });
  session.title = 'Plan';
  return { session, statuses };
}
const type = (session: ReturnType<typeof open>['session'], text: string) => {
  const run = (session.ydoc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
  run.insert(run.length, text);
};
const asks = () => !page.dispatchEvent(new Event('beforeunload', { cancelable: true }));

/** Live, then offline with words the server has not got, and the page closed. */
async function kept(server: ReturnType<typeof collabServer>) {
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  server.state.down = { code: 1011 };
  server.sockets.at(-1)!.end(1011);
  type(session, ' Typed offline.');
  session.release();
  assert.equal(asks(), true, 'it is kept');
  return session;
}

test('signing out while a kept document waits to reconnect closes it at once: nothing more is opened or sent, for the next person either', async () => {
  for (const next of [null, 'ben']) {
    signIn('ana');
    const server = collabServer();
    await kept(server);
    api.clearTokens();
    const { length } = server.sockets;
    const sent = server.tokens.length;
    if (next) signIn(next);
    server.state.down = null;
    await delay(200);
    assert.equal(server.sockets.length, length, 'no further connection');
    assert.deepEqual(server.tokens.slice(sent), []);
    assert.ok(!server.text().includes('Typed offline.'));
    assert.deepEqual(lost, [], 'nothing is said to the next person');
    api.clearTokens();
  }
});

test('a document opened before the token is there waits for it, and keeps its words like any other', async () => {
  const server = collabServer();
  const { session } = open(server);
  await delay(60);
  assert.deepEqual(server.tokens, [], 'nothing is sent without a token');
  signIn('ana');
  await until(() => session.status === 'live', 'it is live once the token is there');
  assert.deepEqual([...new Set(server.tokens)], [jwt('ana')]);
  server.state.down = { code: 1011 };
  server.sockets.at(-1)!.end(1011);
  type(session, ' Typed offline.');
  session.release();
  assert.equal(asks(), true, 'it is kept');
  server.state.down = null;
  await until(() => server.text().includes('Typed offline.'), 'the server has the words');
  await until(() => !asks(), 'and it closes');
  assert.deepEqual(lost, []);
});

for (const [what, end, copy] of [
  ['access is lost', { code: 4403 }, false],
  ['the document is deleted', { code: 4404 }, false],
  ['the document is too large', { code: 4413 }, true],
  ['the workspace is paused', { code: 4503, reason: 'paused' }, true],
  ['the role is read only now', null, true],
] as const) {
  test(`a kept document that ends because ${what} says that the last changes were not saved, and closes`, async () => {
    signIn('ana');
    const server = collabServer();
    await kept(server);
    if (end) server.state.down = end; else Object.assign(server.state, { down: null, scope: 'readonly' });
    await until(() => lost.length > 0, 'it is said');
    assert.deepEqual(lost, [{ title: 'Plan', text: copy ? 'Stored. Typed offline.' : '' }]);
    assert.equal(asks(), false, 'nothing is kept');
    const { length } = server.sockets;
    await delay(150);
    assert.equal(server.sockets.length, length);
    assert.equal(lost.length, 1, 'said once');
  });
}

test('a kept document whose words the server had already says nothing when it can only be read now', async () => {
  signIn('ana');
  const server = collabServer();
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  // The server takes the words; its answer is lost with the connection.
  type(session, ' Typed.');
  await until(() => server.text().includes('Typed.'), 'the server has the words');
  Object.assign(server.state, { scope: 'readonly' });
  server.sockets.at(-1)!.end(1011);
  session.release();
  await until(() => !asks(), 'it closes');
  await delay(100);
  assert.deepEqual(lost, []);
});

test('leaving a document in a workspace paused meanwhile says what was not saved; with nothing typed it says nothing', async () => {
  for (const typed of [true, false]) {
    lost = [];
    signIn('ana');
    const server = collabServer();
    const { session } = open(server);
    await until(() => session.status === 'live', 'it is live');
    server.state.down = { code: 4503, reason: 'paused' };
    server.sockets.at(-1)!.end(1011);
    if (typed) type(session, ' Typed offline.');
    await until(() => session.status === 'read_only', 'it is paused');
    assert.equal(asks(), typed, 'the open page still asks before it closes');
    session.release();
    assert.deepEqual(lost, typed ? [{ title: 'Plan', text: 'Stored. Typed offline.' }] : []);
    assert.equal(asks(), false);
  }
});
