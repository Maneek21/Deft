import assert from 'node:assert/strict';
import test, { beforeEach, type TestContext } from 'node:test';
import { api } from '../lib/api';
import { chatDraftKey, keepOnlyChatDraftsFor, writeChatDraft } from '../lib/chat-drafts';
import { keptDraft, takeCameBack } from '../lib/composer-text';
import { resumeKeptSends, SEND_AGAIN_MS } from '../lib/resume-sends';
import { messagesRead, postMessage, roomOutbox, type OutboxRow } from '../lib/room-outbox';
import { clearSessionLocalData } from '../lib/session-local-data';
import { unsavedNow } from '../lib/unsaved-changes';

// What this tab keeps of a message on its way, and what the page after it does with that.
class FakeStorage {
  map = new Map<string, string>();
  full = false;
  get length() { return this.map.size; }
  key(at: number) { return [...this.map.keys()][at] ?? null; }
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { if (this.full) throw new DOMException('full', 'QuotaExceededError'); this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}

const ME = { orgId: 'o1', userId: 'me' };
const SCOPE = 'scope';
let tab: FakeStorage;
beforeEach(() => {
  tab = new FakeStorage();
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { sessionStorage: tab, localStorage: new FakeStorage() }), localStorage: new FakeStorage() });
  clearSessionLocalData();
  keepOnlyChatDraftsFor(ME);
});

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const nothing = { quote: null, files: [], documents: [] };
const box = (room: string) => chatDraftKey(ME, room)!;
const outbox = (room: string) => roomOutbox<OutboxRow>(SCOPE, room);
const texts = (room: string) => (keptDraft(box(room))?.content ?? []).map((block) => block.content?.[0]?.text);
const keptCount = () => [...tab.map.keys()].filter((key) => key.startsWith('deft-chat-send:')).length;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });

let sent = 0;
/** Send is pressed, and the page goes before there is an answer. Answers the key it was posted under. */
function send(room: string, text: string, attached: Parameters<ReturnType<typeof outbox>['begin']>[2] = nothing) {
  const id = `p${++sent}`;
  let kept = false;
  outbox(room).begin({ id, user_id: 'me', created_at: '2026-10-22T11:00:00.000Z', content: text }, JSON.stringify({ content: text }), attached, [], sent,
    { draftKey: box(room), path: `/api/messages/${room}`, post: { content: text }, doc: doc(text), kept: () => { kept = true; } });
  return { id, kept, key: outbox(room).leave(id, []).key };
}
/** The next page of the same tab, signed in as `who`. */
async function nextPage(who = ME) {
  clearSessionLocalData({ keepDrafts: true });
  keepOnlyChatDraftsFor(who);
  resumeKeptSends(who, SCOPE, null);
  await settle();
}
type Posted = { path: string; text: string; key: string };
/** A server that saves one message per key. `refuse`: what it says instead, by text. */
function server(t: TestContext, refuse: Record<string, () => Response | Promise<Response>> = {}) {
  const posts: Posted[] = [];
  const saved = new Map<string, string>();
  t.mock.method(api, 'post', async (path: string, body: { content: string }, { headers }: { headers: Record<string, string> }) => {
    const key = headers['Idempotency-Key']!;
    posts.push({ path, text: body.content, key });
    if (refuse[body.content]) return refuse[body.content]!();
    saved.set(key, body.content);
    return Response.json({ id: `saved-${key}`, user_id: 'me', created_at: '2026-10-22T11:00:01.000Z', content: body.content }, { status: 201 });
  });
  return { posts, saved: () => [...saved.values()], refuse };
}

test('the next page posts what was on its way, in order and under its key, and a new message with the same words is a new one', async (t) => {
  const { posts, saved } = server(t);
  const [first, second, other] = [send('a', 'Ok'), send('a', 'Then'), send('b', 'Hi')];
  assert.deepEqual([first.kept, keptCount(), posts.length], [true, 3, 0]);
  await nextPage();
  assert.deepEqual(posts.filter(({ path }) => path.endsWith('/a')).map(({ text, key }) => [text, key]), [['Ok', first.key], ['Then', second.key]]);
  assert.deepEqual(posts.filter(({ path }) => path.endsWith('/b')).map(({ key }) => key), [other.key]);
  assert.equal(keptCount(), 0);
  assert.deepEqual(outbox('a').read().sends, []);
  const again = send('a', 'Ok');
  assert.notEqual(again.key, first.key);
  await postMessage('/api/messages/a', { content: 'Ok' }, again.key);
  assert.deepEqual(saved(), ['Ok', 'Hi', 'Then', 'Ok']);
  assert.deepEqual([texts('a'), texts('b')], [[], []]);
});

