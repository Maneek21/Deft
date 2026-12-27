import assert from 'node:assert/strict';
import test from 'node:test';
import { setActiveSessionCacheScope } from './session-cache';
import { clearSessionLocalData } from './session-local-data';
import { chosenNow, hasSaved, onItsWay, onTaskSaved, savedParts, startTaskChange, taskChangeSent, tasksRead, tryChangeAgain, type TaskSave } from './task-saves';

setActiveSessionCacheScope('test');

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
  t.after(() => setActiveSessionCacheScope('test'));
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

/** Lets what was answered reach whoever waits for it. */
const settled = () => new Promise((done) => { setImmediate(done); });

test('the changes of one task are sent one after the other, and one that a later change made pointless is not sent', async () => {
  const sends: string[] = [];
  const make = (id: string, thing: string, value: string) => {
    const own = startTaskChange(id, thing ? [thing] : []);
    const answer = own.send(async () => { sends.push(`${id} ${value}`); return value; });
    return { own, answer };
  };
  const first = make('t1', 'priority', 'done');
  assert.deepEqual(sends, ['t1 done'], 'the first goes at once');
  const between = make('t1', 'priority', 'in_review'), title = make('t1', 'title', 'New'), last = make('t1', 'priority', 'in_progress');
  const words = make('t1', '', 'a description'), more = make('t1', '', 'more of it');
  make('t2', 'status', 'done').own.saved();
  await settled();
  assert.deepEqual(sends, ['t1 done', 't2 done'], 'another task does not wait');
  first.own.failed();
  assert.equal(await between.answer, undefined);
  assert.equal(await title.answer, 'New');
  title.own.saved();
  assert.equal(await last.answer, 'in_progress');
  last.own.saved();
  await words.answer;
  assert.deepEqual(sends.slice(2), ['t1 New', 't1 in_progress', 't1 a description']);
  words.own.saved();
  await more.answer;
  more.own.saved();
  assert.equal(sends.length, 6, 'what names no thing is always sent');
});

test('a change waits for its answer and not only for its sending, and counts from when it is sent', async (t) => {
  const saves = told(t);
  const first = startTaskChange('t1', ['title']), second = startTaskChange('t1', ['status']);
  const answer = second.send(async () => 'sent');
  tasksRead(['t1'], taskChangeSent());
  first.saved({ row: { title: 'A' }, fields: { title: 'A' } });
  await answer;
  second.saved({ row: { title: 'A', status: 'done' }, fields: { status: 'done' } });
  assert.deepEqual(saves.map((save) => [save.row, save.again]), [[undefined, undefined], [{ title: 'A', status: 'done' }, undefined]]);
});

test('a change that is not answered holds the next one no longer than its time, whoever sends it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sends: string[] = [];
  const lost = startTaskChange('t1', ['title']);
  void lost.send(() => new Promise(() => {}));
  // It never asks for its turn.
  const silent = startTaskChange('t1', ['priority']);
  const next = startTaskChange('t1', ['status']);
  void next.send(async () => { sends.push('status'); });
  t.mock.timers.tick(14_999);
  await settled();
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual(sends, []);
  t.mock.timers.tick(15_000);
  await settled();
  assert.deepEqual(sends, ['status']);
  for (const own of [next, silent, lost]) own.failed();
});

test('a change made as the page goes away does not wait, and one that waits when the session ends is not sent', async () => {
  const sends: string[] = [];
  const first = startTaskChange('t1', ['title']), leaving = startTaskChange('t1', ['status']), waits = startTaskChange('t1', ['priority']);
  void leaving.send(async () => { sends.push('status'); }, true);
  assert.deepEqual(sends, ['status']);
  const answer = waits.send(async () => { sends.push('priority'); });
  clearSessionLocalData();
  first.failed(); leaving.failed();
  assert.equal(await answer, undefined);
  assert.deepEqual(sends, ['status']);
});

