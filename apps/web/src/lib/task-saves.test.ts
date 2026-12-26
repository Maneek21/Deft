import assert from 'node:assert/strict';
import test from 'node:test';
import { setActiveSessionCacheScope } from './session-cache';
import { clearSessionLocalData } from './session-local-data';
import { hasSaved, onTaskSaved, savedParts, startTaskChange, taskChangeSent, tasksRead, tryChangeAgain, type TaskSave } from './task-saves';

const told = (t: any) => { const saves: TaskSave[] = []; t.after(onTaskSaved((save) => { saves.push(save); })); return saves; };
/** Whether "Try again" for a change from the beginning would still be sent: only while nothing later is known. */
const nothingKnown = async (thing = 'status') => {
  let asked = false;
  const send = tryChangeAgain('t1', thing, async () => { asked = true; return null; });
  await send();
  return asked;
};

test('an answer is shown whole when it is alone, and only its own part when another came since it was sent', (t) => {
  const saves = told(t);
  startTaskChange('t1', ['title']).saved({ fields: { title: 'A' }, row: { title: 'A', status: 'todo' } });
  assert.deepEqual(saves.pop()!.row, { title: 'A', status: 'todo' });
  for (const last of ['slow', 'later']) {
    const slow = startTaskChange('t1', ['status']), later = startTaskChange('t1', ['title']);
    const [first, second] = last === 'slow' ? [later, slow] : [slow, later];
    first.saved({ fields: { a: 1 }, row: { a: 1, b: 1 } });
    assert.equal(saves.pop()!.again, undefined);
    second.saved({ fields: { b: 2 }, row: { a: 0, b: 2 } });
    const save = saves.pop()!;
    assert.deepEqual([save.row, save.fields, save.again], [undefined, { b: 2 }, true]);
  }
  // Of the same thing the one made later stays.
  const old = startTaskChange('t1', ['title']);
  startTaskChange('t1', ['title']).saved({ fields: { title: 'New' } });
  old.saved({ fields: { title: 'Old' }, row: { title: 'Old' } });
  const save = saves.pop()!;
  assert.deepEqual([save.row, save.fields, save.again], [undefined, undefined, true]);
});

test('an answer older than a read that is shown gives only its own part', (t) => {
  const saves = told(t);
  const slow = startTaskChange('t1', ['status']);
  tasksRead(['t1', 't2'], taskChangeSent());
  slow.saved({ fields: { status: 'done' }, row: { status: 'done', title: 'Old' } });
  assert.deepEqual([saves[0]!.row, saves[0]!.fields], [undefined, { status: 'done' }]);
});

test('a failure is worth saying only while nothing later was made of the same thing', () => {
  const first = startTaskChange('t1', ['status']), other = startTaskChange('t1', ['title']), later = startTaskChange('t1', ['status']);
  assert.deepEqual([first.failed(), other.failed(), later.failed()], [false, true, true]);
});

test('"Try again" gives way to a later change that is on its way, and works again after its own failure', async () => {
  let sends = 0;
  const other = startTaskChange('t1', ['title']);
  const again = tryChangeAgain('t1', 'status', async () => { sends += 1; const own = startTaskChange('t1', ['status']); own.failed(); return { reason: 'No.' }; });
  await assert.rejects(again(), /No\./);
  await assert.rejects(again(), /No\./);
  const later = startTaskChange('t1', ['status']);
  await again();
  assert.equal(sends, 2);
  later.failed(); other.failed();
});

test('nothing is kept of a task once its changes are answered, nor of another session', async (t) => {
  t.after(() => setActiveSessionCacheScope(null));
  const saves = told(t);
  for (let i = 0; i < 3; i += 1) startTaskChange('t1', ['status']).saved();
  assert.equal(await nothingKnown(), true);
  for (const end of [() => clearSessionLocalData(), () => setActiveSessionCacheScope('another')]) {
    const again = tryChangeAgain('t1', 'status', async () => { throw new Error('sent'); });
    const slow = startTaskChange('t1', ['status']);
    await again();
    end();
    await assert.rejects(again(), /sent/, 'the change of the other session is not known');
    slow.saved({ fields: { status: 'done' } });
    assert.deepEqual(saves, []);
    assert.equal(startTaskChange('t1', ['status']).failed(), true);
  }
});

test('one field of the project or one label is put into what the task has now', () => {
  const label = { id: 'l1', name: 'Urgent', color: '#c00' };
  const task = { labels: [label], metadata: { paper: 'Coated', copies: '200' }, status: 'todo' };
  const save: TaskSave = { id: 't1', sent: 1, custom: { paper: 'Glossy' }, label: { ...label, on: false } };
  assert.deepEqual(savedParts(task, save), { metadata: { paper: 'Glossy', copies: '200' }, labels: [] });
  assert.equal(hasSaved(task, save), false);
  assert.equal(hasSaved({ ...task, ...savedParts(task, save) } as typeof task, save), true);
});
