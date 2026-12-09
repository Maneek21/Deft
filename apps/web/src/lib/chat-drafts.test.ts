import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  CHAT_DRAFT_MAX_AGE_MS, CHAT_DRAFT_MAX_BYTES, CHAT_DRAFT_MAX_COUNT,
  chatDraftKey, clearAllChatDrafts, keepOnlyChatDraftsFor, readChatDraft, removeChatDraftIfSent, writeChatDraft,
} from './chat-drafts';

// A Storage stand-in; `full` makes setItem throw like a full or blocked storage.
class FakeStorage {
  map = new Map<string, string>();
  full = false;
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) {
    if (this.full) throw new DOMException('full', 'QuotaExceededError');
    this.map.set(k, v);
  }
  removeItem(k: string) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

const ME = { orgId: 'org-1', userId: 'user-1' };
let store: FakeStorage;
beforeEach(() => {
  store = new FakeStorage();
  (globalThis as any).window = { sessionStorage: store };
  keepOnlyChatDraftsFor(ME); // the session /me confirmed
});

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

test('the key holds workspace, person, channel and thread root; nobody signed in or no channel gives no key', () => {
  assert.equal(chatDraftKey(ME, 'space-a'), 'deft-chat-draft:v1:org-1:user-1:space-a');
  assert.equal(chatDraftKey(ME, 'space-a', 'root-x'), 'deft-chat-draft:v1:org-1:user-1:space-a:thread:root-x');
  assert.equal(chatDraftKey(null, 'space-a'), null);
  assert.equal(chatDraftKey(ME, null), null);
  assert.equal(chatDraftKey({ orgId: '', userId: 'user-1' }, 'space-a'), null);
});

test('a draft comes back only for exactly its key: not in another thread, the channel, another person or workspace', () => {
  const threadX = chatDraftKey(ME, 'space-a', 'root-x');
  writeChatDraft(threadX, doc('reply in X'));
  assert.deepEqual(readChatDraft(threadX), doc('reply in X'));
  assert.equal(readChatDraft(chatDraftKey(ME, 'space-a', 'root-y')), null, 'thread Y');
  assert.equal(readChatDraft(chatDraftKey(ME, 'space-a')), null, 'the channel composer');
  assert.equal(readChatDraft(chatDraftKey({ orgId: 'org-1', userId: 'user-2' }, 'space-a', 'root-x')), null, 'another person');
  assert.equal(readChatDraft(chatDraftKey({ orgId: 'org-2', userId: 'user-1' }, 'space-a', 'root-x')), null, 'another workspace');
});

test('an empty composer removes the draft', () => {
  const key = chatDraftKey(ME, 'space-a');
  writeChatDraft(key, doc('hello'));
  writeChatDraft(key, null);
  assert.equal(readChatDraft(key), null);
  assert.equal(store.length, 0);
});

test('an accepted send removes the kept draft only while it is still the sent text', () => {
  const key = chatDraftKey(ME, 'space-a');
  writeChatDraft(key, doc('sent words'));
  removeChatDraftIfSent(key, doc('sent words'));
  assert.equal(readChatDraft(key), null);
  writeChatDraft(key, doc('newer words'));
  removeChatDraftIfSent(key, doc('sent words'));
  assert.deepEqual(readChatDraft(key), doc('newer words'), 'typed since the send: kept');
});

test('a draft over the size cap is not kept, and its older copy is removed', () => {
  const key = chatDraftKey(ME, 'space-a');
  writeChatDraft(key, doc('short'));
  writeChatDraft(key, doc('x'.repeat(CHAT_DRAFT_MAX_BYTES)));
  assert.equal(readChatDraft(key), null, 'the stale short draft does not come back');
});

test(`at most ${CHAT_DRAFT_MAX_COUNT} drafts are kept; the oldest goes first`, () => {
  const realNow = Date.now;
  const start = realNow() - 60_000;
  try {
    for (let i = 0; i < CHAT_DRAFT_MAX_COUNT + 3; i += 1) {
      Date.now = () => start + i;
      writeChatDraft(chatDraftKey(ME, `space-${i}`), doc(`draft ${i}`));
    }
  } finally {
    Date.now = realNow;
  }
  assert.equal(store.length, CHAT_DRAFT_MAX_COUNT);
  assert.equal(readChatDraft(chatDraftKey(ME, 'space-0')), null, 'the oldest is gone');
  assert.deepEqual(readChatDraft(chatDraftKey(ME, `space-${CHAT_DRAFT_MAX_COUNT + 2}`)), doc(`draft ${CHAT_DRAFT_MAX_COUNT + 2}`));
});