test('an answer that is not shown whole still brings the version of the task, never an older one', (t) => {
  const saves = told(t);
  const slow = startTaskChange('t1', ['status']);
  tasksRead(['t1'], taskChangeSent());
  slow.saved({ row: { updated_at: '2026-12-01T09:00:02.000Z' }, fields: { status: 'done' } });
  const shown = (updated_at: string) => savedParts({ labels: [], updated_at }, saves[0]!);
  assert.deepEqual(shown('2026-12-01T09:00:01.000Z'), { status: 'done', updated_at: '2026-12-01T09:00:02.000Z' });
  assert.deepEqual(shown('2026-12-01T09:00:03.000Z'), { status: 'done' });
});

test('a change names what its field may hold: what was read or answered last, and what was sent before it without an answer', (t) => {
  t.after(() => clearSessionLocalData());
  const make = (status: string, shown = 'todo') => { const own = startTaskChange('v1', ['status'], { change: { status }, shown: { status: shown } }); void own.send(async () => {}, true); return own; };
  const first = make('done'), second = make('in_review');
  assert.deepEqual([first.expected(), second.expected()], [{ status: ['todo'] }, { status: ['todo', 'done'] }]);
  // Answered: that is what the next one replaces, also when the screen still shows the one before.
  first.saved({ fields: { status: 'done' } });
  assert.deepEqual(second.expected(), { status: ['done'] });
  second.saved({ fields: { status: 'in_review' } });
  const third = make('backlog');
  assert.deepEqual(third.expected(), { status: ['in_review'] });
  // Lost: it may have arrived, or arrive later. Refused: it has not.
  third.failed(true);
  assert.deepEqual(third.expected(true), { status: ['in_review', 'backlog'] });
  const fourth = make('done');
  assert.deepEqual(fourth.expected(), { status: ['in_review', 'backlog'] });
  fourth.failed();
  assert.deepEqual(fourth.expected(true), { status: ['in_review', 'backlog'] });
  // A read that began later is what counts.
  tasksRead(['v1'], taskChangeSent());
  const fifth = make('done', 'cancelled');
  assert.deepEqual(fifth.expected(), { status: ['cancelled', 'backlog'] });
  fifth.saved();
  // Only the value that was named.
  assert.deepEqual(startTaskChange('v1', ['status'], { change: { status: 'todo' }, replaces: { status: ['done'] } }).expected(), { status: ['done'] });
});

test('fields of the project are named one by one; a list of values, a label and the description are not', () => {
  const own = startTaskChange('v2', ['title', 'metadata.paper', 'metadata.inks', 'description', 'label.l1'], {
    change: { title: 'A', description: 'x', metadata: { paper: 'Matt', inks: 'red' } }, shown: { title: 'B', description: 'y', metadata: { inks: ['red', 'blue'] } } });
  assert.deepEqual(own.expected(), { title: ['B'], metadata: { paper: [null] } });
  own.saved();
  assert.equal(startTaskChange('v2', ['status']).expected(), undefined, 'nothing is known of it');
});

test('every step of a status is sent, in the order they were made', async () => {
  const sends: string[] = [];
  const steps = ['in_progress', 'in_review', 'done'].map((status) => {
    const own = startTaskChange('v3', ['status'], { change: { status }, shown: { status: 'todo' } });
    void own.send(async () => { sends.push(`${status} for ${own.expected()!.status}`); });
    return own;
  });
  for (const own of steps) { await settled(); own.saved(); }
  assert.deepEqual(sends, ['in_progress for todo', 'in_review for in_progress', 'done for in_review']);
});

test('nothing is sent while nobody is signed in', async (t) => {
  t.after(() => setActiveSessionCacheScope('test'));
  setActiveSessionCacheScope(null);
  let sends = 0;
  for (const things of [['title'], ['status'], []]) assert.equal(await startTaskChange('t-none', things).send(async () => { sends += 1; return 1; }), undefined);
  assert.equal(sends, 0);
});

const A = '2026-12-01T09:00:01.000Z', B = '2026-12-01T09:00:02.000Z';
/** A status that is changed there and back, with the first still on its way. */
const thereAndBack = (id: string) => {
  const sent: unknown[] = [];
  const make = (status: string, name: string) => { const own = startTaskChange(id, ['status'], { change: { status }, shown: { status: 'todo' }, again: (replaces) => sent.push([name, replaces]) }); void own.send(async () => {}, true); return own; };
  return { there: make('done', 'there'), back: make('todo', 'back'), make, sent };
};

