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
let dropDocumentSession: typeof import('./collab-session').dropDocumentSession;
let clearSessionLocalData: typeof import('./session-local-data').clearSessionLocalData;
let lost: LostChanges[] = [];
/** Which document each message was of, and the documents whose messages were taken back. */
let of: string[] = [];
let takenBack: string[] = [];
before(async () => {
  ({ api } = await import('./api'));
  ({ openDocumentSession, dropDocumentSession } = await import('./collab-session'));
  ({ clearSessionLocalData } = await import('./session-local-data'));
  (await import('./lost-changes')).onChangesLost((changes, document) => { lost.push(changes); of.push(document); }, (document) => { takenBack.push(document); });
});
beforeEach(() => { api.clearTokens(); lost = []; of = []; takenBack = []; });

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

const pause = (server: ReturnType<typeof collabServer>) => {
  server.state.down = { code: 4503, reason: 'paused' };
  server.sockets.at(-1)!.end(4503, 'paused');
};

test('a page still open when its workspace is paused says what was not saved, once; with nothing typed it says nothing', async () => {
  for (const typed of ['before', 'as the editor goes', 'both', 'nothing']) {
    lost = [];
    signIn('ana');
    const server = collabServer();
    const { session } = open(server);
    await until(() => session.status === 'live', 'it is live');
    pause(server);
    if (typed === 'before' || typed === 'both') type(session, ' Typed.');
    await until(() => session.status === 'read_only', 'it is paused');
    await delay(20);
    // An editor that goes away writes what was still open in it.
    if (typed === 'as the editor goes' || typed === 'both') type(session, ' Last words.');
    if (typed === 'nothing') await delay(2_300);
    else await until(() => lost.length > 0, `${typed}: it is said with the page open`);
    const said = typed === 'nothing' ? [] : [{ title: 'Plan', text: `Stored.${typed === 'as the editor goes' ? '' : ' Typed.'}${typed === 'before' ? '' : ' Last words.'}` }];
    assert.deepEqual(lost, said, typed);
    session.release();
    await delay(50);
    assert.deepEqual(lost, said, `${typed}: not again on leaving`);
    assert.equal(asks(), false);
  }
});

test('a sheet gives the cells that were not saved, as they were typed', async () => {
  signIn('ana');
  const server = collabServer();
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  const cells = session.ydoc.getMap<string | number>('sheet_cells');
  cells.set('r1:c1', 'Saved');
  await until(() => !asks(), 'the server has the first cell');
  pause(server);
  cells.set('r1:c2', 'Typed');
  cells.set('r2:c1', 12);
  cells.set('r2:c2', 'Gone');
  cells.delete('r2:c2');
  await until(() => lost.length > 0, 'it is said');
  assert.deepEqual(lost, [{ title: 'Plan', text: 'Typed\n12' }]);
  session.release();
});

test('access lost on a paused page that is still open gives nothing of the document, and takes back a message with its text', async () => {
  for (const said of [false, true]) {
    lost = [];
    of = [];
    takenBack = [];
    signIn('ana');
    const server = collabServer();
    const { session } = open(server);
    await until(() => session.status === 'live', 'it is live');
    pause(server);
    type(session, ' Typed.');
    await until(() => session.status === 'read_only', 'it is paused');
    if (said) await until(() => lost.length > 0, 'it is said');
    dropDocumentSession('ana:org', 'doc-1');
    session.release();
    await delay(50);
    assert.deepEqual(lost, [{ title: 'Plan', text: said ? 'Stored. Typed.' : '' }]);
    if (said) assert.ok(takenBack.includes(of[0]!), 'the message goes');
    assert.equal(asks(), false);
  }
});

test('access lost with the page still open sends nothing more, connects no further, and keeps the mark of what was not saved until the page closes', async () => {
  signIn('ana');
  const server = collabServer();
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  type(session, ' Typed.');
  dropDocumentSession('ana:org', 'doc-1');
  const before = server.text();
  type(session, ' Typed after.');
  // An answer still on its way counts for nothing now.
  (session.provider as unknown as { emit(event: string, payload: unknown): void }).emit('unsyncedChanges', { number: 0 });
  const { length } = server.sockets;
  const sent = server.tokens.length;
  await delay(200);
  assert.equal(server.text(), before, 'nothing more is sent');
  assert.deepEqual([server.sockets.length, server.tokens.length], [length, sent], 'no further connection');
  assert.ok(server.sockets.at(-1)!.readyState >= 2, 'the connection is closed');
  assert.equal(session.status, 'no_access');
  assert.deepEqual(lost, [], 'nothing is said while the page is open');
  session.release();
  assert.deepEqual(lost, [{ title: 'Plan', text: '' }]);
  assert.equal(asks(), false);
});

