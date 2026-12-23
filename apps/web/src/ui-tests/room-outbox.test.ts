import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { savedForSends } from '../lib/pending-sends';
import { roomOutbox } from '../lib/room-outbox';
import { clearSessionLocalData } from '../lib/session-local-data';

type Message = { id: string; user_id: string; created_at: string; content: string };
const message = (id: string, content = 'Hello'): Message => ({ id, user_id: 'me', created_at: '2026-10-22T11:00:00.000Z', content });
const room = (id: string, scope = 'mine') => roomOutbox<Message>(scope, id);
const file = (id: string) => ({ id, url: `/${id}`, name: id, type: 'text/plain', size: 1 });
const quote = (content: string) => ({ userName: 'Mia', content });
const box = (id: string, scope?: string) => { const { quotes, files, documents } = room(id, scope).read(); return { quotes: quotes.map((one) => one.content), files: files.map((one) => one.id), documents: documents.map((one) => one.id) }; };
const NOTHING = { quotes: [], files: [], documents: [] };

beforeEach(clearSessionLocalData);

test('what goes with a message leaves its own room\'s box, and comes back before what was added since', () => {
  const [first, plan, spec] = [quote('First'), file('plan'), { id: 'spec', title: 'Spec' }];
  room('b').change(() => ({ files: [file('other')] }));
  const a = room('a');
  a.change(() => ({ quotes: [first], files: [plan], documents: [spec] }));
  a.begin(message('p'), 'body', { quote: first, files: [plan], documents: [spec] }, [], 1);
  assert.deepEqual(box('a'), NOTHING);
  a.change((state) => ({ quotes: [quote('Second')], files: [...state.files, file('late')], documents: [{ id: 'more', title: '' }] }));
  room('a').fail('p');
  assert.deepEqual(box('a'), { quotes: ['First', 'Second'], files: ['plan', 'late'], documents: ['spec', 'more'] });
  assert.deepEqual(box('b'), { ...NOTHING, files: ['other'] });
});

test('accepted: told once with its documents to the room that shows it, and nothing comes back', () => {
  const heard: unknown[] = [];
  const stop = [room('a'), room('b')].map((one, i) => one.listen(() => {}, (saved, documents) => heard.push([i, saved.id, documents])));
  room('a').begin(message('p'), 'body', { quote: null, files: [], documents: [{ id: 'spec', title: '' }] }, [], 1);
  room('a').accept('p', message('saved'));
  room('a').accept('p', message('saved'));
  room('a').fail('p');
  stop.forEach((end) => end());
  assert.deepEqual(heard, [[0, 'saved', ['spec']]]);
  assert.deepEqual(box('a'), NOTHING);
  assert.deepEqual(room('a').read().sends, []);
});

const nothing = { quote: null, files: [], documents: [] };

test('only the same message sent again remembers the first try, and the key it was sent under', () => {
  const a = room('a');
  assert.equal(a.begin(message('p1'), 'same', nothing, [], 1), undefined);
  a.fail('p1', 'key-1');
  assert.equal(a.begin(message('p2'), 'same', nothing, [message('saved')], 2), 'key-1');
  assert.equal(a.read().sends[0]!.known.has('saved'), false);
  a.fail('p2', 'key-1');
  assert.equal(a.begin(message('p3'), 'changed', nothing, [message('saved')], 3), undefined);
  assert.equal(a.read().sends[0]!.known.has('saved'), true);
  a.fail('p3', 'key-3');
  assert.equal(a.begin(message('p4'), 'same', nothing, [], 4), undefined, 'what was changed since is another message');
});

test('two on their way: the one that failed is still known after the other was saved, whose message is not taken for it', () => {
  const a = room('a');
  a.begin(message('p1'), 'same', nothing, [], 1);
  a.begin(message('p2'), 'other', nothing, [], 2);
  a.fail('p1', 'key-1', 'stood');
  assert.equal(a.read().sends[0]!.known.has('stood'), true);
  a.accept('p2', message('saved'));
  assert.equal(a.begin(message('p3'), 'same', nothing, [], 3), 'key-1');
  assert.deepEqual([...a.read().sends[0]!.known], ['saved']);
});

test('a message sent earlier that begins later stands above', () => {
  const a = room('a');
  for (const at of [1, 3, 2]) a.begin(message(`p${at}`), `${at}`, nothing, [], at);
  assert.deepEqual(a.read().sends.map((send) => send.message.id), ['p1', 'p2', 'p3']);
});

test('waiting messages stand among those on their way until they leave, and no saved message is taken for one', () => {
  const a = room('a');
  const [box1, box2] = [{}, {}];
  const drawn = () => a.read().sends.map((send) => `${send.message.id}${send.waits ? ' waits' : ''}`);
  a.begin(message('p1'), '1', nothing, [], 1);
  a.wait(box1, [{ at: 2, message: message('p2', 'Same') }, { at: 3, message: message('p3', 'Same') }]);
  a.begin(message('p5'), '5', nothing, [], 5);
  a.wait(box2, [{ at: 6, message: message('p6') }]);
  assert.deepEqual(drawn(), ['p1', 'p2 waits', 'p3 waits', 'p5', 'p6 waits']);
  a.begin(message('p2', 'Same'), '2', nothing, [], 2);
  const saved = { ...message('saved', 'Same'), created_at: '2026-10-22T11:00:01.000Z' };
  const later = { ...message('later', 'Same'), created_at: '2026-10-22T11:00:02.000Z' };
  assert.deepEqual([...savedForSends([saved, later], a.read().sends)].map(([id, send]) => [id, send.message.id]), [['saved', 'p2']]);
  a.wait(box1, []);
  assert.deepEqual(drawn(), ['p1', 'p2', 'p5', 'p6 waits']);
});

test('another session finds nothing, and what the last one left running puts nothing back', () => {
  const a = room('a');
  a.change(() => ({ files: [file('plan')] }));
  assert.deepEqual(box('a', 'theirs'), NOTHING);
  a.begin(message('p'), 'body', { quote: quote('First'), files: [file('plan')], documents: [] }, [], 1);
  clearSessionLocalData();
  a.fail('p');
  a.change(() => ({ files: [file('plan')] }));
  assert.deepEqual(box('a'), NOTHING);
});
