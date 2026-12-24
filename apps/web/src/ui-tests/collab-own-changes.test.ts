// The page's own changes that are kept for a server that lost them, and when the page says what it had seen
// (lib/collab-own-changes.ts), on plain Yjs documents. Through the real server: apps/api/test/collab-replaced-blocks-db.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { followOwnChanges, KEPT_BYTES, seenMessage } from '../lib/collab-own-changes';

const SERVER = {};

function open() {
  const page = new Y.Doc();
  const other = new Y.Doc();
  const block = new Y.XmlElement('paragraph');
  block.setAttribute('id', 'a');
  block.insert(0, [new Y.XmlText('text')]);
  other.getXmlFragment('default').insert(0, [block]);
  let told = 0;
  const own = followOwnChanges(page, (origin) => origin === SERVER, () => { told += 1; });
  Y.applyUpdate(page, Y.encodeStateAsUpdate(other), SERVER);
  const type = (doc: Y.Doc, text: string) => ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, text);
  return { page, other, own, type, told: () => told };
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

test('it says what it had seen when an element gets another id, here or elsewhere, and keeps that while it is away', () => {
  const { page, other, own, type, told } = open();
  assert.equal(told(), 0);
  type(page, 'x');
  assert.equal(told(), 0, 'not when somebody types');
  const block = (doc: Y.Doc) => doc.getXmlFragment('default').get(0) as Y.XmlElement;
  block(page).setAttribute('id', 'b');
  assert.equal(told(), 1);
  block(other).setAttribute('id', 'c');
  Y.applyUpdate(page, Y.encodeStateAsUpdate(other), SERVER);
  assert.equal(told(), 2);
  const seen = own.seen();
  own.left();
  type(other, 'later');
  Y.applyUpdate(page, Y.encodeStateAsUpdate(other), SERVER);
  assert.deepEqual(own.seen(), seen);
  own.back();
  assert.notDeepEqual(own.seen(), seen);
  assert.match(seenMessage(seen), /^seen:[A-Za-z0-9+/=]+$/);
  own.destroy();
});