test('access lost while a kept or open document waits to connect again ends the wait', async () => {
  signIn('ana');
  const server = collabServer();
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  server.state.down = { code: 4429 };
  server.sockets.at(-1)!.end(4429);
  await until(() => session.status !== 'live', 'it is away');
  dropDocumentSession('ana:org', 'doc-1');
  const { length } = server.sockets;
  server.state.down = null;
  await delay(200);
  assert.equal(server.sockets.length, length, 'no further connection');
  session.release();
});

/** Live and the page open, with words the server never gets: the role is read only from the next connection on. */
async function readOnlyMeanwhile(server: ReturnType<typeof collabServer>) {
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  server.state.scope = 'readonly';
  server.sockets.at(-1)!.end(1011);
  type(session, ' Typed offline.');
  await until(() => session.readOnlyScope, 'it can only be read now');
  return session;
}
const LOST = { title: 'Plan', text: 'Stored. Typed offline.' };

test('a page still open when its document can only be read now says what was not saved, once, and asks before the tab closes', async () => {
  signIn('ana');
  const server = collabServer();
  const session = await readOnlyMeanwhile(server);
  assert.equal(asks(), true, 'it asks at once');
  await until(() => lost.length > 0, 'it is said with the page open');
  assert.deepEqual(lost, [LOST]);
  assert.equal(asks(), true, 'and still asks: the words are only here');
  server.sockets.at(-1)!.end(1011);
  await until(() => server.sockets.length === 3 && session.status === 'live', 'it is connected again');
  await delay(2_100);
  session.release();
  await delay(20);
  assert.deepEqual(lost, [LOST], 'said once');
  assert.equal(asks(), false);
});

test('a page still open when its document can be edited again in time has its words saved, and says nothing', async () => {
  signIn('ana');
  const server = collabServer();
  const session = await readOnlyMeanwhile(server);
  server.state.scope = 'read-write';
  server.sockets.at(-1)!.end(4409);
  await until(() => server.text().includes('Typed offline.'), 'the server has the words');
  await until(() => !asks(), 'nothing is left to ask about');
  await delay(2_100);
  session.release();
  assert.deepEqual(lost, []);
});

test('leaving a document that can only be read now waits for the server’s answer: nothing is said of words it had', async () => {
  for (const had of [true, false]) {
    lost = [];
    signIn('ana');
    const server = collabServer();
    const { session } = open(server);
    await until(() => session.status === 'live', 'it is live');
    if (had) {
      type(session, ' Typed.');
      await until(() => server.text().includes('Typed.'), 'the server has the words');
    }
    server.state.scope = 'readonly';
    server.sockets.at(-1)!.end(1011);
    if (!had) type(session, ' Typed offline.');
    // The page closes the moment it is live again, before the server has said which changes it has.
    await until(() => session.readOnlyScope, 'it can only be read now');
    session.release();
    assert.deepEqual(lost, [], 'nothing is said before the answer');
    if (had) await until(() => !asks(), 'it closes');
    else {
      assert.equal(asks(), true, 'the tab asks meanwhile');
      await until(() => lost.length > 0, 'then it is said');
    }
    await delay(50);
    assert.deepEqual(lost, had ? [] : [LOST]);
    assert.equal(asks(), false);
  }
});

test('going back to a document whose last changes can’t be saved any more opens it anew, and the changes are still spoken of', async () => {
  // While the server's answer is waited for.
  signIn('ana');
  const server = collabServer();
  const old = await kept(server);
  Object.assign(server.state, { down: null, scope: 'readonly' });
  await until(() => old.readOnlyScope, 'it can only be read now');
  assert.equal(asks(), true, 'closing the tab asks while the answer is waited for');
  const back = open(server);
  assert.notEqual(back.session, old);
  await until(() => lost.length > 0, 'it is said');
  assert.deepEqual(lost, [LOST]);
  await until(() => back.session.status === 'live', 'the new one is live');
  assert.ok(!back.session.ydoc.getXmlFragment('default').toString().includes('Typed offline.'));
  back.session.release();

  // Just after an end.
  lost = [];
  const other = collabServer();
  const ended = await kept(other);
  other.state.down = { code: 4413 };
  let next: ReturnType<typeof open> | null = null;
  const close = other.sockets.length;
  await until(() => other.sockets.length > close || ended.status === 'too_large', 'it tries again');
  await until(() => { if (ended.status !== 'too_large') return false; next = open(other); return true; }, 'it has ended');
  assert.notEqual(next!.session, ended);
  await until(() => lost.length > 0, 'it is said');
  assert.deepEqual(lost, [LOST]);
  next!.session.release();
});

test('access lost while the server’s answer is waited for closes the document at once, and nothing of it is given', async () => {
  signIn('ana');
  const server = collabServer();
  const session = await readOnlyMeanwhile(server);
  session.release();
  dropDocumentSession('ana:org', 'doc-1');
  assert.deepEqual(lost, [{ title: 'Plan', text: '' }]);
  assert.equal(asks(), false);
  await delay(2_100);
  assert.equal(lost.length, 1);
});

