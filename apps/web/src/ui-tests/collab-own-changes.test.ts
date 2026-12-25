// The page's own changes that are kept for a server that lost them (lib/collab-own-changes.ts), on plain Yjs documents. Through the real server: apps/api/test/collab-replaced-blocks-db.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { followOwnChanges, keepOwnChanges, KEPT_BYTES } from '../lib/collab-own-changes';
import { createDocumentProvider } from '../lib/collab-provider';

const SERVER = {};

function open() {
  const page = new Y.Doc();
  const other = new Y.Doc();
  const block = new Y.XmlElement('paragraph');
  block.setAttribute('id', 'a');
  block.insert(0, [new Y.XmlText('text')]);
  other.getXmlFragment('default').insert(0, [block]);
  const own = followOwnChanges(page, (origin) => origin === SERVER);
  Y.applyUpdate(page, Y.encodeStateAsUpdate(other), SERVER);
  const type = (doc: Y.Doc, text: string) => ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, text);
  return { page, other, own, type };
}

test('the changes a server lacks are sent again as they were made, and nothing else', () => {
  const { page, other, own, type } = open();
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(page));
  assert.deepEqual(own.missing(Y.encodeStateVector(server)), []);
  type(page, 'a');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(page));
  type(page, 'b');
  assert.deepEqual(own.missing(Y.encodeStateVector(server)), [], 'a letter alone is in the answer to the server');
  // Somebody else's change isn't the page's.
  type(other, 'c');
  Y.applyUpdate(page, Y.encodeStateAsUpdate(other), SERVER);
  page.getXmlFragment('default').delete(0, 1);
  page.transact(() => {
    const block = new Y.XmlElement('heading');
    page.getXmlFragment('default').insert(0, [block]);
    block.insert(0, [new Y.XmlText()]);
  });
  type(page, 'd');
  const missing = own.missing(Y.encodeStateVector(server));
  assert.equal(missing.length, 3, 'a letter, a deletion, and a block and a letter together');
  assert.equal(Y.decodeUpdate(missing[1]!).structs.length, 0, 'also a change that only deletes');
  for (const update of missing) Y.applyUpdate(server, update);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(other));
  assert.equal(server.getXmlFragment('default').toString(), page.getXmlFragment('default').toString());
  own.destroy();
});

test('when the page no longer has all of them, none is sent', () => {
  const { page, own, type } = open();
  const server = Y.encodeStateVector(page);
  for (let i = 0; i < 5; i += 1) type(page, 'x'.repeat(KEPT_BYTES / 4));
  page.getXmlFragment('default').delete(0, 1);
  assert.deepEqual(own.missing(server), []);
  own.destroy();
});

test('large changes after many small ones stay within the limit too', () => {
  const { page, own, type } = open();
  for (let i = 0; i < 100; i += 1) type(page, 'x');
  const states: Uint8Array[] = [];
  for (let i = 0; i < 4; i += 1) {
    page.transact(() => { type(page, 'x'.repeat(KEPT_BYTES * 0.35)); page.getXmlFragment('default').insert(1, [new Y.XmlElement('paragraph')]); page.getXmlFragment('default').delete(1, 1); });
    states.push(Y.encodeStateVector(page));
  }
  page.getXmlFragment('default').delete(0, 1);
  // Two of the four fit.
  assert.equal(own.missing(states[0]!).length, 0);
  assert.ok(own.missing(states[1]!).reduce((sum, update) => sum + update.byteLength, 0) > KEPT_BYTES * 0.7);
  own.destroy();
});

/** What keepOwnChanges uses of a provider. */
function fakeProvider() {
  const document = new Y.Doc();
  const listeners = new Map<string, Set<(event: any) => void>>();
  const sent: Uint8Array[] = [];
  const provider = {
    document, authorizedScope: undefined as string | undefined,
    on(name: string, listener: (event: any) => void) { listeners.set(name, (listeners.get(name) ?? new Set()).add(listener)); },
    off(name: string, listener: (event: any) => void) { listeners.get(name)?.delete(listener); },
    documentUpdateHandler(update: Uint8Array) { sent.push(update); },
  };
  const emit = (name: string, event: unknown) => { for (const listener of listeners.get(name) ?? []) listener(event); };
  return {
    provider: provider as never, document, sent,
    count: () => [...listeners.values()].reduce((sum, one) => sum + one.size, 0),
    followed: () => (document as unknown as { _observers: Map<string, Set<unknown>> })._observers.get('update')?.size ?? 0,
    connect(scope: string) { provider.authorizedScope = scope; emit('authenticated', { scope }); },
    /** The server asks for what it doesn't have; it has nothing. */
    ask() {
      const numbers = [0, 0];
      emit('message', { message: { readVarString: () => 'doc:1', readVarUint: () => numbers.shift(), readVarUint8Array: () => Y.encodeStateVector(new Y.Doc()) } });
    },
    replace() { document.transact(() => {
      const fragment = document.getXmlFragment('default');
      if (fragment.length > 0) fragment.delete(0, 1);
      fragment.insert(0, [new Y.XmlElement('paragraph')]);
    }); },
  };
}

test('only a page that may write keeps its changes, and ending it leaves no listener', () => {
  const page = fakeProvider();
  const end = keepOwnChanges(page.provider);
  page.connect('read-write');
  page.replace();
  page.replace();
  page.ask();
  assert.equal(page.sent.length, 2);
  // The role changed.
  page.connect('readonly');
  assert.equal(page.followed(), 0);
  page.ask();
  assert.equal(page.sent.length, 2);
  page.connect('read-write');
  assert.equal(page.followed(), 1);
  end();
  assert.deepEqual([page.followed(), page.count()], [0, 0]);
  page.connect('read-write');
  page.replace();
  page.ask();
  assert.deepEqual([page.followed(), page.sent.length], [0, 2]);
});

test('the page of a spreadsheet keeps none', () => {
  class Socket { readyState = 0; addEventListener() {} removeEventListener() {} send() {} close() {} }
  const listeners = (['document', 'spreadsheet'] as const).map((kind) => {
    const { provider, destroy } = createDocumentProvider({
      documentId: 'd', kind, onStatus() {}, seams: { url: 'ws://collab.test/collab', WebSocketPolyfill: Socket, getAccessToken: () => 'token', refreshAccessToken: async () => 'token' },
    });
    const count = (provider as unknown as { callbacks: Record<string, unknown[]> }).callbacks.message?.length ?? 0;
    destroy();
    return count;
  });
  assert.equal(listeners[0], listeners[1]! + 1);
});