test('a draft older than 7 days is dropped when read', () => {
  const key = chatDraftKey(ME, 'space-a')!;
  store.setItem(key, JSON.stringify({ v: 1, savedAt: Date.now() - CHAT_DRAFT_MAX_AGE_MS - 1, doc: doc('old') }));
  assert.equal(readChatDraft(key), null);
  assert.equal(store.getItem(key), null);
});

test('unreadable or foreign values are ignored', () => {
  const key = chatDraftKey(ME, 'space-a')!;
  for (const raw of ['not json', '{"v":2,"savedAt":1,"doc":{"type":"doc"}}', '{"v":1,"savedAt":1,"doc":"<p>html</p>"}']) {
    store.setItem(key, raw);
    assert.equal(readChatDraft(key), null, raw);
  }
});

test('full or blocked storage never throws: nothing is kept', () => {
  const key = chatDraftKey(ME, 'space-a');
  store.full = true;
  assert.doesNotThrow(() => writeChatDraft(key, doc('hello')));
  assert.equal(readChatDraft(key), null);
  (globalThis as any).window = { get sessionStorage(): Storage { throw new DOMException('blocked', 'SecurityError'); } };
  assert.doesNotThrow(() => writeChatDraft(key, doc('hello')));
  assert.equal(readChatDraft(key), null);
  assert.doesNotThrow(() => clearAllChatDrafts());
});

test('a new session keeps only its own person’s drafts: nothing typed by whoever used the tab before', () => {
  const put = (who: typeof ME, text: string) => store.setItem(chatDraftKey(who, 'space-a')!, JSON.stringify({ v: 1, savedAt: Date.now(), doc: doc(text) }));
  put(ME, 'mine');
  put({ orgId: 'org-1', userId: 'user-2' }, 'the person before');
  put({ orgId: 'org-2', userId: 'user-1' }, 'another workspace');
  put({ orgId: 'org-1', userId: 'user-10' }, 'a similar id');
  store.setItem('deft-redirect-after-login', '/tasks');
  keepOnlyChatDraftsFor(ME);
  assert.deepEqual([...store.map.keys()].sort(), [chatDraftKey(ME, 'space-a'), 'deft-redirect-after-login']);
  (globalThis as any).window = { get sessionStorage(): Storage { throw new DOMException('blocked', 'SecurityError'); } };
  assert.doesNotThrow(() => keepOnlyChatDraftsFor(ME));
});

test('sign-out clears every kept draft and leaves other tab storage alone', () => {
  writeChatDraft(chatDraftKey(ME, 'space-a'), doc('one'));
  writeChatDraft(chatDraftKey(ME, 'space-b', 'root-x'), doc('two'));
  store.setItem('deft-redirect-after-login', '/tasks');
  clearAllChatDrafts();
  assert.deepEqual([...store.map.keys()], ['deft-redirect-after-login']);
});

test('only the confirmed person’s drafts are ever written: nothing after a sign-out, nothing for the person before', () => {
  const mine = chatDraftKey(ME, 'space-a');
  clearAllChatDrafts();
  writeChatDraft(mine, doc('a save typed before the sign-out'));
  assert.equal(store.length, 0, 'signed out: nothing is written');
  keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'user-2' });
  writeChatDraft(mine, doc('the person before, saved late'));
  writeChatDraft(chatDraftKey({ orgId: 'org-1', userId: 'user-10' }, 'space-a'), doc('a similar id'));
  assert.equal(store.length, 0, 'another person confirmed: nothing of the person before is written');
  writeChatDraft(chatDraftKey({ orgId: 'org-1', userId: 'user-2' }, 'space-a'), doc('theirs'));
  assert.equal(store.length, 1, 'the confirmed person still keeps drafts');
});
