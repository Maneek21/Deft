import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import {
  CHAT_DRAFT_MAX_AGE_MS, CHAT_DRAFT_MAX_BYTES, CHAT_DRAFT_MAX_COUNT,
  chatDraftKey, clearAllChatDrafts, endChatDrafts, draftWaitsForItsPerson, keepOnlyChatDraftsFor, readChatDraft, writeChatDraft,
} from './chat-drafts';
import {
  beginTaskCommentSend, dropTaskCommentDraft, fillTaskCommentBox, isTaskCommentSending,
  onTaskCommentSent, pendingTaskCommentCount, readTaskCommentDraft, taskCommentDraftKey,
  waitForTaskCommentSend, writeTaskCommentDraft, type TaskCommentEditor, type TaskCommentSend,
} from './task-comment-draft';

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

const commentSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    text: {},
  },
});

/** Drives the task comment box helpers against a real ProseMirror state with undo history. */
function createCommentBox() {
  const emptyDoc = () => commentSchema.node('doc', null, [commentSchema.node('paragraph')]);
  let state = EditorState.create({ doc: emptyDoc(), plugins: [history()] });
  let editable = true;
  let currentKey: string | null = null;
  let activeSend: TaskCommentSend | null = null;
  let stopWaiting = () => {};
  let busy = false;
  let reloaded = 0;

  const editor: TaskCommentEditor = {
    get state() { return state; },
    getText: () => state.doc.textBetween(0, state.doc.content.size, '\n'),
    getJSON: () => state.doc.toJSON(),
    setEditable(next: boolean) { editable = next; },
    commands: {
      setContent(content: JSONContent) {
        const nextDoc = commentSchema.nodeFromJSON(content);
        const tr = state.tr.replaceWith(0, state.doc.content.size, nextDoc.content);
        tr.setSelection(TextSelection.atEnd(tr.doc));
        dispatch(tr, false);
        return true;
      },
      clearContent() {
        const tr = state.tr.replaceWith(0, state.doc.content.size, emptyDoc().content);
        tr.setSelection(TextSelection.atEnd(tr.doc));
        dispatch(tr, false);
        return true;
      },
    },
    view: {
      updateState(next: EditorState) { state = next; },
    },
  };

  function dispatch(tr: Transaction, emitUpdate = true) {
    state = state.apply(tr);
    activeSend?.see(state, tr);
    if (emitUpdate && tr.docChanged) {
      writeTaskCommentDraft(currentKey, editor.getJSON(), editor.getText());
    }
  }

  return {
    editor,
    get text() { return editor.getText(); },
    get editable() { return editable; },
    get busy() { return busy; },
    get reloaded() { return reloaded; },
    type(more: string) {
      assert.equal(editable, true, 'box must be editable to type');
      const end = TextSelection.atEnd(state.doc).from;
      dispatch(state.tr.insertText(more, end));
    },
    undo() {
      return undo(state, (tr) => dispatch(tr));
    },
    open(key: string | null) {
      stopWaiting();
      stopWaiting = () => {};
      activeSend?.detach();
      activeSend = null;
      currentKey = key;
      const sending = isTaskCommentSending(key);
      busy = sending;
      fillTaskCommentBox(editor, key, { clearIfEmpty: true });
      editor.setEditable(!sending, false);
      stopWaiting = waitForTaskCommentSend(key, {
        currentKey: () => currentKey,
        editor: () => editor,
        onBusy: (next) => { busy = next; },
        onSettled: (_text, { ok }) => { if (ok) reloaded += 1; },
      });
    },
    close() {
      stopWaiting();
      stopWaiting = () => {};
      activeSend?.detach();
      activeSend = null;
      currentKey = null;
    },
    send() {
      assert.equal(busy, false);
      const send = beginTaskCommentSend(currentKey, state);
      activeSend = send;
      busy = true;
      return (ok: boolean) => {
        const stillSameVisit = activeSend === send;
        if (stillSameVisit) activeSend = null;
        send.finish(ok);
        if (!stillSameVisit) return;
        if (ok) {
          dispatch(send.sent.remove(state.tr));
          reloaded += 1;
        }
        busy = false;
      };
    },
  };
}