for (const [what, end] of [
  ['the person is removed from the workspace', () => clearSessionLocalData({ keepDrafts: true })],
  ['they sign out and the browser refuses storage', () => {
    const { localStorage } = globalThis as any;
    const refuse = () => { throw new Error('refused'); };
    (globalThis as any).localStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    try { api.clearTokens(); } finally { (globalThis as any).localStorage = localStorage; }
  }],
] as const) {
  test(`a document whose page is still open closes when ${what}`, async () => {
    signIn('ana');
    const server = collabServer();
    const { session } = open(server);
    await until(() => session.status === 'live', 'it is live');
    server.state.down = { code: 1011 };
    server.sockets.at(-1)!.end(1011);
    type(session, ' Typed offline.');
    assert.equal(asks(), true);
    end();
    assert.equal(asks(), false, 'no question');
    const { length } = server.sockets;
    server.state.down = null;
    await delay(150);
    session.release();
    await delay(50);
    assert.equal(server.sockets.length, length, 'no further connection');
    assert.ok(!server.text().includes('Typed offline.'));
    assert.equal(asks(), false);
    assert.deepEqual(lost, []);
  });
}

test('signed out in another tab, with this one yet to hear of it, nothing more is sent', async () => {
  signIn('ana');
  const server = collabServer();
  const session = openDocumentSession({ scope: 'ana:org', documentId: 'doc-1', onStatus: () => {},
    seams: { url: 'ws://collab.test/collab', WebSocketPolyfill: server.Socket, reconnectDelayMs: 20, readOnlyRetryMs: 30 } });
  await until(() => session.status === 'live', 'it is live');
  const sent = server.tokens.length;
  stored.clear();
  assert.equal(api.getAccessToken(), jwt('ana'), 'this tab still holds its token');
  server.sockets.at(-1)!.end(1011);
  type(session, ' Typed offline.');
  await delay(200);
  assert.deepEqual(server.tokens.slice(sent), []);
  assert.ok(!server.text().includes('Typed offline.'));
  session.release();
});

test('signed out in another tab, a document that can only be read now closes with its page, without waiting for an answer', async () => {
  signIn('ana');
  const server = collabServer();
  const session = await readOnlyMeanwhile(server);
  stored.clear();
  session.release();
  await delay(50);
  assert.ok(server.sockets.at(-1)!.readyState >= 2, 'the connection is closed');
  assert.deepEqual(lost, []);
});

test('a paused document recovers on reopen for editors, stays read-only for viewers, ends on revoked access, and does not loop while still paused', async () => {
  for (const [label, afterReopen, expected] of [
    ['editor', { down: null, scope: 'read-write' as const }, { status: 'live', readOnlyScope: false }],
    ['viewer', { down: null, scope: 'readonly' as const }, { status: 'live', readOnlyScope: true }],
    ['revoked', { down: { code: 4403 }, scope: 'read-write' as const }, { status: 'no_access', readOnlyScope: false }],
    ['still paused', { down: { code: 4503, reason: 'paused' }, scope: 'read-write' as const }, { status: 'read_only', readOnlyScope: false }],
  ] as const) {
    signIn('ana');
    const server = collabServer();
    server.state.down = { code: 4503, reason: 'paused' };
    const { session, statuses } = open(server);
    try {
      await until(() => session.status === 'read_only', `${label}: paused`);
      await delay(80);
      assert.equal(server.sockets.length, 1, `${label}: no loop while paused`);

      Object.assign(server.state, afterReopen);
      assert.equal(session.reopen(), true, `${label}: clean paused session reopens in place`);
      // The page hears of it, so that another refusal is news to it. A second call opens no other socket.
      assert.equal(statuses.at(-1), 'connecting');
      assert.equal(session.reopen(), true);
      await until(() => session.status === expected.status && server.sockets.length === 2, `${label}: reaches ${expected.status}`);
      assert.equal(session.readOnlyScope, expected.readOnlyScope, label);
      await delay(80);
      assert.equal(server.sockets.length, 2, `${label}: no loop after reopen`);
      if (label === 'editor') {
        type(session, ' Edited after reopen.');
        await until(() => server.text().includes('Edited after reopen.'), 'editor changes save after reopen');
      }
    } finally {
      session.release();
      api.clearTokens();
    }
  }
});

test('a paused document with unsaved pre-pause edits asks for a fresh session on reopen instead of replaying lost text', async () => {
  signIn('ana');
  const server = collabServer();
  const { session } = open(server);
  await until(() => session.status === 'live', 'it is live');
  pause(server);
  type(session, ' Lost edit.');
  await until(() => session.status === 'read_only', 'it is paused');
  server.state.down = null;
  assert.equal(session.reopen(), false, 'dirty session is replaced instead of reconnected');
  session.release();
});
