import assert from 'node:assert/strict';
import test from 'node:test';
import { chatDraftKey } from './chat-drafts';
import { draftSession, keepDraft } from './composer-text';
import { messageDeleted, messagesRead, outboxSession, roomLost, roomOutbox, roomsListed } from './room-outbox';
import { setActiveSessionCacheScope } from './session-cache';
import { clearSessionLocalData } from './session-local-data';
import { startTaskChange } from './task-saves';
import { onUnsavedAsked, unsavedNow, unsavedText } from './unsaved-changes';

setActiveSessionCacheScope('test');

test('what is not saved is said by kind, and a document by its title alone', () => {
  assert.equal(unsavedText([]), '');
  assert.equal(unsavedText([{ kind: 'document', title: ' Plan ' }]), 'The change in “Plan” is not saved yet.');
  assert.equal(unsavedText([{ kind: 'document', title: null }]), 'The change in a document is not saved yet.');
  assert.equal(unsavedText([{ kind: 'document', title: 'Plan' }, { kind: 'document', title: 'Costs' }]), 'Changes in 2 documents are not saved yet.');
  assert.equal(unsavedText([{ kind: 'task', id: 't1' }, { kind: 'task', id: 't1' }, { kind: 'message' }]), 'A change to a task is not saved yet. A message is not sent yet.');
  assert.equal(unsavedText([{ kind: 'edit' }]), 'A change to a message is not saved yet.');
  assert.equal(unsavedText([{ kind: 'comment' }, { kind: 'message' }]), 'A comment on a task is not sent yet. A message is not sent yet.');
  assert.equal(unsavedText([{ kind: 'event' }]), 'An event in the calendar is not saved yet.');
  assert.equal(unsavedText([{ kind: 'record' }]), 'A record of an app is not saved yet.');
  assert.equal(unsavedText([{ kind: 'task', id: 't1' }, { kind: 'task', id: 't2' }, { kind: 'page' }]), 'Changes to 2 tasks are not saved yet. What you wrote in Knowledge is not saved yet.');
});

test('a change of a task and a message count until they are answered, and nothing does once the session ended', () => {
  assert.deepEqual(unsavedNow(), []);
  const [saved, refused] = ['t1', 't2'].map((id) => startTaskChange(id, ['status'], { change: { status: 'done' } }));
  const room = roomOutbox('test', 'space-1');
  const message = { id: 'sending:1', user_id: 'u1', created_at: new Date().toISOString(), content: 'Hello' };
  room.begin(message as never, 'Hello', { quote: null, files: [], documents: [] }, [], 1);
  assert.deepEqual(unsavedNow().map(({ kind }) => kind).sort(), ['message', 'task', 'task']);
  saved!.saved();
  refused!.failed();
  room.accept('sending:1', null);
  assert.deepEqual(unsavedNow(), []);
  startTaskChange('t3', ['status'], { change: { status: 'done' } });
  room.begin({ ...message, id: 'sending:2' } as never, 'Hello', { quote: null, files: [], documents: [] }, [], 2);
  assert.equal(unsavedNow().length, 2);
  clearSessionLocalData();
  assert.deepEqual(unsavedNow(), []);
});

