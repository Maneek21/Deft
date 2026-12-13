/** Who put each person's tag in a live document, tracked per transaction (169, collab/mention-credits.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { resolveMentionCredits, trackTransactionMentions, type TrackedMentionCredits } from '../src/collab/mention-credits.js';

/** A server document and one copy per person; each person's change reaches the server as one tracked update. */
function session(...people: string[]) {
  const server = new Y.Doc();
  const credits: TrackedMentionCredits = new Map();
  server.on('afterTransaction', (transaction: Y.Transaction) => {
    if (typeof transaction.origin === 'string') trackTransactionMentions(credits, transaction, transaction.origin);
  });
  const line = new Y.XmlElement('paragraph');
  line.insert(0, [new Y.XmlText('Start ')]);
  server.getXmlFragment('default').push([line]);
  const copies = new Map(people.map((person) => [person, new Y.Doc()]));
  const sync = () => { for (const copy of copies.values()) Y.applyUpdate(copy, Y.encodeStateAsUpdate(server)); };
  sync();
  return {
    by(person: string, change: (fragment: Y.XmlFragment) => void) {
      const copy = copies.get(person)!;
      const before = Y.encodeStateVector(copy);
      copy.transact(() => change(copy.getXmlFragment('default')));
      Y.applyUpdate(server, Y.encodeStateAsUpdate(copy, before), person);
      sync();
    },
    credits: () => resolveMentionCredits(credits),
  };
}
function tag(id: string, kind = 'person') {
  const element = new Y.XmlElement('nativeMention');
  element.setAttribute('kind', kind);
  element.setAttribute('id', id);
  return element;
}
const line = (fragment: Y.XmlFragment, at = 0) => fragment.get(at) as Y.XmlElement;
const add = (id: string) => (fragment: Y.XmlFragment) => line(fragment).insert(line(fragment).length, [tag(id)]);

test('each tag is its inserter\'s, and typing beside it changes nothing', () => {
  const s = session('alice', 'bob');
  s.by('alice', add('cara'));
  s.by('bob', (fragment) => (line(fragment).get(0) as Y.XmlText).insert(0, 'More '));
  s.by('bob', add('dan'));
  s.by('bob', (fragment) => line(fragment).insert(line(fragment).length, [tag('task-1', 'task')]));
  assert.deepEqual(s.credits(), { cara: 'alice', dan: 'bob' });
});

test('a tag moved in one change, and a second tag of the same person, stay the first author\'s', () => {
  const s = session('alice', 'bob');
  s.by('alice', add('cara'));
  s.by('bob', (fragment) => {
    line(fragment).delete(1, 1);
    const moved = new Y.XmlElement('paragraph');
    moved.insert(0, [tag('cara')]);
    fragment.push([moved]);
  });
  assert.deepEqual(s.credits(), { cara: 'alice' });
  s.by('bob', add('cara'));
  s.by('alice', (fragment) => line(fragment, 1).delete(0, 1));
  assert.deepEqual(s.credits(), { cara: 'alice' });
});

test('a tag taken out and put back later is the second person\'s; one gone is nobody\'s', () => {
  const s = session('alice', 'bob');
  s.by('alice', add('cara'));
  s.by('alice', (fragment) => line(fragment).delete(1, 1));
  s.by('bob', add('cara'));
  assert.deepEqual(s.credits(), { cara: 'bob' });
  s.by('bob', (fragment) => line(fragment).delete(1, 1));
  assert.deepEqual(s.credits(), {});
  s.by('alice', add('cara'));
  assert.deepEqual(s.credits(), { cara: 'alice' });
});

test('a tag changed in place to name someone else is the changer\'s', () => {
  const s = session('alice', 'bob');
  s.by('alice', add('cara'));
  s.by('bob', (fragment) => (line(fragment).get(1) as Y.XmlElement).setAttribute('id', 'dan'));
  assert.deepEqual(s.credits(), { dan: 'bob' });
});

test('a tag put in and taken out in one change is nobody\'s, and a whole deleted line takes its tags with it', () => {
  const s = session('alice', 'bob');
  s.by('alice', (fragment) => { add('cara')(fragment); line(fragment).delete(1, 1); });
  assert.deepEqual(s.credits(), {});
  s.by('alice', add('cara'));
  s.by('bob', (fragment) => fragment.delete(0, 1));
  assert.deepEqual(s.credits(), {});
});