test('a copy of the tab posts under the same key, so there is one message', async (t) => {
  const { posts, saved } = server(t);
  send('a', 'Ok');
  const copy = new Map(tab.map);
  await nextPage();
  tab.map = copy;
  await nextPage();
  assert.equal(posts.length, 2);
  assert.deepEqual(saved(), ['Ok']);
  assert.equal(keptCount(), 0);
});

test('refused, it is in its box again with what went with it and why, and stays the same message until it is changed', async (t) => {
  const { posts, saved, refuse } = server(t, { Plan: () => Response.json({ error: 'Not a member of this space' }, { status: 403 }) });
  const attached = { quote: { userName: 'Mia', content: 'Which?' }, files: [{ id: 'f1', url: '/f1', name: 'f1', type: 'text/plain', size: 1 }], documents: [{ id: 'd1', title: 'Spec' }] };
  const { key } = send('a', 'Plan', attached);
  const after = send('a', 'And this');
  await nextPage();
  assert.deepEqual(posts.map(({ text }) => text), ['Plan'], 'what was written to follow it does not go alone');
  assert.deepEqual(texts('a'), ['Plan', 'And this']);
  assert.equal(takeCameBack(box('a'))?.message, 'Not a member of this space');
  for (let page = 0; page < 2; page += 1) {
    const { quotes, files, documents } = outbox('a').read();
    assert.deepEqual([quotes, files, documents], [[attached.quote], attached.files, attached.documents]);
    await nextPage();
  }
  assert.equal(posts.length, 1, 'not sent by itself');
  assert.deepEqual(texts('a'), ['Plan', 'And this']);

  delete refuse.Plan;
  const { quotes, files, documents } = outbox('a').read();
  assert.equal(send('a', 'Plan', { quote: quotes[0]!, files, documents }).key, key, 'sent again unchanged');
  outbox('a').emptied();
  assert.notEqual(send('a', 'And this').key, after.key, 'written anew');
  writeChatDraft(box('a'), null);
  await nextPage();
  assert.deepEqual(saved(), ['Plan', 'And this']);
});

/** Two messages failed and are in the box; one line is taken out, and the other is sent again. */
function sendOneOfTwo() {
  for (const { id, key } of [send('a', 'Plan'), send('a', 'And this')]) outbox('a').fail(id, key);
  writeChatDraft(box('a'), doc('Plan'));
  const again = send('a', 'Plan');
  writeChatDraft(box('a'), null);
  return again;
}

test('once the box is sent, a line taken out of it stays away after a reload', async (t) => {
  const { posts, saved } = server(t);
  const { key } = sendOneOfTwo();
  for (let page = 0; page < 3; page += 1) {
    await nextPage();
    assert.deepEqual([texts('a'), outbox('a').read().tried, keptCount()], [[], [], 0]);
  }
  assert.deepEqual([posts.map((one) => one.key), saved()], [[key], ['Plan']]);
});

test('two that failed, sent again one after the other in the same page, keep their keys', () => {
  const two = [send('a', 'Plan'), send('a', 'And this')];
  for (const { id, key } of two) outbox('a').fail(id, key);
  assert.deepEqual([send('a', 'Plan').key, send('a', 'And this').key], two.map(({ key }) => key));
  assert.equal(keptCount(), 2);
});

test('refused when it is sent again, only that message is in the box after a reload', async (t) => {
  const { posts } = server(t, { Plan: () => Response.json({ error: 'Internal server error' }, { status: 500 }) });
  const { key } = sendOneOfTwo();
  for (let page = 0; page < 3; page += 1) {
    await nextPage();
    assert.deepEqual([texts('a'), outbox('a').read().tried.map((one) => one.body), keptCount()], [['Plan'], [JSON.stringify({ content: 'Plan' })], 1]);
  }
  assert.deepEqual(posts.map((one) => one.key), [key]);
});

for (const from of ['its refusal', 'the rows of its room'] as const) test(`an answer whose message is deleted, as ${from} said, is not asked about, before and after a reload`, async (t) => {
  const gone = () => Response.json({ error: 'Parent message not found', code: 'NOT_FOUND' }, { status: 404 });
  const { posts } = server(t, { Yes: gone, No: () => Response.json({ error: 'Unavailable' }, { status: 503 }) });
  const answer = async (text: string, at: number) => {
    const post = { content: text, parent_id: 'm1' };
    const draftKey = chatDraftKey(ME, 'a', 'm1')!;
    const thread = outbox('thread:m1');
    thread.begin({ id: `r${at}`, user_id: 'me', created_at: '2026-10-22T11:00:00.000Z', content: text }, JSON.stringify(post), nothing, [], at,
      { draftKey, path: '/api/messages/a', post, doc: doc(text), kept: () => {} });
    const { key } = thread.leave(`r${at}`, []);
    assert.equal((await postMessage('/api/messages/a', post, key)).ok, false);
    thread.fail(`r${at}`, key);
    writeChatDraft(draftKey, doc(text));
  };
  await answer('No', ++sent);
  assert.deepEqual([unsavedNow(), keptCount()], [[{ kind: 'message' }], 1], 'it can be sent again');
  await nextPage();
  assert.deepEqual([unsavedNow(), keptCount()], [[{ kind: 'message' }], 1], 'also from the next page');
  if (from === 'its refusal') await answer('Yes', ++sent);
  else messagesRead([{ id: 'm0', is_deleted: false }, { id: 'm1', is_deleted: true }]);
  for (let page = 0; page < 2; page += 1) {
    assert.deepEqual([unsavedNow(), keptCount()], [[], 0]);
    await nextPage();
  }
  assert.equal(posts.length, from === 'its refusal' ? 2 : 1);
});