test('a message that failed counts until it is sent, or its text is taken out of the box', () => {
  const [room, other] = [roomOutbox('test', 'space-1'), roomOutbox('test', 'space-2')];
  const [here, there] = ['space-1', 'space-2'].map((id) => chatDraftKey({ orgId: 'o1', userId: 'u1' }, id)!);
  const nothing = { quote: null, files: [], documents: [] };
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] };
  const from = (draftKey: string) => ({ draftKey, path: '/', post: {}, doc, kept: () => {} });
  const message = (id: string) => ({ id, user_id: 'u1', created_at: new Date().toISOString(), content: 'Hello' }) as never;
  /** What the box of a room holds, as the composer keeps it. */
  const box = (key: string, text: typeof doc | null) => keepDraft(key, text, draftSession());
  const counted = (is: boolean, why: string) => assert.deepEqual(unsavedNow(), is ? [{ kind: 'message' }] : [], why);

  room.begin(message('sending:1'), 'Hello', nothing, [], 1, from(here!));
  room.fail('sending:1', 'key-1');
  box(here!, doc);
  counted(true, 'its words are in the box');
  room.begin(message('sending:2'), 'Hello', nothing, [], 2, from(here!));
  box(here!, null);
  room.accept('sending:2', null);
  counted(false, 'sent again');

  for (const id of ['sending:3', 'sending:4']) room.begin(message(id), id, nothing, [], Number(id.at(-1)), from(here!));
  for (const id of ['sending:3', 'sending:4']) room.fail(id, id);
  box(here!, doc);
  room.begin(message('sending:5'), 'sending:3', nothing, [], 5, from(here!));
  box(here!, null);
  room.accept('sending:5', null);
  counted(false, 'one of two sent again, and the other taken out of the box');
  box(here!, doc);
  counted(false, 'new words are no message yet');
  box(here!, null);

  room.schedule('sending:6', 'Later', nothing, 6, from(here!));
  room.fail('sending:6', 'key-6');
  box(here!, doc);
  counted(true, 'one for later');
  box(here!, null);
  counted(false, 'taken out by hand');

  const file = { id: 'f1', url: '/f1', name: 'plan.txt', type: 'text/plain', size: 1 };
  room.begin(message('sending:7'), 'file', { ...nothing, files: [file] }, [], 7, { ...from(here!), doc: { type: 'doc', content: [{ type: 'paragraph' }] } });
  room.fail('sending:7', 'key-7');
  counted(true, 'a file without words');
  room.change(() => ({ files: [] }));
  counted(false, 'the file taken away');
  box(here!, doc);
  counted(false, 'new words after a file without any');
  box(here!, null);

  other.begin(message('sending:8'), 'Hello', nothing, [], 8, from(there!));
  other.fail('sending:8', 'key-8');
  box(there!, doc);
  roomsListed(new Set(['space-1', 'space-2']));
  roomLost('space-1');
  counted(true, 'another room was lost');
  roomLost('space-2');
  counted(false, 'its room was lost');
  other.begin(message('sending:9'), 'Bye', nothing, [], 9, from(there!));
  other.fail('sending:9', 'key-9');
  counted(false, 'it failed after the room was lost');
  roomsListed(new Set(['space-2']));
  counted(true, 'back in the room, with the words');
  clearSessionLocalData();
});

test('an answer that failed counts while its thread can be opened, and a message whose key is used up counts too', () => {
  const nothing = { quote: null, files: [], documents: [] };
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] };
  const message = (id: string) => ({ id, user_id: 'u1', created_at: new Date().toISOString(), content: 'Hello' }) as never;
  const [inRoom, inThread] = [undefined, 'm1'].map((root) => chatDraftKey({ orgId: 'o1', userId: 'u1' }, 'space-1', root)!);
  const failed = (outbox: ReturnType<typeof roomOutbox>, draftKey: string, id: string, key: string | null) => {
    const before = outbox.begin(message(id), 'Hello', nothing, [], Number(id.at(-1)), { draftKey, path: '/', post: {}, doc, kept: () => {} });
    outbox.leave(id, []);
    outbox.fail(id, key);
    keepDraft(draftKey, doc, draftSession());
    return before;
  };
  const counted = (is: boolean, why: string) => assert.deepEqual(unsavedNow(), is ? [{ kind: 'message' }] : [], why);

  const thread = roomOutbox('test', 'thread:m1');
  failed(thread, inThread!, 'sending:1', 'key-1');
  counted(true, 'its words are in the box of the thread');
  messageDeleted('m2');
  counted(true, 'another message was deleted');
  messageDeleted('m1', outboxSession() - 1);
  counted(true, 'a late answer to the person who was signed in before');
  messageDeleted('m1');
  counted(false, 'the server says that it is deleted');
  messagesRead([{ id: 'm1', is_deleted: false }]);
  counted(false, 'for good, also when an older answer comes after it');
  failed(thread, inThread!, 'sending:2', 'key-2');
  counted(false, 'it failed after that');

  const room = roomOutbox('test', 'space-1');
  failed(room, inRoom!, 'sending:3', null);
  counted(true, 'its words are in the box, and its key is used up');
  assert.equal(failed(room, inRoom!, 'sending:4', 'key-4'), undefined, 'sent again, it is a new message');
  clearSessionLocalData();
  counted(false, 'the session ended');
});

test('a place that is gone says nothing any more', () => {
  const stop = onUnsavedAsked(() => [{ kind: 'page' }]);
  assert.deepEqual(unsavedNow(), [{ kind: 'page' }]);
  stop();
  assert.deepEqual(unsavedNow(), []);
});