test('a change back that found nothing to do is sent again when the one before it is saved after all', (t) => {
  t.after(() => clearSessionLocalData());
  const { there, back, sent, make } = thereAndBack('b1');
  assert.deepEqual(chosenNow('b1', 'status'), { value: 'todo' });
  back.saved({ unchanged: true, fields: { status: 'todo' } });
  assert.deepEqual([chosenNow('b1', 'status'), onItsWay('b1', 'status')], [undefined, true]);
  const next = make('in_review', 'next');
  assert.deepEqual(next.expected(), { status: ['todo', 'done'] }, 'the first can still arrive');
  next.failed();
  const last = make('todo', 'last');
  last.saved({ unchanged: true, fields: { status: 'todo' } });
  there.saved({ row: { status: 'done', updated_at: B }, fields: { status: 'done' } });
  assert.deepEqual(sent, [['last', { status: ['done'] }]]);
  assert.equal(onItsWay('b1', 'status'), false);
});

test('it is not sent again when the first was written before it, was not written, or something later was made of it', (t) => {
  t.after(() => clearSessionLocalData());
  const crossed = thereAndBack('b2');
  crossed.back.saved({ row: { status: 'todo', updated_at: B }, fields: { status: 'todo' } });
  crossed.there.saved({ row: { status: 'done', updated_at: A }, fields: { status: 'done' } });
  const refused = thereAndBack('b3');
  refused.back.saved({ unchanged: true, fields: { status: 'todo' } });
  refused.there.failed();
  const later = thereAndBack('b4');
  later.back.saved({ unchanged: true, fields: { status: 'todo' } });
  const third = later.make('in_review', 'third');
  later.there.saved({ row: { status: 'done', updated_at: B }, fields: { status: 'done' } });
  assert.deepEqual(third.expected(), { status: ['done'] });
  assert.deepEqual([crossed.sent, refused.sent, later.sent], [[], [], []]);
});

test('what an answer says was not changed is no late write, thing by thing', (t) => {
  t.after(() => clearSessionLocalData());
  const sent: unknown[] = [];
  const make = (id: string, change: Record<string, unknown>) => {
    const own = startTaskChange(id, Object.keys(change).flatMap((field) => (field === 'metadata' ? ['metadata.paper'] : [field])), {
      change, shown: { assignee_id: 'mara', status: 'todo', metadata: { paper: 'Coated' } }, again: (replaces) => sent.push([id, replaces]),
    });
    void own.send(async () => {}, true);
    return own;
  };
  const answer = (at: string, values: Record<string, unknown>, ...unchanged_fields: string[]) => ({ row: { assignee_id: 'mara', metadata: { paper: 'Coated' }, status: 'todo', ...values, updated_at: at, unchanged_fields } });
  // A colleague chose the same as the first, after the change back.
  const theirs = [make('u1', { assignee_id: 'jonas' }), make('u1', { assignee_id: 'mara' })];
  theirs[1]!.saved(answer(A, {}, 'assignee_id'));
  theirs[0]!.saved(answer(B, { assignee_id: 'jonas' }, 'assignee_id'));
  const paper = [make('u2', { metadata: { paper: 'Matt' } }), make('u2', { metadata: { paper: 'Coated' } })];
  paper[1]!.saved(answer(A, {}, 'metadata.paper'));
  paper[0]!.saved(answer(B, { metadata: { paper: 'Matt' } }, 'metadata.paper'));
  assert.deepEqual(sent, []);
  // The first did change it, and what it did not change stays out of it.
  const own = [make('u3', { assignee_id: 'jonas', status: 'done' }), make('u3', { assignee_id: 'mara' }), make('u3', { status: 'todo' })];
  own[1]!.saved(answer(A, {}, 'assignee_id'));
  own[2]!.saved(answer(A, {}, 'status'));
  own[0]!.saved(answer(B, { assignee_id: 'jonas', status: 'done' }, 'status'));
  assert.deepEqual(sent, [['u3', { assignee_id: ['jonas'] }]]);
});
