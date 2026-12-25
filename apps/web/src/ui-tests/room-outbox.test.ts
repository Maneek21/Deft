import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { savedForSends } from '../lib/pending-sends';
import { api } from '../lib/api';
import { filesBack, postMessage, roomOutbox } from '../lib/room-outbox';
import { clearSessionLocalData } from '../lib/session-local-data';

type Message = { id: string; user_id: string; created_at: string; content: string };
const message = (id: string, content = 'Hello'): Message => ({ id, user_id: 'me', created_at: '2026-10-22T11:00:00.000Z', content });
const room = (id: string, scope = 'mine') => roomOutbox<Message>(scope, id);
const file = (id: string) => ({ id, url: `/${id}`, name: id, type: 'text/plain', size: 1 });
const quote = (content: string) => ({ userName: 'Mia', content });
const box = (id: string, scope?: string) => { const { quotes, files, documents } = room(id, scope).read(); return { quotes: quotes.map((one) => one.content), files: files.map((one) => one.id), documents: documents.map((one) => one.id) }; };
const NOTHING = { quotes: [], files: [], documents: [] };

beforeEach(() => clearSessionLocalData());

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

test('two that failed: the first sent again leaves the key of the second, and only a new message clears them', async () => {
  const a = room('a');
  a.begin(message('p1'), 'one', nothing, [], 1);
  a.begin(message('p2'), 'two', nothing, [], 2);
  a.fail('p1', 'key-1');
  a.fail('p2', 'key-2');
  assert.equal(a.begin(message('p3'), 'one', nothing, [], 3), 'key-1');
  assert.equal(await a.leave('p3', [], 'key-1', async () => 'stored'), 'key-1');
  a.fail('p3', 'key-1');
  assert.equal(a.begin(message('p4'), 'one', nothing, [], 4), 'key-1');
  a.accept('p4', message('saved'));
  assert.equal(a.begin(message('p5'), 'two', nothing, [], 5), 'key-2');
  a.fail('p5', 'key-2');
  a.begin(message('p6'), 'new', nothing, [], 6);
  assert.equal(a.begin(message('p7'), 'two', nothing, [], 7), undefined);
});

test('the stored key is not used while the message it belongs to may be sent again, nor by a second message', async () => {
  const a = room('a');
  const stored = async () => 'stored';
  for (const at of [1, 2, 3]) a.begin(message(`p${at}`), 'Ok', nothing, [], at);
  assert.equal(await a.leave('p1', [], undefined, stored), 'stored');
  a.fail('p1', 'stored');
  assert.notEqual(await a.leave('p2', [], undefined, stored), 'stored');
  a.begin(message('p4'), 'new', nothing, [], 4);
  assert.notEqual(await a.leave('p3', [], undefined, stored), 'stored', 'also after a new message');
});

test('what comes back stands in the order it was sent, before what is newer, whichever comes first', () => {
  const a = room('a');
  for (const at of [1, 2]) {
    a.change(() => ({ quotes: [quote(`${at}`)], files: [file(`f${at}`)], documents: [{ id: `d${at}`, title: '' }] }));
    const { quotes, files, documents } = a.read();
    a.begin(message(`p${at}`), `${at}`, { quote: quotes[0]!, files, documents }, [], at);
  }
  a.change(() => ({ quotes: [quote('new')], files: [file('new')], documents: [{ id: 'new', title: '' }] }));
  a.fail('p2');
  a.fail('p1');
  assert.deepEqual(box('a'), { quotes: ['1', '2', 'new'], files: ['f1', 'f2', 'new'], documents: ['d1', 'd2', 'new'] });
});

test('no saved message is taken for one whose turn has not come', async () => {
  const a = room('a');
  for (const at of [1, 2, 3]) a.begin(message(`p${at}`, at === 1 ? 'Hello' : 'Same'), `${at}`, nothing, [], at);
  const saved = (id: string, second: number) => ({ ...message(id, 'Same'), created_at: `2026-10-22T11:00:0${second}.000Z` });
  const taken = (...rows: Message[]) => [...savedForSends(rows, a.read().sends)].map(([id, send]) => [id, send.message.id]);
  assert.deepEqual(taken(saved('tab', 1)), []);
  await a.leave('p2', [saved('tab', 1)], undefined, async () => 'key');
  assert.deepEqual(taken(saved('tab', 1), saved('mine', 2), saved('later', 3)), [['mine', 'p2']]);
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

test('the files of a message that was not scheduled stand in the order of sending, whichever comes back first', () => {
  for (const first of ['scheduled', 'sent']) {
    const a = room(first);
    a.begin(message('p'), 'body', { quote: null, files: [file('f2')], documents: [] }, [], 2);
    a.change(() => ({ files: [file('new')] }));
    const back = [() => a.change(filesBack([file('f1')], 1)), () => a.fail('p')];
    for (const one of first === 'scheduled' ? back : back.reverse()) one();
    assert.deepEqual(box(first).files, ['f1', 'f2', 'new'], first);
  }
});

test('a reload does not cut a sent message off, nor does its text come back; before a reload, and for a very long one, a failure is told', async (t) => {
  const page = new EventTarget();
  Object.assign(globalThis, { window: page });
  t.after(() => { delete (globalThis as { window?: unknown }).window; });
  const asked: Array<boolean | undefined> = [];
  let cut = () => {};
  t.mock.method(api, 'post', (_path: string, _body: unknown, options: { keepalive?: boolean }) => {
    asked.push(options.keepalive);
    return new Promise((_, reject) => { cut = () => reject(new TypeError('Failed to fetch')); });
  });
  const outcome = async (content: string, leaving: boolean) => {
    let told = '';
    postMessage('/api/messages/a', { content }, 'key').catch((error) => { told = error.message; });
    // The browser cuts the request off first, and tells the page that it goes a moment later.
    cut();
    await null;
    if (leaving) page.dispatchEvent(new Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    return () => told;
  };
  assert.equal((await outcome('Hello', false))(), 'Failed to fetch');
  assert.equal((await outcome('a'.repeat(20_000), true))(), 'Failed to fetch');
  const told = await outcome('Hello', true);
  assert.equal(told(), '');
  assert.deepEqual(asked, [true, false, true]);
  // Brought back by the browser as it was: the text returns to the box.
  page.dispatchEvent(new Event('pageshow'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(told(), 'Failed to fetch');
});