test('task comment drafts survive a refused send and reload, clear when sent or emptied, and stay private to one person', () => {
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
  assert.equal(pendingTaskCommentCount(), 0);
});

test('words typed while a task comment is on its way stay kept after leaving on success, and full words stay on refusal', () => {
  const keyA = taskCommentDraftKey(ME, 'task-a')!;
  const keyB = taskCommentDraftKey(ME, 'task-b')!;
  const box = createCommentBox();

  // Typed on while sending, left to another task, then success: only the added words stay kept.
  box.open(keyA);
  box.type('First');
  const finishOk = box.send();
  box.type(' second');
  assert.deepEqual(readTaskCommentDraft(keyA), doc('First second'));
  box.open(keyB);
  box.type('Notes on B');
  finishOk(true);
  assert.deepEqual(readTaskCommentDraft(keyA), doc(' second'));
  assert.deepEqual(readTaskCommentDraft(keyB), doc('Notes on B'));
  assert.equal(pendingTaskCommentCount(), 0);

  // Same flow, then refusal: the full words stay kept.
  dropTaskCommentDraft(keyA);
  box.open(keyA);
  box.type('First');
  const finishRefused = box.send();
  box.type(' second');
  box.open(keyB);
  finishRefused(false);
  assert.deepEqual(readTaskCommentDraft(keyA), doc('First second'));
  assert.equal(pendingTaskCommentCount(), 0);
});

test('a comment on its way when its writer signs out locks no box and writes no draft afterwards, also when they sign in again', () => {
  const key = taskCommentDraftKey(ME, 'task-a')!;
  const box = createCommentBox();
  box.open(key);
  box.type('First');
  const finish = box.send();
  box.type(' second');
  box.close();
  clearAllChatDrafts();
  keepOnlyChatDraftsFor(ME);
  assert.equal(isTaskCommentSending(key), false);
  writeTaskCommentDraft(key, doc('Written after signing in'), 'Written after signing in');
  finish(true);
  assert.deepEqual(readTaskCommentDraft(key), doc('Written after signing in'));
  assert.equal(pendingTaskCommentCount(), 0);
});

test('returning to a task while its comment is on its way locks the box until the answer updates storage and refills it', () => {
  const keyA = taskCommentDraftKey(ME, 'task-a')!;
  const keyB = taskCommentDraftKey(ME, 'task-b')!;
  const box = createCommentBox();

  // A -> send -> B -> A before the answer, then success.
  box.open(keyA);
  box.type('Ship it');
  const finishA = box.send();
  box.open(keyB);
  assert.equal(box.text, '');
  assert.equal(box.editable, true);
  assert.equal(box.busy, false);

  box.open(keyA);
  assert.equal(box.text, 'Ship it');
  assert.equal(box.editable, false);
  assert.equal(box.busy, true);

  // Storage is already written before any waiter runs.
  let storedDuringWaiter: JSONContent | null | 'unset' = 'unset';
  onTaskCommentSent(keyA, () => {
    storedDuringWaiter = readTaskCommentDraft(keyA);
  });

  finishA(true);
  assert.equal(storedDuringWaiter, null, 'storage updated before waiters run');
  assert.equal(box.text, '');
  assert.equal(box.editable, true);
  assert.equal(box.busy, false);
  assert.equal(box.reloaded, 1);
  assert.equal(readTaskCommentDraft(keyA), null);
  assert.equal(box.undo(), false, 'sent words cannot be undone back');
  box.type('x');
  assert.deepEqual(readTaskCommentDraft(keyA), doc('x'));
  assert.equal(pendingTaskCommentCount(), 0);

  // Panel closed and reopened before a refused answer: stays locked, then unlocks with full text and no comment reload.
  dropTaskCommentDraft(keyA);
  box.open(keyA);
  box.type('Hold on');
  const finishReopen = box.send();
  box.type(' please');
  box.close();
  const reopened = createCommentBox();
  reopened.open(keyA);
  assert.equal(reopened.text, 'Hold on please');
  assert.equal(reopened.editable, false);
  assert.equal(reopened.busy, true);
  finishReopen(false);
  assert.equal(reopened.text, 'Hold on please');
  assert.equal(reopened.editable, true);
  assert.equal(reopened.busy, false);
  assert.equal(reopened.reloaded, 0);
  assert.deepEqual(readTaskCommentDraft(keyA), doc('Hold on please'));
  assert.equal(pendingTaskCommentCount(), 0);

  // A -> send -> B -> A -> B before the answer: B stays editable and untouched when A finishes.
  dropTaskCommentDraft(keyA);
  box.open(keyA);
  box.type('On A');
  const finishABAB = box.send();
  box.open(keyB);
  box.open(keyA);
  assert.equal(box.editable, false);
  box.open(keyB);
  assert.equal(box.editable, true);
  assert.equal(box.busy, false);
  box.type('On B');
  finishABAB(true);
  assert.equal(box.text, 'On B');
  assert.equal(readTaskCommentDraft(keyA), null);
  assert.deepEqual(readTaskCommentDraft(keyB), doc('On B'));
  assert.equal(pendingTaskCommentCount(), 0);
});