test('a scheduled message goes on after a reload under its key, and exists once', async (t) => {
  const { posts, saved } = server(t);
  const post = { content: 'Later', scheduled_for: '2026-10-23T09:00:00.000Z' };
  outbox('a').schedule('s1', JSON.stringify(post), nothing, ++sent, { draftKey: box('a'), path: '/api/scheduled-messages', post, doc: doc('Later'), kept: () => {} });
  const { key } = outbox('a').leave('s1', []);
  // The server has it already; its answer did not come.
  await postMessage('/api/scheduled-messages', post, key);
  await nextPage();
  assert.deepEqual(posts, Array(2).fill({ path: '/api/scheduled-messages', text: 'Later', key }));
  await nextPage();
  assert.deepEqual([posts.length, saved(), keptCount(), texts('a'), outbox('a').read().scheduling], [2, ['Later'], 0, [], []]);
});

test('without a line it is in the box, and a file taken away there does not come back', async (t) => {
  server(t, { Plan: () => { throw new TypeError('Failed to fetch'); } });
  send('a', 'Plan', { ...nothing, files: [{ id: 'f1', url: '/f1', name: 'f1', type: 'text/plain', size: 1 }] });
  await nextPage();
  assert.deepEqual([texts('a'), outbox('a').read().files.length], [['Plan'], 1]);
  outbox('a').change(() => ({ files: [] }));
  await nextPage();
  assert.deepEqual([texts('a'), outbox('a').read().files.length, keptCount()], [['Plan'], 0, 0]);
});

test('one older than five minutes, or from a time to come, is in the box and not sent', async (t) => {
  const { posts } = server(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { key } = send('a', 'Old');
  t.mock.timers.setTime(1_800_000_000_000 + SEND_AGAIN_MS + 1);
  send('b', 'New');
  await nextPage();
  assert.deepEqual(posts.map(({ text }) => text), ['New']);
  assert.deepEqual([texts('a'), texts('b')], [['Old'], []]);
  assert.equal(takeCameBack(box('a'))?.message, 'Failed to send message');
  assert.equal(send('a', 'Old').key, key);
  t.mock.timers.setTime(1_700_000_000_000);
  writeChatDraft(box('a'), null);
  await nextPage();
  assert.equal(posts.length, 1);
  assert.deepEqual(texts('a'), ['Old']);
});

test('one that was saved and then deleted is over', async (t) => {
  server(t, { Gone: () => Response.json({ error: 'The previously created resource is no longer available', code: 'NOT_FOUND' }, { status: 404 }) });
  const { key } = send('a', 'Gone');
  await nextPage();
  assert.deepEqual([keptCount(), texts('a'), outbox('a').read().sends], [0, [], []]);
  assert.notEqual(send('a', 'Gone').key, key);
});

test('nothing passes to another person or workspace, and a sign-out clears it', async (t) => {
  const { posts } = server(t);
  for (const who of [{ orgId: 'o1', userId: 'you' }, { orgId: 'o2', userId: 'me' }]) {
    keepOnlyChatDraftsFor(ME);
    send('a', 'Mine');
    await nextPage(who);
    assert.equal(keptCount(), 0);
    await nextPage(ME);
  }
  keepOnlyChatDraftsFor(ME);
  const { id, key } = send('a', 'Mine');
  clearSessionLocalData();
  assert.equal(keptCount(), 0);
  // Its answer comes after that.
  outbox('a').fail(id, key);
  assert.equal(keptCount(), 0);
  await nextPage();
  assert.deepEqual(posts, []);
});

test('a message that fails after a sign-out in another tab is not kept', () => {
  const { id, key } = send('a', 'Mine');
  window.localStorage.removeItem('deft-chat-drafts-of');
  outbox('a').fail(id, key);
  assert.equal(keptCount(), 0);
});

test('a storage that is full keeps nothing, and the message goes as it is', () => {
  tab.full = true;
  const { kept, id, key } = send('a', 'Ok');
  assert.deepEqual([kept, keptCount(), outbox('a').leave(id, [])], [false, 0, { key, kept: false }]);
});
