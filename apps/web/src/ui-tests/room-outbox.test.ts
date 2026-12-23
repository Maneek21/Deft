import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { roomOutbox } from '../lib/room-outbox';
import { clearSessionLocalData } from '../lib/session-local-data';

type Message = { id: string; user_id: string; created_at: string; content: string };
const message = (id: string, content = 'Hello'): Message => ({ id, user_id: 'me', created_at: '2026-10-22T11:00:00.000Z', content });
const room = (id: string, scope = 'mine') => roomOutbox<Message>(scope, id);
const file = (id: string) => ({ id, url: `/${id}`, name: id, type: 'text/plain', size: 1 });
const quote = (content: string) => ({ userName: 'Mia', content });
const box = (id: string, scope?: string) => { const { quotes, files, documents, returned } = room(id, scope).read(); return { quotes: quotes.map((one) => one.content), files: files.map((one) => one.id), documents: documents.map((one) => one.id), returned }; };
const NOTHING = { quotes: [], files: [], documents: [], returned: null };

beforeEach(clearSessionLocalData);

test('what goes with a message leaves its own room\'s box, and comes back before what was added since', () => {
  const [first, plan, spec] = [quote('First'), file('plan'), { id: 'spec', title: 'Spec' }];
  room('b').change(() => ({ files: [file('other')] }));
  const a = room('a');
  a.change(() => ({ quotes: [first], files: [plan], documents: [spec] }));
  a.begin(message('p'), 'body', { quote: first, files: [plan], documents: [spec] }, []);
  assert.deepEqual(box('a'), NOTHING);
  a.change((state) => ({ quotes: [quote('Second')], files: [...state.files, file('late')], documents: [{ id: 'more', title: '' }] }));
  room('a').fail('p');
  assert.deepEqual(box('a'), { quotes: ['First', 'Second'], files: ['plan', 'late'], documents: ['spec', 'more'], returned: null });
  assert.deepEqual(box('b'), { ...NOTHING, files: ['other'] });
});

test('accepted: told once with its documents to the room that shows it, and nothing comes back', () => {
  const heard: unknown[] = [];
  const stop = [room('a'), room('b')].map((one, i) => one.listen(() => {}, (saved, documents) => heard.push([i, saved.id, documents])));
  room('a').begin(message('p'), 'body', { quote: null, files: [], documents: [{ id: 'spec', title: '' }] }, []);
  room('a').accept('p', message('saved'));
  room('a').accept('p', message('saved'));
  room('a').fail('p');
  stop.forEach((end) => end());
  assert.deepEqual(heard, [[0, 'saved', ['spec']]]);
  assert.deepEqual(box('a'), NOTHING);
  assert.deepEqual(room('a').read().sends, []);
});

test('only the same message sent again remembers the first try', () => {
  const a = room('a');
  const nothing = { quote: null, files: [], documents: [] };
  a.begin(message('p1'), 'same', nothing, []);
  a.fail('p1');
  a.begin(message('p2'), 'same', nothing, [message('saved')]);
  assert.equal(a.read().sends[0]!.known.has('saved'), false);
  a.fail('p2');
  a.begin(message('p3'), 'changed', nothing, [message('saved')]);
  assert.equal(a.read().sends[0]!.known.has('saved'), true);
});

test('another session finds nothing, and what the last one left running puts nothing back', () => {
  const a = room('a');
  a.change(() => ({ files: [file('plan')] }));
  assert.deepEqual(box('a', 'theirs'), NOTHING);
  a.begin(message('p'), 'body', { quote: quote('First'), files: [file('plan')], documents: [] }, []);
  clearSessionLocalData();
  a.fail('p');
  a.change(() => ({ files: [file('plan')], returned: { doc: { type: 'doc' }, error: 'No' } }));
  assert.deepEqual(box('a'), NOTHING);
});
