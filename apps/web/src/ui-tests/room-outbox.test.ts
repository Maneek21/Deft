import assert from 'node:assert/strict';
import test, { beforeEach, type TestContext } from 'node:test';
import { savedForSends } from '../lib/pending-sends';
import { api } from '../lib/api';
import { chatDraftKey, keepOnlyChatDraftsFor } from '../lib/chat-drafts';
import { postMessage, roomOutbox, SavedThenDeletedError, watchPage } from '../lib/room-outbox';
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
  assert.equal(a.leave('p3', []).key, 'key-1');
  a.fail('p3', 'key-1');
  assert.equal(a.begin(message('p4'), 'one', nothing, [], 4), 'key-1');
  a.accept('p4', message('saved'));
  assert.equal(a.begin(message('p5'), 'two', nothing, [], 5), 'key-2');
  a.fail('p5', 'key-2');
  a.begin(message('p6'), 'new', nothing, [], 6);
  assert.equal(a.begin(message('p7'), 'two', nothing, [], 7), undefined);
});

test('every message has a key of its own, also with the same words, while one before it may be sent again', () => {
  const a = room('a');
  for (const at of [1, 2, 3]) a.begin(message(`p${at}`), 'Ok', nothing, [], at);
  const first = a.leave('p1', []).key;
  a.fail('p1', first);
  const second = a.leave('p2', []).key;
  assert.notEqual(second, first);
  a.accept('p2', message('saved'));
  assert.equal(a.begin(message('p4'), 'Ok', nothing, [], 4), first, 'the one that failed is in the box');
  assert.equal(a.leave('p4', []).key, first);
  a.accept('p4', message('saved4'));
  assert.equal(a.begin(message('p5'), 'Ok', nothing, [], 5), undefined);
  assert.equal(new Set([first, second, a.leave('p3', []).key, a.leave('p5', []).key]).size, 4);
});

test('a text taken out by hand gives the key up, and so does a message that was deleted', () => {
  const a = room('a');
  a.begin(message('p1'), 'Ok', nothing, [], 1);
  a.fail('p1', 'key-1');
  a.emptied();
  assert.equal(a.begin(message('p2'), 'Ok', nothing, [], 2), undefined);
  a.fail('p2', null);
  assert.equal(a.begin(message('p3'), 'Ok', nothing, [], 3), undefined);
});

test('a message to be sent later keeps its key for the same words, and is not shown', () => {
  const a = room('a');
  assert.equal(a.schedule('s1', 'later', { ...nothing, files: [file('plan')] }, 1), undefined);
  assert.deepEqual(a.read().sends, []);
  const { key } = a.leave('s1', []);
  a.fail('s1', key);
  assert.deepEqual(box('a').files, ['plan']);
  assert.equal(a.schedule('s2', 'later', nothing, 2), key);
  a.accept('s2', null);
  assert.equal(a.schedule('s3', 'later', nothing, 3), undefined);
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
  a.leave('p2', [saved('tab', 1)]);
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
    a.schedule('s', 'later', { quote: null, files: [file('f1')], documents: [] }, 1);
    a.begin(message('p'), 'body', { quote: null, files: [file('f2')], documents: [] }, [], 2);
    a.change(() => ({ files: [file('new')] }));
    const back = [() => a.fail('s'), () => a.fail('p')];
    for (const one of first === 'scheduled' ? back : back.reverse()) one();
    assert.deepEqual(box(first).files, ['f1', 'f2', 'new'], first);
  }
});

test('a kept message never fails because the page goes; a failure before that, and one of a message that is not kept, is told', async (t) => {
  const page = Object.assign(new EventTarget(), { location: { reload: () => { reloads += 1; } } });
  let reloads = 0;
  watchPage(page as unknown as Window);
  const asked: Array<boolean | undefined> = [];
  let cut = () => {};
  t.mock.method(api, 'post', (_path: string, _body: unknown, options: { keepalive?: boolean }) => {
    asked.push(options.keepalive);
    return new Promise((_, reject) => { cut = () => reject(new TypeError('Failed to fetch')); });
  });
  const outcome = async (content: string, leaving: '' | 'told' | 'goes', kept = true) => {
    let told = '';
    postMessage('/api/messages/a', { content }, 'key', kept).catch((error) => { told = error.message; });
    if (leaving) page.dispatchEvent(new Event('beforeunload'));
    // The browser cuts the request off first, and tells the page that it goes a moment later.
    cut();
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (leaving === 'goes') page.dispatchEvent(new Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, leaving === 'told' ? 1050 : 5));
    if (leaving === 'goes') page.dispatchEvent(new Event('pageshow'));
    return told;
  };
  assert.equal(await outcome('Hello', ''), 'Failed to fetch');
  assert.equal(await outcome('Hello', 'goes', false), 'Failed to fetch');
  assert.equal(await outcome('Hello', 'goes'), '');
  assert.equal(await outcome('\u4f60'.repeat(6_000), 'goes'), '');
  assert.equal(await outcome('Hello', 'told'), 'Failed to fetch', 'the page stayed after all');
  assert.deepEqual(asked, [true, false, true, false, true], 'only for a kept one, and measured in bytes');
  assert.equal(reloads, 0);
});