test('undo starts afresh after switching tasks or loading a kept draft', () => {
  const keyA = taskCommentDraftKey(ME, 'task-a')!;
  const keyB = taskCommentDraftKey(ME, 'task-b')!;
  const box = createCommentBox();

  box.open(keyA);
  box.type('Words of task A');
  assert.equal(box.text, 'Words of task A');

  // Switch to task B (empty): undo must not bring back task A's words or write them under B.
  box.open(keyB);
  assert.equal(box.text, '');
  assert.equal(box.undo(), false);
  assert.equal(box.text, '');
  assert.equal(readTaskCommentDraft(keyB), null);

  // Switch back to task A (loads kept draft): undo starts afresh here too.
  box.open(keyA);
  assert.equal(box.text, 'Words of task A');
  assert.equal(box.undo(), false);
  assert.equal(box.text, 'Words of task A');

  // Switch to task B when B already has its own draft: undo cannot cross back to A.
  writeTaskCommentDraft(keyB, doc('Draft of B'), 'Draft of B');
  box.open(keyB);
  assert.equal(box.text, 'Draft of B');
  assert.equal(box.undo(), false);
  assert.equal(box.text, 'Draft of B');
  assert.equal(pendingTaskCommentCount(), 0);
});

test('two comments sent one after the other each clear their own words and leave the in-flight map empty', () => {
  const keyA = taskCommentDraftKey(ME, 'task-a')!;
  const box = createCommentBox();

  box.open(keyA);
  box.type('One');
  const finishFirst = box.send();
  box.type(' Two');
  assert.equal(pendingTaskCommentCount(), 1);
  finishFirst(true);
  assert.equal(box.text, ' Two');
  assert.deepEqual(readTaskCommentDraft(keyA), doc(' Two'));
  assert.equal(pendingTaskCommentCount(), 0);

  const finishSecond = box.send();
  assert.equal(pendingTaskCommentCount(), 1);
  finishSecond(true);
  assert.equal(box.text, '');
  assert.equal(readTaskCommentDraft(keyA), null);
  assert.equal(box.reloaded, 2);
  assert.equal(pendingTaskCommentCount(), 0);

  // A late success for another person after switching accounts does not write under their key.
  box.open(keyA);
  box.type('Before switch');
  const finishLate = box.send();
  box.type(' extra');
  keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'user-2' });
  finishLate(true);
  assert.equal(readTaskCommentDraft(keyA), null);
  assert.equal(pendingTaskCommentCount(), 0);
});
