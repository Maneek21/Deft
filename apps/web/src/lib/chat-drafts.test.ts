import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  CHAT_DRAFT_MAX_AGE_MS, CHAT_DRAFT_MAX_BYTES, CHAT_DRAFT_MAX_COUNT,
  chatDraftKey, clearAllChatDrafts, endChatDrafts, draftWaitsForItsPerson, keepOnlyChatDraftsFor, readChatDraft, writeChatDraft,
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
/** What the tabs share (localStorage). */
let shared: Map<string, string>;
beforeEach(() => {
  store = new FakeStorage();
  shared = new Map();
  const localStorage = Object.assign(new FakeStorage(), { map: shared });
  (globalThis as any).window = { sessionStorage: store, localStorage };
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

const kept = () => [...store.map.keys()].sort();

test('a session that ended keeps the person’s drafts in this tab, for them alone', () => {
  const mine = chatDraftKey(ME, 'space-a');
  writeChatDraft(mine, doc('half a sentence'));
  store.setItem(chatDraftKey({ orgId: 'org-1', userId: 'user-2' }, 'space-a')!, JSON.stringify({ v: 1, savedAt: Date.now(), doc: doc('someone else') }));
  endChatDrafts();
  assert.deepEqual(kept(), [mine]);
  assert.equal(draftWaitsForItsPerson(mine), true);
  writeChatDraft(mine, doc('half a sentence, and the last words'));
  endChatDrafts(); // the sign-in page, and the sign-in itself
  keepOnlyChatDraftsFor(ME);
  assert.equal(draftWaitsForItsPerson(mine), false, 'they are back');
  assert.deepEqual(readChatDraft(mine), doc('half a sentence, and the last words'));
});

test('after a session ended, the next person or workspace that signs in finds none of those drafts', () => {
  for (const next of [{ orgId: 'org-1', userId: 'user-2' }, { orgId: 'org-2', userId: 'user-1' }]) {
    keepOnlyChatDraftsFor(ME);
    const mine = chatDraftKey(ME, 'space-a');
    writeChatDraft(mine, doc('mine'));
    endChatDrafts();
    keepOnlyChatDraftsFor(next);
    assert.deepEqual(kept(), []);
    writeChatDraft(mine, doc('saved late'));
    assert.deepEqual(kept(), [], 'and none is written late');
  }
});

test('signing out in one tab leaves no draft in another, however late that tab hears of it', () => {
  writeChatDraft(chatDraftKey(ME, 'space-a'), doc('in this tab'));
  shared.clear(); // what a sign-out in another tab does to the storage the tabs share
  endChatDrafts();
  assert.deepEqual(kept(), []);
});

test('someone else signed in in another tab: this tab keeps nothing of the person before', () => {
  writeChatDraft(chatDraftKey(ME, 'space-a'), doc('in this tab'));
  const mark = [...shared.entries()][0]!;
  shared.set(mark[0], mark[1].replace('user-1', 'user-2'));
  endChatDrafts();
  assert.deepEqual(kept(), []);
});

test('without storage shared by the tabs, a session that ended keeps nothing', () => {
  writeChatDraft(chatDraftKey(ME, 'space-a'), doc('in this tab'));
  delete (globalThis as any).window.localStorage;
  endChatDrafts();
  assert.deepEqual(kept(), []);
});

test('a draft saved late, after a sign-out or another sign-in in another tab, is not stored', () => {
  const mine = chatDraftKey(ME, 'space-a');
  const mark = [...shared.entries()][0]!;
  for (const [name, elsewhere] of [
    ['signed out', () => shared.clear()],
    ['someone else signed in', () => shared.set(mark[0], mark[1].replace('user-1', 'user-2'))],
  ] as const) {
    for (const ended of [false, true]) {
      keepOnlyChatDraftsFor(ME);
      if (ended) endChatDrafts(); // this session ended by itself before
      elsewhere(); // this tab has not heard of it
      writeChatDraft(mine, doc('the last words'));
      assert.deepEqual(kept(), [], `${name}${ended ? ', after the session had ended here' : ''}`);
    }
  }
  keepOnlyChatDraftsFor(ME);
  writeChatDraft(mine, doc('back again'));
  assert.deepEqual(kept(), [mine], 'the same person, signed in again');
});

const other = 'deft-chat-draft:v1:org-1:user-2:';

/** A new page whose shared storage does not take a write (`setItem` throws) or refuses everything, with this in it. */
function openWithShared(kind: 'full' | 'blocked', before: string | null) {
  shared.clear();
  if (before) shared.set('deft-chat-drafts-of', before);
  const refuse = () => { throw new DOMException('no', kind === 'full' ? 'QuotaExceededError' : 'SecurityError'); };
  const localStorage = Object.assign(new FakeStorage(), { map: shared }, kind === 'full' ? { full: true } : { getItem: refuse, setItem: refuse, removeItem: refuse });
  (globalThis as any).window = { sessionStorage: store, localStorage };
  keepOnlyChatDraftsFor(ME);
}

for (const [kind, before] of [['full', null], ['full', other], ['blocked', null], ['blocked', other]] as const) {
  test(`with a ${kind} localStorage${before ? ' that has an older name' : ''}, drafts are kept while signed in and not after`, () => {
    openWithShared(kind, before);
    const mine = chatDraftKey(ME, 'space-a');
    writeChatDraft(mine, doc('half a sentence'));
    assert.deepEqual(readChatDraft(mine), doc('half a sentence'));
    writeChatDraft(chatDraftKey({ orgId: 'org-1', userId: 'user-2' }, 'space-a'), doc('not theirs to write'));
    assert.deepEqual(kept(), [mine]);
    endChatDrafts();
    assert.deepEqual(kept(), [], 'the session is over');
    for (const who of ['user-1', 'user-2']) writeChatDraft(chatDraftKey({ orgId: 'org-1', userId: who }, 'space-a'), doc('saved late'));
    assert.deepEqual(kept(), []);
    endChatDrafts(); // the sign-in page, and the sign-in itself
    writeChatDraft(chatDraftKey({ orgId: 'org-1', userId: 'user-2' }, 'space-a'), doc('saved late'));
    assert.deepEqual(kept(), []);
  });
}

test('a localStorage that works again follows the other tabs again', () => {
  openWithShared('full', null);
  (globalThis as any).window.localStorage.full = false;
  keepOnlyChatDraftsFor(ME);
  shared.clear(); // signed out in another tab
  writeChatDraft(chatDraftKey(ME, 'space-a'), doc('the last words'));
  assert.deepEqual(kept(), []);
});

test('a full localStorage does not go on naming the person before', () => {
  openWithShared('full', other);
  assert.equal(shared.size, 0);
});

test('task comment drafts survive a refused send and reload, clear when sent or emptied, and stay private to one person', async () => {
  const { readFileSync } = await import('node:fs');
  const {
    dropTaskCommentDraft, readTaskCommentDraft, taskCommentDraftKey, writeTaskCommentDraft,
  } = await import('./task-comment-draft');
  const key = taskCommentDraftKey(ME, 'task-42');
  assert.ok(key);
  assert.equal(taskCommentDraftKey(null, 'task-42'), null);
  assert.equal(taskCommentDraftKey(ME, ''), null);

  // Typed draft is kept and survives a reload (a new read of the same sessionStorage) and a refused send.
  assert.equal(writeTaskCommentDraft(key, doc('Half typed comment'), 'Half typed comment'), true);
  assert.deepEqual(readTaskCommentDraft(key), doc('Half typed comment'));
  assert.equal(readTaskCommentDraft(taskCommentDraftKey(ME, 'task-99')), null, 'not on another task');
  assert.equal(readTaskCommentDraft(taskCommentDraftKey({ orgId: 'org-1', userId: 'user-2' }, 'task-42')), null, 'not for another person');

  // Whitespace-only clears the stored draft.
  assert.equal(writeTaskCommentDraft(key, doc('   '), '   '), false);
  assert.equal(readTaskCommentDraft(key), null);

  // Restored after typing again, cleared on send, and cleared when another person signs in or on sign-out.
  writeTaskCommentDraft(key, doc('Still here during pause'), 'Still here during pause');
  dropTaskCommentDraft(key);
  assert.equal(readTaskCommentDraft(key), null);

  writeTaskCommentDraft(key, doc('Private to user-1'), 'Private to user-1');
  keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'user-2' });
  assert.equal(readTaskCommentDraft(key), null, 'dropped when another person signs in');

  keepOnlyChatDraftsFor(ME);
  writeTaskCommentDraft(key, doc('Private before sign-out'), 'Private before sign-out');
  clearAllChatDrafts();
  assert.equal(readTaskCommentDraft(key), null, 'dropped on sign-out');

  // TaskDetail wires the comment editor to the same draft helpers.
  const detailSource = readFileSync(new URL('../components/task-detail.tsx', import.meta.url), 'utf8');
  assert.match(detailSource, /taskCommentDraftKey/);
  assert.match(detailSource, /readTaskCommentDraft/);
  assert.match(detailSource, /writeTaskCommentDraft/);
  assert.match(detailSource, /dropTaskCommentDraft/);
});