test('closing the tab asks first once a message failed or has waited long for its answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-22T11:00:00.000Z') });
  const me = storeFor(t);
  const page = new EventTarget();
  watchPage(page as unknown as Window);
  const asks = () => !page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const a = room('a');
  const keep = (content: string) => ({ draftKey: chatDraftKey(me, 'a'), path: '/api/messages/a', post: { content }, doc: { type: 'doc' }, kept: () => {} });
  const attached = { quote: null, files: [file('plan')], documents: [] };
  a.change(() => ({ files: attached.files }));
  assert.equal(asks(), false, 'nothing was sent');
  a.begin(message('p'), 'body', attached, [], 1, keep('Hello'));
  assert.equal(asks(), true, 'it waits for its turn');
  a.leave('p', []);
  t.mock.timers.tick(1_000);
  assert.equal(asks(), false, 'the browser goes on with it');
  t.mock.timers.tick(3_000);
  assert.equal(asks(), true, 'the server does not answer');
  a.fail('p', 'key-p');
  assert.equal(asks(), true, 'it is in the box');
  a.change(() => ({ files: [] }));
  assert.equal(asks(), false, 'the person took it out');

  a.schedule('s', 'later', nothing, 2, keep('Later'));
  a.leave('s', []);
  assert.equal(asks(), false);
  t.mock.timers.tick(4_000);
  assert.equal(asks(), true);
  a.accept('s', null);
  assert.equal(asks(), false);
  a.begin(message('long'), 'long', nothing, [], 3, keep('\u4f60'.repeat(6_000)));
  a.leave('long', []);
  assert.equal(asks(), true, 'too long for the browser to go on with');
  a.accept('long', message('saved'));
  a.begin(message('q'), 'other', nothing, [], 3);
  t.mock.timers.tick(4_000);
  clearSessionLocalData();
  assert.equal(asks(), false, 'the person logged out');
});

test('a kept message does not fail while the person thinks about the question', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-22T11:00:00.000Z') });
  const page = Object.assign(new EventTarget(), { location: { reload: () => {} } });
  watchPage(page as unknown as Window);
  let cut = () => {};
  t.mock.method(api, 'post', () => new Promise((_, reject) => { cut = () => reject(new TypeError('Failed to fetch')); }));
  room('a').begin(message('p'), 'body', nothing, [], 1);
  t.mock.timers.tick(4_000);
  const leave = async (goes: boolean) => {
    let told = '';
    postMessage('/api/messages/a', { content: 'Hello' }, 'key', true).catch((error) => { told = error.message; });
    assert.equal(page.dispatchEvent(new Event('beforeunload', { cancelable: true })), false);
    // The page stands still until the answer.
    t.mock.timers.tick(60_000);
    cut();
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (goes) page.dispatchEvent(new Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, goes ? 5 : 1_050));
    if (goes) page.dispatchEvent(new Event('pageshow'));
    return told;
  };
  assert.equal(await leave(true), '');
  assert.equal(await leave(false), 'Failed to fetch', 'the page stayed after all');
});

/** The tab's storage, for somebody signed in. */
function storeFor(t: TestContext) {
  const stored = new Map<string, string>();
  const storage = {
    get length() { return stored.size; }, key: (at: number) => [...stored.keys()][at] ?? null, getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); },
  };
  Object.assign(globalThis, { window: { sessionStorage: storage, localStorage: storage } });
  t.after(() => { delete (globalThis as { window?: unknown }).window; });
  const me = { orgId: 'o1', userId: 'me' };
  keepOnlyChatDraftsFor(me);
  return me;
}

test('a page the browser kept is loaded anew only while a kept message is on its way', (t) => {
  const me = storeFor(t);
  let reloads = 0;
  const page = Object.assign(new EventTarget(), { location: { reload: () => { reloads += 1; } } });
  watchPage(page as unknown as Window);
  const back = (persisted: boolean) => {
    page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    return reloads;
  };
  const a = room('a');
  const keep = { draftKey: chatDraftKey(me, 'a'), path: '/api/messages/a', post: {}, doc: { type: 'doc' }, kept: () => {} };
  a.begin(message('p1'), 'not kept', nothing, [], 1);
  assert.equal(back(true), 0);
  a.begin(message('p2'), 'saved', nothing, [], 2, keep);
  assert.equal(back(false), 0);
  assert.equal(back(true), 1);
  a.accept('p2', message('saved'));
  assert.equal(back(true), 1);
  a.begin(message('p3'), 'refused', nothing, [], 3, keep);
  assert.equal(back(true), 2);
  a.fail('p3', 'key-3');
  assert.equal(back(true), 2, 'it is in the box');
});

test('a message that was saved and then deleted is told apart from any other refusal', async (t) => {
  let answer = {};
  t.mock.method(api, 'post', async () => new Response(JSON.stringify(answer), { status: 404 }));
  answer = { error: 'The previously created resource is no longer available', code: 'NOT_FOUND' };
  await assert.rejects(postMessage('/a', {}, 'key'), SavedThenDeletedError);
  answer = { error: 'Parent message not found', code: 'NOT_FOUND' };
  assert.equal((await postMessage('/a', {}, 'key')).status, 404);
});
