import assert from 'node:assert/strict';
import test from 'node:test';
import { roomOutbox } from './room-outbox';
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
  const room = roomOutbox('test', 'space-1');
  const nothing = { quote: null, files: [], documents: [] };
  const message = (id: string) => ({ id, user_id: 'u1', created_at: new Date().toISOString(), content: 'Hello' }) as never;
  room.begin(message('sending:1'), 'Hello', nothing, [], 1);
  room.fail('sending:1', 'key-1');
  assert.deepEqual(unsavedNow(), [{ kind: 'message' }]);
  room.begin(message('sending:2'), 'Hello', nothing, [], 2);
  room.accept('sending:2', null);
  assert.deepEqual(unsavedNow(), []);
  room.schedule('sending:3', 'Later', nothing, 3);
  room.fail('sending:3', 'key-3');
  assert.deepEqual(unsavedNow(), [{ kind: 'message' }]);
  room.emptied();
  assert.deepEqual(unsavedNow(), []);
});

test('a place that is gone says nothing any more', () => {
  const stop = onUnsavedAsked(() => [{ kind: 'page' }]);
  assert.deepEqual(unsavedNow(), [{ kind: 'page' }]);
  stop();
  assert.deepEqual(unsavedNow(), []);
});
