import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { dateKeys } from '../../test/mounted/date-keys';
import {
  AT_T4, BEACON, EXPECTS, HALL, NOT_HERE, NOT_SAVED, ORIGIN, type Options, POSTER, PROJECT,
  REQUEST, SERVER, STATUSES, TASKS, TOGETHER, answer, answerExport, answers, boardReads, box,
  card, changed, column, comeBack, descriptionOf, dragFirstCard, dropOn, elsewhere, exportQuery,
  fileRow, goTo, h1, heading, hold, js, letGo, onServer, open, otherVersion, panelOf, panelReads,
  messages, refuseTask, sent, storeToken, task, typeAtEnd, unsaved, untilUnsaved, watchColumn, works,
} from '../../test/mounted/task-screens-harness';

const refuse = (page: any, refused: Record<string, unknown>) => page.evaluate((r: unknown) => { (window as any).__deftTestData.refused = r; }, refused);
const kept = (page: any, id = 't4') => page.evaluate((one: string) => (window as any).__deftTestData.tasks.find((row: any) => row.id === one), id);
const pick = async (page: any, field: string, value: string) => {
  await panelOf(page).getByRole('group', { name: field, exact: true }).getByRole('button').click();
  await page.getByRole('dialog', { name: field }).getByRole('button', { name: value, exact: true }).click();
};
const fieldOf = (page: any, field: string) => panelOf(page).getByRole('group', { name: field, exact: true });
const titleBox = (page: any) => panelOf(page).getByRole('textbox', { name: 'Task title' });
/** Opens the title for writing, with other words in it. */
const retitle = async (page: any, words: string) => {
  await heading(page, 'Saddle stitch and trim').click();
  await titleBox(page).fill(words);
};
const TITLE_NOT_SAVED = /This title is not saved\./;

test('a comment sent again after a lost answer carries the key of the first, and other words carry their own', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  // This server keeps every comment by its key, and the first answer to each never arrives.
  await page.evaluate(() => {
    const before = (window as any).__deftApiOverride;
    (window as any).__comments = [];
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      const all = (window as any).__comments;
      if (method !== 'POST' || bare !== '/api/tasks/t4/comments') return bare === '/api/tasks/t4/comments' ? { body: all.map(({ key, ...row }: any) => row) } : before(method, bare, full);
      const key = (window as any).__deftLastPostKey;
      const known = all.find((row: any) => key && row.key === key);
      if (known) return { status: 201, body: known };
      all.push({ key, id: `c${all.length}`, content: (window as any).__deftLastPost.content, user_id: 'u-priya', user_name: 'Priya Shah', user_avatar: null, created_at: '2026-12-01T09:00:00.000Z' });
      return 'network-error';
    };
  });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  for (let round = 1; round <= 5; round += 1) {
    await panel.getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type(round === 5 ? 'Round 4' : `Round ${round}`); // the last two are the same words, written twice
    await panel.getByRole('button', { name: 'Comment', exact: true }).click();
    await panel.getByText(NOT_SAVED).waitFor();
    await panel.getByRole('button', { name: 'Retry' }).click();
    await panel.getByText(NOT_SAVED).waitFor({ state: 'detached' });
    await page.waitForFunction((count: number) => document.querySelectorAll('[id^="task-comment-"]').length === count, round);
  }
  const keys: string[] = await page.evaluate(() => (window as any).__comments.map((row: any) => row.key));
  assert.equal(keys.length, 5, 'one comment for each one written');
  assert.equal(new Set(keys).size, 5);
});

test('a choice that is refused or lost is named with its reason, the field shows what is saved, and Try again saves it', async (t) => {
  const invalid = { status: 400, body: { error: 'Invalid status transition', code: 'INVALID_TRANSITION', current_status: 'backlog', requested_status: 'done', allowed_next_statuses: ['todo'] } };
  for (const [refused, reason] of [
    ['network-error', 'Check your connection and try again.'],
    [{ status: 500, body: { error: 'Failed to update task', code: 'INTERNAL_ERROR' } }, 'The server could not do it. Try again.'],
    [invalid, "A task in Backlog can't go straight to Done. It can go to To Do."],
  ] as const) {
    const { page, errors } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': refused } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await pick(page, 'Status', 'Done');
    await messages(page).getByText(`Status “Done” was not saved. ${reason}`).waitFor();
    await fieldOf(page, 'Status').getByText('To Do').waitFor();
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await messages(page).getByText(`“Try again” did not work. ${reason}`).waitFor();
    await works(page);
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await fieldOf(page, 'Status').getByText('Done').waitFor();
    assert.equal((await kept(page)).status, 'done');
    assert.equal(await messages(page).getByText('was not saved').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a later choice of the same field takes the place of the one that was not saved', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Repeats', 'Weekly');
  await messages(page).getByText('Repeats “Weekly” was not saved.').waitFor();
  await panelOf(page).getByRole('group', { name: 'Size', exact: true }).getByRole('button', { name: 'XL', exact: true }).click();
  await messages(page).getByText('Size “XL” was not saved.').waitFor();
  await works(page);
  await panelOf(page).getByRole('group', { name: 'Size', exact: true }).getByRole('button', { name: 'S', exact: true }).click();
  await messages(page).getByText('Size saved.').waitFor();
  assert.equal(await messages(page).getByText('Size “XL”').count(), 0, 'nothing offers the older choice any more');
  assert.equal(await messages(page).getByText('Repeats “Weekly” was not saved.').count(), 1);
});

test('a change the server holds already, because only its answer was lost, is no refusal', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await retitle(page, 'Saddle stitch by Friday');
  await titleBox(page).press('Enter');
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await page.evaluate(() => { (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').title = 'Saddle stitch by Friday'; });
  await refuse(page, { 'PATCH /api/tasks/t4': { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } } });
  await panelOf(page).getByRole('button', { name: 'Try again' }).click();
  await heading(page, 'Saddle stitch by Friday').waitFor();
  assert.equal(await panelOf(page).getByText(TITLE_NOT_SAVED).count(), 0);
});

test('a title that is refused or lost stays in the box with its reason, and Try again saves it', async (t) => {
  const sentence = 'Only Mara can rename this task';
  for (const [refused, reason] of [['network-error', 'Check your connection and try again.'], [{ status: 403, body: { error: sentence, code: 'FORBIDDEN' } }, `${sentence}.`]] as const) {
    const { page, errors } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': refused } });
    await retitle(page, 'Saddle stitch by Friday');
    await titleBox(page).press('Enter');
    await panelOf(page).getByRole('alert').getByText(`This title is not saved. ${reason}`).waitFor();
    assert.equal(await titleBox(page).inputValue(), 'Saddle stitch by Friday');
    // A read in the background leaves it alone.
    await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4' }));
    await page.waitForTimeout(100);
    assert.equal(await titleBox(page).inputValue(), 'Saddle stitch by Friday');
    await works(page);
    await panelOf(page).getByRole('button', { name: 'Try again' }).click();
    await heading(page, 'Saddle stitch by Friday').waitFor();
    assert.equal((await kept(page)).title, 'Saddle stitch by Friday');
    assert.deepEqual(errors, []);
  }
});

test('a title that is not saved when the task is closed or another one opened is kept in a message', async (t) => {
  for (const leave of ['close', 'another']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await retitle(page, 'Saddle stitch by Friday');
    if (leave === 'close') await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    else await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
    await messages(page).getByText('The title “Saddle stitch by Friday” was not saved. Check your connection and try again.').waitFor();
    await works(page);
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
    assert.equal((await kept(page)).title, 'Saddle stitch by Friday');
    if (leave === 'close') assert.equal(await panelOf(page).count(), 0, 'the closed task stays closed');
    else assert.equal(await heading(page, 'Print run on Press 2').count(), 1, 'the other task stays open');
  }
});

test('Escape in the title saves nothing, and takes back what was saved while it was typed', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await retitle(page, 'Something else');
  await titleBox(page).press('Escape');
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForTimeout(700);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  assert.equal(await panelOf(page).count(), 1, 'the task stays open');

  await retitle(page, 'Half a new');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.title === 'Half a new');
  await titleBox(page).press('Escape');
  await heading(page, 'Saddle stitch and trim').waitFor();
  assert.equal((await kept(page)).title, 'Saddle stitch and trim');

  // Also while that save is still on its way.
  await hold(page, 'PATCH /api/tasks/t4');
  await retitle(page, 'Half another');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.title === 'Half another');
  await titleBox(page).press('Escape');
  await letGo(page);
  await heading(page, 'Saddle stitch and trim').waitFor();
  assert.equal((await kept(page)).title, 'Saddle stitch and trim');
});

test('Enter saves the title at once, and leaving the page sends what still waits', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await retitle(page, 'Saddle stitch by Friday');
  const waited = Date.now();
  await titleBox(page).press('Enter');
  await heading(page, 'Saddle stitch by Friday').waitFor();
  assert.ok(Date.now() - waited < 450, 'it does not wait for the pause in typing');
  await heading(page, 'Saddle stitch by Friday').click();
  await titleBox(page).fill('Saddle stitch by Monday');
  const title = await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); return (window as any).__deftLastPatch.title; });
  assert.equal(title, 'Saddle stitch by Monday');
});

test('Enter that takes over a word from an input method does not close the title', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await retitle(page, 'Saddle にほん');
  for (const how of [{ isComposing: true }, { keyCode: 229 }]) {
    await titleBox(page).evaluate((box: Element, init: object) => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })), how);
    assert.equal(await titleBox(page).count(), 1);
    assert.equal(await titleBox(page).evaluate((box: Element) => box === document.activeElement), true);
  }
  await titleBox(page).press('Enter');
  await heading(page, 'Saddle にほん').waitFor();
});

test('an open task that is part of a change of many shows the change', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await fieldOf(page, 'Status').getByText('To Do').waitFor();
  await page.evaluate(() => {
    (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status = 'in_progress';
    (window as any).__deftDeliver('task:bulk_updated', { task_ids: ['t3', 't4'], project_id: 'p1', changed_fields: ['status'] });
  });
  await fieldOf(page, 'Status').getByText('In Progress').waitFor();
});

const dialogOf = (page: any, name: string) => page.getByRole('dialog', { name });

test('the question before deleting a task names its subtasks and says that they stay', async (t) => {
  const parent = { ...TASKS[0]!, subtask_count: 2, subtasks: [task(9, 'Fold the cover', 'todo'), task(10, 'Order staples', 'done')] };
  const { page } = await open(t, { at: AT_T4, tasks: [parent, ...TASKS.slice(1)] });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await panelOf(page).getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialogOf(page, 'Delete this task?').getByText('"Saddle stitch and trim" will be deleted for everyone. Its 2 subtasks stay and become tasks of their own: "Fold the cover", "Order staples". This cannot be undone.').waitFor();
  await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await sent(page, 'DELETE', '/api/tasks/t4'), 0);

  // A task without any says nothing of them; a refusal says why.
  await refuse(page, { 'DELETE /api/tasks/t3': { status: 403, body: { error: 'Only the person who made this task, its assignee, or an owner or admin can delete it', code: 'FORBIDDEN' } } });
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
  await panelOf(page).getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialogOf(page, 'Delete this task?').getByText('"Print run on Press 2" will be deleted for everyone. This cannot be undone.').waitFor();
  await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
  await messages(page).getByText('The task was not deleted. Only the person who made this task, its assignee, or an owner or admin can delete it.').waitFor();
});

test('the question before deleting several tasks is in plain words, and a refused change of many says why', async (t) => {
  const tasks = [{ ...TASKS[0]!, subtask_count: 2 }, { ...TASKS[1]!, subtask_count: 1 }, TASKS[2]!];
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', tasks, refused: {
    'PATCH /api/tasks/bulk': { status: 400, body: { error: 'Cannot move every selected task to in_review', code: 'INVALID_STATUS_TRANSITION' } },
  } });
  const select = async () => {
    for (const name of ['Saddle stitch and trim', 'Print run on Press 2']) await page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
  };
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await select();
  const bar = page.getByRole('region', { name: 'Selected tasks' });
  await bar.getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Delete selected tasks' }).click();
  const question = dialogOf(page, 'Delete 2 tasks?');
  await question.getByText('They will be deleted for everyone. Their 3 subtasks stay and become tasks of their own. This cannot be undone.').waitFor();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await bar.getByRole('button', { name: 'Status' }).click();
  await page.getByRole('menuitem', { name: 'In Review' }).click();
  await dialogOf(page, 'Change task status').getByRole('button', { name: 'Apply change' }).click();
  await messages(page).getByText("The change was not saved. At least one of these tasks can't go there from its status now. Nothing was changed.").waitFor();
});

test('the message about a refused change of several tasks goes with the same change saved, not with another one', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', refused: { 'PATCH /api/tasks/bulk': { status: 500, body: { error: 'Unavailable' } } } });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  const bar = page.getByRole('region', { name: 'Selected tasks' });
  const change = async (field: string, value: string, names = ['Saddle stitch and trim', 'Print run on Press 2']) => {
    if (await bar.count() === 0) {
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      for (const name of names) await page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
    }
    await bar.getByRole('button', { name: field }).click();
    await page.getByRole('menuitem', { name: value }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Apply change' }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  };
  const refusal = messages(page).getByText('The change was not saved.');
  await change('Status', 'In Review');
  await refusal.waitFor();
  await works(page);
  await change('Priority', 'High');
  await bar.waitFor({ state: 'detached' });
  assert.equal(await refusal.count(), 1);
  await change('Status', 'In Review', ['Print run on Press 2', 'Saddle stitch and trim']);
  await refusal.waitFor({ state: 'detached', timeout: 3_000 });
});

test('a start date is cleared with a button beside it, like the due date', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0]!, start_date: '2026-12-10T00:00:00.000Z' }, ...TASKS.slice(1)] });
  await panelOf(page).getByRole('button', { name: 'Clear start date' }).click();
  await panelOf(page).getByRole('button', { name: 'Set start date' }).waitFor();
  assert.equal((await kept(page)).start_date, null);
  assert.equal(await panelOf(page).getByRole('button', { name: 'Clear start date' }).count(), 0);
});

test('the history writes dates and names as people read them, and never an id', async (t) => {
  const line = (id: string, action: string, field: string | null, old_value: string | null, new_value: string | null) =>
    ({ id, action, field, old_value, new_value, user_name: 'Priya Shah', user_kind: 'human', created_at: '2026-12-01T09:00:00.000Z' });
  const { page } = await open(t, { at: AT_T4, answers: {
    'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }, { id: 'l2', name: 'Print', color: '#00c' }],
    'GET /api/tasks/t4/activity': [
      line('a1', 'due_date_changed', 'due_date', null, '2026-12-31T00:00:00.000Z'),
      line('a2', 'start_date_changed', 'start_date', '2026-12-10T00:00:00.000Z', null),
      line('a3', 'labels_changed', 'labels', 'l1', 'l1,l2'),
      line('a4', 'labels_changed', 'labels', '', '6b1f0c1e-gone'),
      line('a5', 'label_added', 'labels', null, 'l2'),
      line('a6', 'assigned', 'assignee_id', null, '9d3c-gone'),
      line('a7', 'estimation_changed', 'estimation', 's', 'xl'),
      line('a8', 'parent_deleted', null, null, null),
      line('a9', 'added_an_assignee', null, null, 'u-ben'),
      line('a10', 'removed_an_assignee', null, 'u-ben', null),
      line('a11', 'removed_an_assignee', null, '9d3c-gone', null),
    ],
    'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }, { id: 'u-ben', name: 'Ben Okafor', avatar_url: null, kind: 'human' }],
  } });
  await panelOf(page).getByRole('tab', { name: 'Activity' }).click();
  await panelOf(page).getByText('added the label Print').waitFor();
  const words = (await panelOf(page).getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
  for (const said of [
    'changed Due date: none → Dec 31, 2026', 'changed Start date: Dec 10, 2026 → none', 'changed Labels: Urgent → Urgent, Print', 'changed Labels: none → another label',
    'changed Assignee: none → someone else', 'changed Size: S → XL', 'deleted the task this was a subtask of',
    'added Ben Okafor as an additional assignee', 'removed Ben Okafor as an additional assignee', 'removed someone else as an additional assignee',
  ]) assert.ok(words.includes(said), `${said} in ${words}`);
  assert.doesNotMatch(words, /T00:00|gone|l1|l2|u-ben/);
});

test('a saved view is deleted only after the question', async (t) => {
  const { page } = await open(t, { answers: { 'GET /api/tasks/saved-views': [{ id: 'v1', name: 'Press week', user_id: 'u-priya', is_shared: true, config: {} }] } });
  const press = async () => {
    await page.getByRole('button', { name: /^Views/ }).click();
    await page.getByRole('button', { name: 'Delete Press week' }).click();
  };
  await press();
  await dialogOf(page, 'Delete this view?').getByText('"Press week" will be deleted for everyone. The tasks in it stay. This cannot be undone.').waitFor();
  await dialogOf(page, 'Delete this view?').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await sent(page, 'DELETE', '/api/tasks/saved-views/v1'), 0);
  await press();
  await dialogOf(page, 'Delete this view?').getByRole('button', { name: 'Delete view' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.method === 'DELETE' && call.path === '/api/tasks/saved-views/v1'));
});

test('the title of a new subtask keeps every letter typed without a pause', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4 });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Subtasks/ }).click();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  const title = panel.getByRole('textbox', { name: 'Subtask title' });
  await title.click();
  const text = 'abcdefghij'.repeat(15);
  // Between the letters React draws the last one, and nothing it left for later gets its turn.
  await page.evaluate(async (letters: string) => {
    for (const letter of letters) {
      document.execCommand('insertText', false, letter);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    }
  }, text);
  assert.equal(await title.inputValue(), text);
  assert.deepEqual(errors, []);
});

test('a refused subtask status, dependency or label says why', async (t) => {
  const CYCLE = { status: 400, body: { error: 'Would create a circular dependency', code: 'DEPENDENCY_CYCLE' } };
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page } = await open(t, { at: AT_T4, tasks: [{ ...TASKS[0]!, subtasks: [child] }, ...TASKS.slice(1)], refused: {
    'PATCH /api/tasks/t9': { status: 400, body: { error: 'Invalid status transition', code: 'INVALID_TRANSITION', current_status: 'cancelled', requested_status: 'done', allowed_next_statuses: ['backlog', 'todo', 'in_progress'] } },
    'POST /api/tasks/t4/dependencies': CYCLE,
    'POST /api/projects/p1/tasks': 'network-error',
  }, unlisted: [child], answers: { 'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }] } });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Subtasks/ }).click();
  await panel.getByRole('button', { name: 'Complete Fold the cover' }).click();
  await panel.getByText("Subtask status was not saved. A task in Cancelled can't go straight to Done. It can go to Backlog, To Do or In Progress.").waitFor();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await panel.getByRole('textbox', { name: 'Subtask title' }).fill('Trim it');
  await page.keyboard.press('Enter');
  await messages(page).getByText('The subtask was not added. Check your connection and try again.').waitFor();
  assert.equal(await panel.getByRole('textbox', { name: 'Subtask title' }).inputValue(), 'Trim it');
  // Once it is added, nothing says any longer that it was not.
  await refuse(page, { 'POST /api/tasks/t4/dependencies': CYCLE });
  await panel.getByRole('textbox', { name: 'Subtask title' }).press('Enter');
  await messages(page).getByText('The subtask was not added.').waitFor({ state: 'detached' });

  await panel.getByRole('tab', { name: /^Dependencies/ }).click();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await panel.getByRole('textbox', { name: 'Search tasks by title or ID' }).fill('FEST-3');
  await panel.getByRole('button', { name: /Print run on Press 2/ }).click();
  await messages(page).getByText('The dependency was not added. These tasks would then wait for each other.').waitFor();
  await works(page);
  await panel.getByRole('button', { name: /Print run on Press 2/ }).click();
  await messages(page).getByText('The dependency was not added.').waitFor({ state: 'detached' });

  await refuse(page, { 'POST /api/tasks/t4/labels': 'network-error' });
  await panel.getByRole('button', { name: 'Label', exact: true }).click();
  await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
  await messages(page).getByText('The label “Urgent” was not added. Check your connection and try again.').waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Remove Urgent' }).count(), 0);
  await works(page);
  await messages(page).getByRole('button', { name: 'Try again' }).click();
  await panel.getByRole('button', { name: 'Remove Urgent' }).waitFor();
});

test('on a phone the status box of a subtask holds every status whole', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'cancelled'), parent_task_id: 't4' };
  const { page } = await open(t, { at: AT_T4, width: 390, touch: true, tasks: [{ ...TASKS[0]!, subtasks: [child] }, ...TASKS.slice(1)] });
  await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
  const [needs, has] = await panelOf(page).getByLabel('Status of Fold the cover').evaluate((select: HTMLSelectElement) => {
    const style = getComputedStyle(select);
    const pen = document.createElement('canvas').getContext('2d')!;
    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    // The arrow of the select takes about 20 px.
    return [Math.max(...['Backlog', 'In Progress', 'In Review', 'Cancelled'].map((word) => pen.measureText(word).width)) + 20, select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)];
  });
  assert.ok(needs <= has, `${needs} px of words in ${has}`);
});

const again = (page: any) => messages(page).getByRole('button', { name: 'Try again' }).click();
/** To another task and back to the first, each on the screen. */
const thereAndBack = async (page: any) => {
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
  await goTo(page, AT_T4);
  await heading(page, 'Saddle stitch and trim').waitFor();
};

test('Try again after another task was opened and this one again shows what it saved, in the task and in its card', async (t) => {
  const label = { id: 'l1', name: 'Urgent', color: '#c00' };
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error', 'POST /api/tasks/t4/labels': 'network-error' }, answers: { 'GET /api/tasks/labels': [label] } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await thereAndBack(page);
  await works(page);
  await again(page);
  await fieldOf(page, 'Status').getByText('Done').waitFor();
  await column(page, 'done').locator('[data-task-card="t4"]').waitFor();

  await refuse(page, { 'PATCH /api/tasks/t4': 'network-error' });
  await retitle(page, 'Saddle stitch by Friday');
  await titleBox(page).press('Enter');
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await thereAndBack(page);
  await works(page);
  await again(page);
  await heading(page, 'Saddle stitch by Friday').waitFor();
  await page.locator('[data-task-card="t4"]').getByText('Saddle stitch by Friday').first().waitFor();
  assert.deepEqual(errors, []);
});

test('Try again on a label after another task was opened and this one again shows the label', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'POST /api/tasks/t4/labels': 'network-error' }, answers: { 'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }] } });
  await panelOf(page).getByRole('button', { name: 'Label', exact: true }).click();
  await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
  await messages(page).getByText('The label “Urgent” was not added.').waitFor();
  await page.keyboard.press('Escape');
  await thereAndBack(page);
  await works(page);
  await again(page);
  await panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor();
});

test('Try again after the task was closed tells the list and reads nothing', async (t) => {
  for (const offline of [false, true]) {
    const { page } = await open(t, { at: AT_T4, keeps: true, offline, tasks: [TOGETHER, ...TASKS.slice(1)], refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await pick(page, 'Status', 'Done');
    await messages(page).getByText('Status “Done” was not saved.').waitFor();
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await panelOf(page).waitFor({ state: 'detached' });
    await works(page);
    const before = await panelReads(page);
    await again(page);
    await column(page, 'done').locator('[data-task-card="t4"]').waitFor();
    // Longer than the panel waits for the server to tell of its own change.
    await page.waitForTimeout(1700);
    assert.deepEqual(await panelReads(page), before);
    assert.equal(await panelOf(page).count(), 0);
  }
});

test('Try again while another task is open tells the list, and leaves the open one alone', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
  await works(page);
  await again(page);
  await column(page, 'done').locator('[data-task-card="t4"]').waitFor();
  assert.equal(await heading(page, 'Print run on Press 2').count(), 1);
  await fieldOf(page, 'Status').getByText('In Progress').waitFor();
});

test('a field of the project that is not saved shows the saved value again, and Try again saves it', async (t) => {
  const customFields = [{ id: 'paper', label: 'Paper', type: 'text' }, { id: 'copies', label: 'Copies', type: 'number' }, { id: 'proof', label: 'Proof by', type: 'date' }, { id: 'press', label: 'Press contact', type: 'user' }];
  const metadata = { paper: 'Coated', copies: 200, proof: null, press: null };
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, customFields, tasks: [{ ...TASKS[0]!, metadata }, ...TASKS.slice(1)], refused: { 'PATCH /api/tasks/t4': 'network-error' },
    answers: { 'GET /api/members': [{ id: 'u-mara', name: 'Mara Lind', avatar_url: null, kind: 'human' }] } });
  const field = (name: string) => panelOf(page).getByLabel(name, { exact: true });
  for (const [name, typed, saved] of [['Paper', 'Uncoated', 'Coated'], ['Copies', '350', '200']] as const) {
    await field(name).fill(typed);
    await field(name).blur();
    await messages(page).getByText(`${name} “${typed}” was not saved.`).waitFor();
    assert.equal(await field(name).inputValue(), saved);
  }
  // Leaving a field as it is sends nothing, so the message keeps its offer.
  const sentSoFar = await sent(page, 'PATCH', '/api/tasks/t4');
  await field('Paper').focus();
  await field('Paper').blur();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), sentSoFar);

  await field('Proof by').fill('2026-12-31');
  await messages(page).getByText('Proof by “Dec 31, 2026” was not saved.').waitFor();
  assert.equal(await field('Proof by').inputValue(), '');
  await field('Press contact').selectOption('u-mara');
  await messages(page).getByText('Press contact “Mara Lind” was not saved.').waitFor();
  assert.equal(await field('Press contact').inputValue(), '');
  assert.doesNotMatch(await messages(page).innerText(), /u-mara|2026-12-31/);

  await works(page);
  await messages(page).locator('[data-toast]').filter({ hasText: 'Paper' }).getByRole('button', { name: 'Try again' }).click();
  await page.waitForFunction(() => (document.querySelector('[aria-label="Paper"]') as HTMLInputElement).value === 'Uncoated');
  assert.deepEqual(errors, []);
});

test('a title that was not saved is given up when the box is emptied', async (t) => {
  for (const [when, leave] of [['after', 'close'], ['after', 'another'], ['during', 'close']] as const) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    // Emptied once the save has failed, or while it is on its way.
    if (when === 'during') await hold(page, 'PATCH /api/tasks/t4');
    await retitle(page, 'Saddle stitch by Friday');
    if (when === 'during') await page.waitForFunction(() => (window as any).__deftLastPatch?.title);
    else await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    await titleBox(page).fill('');
    if (when === 'during') { await letGo(page); await page.waitForTimeout(100); }
    assert.equal(await panelOf(page).getByText(TITLE_NOT_SAVED).count(), 0);
    assert.equal(await panelOf(page).getByRole('button', { name: 'Try again' }).count(), 0);
    if (leave === 'close') await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    else await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
    await page.waitForTimeout(200);
    assert.equal(await messages(page).getByText('was not saved').count(), 0);
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
  }
});

test('the question before deleting several tasks does not count a subtask that is selected itself', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', tasks: [{ ...TASKS[0]!, subtask_count: 2 }, child, TASKS[1]!] });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  const select = (name: string) => page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
  const ask = async () => {
    await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'More' }).click();
    await page.getByRole('button', { name: 'Delete selected tasks' }).click();
    return dialogOf(page, 'Delete 2 tasks?');
  };
  await select('Saddle stitch and trim');
  await select('Fold the cover');
  const question = await ask();
  await question.getByText('They will be deleted for everyone. Their subtask stays and becomes a task of its own. This cannot be undone.').waitFor();
  await question.getByRole('button', { name: 'Cancel' }).click();
  // Without its parent it is a task like another.
  await select('Saddle stitch and trim');
  await select('Print run on Press 2');
  await (await ask()).getByText('They will be deleted for everyone. This cannot be undone.').waitFor();
});

test('while a task or a view is being deleted, deleting it again does nothing', async (t) => {
  const { page } = await open(t, { at: AT_T4, answers: { 'GET /api/tasks/saved-views': [{ id: 'v1', name: 'Press week', user_id: 'u-priya', is_shared: true, config: {} }] } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const twice = async (path: string, title: string, confirm: string, press: () => Promise<void>) => {
    await hold(page, `DELETE ${path}`);
    await press();
    await dialogOf(page, title).getByRole('button', { name: confirm }).click();
    await dialogOf(page, title).waitFor({ state: 'detached' });
    await press();
    await page.waitForTimeout(200);
    assert.equal(await dialogOf(page, title).count(), 0);
    await letGo(page);
    await page.waitForTimeout(200);
    assert.equal(await sent(page, 'DELETE', path), 1);
    assert.equal(await messages(page).getByText('was not deleted').count(), 0);
  };
  await twice('/api/tasks/saved-views/v1', 'Delete this view?', 'Delete view', async () => {
    await page.getByRole('button', { name: /^Views/ }).click();
    await page.getByRole('button', { name: 'Delete Press week' }).click();
  });
  await twice('/api/tasks/t4', 'Delete this task?', 'Delete task', async () => {
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
  });
  await panelOf(page).waitFor({ state: 'detached' });
});

test('who deletes the open task is told that it was deleted, whether the live word or the answer comes first', async (t) => {
  for (const wordFirst of [true, false]) {
    const { page, errors } = await open(t, { at: AT_T4 });
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (wordFirst) await hold(page, 'DELETE /api/tasks/t4');
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
    if (wordFirst) {
      await dialogOf(page, 'Delete this task?').waitFor({ state: 'detached' });
      await page.evaluate(() => (window as any).__deftDeliver('task:deleted', { id: 't4' }));
      await panelOf(page).waitFor({ state: 'detached' });
      await letGo(page);
    }
    await messages(page).getByText('FEST-4 was deleted.').waitFor();
    await panelOf(page).waitFor({ state: 'detached' });
    assert.equal(await messages(page).getByText('is no longer available').count(), 0, String(wordFirst));
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('task')), null);
    assert.deepEqual(errors, []);
  }
});

test('a task that was not deleted can be deleted again', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'DELETE /api/tasks/t4': 'network-error' } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const remove = async () => {
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
  };
  await remove();
  await messages(page).getByText('The task was not deleted. Check your connection and try again.').waitFor();
  await works(page);
  await remove();
  await panelOf(page).waitFor({ state: 'detached' });
});

test('the history says that an agent commented, and has a plain line for a field it does not know', async (t) => {
  const line = (id: string, action: string, field: string | null, old_value: string | null, new_value: string | null) =>
    ({ id, action, field, old_value, new_value, user_name: 'Claude', user_kind: 'agent', created_at: '2026-12-01T09:00:00.000Z' });
  const { page } = await open(t, { at: AT_T4, answers: { 'GET /api/tasks/t4/activity': [
    line('a1', 'commented', 'comment', null, '7f0c-comment'),
    line('a2', 'field_changed', 'press_slot', 'slot-1', 'slot-2'),
    line('a3', 'created', 'template', null, '7f0c-template'),
    line('a4', 'field_changed', 'assignee', null, 'Mara Lind'),
    line('a5', 'field_changed', 'assignee', '7f0c-person', null),
    line('a6', 'field_changed', 'label', null, 'Urgent'),
  ], 'GET /api/members': [{ id: 'u-mara', name: 'Mara Lind', avatar_url: null, kind: 'human' }] } });
  await panelOf(page).getByRole('tab', { name: 'Activity' }).click();
  await panelOf(page).getByText('changed Labels').waitFor();
  const words = (await panelOf(page).getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
  for (const said of ['commented', 'updated this task', 'created this task', 'changed Assignee: none → Mara Lind', 'changed Assignee: someone else → none', 'changed Labels: none → Urgent']) assert.ok(words.includes(said), `${said} in ${words}`);
  assert.doesNotMatch(words, /7f0c|slot|comment:|template/);
});

test('the start date is its own calendar day west of UTC, as shown and as edited', async (t) => {
  for (const zone of ['America/Los_Angeles', 'Asia/Kolkata']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, zone, tasks: [{ ...TASKS[0]!, start_date: '2026-12-10T00:00:00.000Z' }, ...TASKS.slice(1)] });
    const button = panelOf(page).getByRole('button', { name: 'Start date, Dec 10, 2026' });
    await button.getByText('Dec 10, 2026').waitFor();
    const input = button.locator('xpath=following-sibling::input');
    assert.equal(await input.inputValue(), '2026-12-10');
    await input.fill('2026-12-14', { force: true });
    await panelOf(page).getByRole('button', { name: 'Start date, Dec 14, 2026' }).waitFor();
    assert.equal((await kept(page)).start_date, '2026-12-14');
  }
});

test('the names of labels are read once for a history, and again for a label it did not name before', async (t) => {
  const line = (id: string, field: string, new_value: string) =>
    ({ id, action: `${field}_changed`, field, old_value: null, new_value, user_name: 'Priya Shah', user_kind: 'human', created_at: '2026-12-01T09:00:00.000Z' });
  const lines = [line('a1', 'labels', 'l1'), line('a2', 'labels', 'gone')];
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [TOGETHER, ...TASKS.slice(1)], answers: {
    'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }, { id: 'l2', name: 'Print', color: '#00c' }], 'GET /api/tasks/t4/activity': lines,
  } });
  await panelOf(page).getByRole('tab', { name: 'Activity' }).click();
  await panelOf(page).getByText('Urgent').waitFor();
  await panelOf(page).getByText('another label').waitFor();
  const reads = await sent(page, 'GET', '/api/tasks/labels');
  const grow = (all: unknown[]) => page.evaluate((rows: unknown) => { (window as any).__deftTestData.answers['GET /api/tasks/t4/activity'] = rows; }, all);
  await grow([line('a3', 'priority', 'p0'), ...lines]);
  await pick(page, 'Priority', 'P0 — Urgent');
  await panelOf(page).getByText('P0 (Critical)').waitFor();
  await page.waitForTimeout(200);
  assert.equal(await sent(page, 'GET', '/api/tasks/labels'), reads);
  await grow([line('a4', 'labels', 'l2'), line('a3', 'priority', 'p0'), ...lines]);
  await pick(page, 'Priority', 'P3 — Low');
  await panelOf(page).getByText('Print', { exact: true }).waitFor();
  assert.equal(await sent(page, 'GET', '/api/tasks/labels'), reads + 1);
});

const URGENT = { id: 'l1', name: 'Urgent', color: '#c00' };
const PAPER = [{ id: 'paper', label: 'Paper', type: 'text' }];
const T4_LOST = { 'PATCH /api/tasks/t4': 'network-error', 'POST /api/tasks/t4/labels': 'network-error' };
/** One change of each kind: how it is made on t4, the message when it is not saved, and how the open task shows it. */
const CHANGES: Record<string, { make: (page: any) => Promise<void>; said: string; shown: (page: any) => Promise<unknown> }> = {
  title: {
    make: async (page) => { await retitle(page, 'Saddle stitch by Friday'); await titleBox(page).press('Enter'); await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor(); },
    said: 'The title “Saddle stitch by Friday” was not saved.',
    shown: (page) => heading(page, 'Saddle stitch by Friday').waitFor(),
  },
  status: {
    make: (page) => pick(page, 'Status', 'Done'),
    said: 'Status “Done” was not saved.',
    shown: (page) => fieldOf(page, 'Status').getByText('Done').waitFor(),
  },
  'custom field': {
    make: async (page) => { await panelOf(page).getByLabel('Paper', { exact: true }).fill('Uncoated'); await panelOf(page).getByLabel('Paper', { exact: true }).blur(); },
    said: 'Paper “Uncoated” was not saved.',
    shown: (page) => page.waitForFunction(() => (document.querySelector('[aria-label="Paper"]') as HTMLInputElement | null)?.value === 'Uncoated'),
  },
  label: {
    make: async (page) => {
      await panelOf(page).getByRole('button', { name: 'Label', exact: true }).click();
      await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
      await messages(page).getByText('was not added').waitFor();
      await page.keyboard.press('Escape');
    },
    said: 'The label “Urgent” was not added.',
    shown: (page) => panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor(),
  },
};
const openLost = async (t: any, extra: Options = {}) => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, customFields: PAPER, refused: T4_LOST, answers: { 'GET /api/tasks/labels': [URGENT] }, ...extra });
  await heading(page, 'Saddle stitch and trim').waitFor();
  return { page, errors };
};
const closeTask = async (page: any) => {
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await panelOf(page).waitFor({ state: 'detached' });
};
test('a change that failed is not asked about any more once its project is deleted, and is not offered again', async (t) => {
  const sentence = "This project has been deleted. Its tasks can't be changed, and no new ones can be added.";
  const gone = { status: 409, body: { error: sentence, code: 'PROJECT_DELETED' } };
  const deleted = { 'PATCH /api/tasks/t4': gone, 'POST /api/tasks/t4/labels': gone };
  const refusedForGood = async (page: any) => {
    await messages(page).getByText(sentence).waitFor();
    assert.equal(await messages(page).locator('[data-toast]').count(), 1);
    assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
    await untilUnsaved(page, []);
  };
  for (const { make, said } of Object.values(CHANGES)) {
    const { page, errors } = await openLost(t);
    await make(page);
    if (said.startsWith('The title')) await closeTask(page);
    await messages(page).getByText(said).waitFor();
    await untilUnsaved(page, ['task t4']);
    await refuse(page, deleted);
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await refusedForGood(page);
    assert.deepEqual(errors, []);
  }
  const { page } = await openLost(t, { refused: deleted });
  await CHANGES.label!.make(page);
  await refusedForGood(page);

  // The table, whose box keeps the words.
  const table = await retitleInTable(t, { refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await messages(table.page).getByText('was not saved').waitFor();
  await refuse(table.page, deleted);
  await table.field.fill('Trim on Friday');
  await table.field.press('Enter');
  await refusedForGood(table.page);
});

const openT3 = async (page: any) => {
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
};
const cardOfT4 = (page: any) => page.locator('[data-task-card="t4"]');

for (const [kind, change] of Object.entries(CHANGES)) {
  test(`Try again on a ${kind} shows in the task that was closed and opened again`, async (t) => {
    for (const offline of [false, true]) {
      const { page, errors } = await openLost(t, { offline });
      await change.make(page);
      await closeTask(page);
      await messages(page).getByText(change.said).waitFor();
      await goTo(page, AT_T4);
      await heading(page, 'Saddle stitch and trim').waitFor();
      await works(page);
      await again(page);
      await change.shown(page);
      assert.deepEqual(errors, []);
    }
  });

  test(`Try again on a ${kind} shows in a task that opens before the answer`, async (t) => {
    const { page, errors } = await openLost(t);
    await change.make(page);
    await openT3(page);
    await messages(page).getByText(change.said).waitFor();
    await works(page);
    await hold(page, kind === 'label' ? 'POST /api/tasks/t4/labels' : 'PATCH /api/tasks/t4');
    await again(page);
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (kind === 'label') await page.evaluate((label: unknown) => { (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').labels = [label]; }, URGENT);
    await letGo(page);
    await change.shown(page);
    assert.deepEqual(errors, []);
  });
}

test('Try again on a label while another task is open, or none, marks the card', async (t) => {
  for (const leave of [openT3, closeTask]) {
    const { page } = await openLost(t);
    await CHANGES.label!.make(page);
    await leave(page);
    await works(page);
    await again(page);
    await cardOfT4(page).getByText('Urgent').first().waitFor();
    assert.equal(await panelOf(page).getByRole('button', { name: 'Remove Urgent' }).count(), 0);
  }
});

test('Try again on a label marks the card also after Tasks was left and opened again', async (t) => {
  const { page } = await openLost(t);
  await CHANGES.label!.make(page);
  await closeTask(page);
  await page.evaluate(() => (window as any).__deftTasks(false));
  await cardOfT4(page).waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).__deftTasks(true));
  await cardOfT4(page).waitFor();
  await works(page);
  await again(page);
  await cardOfT4(page).getByText('Urgent').first().waitFor();
});

test('a task that is read twice while it opens shows the read that began last', async (t) => {
  const { page } = await openLost(t);
  await CHANGES.status!.make(page);
  await openT3(page);
  await works(page);
  // The read of the task that opens is answered last, with what the server held when it began.
  await page.evaluate(() => {
    const before = (window as any).__deftApiOverride;
    let reads = 0;
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      if (method !== 'GET' || !full.startsWith('/api/tasks/t4?include') || ++reads > 1) return before(method, bare, full);
      const old = structuredClone(before(method, bare, full));
      return new Promise((resolve) => { (window as any).__firstRead = () => resolve(old); });
    };
  });
  await goTo(page, AT_T4);
  await page.waitForFunction(() => (window as any).__firstRead);
  await again(page);
  await fieldOf(page, 'Status').getByText('Done').waitFor();
  await page.evaluate(() => (window as any).__firstRead());
  await page.waitForTimeout(200);
  await fieldOf(page, 'Status').getByText('Done').waitFor();
});

test('a title saved later takes away the message of the one that was not saved', async (t) => {
  for (const answered of ['before', 'after'] as const) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST, clock: true });
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (answered === 'after') await hold(page, 'PATCH /api/tasks/t4');
    await retitle(page, 'First');
    await titleBox(page).press('Enter');
    if (answered === 'before') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    await closeTask(page);
    if (answered === 'before') {
      await messages(page).getByText('The title “First” was not saved.').waitFor();
      await works(page);
    } else {
      // The first one stays on its way; what is sent from here on is answered at once.
      await page.evaluate(() => { (window as any).__deftHold = undefined; });
      await works(page);
    }
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    await retitle(page, 'Second');
    await titleBox(page).press('Enter');
    if (answered === 'after') await pastTheWait(page);
    await heading(page, 'Second').waitFor();
    if (answered === 'after') {
      await refuse(page, T4_LOST);
      await letGo(page);
      await page.waitForTimeout(200);
    }
    assert.equal(await messages(page).getByText('was not saved').count(), 0, answered);
    assert.equal((await kept(page)).title, 'Second');
  }
});

test('a comment counts as not sent while it is on its way, and after it failed as long as it is in its box', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const words = panel.getByRole('textbox', { name: 'Add a comment' });
  const write = async () => { await words.click(); await page.keyboard.type('Use the coated stock'); };
  const press = () => panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await write();
  assert.deepEqual(await unsaved(page), [], 'half a comment is not on its way');
  await hold(page, 'POST /api/tasks/t4/comments');
  await press();
  await untilUnsaved(page, ['comment']);
  await letGo(page);
  await untilUnsaved(page, []);
  // Failed: until it is sent, or taken out of the box.
  await refuse(page, { 'POST /api/tasks/t4/comments': 'network-error' });
  await write();
  await press();
  await panel.getByText(NOT_SAVED).waitFor();
  await untilUnsaved(page, ['comment']);
  await works(page);
  await panel.getByRole('button', { name: 'Retry' }).click();
  await untilUnsaved(page, []);
  await refuse(page, { 'POST /api/tasks/t4/comments': 'network-error' });
  await write();
  await press();
  await untilUnsaved(page, ['comment']);
  // With the keys: fill('') selects and deletes in two steps, and a slow machine loses the selection between them.
  await words.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Delete');
  await untilUnsaved(page, []);
  // On its way when the task closes, and then lost with the box.
  await write();
  await hold(page, 'POST /api/tasks/t4/comments');
  await press();
  await closeTask(page);
  assert.deepEqual(await unsaved(page), ['comment']);
  await letGo(page);
  await messages(page).getByText('Your comment on FEST-4 was not saved.').waitFor();
  await untilUnsaved(page, []);
});

test('a comment on its way shows the box busy after switching tasks and clears it through a reload once answered', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4 });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const words = panel.getByRole('textbox', { name: 'Add a comment' });
  await words.click();
  await page.keyboard.type('Check the fold on sheet 4');
  await hold(page, 'POST /api/tasks/t4/comments');
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await panel.getByRole('button', { name: 'Sending...' }).waitFor();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'POST' && c.path === '/api/tasks/t4/comments'));

  // Switch to another task and come back before the server answers.
  await openT3(page);
  await words.waitFor();
  assert.equal((await words.textContent())!.trim(), '');
  await goTo(page, AT_T4);
  await heading(page, 'Saddle stitch and trim').waitFor();
  await words.waitFor();
  assert.equal((await words.textContent())!.trim(), 'Check the fold on sheet 4');
  assert.equal(await words.getAttribute('contenteditable'), 'false');
  const busy = panel.getByRole('button', { name: 'Sending...' });
  await busy.waitFor();
  assert.equal(await busy.isDisabled(), true);
  assert.equal(await busy.getAttribute('aria-busy'), 'true');

  // Once the answer arrives, the box empties, unlocks, and comments are read again.
  const readsBefore = await sent(page, 'GET', '/api/tasks/t4/comments');
  await letGo(page);
  await panel.getByRole('button', { name: 'Comment', exact: true }).waitFor();
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === '/api/tasks/t4/comments').length > n, readsBefore);
  assert.equal((await words.textContent())!.trim(), '');
  assert.equal(await words.getAttribute('contenteditable'), 'true');

  // Reload the page in the same tab so sessionStorage stays: the box stays empty.
  const data = await page.evaluate(() => (window as any).__deftTestData);
  await page.goto(`${ORIGIN}${AT_T4}`);
  await page.evaluate((saved: any) => {
    (window as any).__deftTestData = saved;
    (window as any).__deftOffline = saved.offline;
    (window as any).__deftTestUser = saved.user;
  }, data);
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await words.waitFor();
  assert.equal((await words.textContent())!.trim(), '');
  assert.deepEqual(errors, []);
});

test('a choice that was not saved counts as long as its message is there', async (t) => {
  for (const how of ['Try again', 'Dismiss message']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await pick(page, 'Status', 'Done');
    await messages(page).getByText('Status “Done” was not saved.').waitFor();
    await untilUnsaved(page, ['task t4']);
    await works(page);
    await messages(page).getByRole('button', { name: how }).click();
    await untilUnsaved(page, []);
  }
});

test('a title that failed after its task closed counts as long as its message is there', async (t) => {
  for (const how of ['Try again', 'Dismiss message', 'a newer title']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST });
    await writeTitle('Fold')(page);
    await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    await closeTask(page);
    await messages(page).getByText('The title “Fold” was not saved.').waitFor();
    await untilUnsaved(page, ['task t4']);
    await works(page);
    if (how === 'a newer title') {
      await goTo(page, AT_T4);
      await writeTitle('Bind')(page);
    } else await messages(page).getByRole('button', { name: how }).click();
    await untilUnsaved(page, []);
    assert.equal((await kept(page)).title, { 'Try again': 'Fold', 'a newer title': 'Bind' }[how] ?? 'Saddle stitch and trim');
  }
});

test('a description that failed after its task closed counts as long as its words are kept', async (t) => {
  for (const how of ['saved', 'replaced', 'signed out']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await typeAtEnd(page, ' Trim to A5.');
    await closeTask(page);
    await messages(page).getByText('Your description for FEST-4 is not saved yet.').first().waitFor();
    await untilUnsaved(page, ['task t4']);
    // The message about it is not what keeps it.
    for (const close of await messages(page).getByRole('button', { name: 'Dismiss message' }).all()) await close.click();
    await openT3(page);
    assert.deepEqual(await unsaved(page), ['task t4']);
    if (how === 'signed out') {
      await page.evaluate(() => (window as any).__deftSessionEnds());
    } else {
      await works(page);
      if (how === 'replaced') await elsewhere(page, { description: '<p>Two colours, uncoated.</p>' });
      await goTo(page, AT_T4);
      if (how === 'replaced') await otherVersion(page).getByRole('button', { name: 'Use the other version' }).click();
      else await panelOf(page).getByText('Description saved').waitFor();
    }
    await untilUnsaved(page, []);
  }
});

test('text of a project field that is typed when another task opens, or the task closes, is saved on its own task', async (t) => {
  for (const leave of [openT3, closeTask, async (page: any) => goTo(page, '/tasks?project=p1&view=board')]) {
    const { page } = await open(t, { at: AT_T4, keeps: true, customFields: PAPER, tasks: [{ ...TASKS[0]!, metadata: { paper: 'Coated' } }, ...TASKS.slice(1)] });
    const paper = panelOf(page).getByLabel('Paper', { exact: true });
    await paper.fill('Uncoated');
    await leave(page);
    await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').metadata.paper === 'Uncoated');
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t3'), 0);
    if (leave === openT3) assert.equal(await paper.inputValue(), '');
  }
});

test('a number field with something else in it sends nothing and shows the saved number again', async (t) => {
  for (const [copies, saved] of [[200, '200'], [null, '']] as const) {
    const { page } = await open(t, { at: AT_T4, keeps: true, customFields: [{ id: 'copies', label: 'Copies', type: 'number' }], tasks: [{ ...TASKS[0]!, metadata: { copies } }, ...TASKS.slice(1)] });
    const field = panelOf(page).getByLabel('Copies', { exact: true });
    for (const typed of ['-', '35e', '1e999']) {
      await field.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.type(typed);
      await field.blur();
      await page.waitForTimeout(50);
      assert.equal(await field.inputValue(), saved, typed);
      assert.equal(await field.evaluate((input: HTMLInputElement) => input.validity.badInput), false, `${typed} is gone`);
    }
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
    // Also when the task closes on it.
    await field.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('35e');
    await goTo(page, '/tasks?project=p1&view=board');
    await panelOf(page).waitFor({ state: 'detached' });
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  }
});

test('Delete pressed again while the task is being deleted asks the server nothing', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const press = async () => {
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
  };
  const calls = () => page.evaluate(() => (window as any).__deftApiCalls.length);
  // While the question is being prepared.
  await hold(page, 'GET /api/tasks/t4');
  await press();
  const asked = await calls();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.waitForTimeout(100);
  assert.equal(await calls(), asked);
  await letGo(page);
  // While the delete is on its way.
  await hold(page, 'DELETE /api/tasks/t4');
  await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
  await dialogOf(page, 'Delete this task?').waitFor({ state: 'detached' });
  const running = await calls();
  await press();
  await page.waitForTimeout(100);
  assert.equal(await calls(), running);
  await letGo(page);
  await panelOf(page).waitFor({ state: 'detached' });
});

// Answers that come in another order than the changes were made in. The server here keeps what is sent; `catchNext`
// stops the next request of a kind until `release`, answered with what the server held when it was asked ('asked') or
// holds when it is let go ('released').
const ORDERED_SERVER = `(() => {
  ${EXPECTS}
  const data = window.__deftTestData, plain = window.__deftApiOverride, gates = [];
  const row = (id) => data.tasks.find((one) => one.id === id);
  // With __order it answers a value it has already as the real one does, and knows the order of the changes: 'kept', or 'lost' in a restart.
  const newest = {};
  const outdated = (id, { expected_updated_at, sort_order, after_task_id, metadata, ...fields }, order) => {
    if (!window.__order) return null;
    if (!order) return { note() {} };
    const things = [...Object.keys(fields), ...Object.keys(metadata ?? {}).map((field) => 'metadata.' + field)].map((thing) => order.browser + id + thing);
    if (window.__order === 'kept' && things.length && things.every((thing) => newest[thing] > order.at)) return { status: 409, body: { error: 'You changed this again later', code: 'CHANGED_LATER' } };
    return { note: () => { for (const thing of things) newest[thing] = Math.max(newest[thing] ?? 0, order.at); } };
  };
  const serve = (method, bare, full, change, expected, order) => {
    const [, id, labels, label] = /^\\/api\\/tasks\\/(t\\d+)(\\/labels)?(?:\\/(.+))?$/.exec(bare) ?? [];
    if (!id || method === 'GET' || method + ' ' + bare in data.refused) return structuredClone(plain(method, bare, full));
    const one = row(id);
    if (labels) {
      const its = label ?? change.label_id, on = one.labels.some((l) => l.id === its);
      if (method === 'POST' && on) return { status: 409, body: { error: 'Label already attached', code: 'CONFLICT' } };
      if (method === 'DELETE' && !on) return { status: 404, body: { error: 'Label not attached to task', code: 'NOT_FOUND' } };
      one.labels = method === 'POST' ? [...one.labels, data.answers['GET /api/tasks/labels'].find((l) => l.id === its)] : one.labels.filter((l) => l.id !== its);
      return { body: { success: true } };
    }
    const { expected_updated_at: version, after_task_id: _after, metadata, ...fields } = change;
    const place = outdated(id, change, order);
    if (place?.status) return place;
    if (version && version !== one.updated_at) return { status: 409, body: { error: 'Task changed after it was loaded', code: 'TASK_STALE', current_task: structuredClone(one) } };
    const other = unexpected(one, change, expected);
    if (other) return other;
    place?.note();
    const same = (field, a, b) => (field.endsWith('_date') && a && b ? Date.parse(a) === Date.parse(b) : (a ?? null) === (b ?? null));
    const held = Object.keys(fields).filter((field) => same(field, one[field], fields[field]));
    const unchanged = !place ? [] : [...held.filter((field) => field !== 'sort_order'), ...Object.keys(metadata ?? {}).filter((id) => same('metadata', one.metadata?.[id], metadata[id])).map((id) => 'metadata.' + id)];
    const nothing = place && !metadata && held.length === Object.keys(fields).length;
    // The assignee it has already is answered with the task.
    if (nothing && !held.includes('assignee_id')) return { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } };
    if (!nothing) Object.assign(one, fields, metadata && { metadata: { ...one.metadata, ...metadata } }, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
    const { labels: _labels, project_prefix: _prefix, ...changed } = structuredClone(one);
    return { body: { ...changed, ...(unchanged.length && { unchanged_fields: unchanged }) } };
  };
  window.__deftApiOverride = (method, bare, full) => {
    const change = method === 'PATCH' ? window.__deftLastPatch : window.__deftLastPost;
    const expected = method === 'PATCH' ? window.__deftLastExpected : undefined;
    const order = method === 'PATCH' ? window.__deftLastOrder : undefined;
    if (method === 'PATCH') (window.__patches ??= []).push({ change, expected, order });
    const gate = gates.find((one) => one.request === method + ' ' + bare && !one.answer);
    if (!gate) return serve(method, bare, full, change, expected, order);
    const asked = gate.when === 'asked' && serve(method, bare, full, change, expected, order);
    return new Promise((resolve) => { gate.answer = () => resolve(asked || serve(method, bare, full, change, expected, order)); });
  };
  window.__catch = (request, when) => { gates.push({ request, when }); return gates.length - 1; };
  window.__caught = (gate) => Boolean(gates[gate].answer);
  window.__release = (gate) => gates[gate].answer();
})()`;
const orderedServer = async (t: any, extra: Options = {}, opensTask = true) => {
  const metadata = { paper: 'Coated', copies: '200' };
  const { page, errors } = await open(t, {
    at: AT_T4, keeps: true, customFields: [...PAPER, { id: 'copies', label: 'Copies', type: 'text' }], answers: { 'GET /api/tasks/labels': [URGENT] },
    tasks: [{ ...TASKS[0]!, metadata }, ...TASKS.slice(1)], ...extra,
  });
  await page.evaluate(ORDERED_SERVER);
  await (opensTask ? heading(page, 'Saddle stitch and trim') : page.getByText('Saddle stitch and trim').first()).waitFor();
  return { page, errors };
};
/** The writes of t4 that were sent, in order. */
const writesOfT4 = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__deftApiCalls
  .filter((c: any) => c.method !== 'GET' && /^\/api\/tasks\/t4(\/labels.*)?$/.test(c.path)).map((c: any) => `${c.method} ${c.path}`));
/** The page's clock goes past the time that a write without an answer holds the next one. */
const pastTheWait = (page: any) => page.clock.fastForward(20_000);
const catchNext = async (page: any, request: string, when: 'asked' | 'released' = 'asked') => {
  const gate: number = await page.evaluate(([r, w]: string[]) => (window as any).__catch(r, w), [request, when]);
  return {
    caught: () => page.waitForFunction((one: number) => (window as any).__caught(one), gate),
    release: async () => { await page.evaluate((one: number) => (window as any).__release(one), gate); await drawn(page); },
  };
};
/** What has arrived is on the screen. */
const drawn = (page: any) => page.evaluate(async () => { for (let i = 0; i < 4; i += 1) await new Promise((done) => requestAnimationFrame(done)); });
const backToT4 = async (page: any) => {
  await closeTask(page);
  await goTo(page, AT_T4);
  await panelOf(page).getByRole('tab', { name: /^Comments/ }).waitFor();
};
const writeTitle = (words: string) => async (page: any) => {
  await panelOf(page).getByRole('heading').first().click();
  await titleBox(page).fill(words);
  await titleBox(page).press('Enter');
};
const writeField = (name: string, words: string) => async (page: any) => {
  await panelOf(page).getByLabel(name, { exact: true }).fill(words);
  await panelOf(page).getByLabel(name, { exact: true }).blur();
};
const addUrgent = async (page: any) => {
  await panelOf(page).getByRole('button', { name: 'Label', exact: true }).click();
  await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
  await page.keyboard.press('Escape');
};
const removeUrgent = (page: any) => panelOf(page).getByRole('button', { name: 'Remove Urgent' }).click();
/** The open task and its card, as they are drawn. */
const shownOfT4 = (page: any) => page.evaluate(() => {
  const panel = document.querySelector('section[aria-label="Task"]')!, card = document.querySelector('[data-task-card="t4"]')!;
  return {
    title: panel.querySelector('h1,h2,h3')?.textContent, status: panel.querySelector('[role="group"][aria-label="Status"]')?.textContent ?? '', priority: panel.querySelector('[role="group"][aria-label="Priority"]')?.textContent ?? '',
    paper: (panel.querySelector('[aria-label="Paper"]') as HTMLInputElement | null)?.value, copies: (panel.querySelector('[aria-label="Copies"]') as HTMLInputElement | null)?.value,
    label: Boolean(panel.querySelector('[aria-label="Remove Urgent"]')),
    column: card.closest('[data-column]')?.getAttribute('data-column'), card: card.textContent,
  };
});
type Shown = Awaited<ReturnType<typeof shownOfT4>>;
const until = async (page: any, says: (shown: Shown) => boolean) => {
  for (let i = 0; i < 400; i += 1) { if (says(await shownOfT4(page))) return; await drawn(page); }
  assert.fail(JSON.stringify(await shownOfT4(page)));
};
/** Two changes of the same thing: how each is made, and how the open task and the board show the second. */
type Turn = { first: (page: any) => Promise<void>; second: (page: any) => Promise<void>; firstRequest: string; secondRequest?: string; firstShown: (shown: Shown) => boolean; secondShown: (shown: Shown) => boolean };
const PATCH_T4 = 'PATCH /api/tasks/t4';
const TURNS: Record<string, Turn> = {
  title: { first: writeTitle('First'), second: writeTitle('Second'), firstRequest: PATCH_T4,
    firstShown: (s) => s.title === 'First' && s.card.includes('First'), secondShown: (s) => s.title === 'Second' && s.card.includes('Second') },
  status: { first: (page) => pick(page, 'Status', 'Done'), second: (page) => pick(page, 'Status', 'In Progress'), firstRequest: PATCH_T4,
    firstShown: (s) => s.status.includes('Done') && s.column === 'done', secondShown: (s) => s.status.includes('In Progress') && s.column === 'in_progress' },
  'custom field': { first: writeField('Paper', 'First'), second: writeField('Paper', 'Second'), firstRequest: PATCH_T4,
    firstShown: (s) => s.paper === 'First', secondShown: (s) => s.paper === 'Second' },
  label: { first: addUrgent, second: async (page) => { await addUrgent(page); await panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor(); await removeUrgent(page); },
    firstRequest: 'POST /api/tasks/t4/labels', secondRequest: 'DELETE /api/tasks/t4/labels/l1',
    firstShown: (s) => s.label && s.card.includes('Urgent'), secondShown: (s) => !s.label && !s.card.includes('Urgent') },
};
const NOT_SAVED_YET = /was not (saved|added|removed)/;

for (const [kind, turn] of Object.entries(TURNS)) {
  test(`a ${kind} that is saved later takes away the message of the one that was not saved`, async (t) => {
    const { page, errors } = await orderedServer(t, { refused: T4_LOST });
    await turn.first(page);
    if (kind === 'title') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    else await messages(page).getByText(NOT_SAVED_YET).waitFor();
    await works(page);
    await closeTask(page);
    await messages(page).getByText(NOT_SAVED_YET).waitFor();
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    await turn.second(page);
    await until(page, turn.secondShown);
    await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
    assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
    assert.deepEqual(errors, []);
  });

  test(`a ${kind} that fails after a later one was made says nothing`, async (t) => {
    const { page } = await orderedServer(t, { refused: T4_LOST });
    const first = await catchNext(page, turn.firstRequest);
    await turn.first(page);
    await first.caught();
    await works(page);
    await backToT4(page);
    // The later one has been made, and is sent once the first is answered.
    const second = await catchNext(page, kind === 'label' ? turn.firstRequest : PATCH_T4);
    await (kind === 'label' ? addUrgent : turn.second)(page);
    await drawn(page);
    assert.deepEqual(await writesOfT4(page), [turn.firstRequest]);
    await first.release();
    await second.caught();
    assert.equal(await messages(page).getByText(NOT_SAVED_YET).count(), 0);
    await second.release();
    await until(page, kind === 'label' ? turn.firstShown : turn.secondShown);
    assert.equal(await messages(page).getByText(NOT_SAVED_YET).count(), 0);
  });

  test(`Try again on a ${kind} that is still under way does not win over a later one`, async (t) => {
    for (const refused of [false, true]) {
      const { page, errors } = await orderedServer(t, { refused: T4_LOST });
      await turn.first(page);
      if (kind === 'title') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
      else await messages(page).getByText(NOT_SAVED_YET).waitFor();
      await closeTask(page);
      if (!refused) await works(page);
      const retry = await catchNext(page, turn.firstRequest);
      await again(page);
      await retry.caught();
      await works(page);
      await goTo(page, AT_T4);
      await panelOf(page).getByRole('tab', { name: /^Comments/ }).waitFor();
      // The label of the Try again is there already, for the server.
      if (kind === 'label' && refused) {
        // Added by hand while the Try again fails, and then taken off.
        await addUrgent(page);
        await retry.release();
        await until(page, turn.firstShown);
        await removeUrgent(page);
      } else {
        await (kind === 'label' ? removeUrgent : turn.second)(page);
        await retry.release();
      }
      await until(page, turn.secondShown);
      await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
      assert.ok(turn.secondShown(await shownOfT4(page)));
      assert.deepEqual(errors, []);
    }
  });

  test(`of two changes of a ${kind} made at once the later one counts, on the screen and on the server`, async (t) => {
    for (const when of ['asked', 'released'] as const) {
      const { page, errors } = await orderedServer(t, { offline: true });
      const first = await catchNext(page, turn.firstRequest, when);
      await turn.first(page);
      await first.caught();
      if (kind === 'label') {
        // It is on the task already when the first request arrives: the server kept it, or somebody else added it.
        if (when === 'released') await page.evaluate((label: unknown) => { (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').labels = [label]; }, URGENT);
        await backToT4(page);
        await removeUrgent(page);
      } else {
        await backToT4(page);
        await turn.second(page);
      }
      await drawn(page);
      assert.deepEqual(await writesOfT4(page), [turn.firstRequest], 'the second waits for the first');
      await first.release();
      await until(page, turn.secondShown);
      assert.deepEqual(await writesOfT4(page), [turn.firstRequest, turn.secondRequest ?? PATCH_T4]);
      const held = await kept(page);
      assert.equal({ title: held.title, status: held.status, 'custom field': held.metadata.paper, label: held.labels.length }[kind], { title: 'Second', status: 'in_progress', 'custom field': 'Second', label: 0 }[kind]);
      assert.equal(await messages(page).getByText(NOT_SAVED_YET).count(), 0);
      assert.deepEqual(errors, []);
    }
  });

  test(`a read that began before a ${kind} was saved does not take it back`, async (t) => {
    for (const how of ['a change', 'Try again'] as const) {
      const { page } = await orderedServer(t, how === 'a change' ? {} : { refused: T4_LOST });
      if (how === 'Try again') {
        await turn.first(page);
        if (kind === 'title') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
        else await messages(page).getByText(NOT_SAVED_YET).waitFor();
        await works(page);
      }
      const read = await catchNext(page, 'GET /api/tasks/t4');
      const list = await catchNext(page, 'GET /api/projects/p1/tasks');
      await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4' }));
      await read.caught();
      await list.caught();
      const reads = await sent(page, 'GET', '/api/tasks/t4');
      if (how === 'a change') await turn.first(page);
      else if (kind === 'title') await panelOf(page).getByRole('button', { name: 'Try again' }).click();
      else await again(page);
      await until(page, turn.firstShown);
      await read.release();
      await list.release();
      assert.ok(turn.firstShown(await shownOfT4(page)), JSON.stringify(await shownOfT4(page)));
      await page.waitForFunction((before: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === '/api/tasks/t4').length > before, reads);
      await until(page, turn.firstShown);
      assert.equal(await sent(page, 'GET', '/api/tasks/t4'), reads + 1, 'read once more');
    }
  });
}

test('the answer to a slow change puts back nothing else that was saved since', async (t) => {
  for (const [slow, slowShown, later, laterShown] of [
    [(page: any) => pick(page, 'Status', 'Done'), (s: Shown) => s.status.includes('Done') && s.column === 'done', (page: any) => pick(page, 'Priority', 'P0 — Urgent'), (s: Shown) => s.priority.includes('P0')],
    [writeField('Paper', 'Glossy'), (s: Shown) => s.paper === 'Glossy', writeField('Copies', '350'), (s: Shown) => s.copies === '350'],
    [writeTitle('First'), (s: Shown) => s.title === 'First' && s.card.includes('First'), (page: any) => pick(page, 'Status', 'In Progress'), (s: Shown) => s.column === 'in_progress' && s.status.includes('In Progress')],
  ] as const) {
    // Whichever of the two answers comes last.
    for (const last of ['slow', 'later']) {
      const { page, errors } = await orderedServer(t, { offline: true, clock: true });
      const first = await catchNext(page, PATCH_T4);
      await slow(page);
      await first.caught();
      await backToT4(page);
      if (last === 'slow') {
        await later(page);
        // The first is not answered for so long that the next one goes.
        await pastTheWait(page);
        await until(page, laterShown);
        await first.release();
      } else {
        const second = await catchNext(page, PATCH_T4);
        await later(page);
        await pastTheWait(page);
        await second.caught();
        await first.release();
        await second.release();
      }
      assert.ok(laterShown(await shownOfT4(page)), JSON.stringify(await shownOfT4(page)));
      await until(page, (shown) => slowShown(shown) && laterShown(shown));
      assert.deepEqual(errors, []);
    }
  }
});

test('the answer to a slow change puts back nothing that a newer read brought', async (t) => {
  const { page } = await orderedServer(t);
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await page.evaluate(() => {
    (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').title = 'Renamed by Mara';
    (window as any).__deftDeliver('task:updated', { id: 't4' });
  });
  const renamed = (shown: Shown) => shown.title === 'Renamed by Mara' && shown.card.includes('Renamed by Mara');
  await until(page, renamed);
  await slow.release();
  assert.ok(renamed(await shownOfT4(page)), JSON.stringify(await shownOfT4(page)));
  await until(page, (shown) => renamed(shown) && shown.status.includes('Done') && shown.column === 'done');
});

test('a card that is moved later takes away the message of the status that was not saved', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await closeTask(page);
  await works(page);
  await dragFirstCard(page);
  const to = await box(column(page, 'in_progress'));
  await page.mouse.move(to.x + to.width / 2, to.y + 200, { steps: 12 });
  await page.mouse.up();
  await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
  await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
  assert.equal((await kept(page)).status, 'in_progress');
});

for (const [kind, request, make, shown] of [
  ['title', 'PATCH /api/tasks/t3', writeTitle('Second'), (page: any) => heading(page, 'Second').waitFor()],
  ['status', 'PATCH /api/tasks/t3', (page: any) => pick(page, 'Status', 'Done'), (page: any) => fieldOf(page, 'Status').getByText('Done').waitFor()],
  ['custom field', 'PATCH /api/tasks/t3', writeField('Paper', 'Glossy'), (page: any) => page.waitForFunction(() => (document.querySelector('[aria-label="Paper"]') as HTMLInputElement | null)?.value === 'Glossy')],
  ['label', 'POST /api/tasks/t3/labels', addUrgent, (page: any) => panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor()],
] as const) {
  test(`a ${kind} saved while another task was refused shows in its own task`, async (t) => {
    const { page, errors } = await orderedServer(t, { at: AT_T4, offline: true });
    await openT3(page);
    const slow = await catchNext(page, request, 'released');
    await make(page);
    await slow.caught();
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    // With half a comment the panel stays, and so does what it knows.
    await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
    await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('Half a thought');
    await refuseTask(page);
    await panelOf(page).getByText('This task is no longer available').waitFor();
    await openT3(page);
    await slow.release();
    await shown(page);
    assert.deepEqual(errors, []);
  });
}

test('of three changes of a field made at once the first and the last are sent', async (t) => {
  const { page } = await orderedServer(t);
  const first = await catchNext(page, PATCH_T4, 'released');
  await writeField('Paper', 'First')(page);
  await first.caught();
  await writeField('Paper', 'Between')(page);
  await writeField('Paper', 'Second')(page);
  await first.release();
  await until(page, TURNS['custom field']!.secondShown);
  assert.equal((await kept(page)).metadata.paper, 'Second');
  assert.equal((await writesOfT4(page)).length, 2);
});

test('a status picked right after Try again for another one is the one that counts', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await works(page);
  const retry = await catchNext(page, PATCH_T4, 'released');
  await again(page);
  await retry.caught();
  await pick(page, 'Status', 'In Progress');
  await drawn(page);
  assert.equal((await writesOfT4(page)).length, 2, 'the pick waits for the Try again');
  await retry.release();
  await until(page, TURNS.status!.secondShown);
  assert.equal((await kept(page)).status, 'in_progress');
  await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
});

for (const [what, edit, holds] of [
  ['a field was edited', (page: any) => pick(page, 'Priority', 'P0 — Urgent'), (row: any) => row.priority === 'p0'],
  ['the panel closed on a title', async (page: any) => { await panelOf(page).getByRole('heading').first().click(); await titleBox(page).fill('Trim first'); }, (row: any) => row.title === 'Trim first'],
  ['the panel closed on a description', (page: any) => typeAtEnd(page, ' Trim first.'), (row: any) => row.description.includes('Trim first.')],
] as const) {
  test(`a card is moved at once after ${what}, and both are saved`, async (t) => {
    const { page, errors } = await orderedServer(t, { offline: true });
    if (what.includes('description')) await descriptionOf(page).waitFor();
    const save = await catchNext(page, PATCH_T4, 'released');
    await edit(page);
    await closeTask(page);
    await save.caught();
    await dropOn(page, 't4', 't3');
    await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
    assert.equal((await writesOfT4(page)).length, 1, 'the move waits for the save');
    await watchColumn(page, 't4', 'todo');
    await save.release();
    await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status === 'in_progress');
    await drawn(page);
    const held = await kept(page);
    assert.ok(holds(held), JSON.stringify(held));
    assert.equal((await writesOfT4(page)).length, 2);
    assert.equal(await column(page, 'in_progress').locator('[data-task-card="t4"]').count(), 1);
    assert.equal(await page.evaluate(() => (window as any).__seenThere), 0, 'the card stays where it was put');
    assert.equal(await page.getByText('This task changed elsewhere').count(), 0);
    assert.deepEqual(errors, []);
  });
}

test('changes of two tasks do not wait for each other', async (t) => {
  const { page } = await orderedServer(t);
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await openT3(page);
  await pick(page, 'Status', 'Done');
  await fieldOf(page, 'Status').getByText('Done').waitFor();
  assert.equal((await kept(page, 't3')).status, 'done');
  await slow.release();
});

test('what waits when the page goes away is sent then', async (t) => {
  const { page } = await orderedServer(t);
  await catchNext(page, PATCH_T4, 'released').then(async (slow) => { await pick(page, 'Status', 'Done'); await slow.caught(); });
  await pick(page, 'Priority', 'P0 — Urgent');
  await addUrgent(page);
  await panelOf(page).getByRole('heading').first().click();
  await titleBox(page).fill('Trim first');
  await drawn(page);
  assert.deepEqual(await writesOfT4(page), [PATCH_T4]);
  await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
  assert.deepEqual((await writesOfT4(page)).sort(), [PATCH_T4, PATCH_T4, PATCH_T4, 'POST /api/tasks/t4/labels']);
  const held = await kept(page);
  assert.deepEqual([held.title, held.priority, held.labels.length], ['Trim first', 'p0', 1]);
});

test('a save that comes while the body of a read is on its way is not taken back by it', async (t) => {
  const { page } = await orderedServer(t);
  await page.evaluate(() => {
    const before = (window as any).__deftApiOverride;
    let reads = 0;
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      if (method !== 'GET' || !full.startsWith('/api/tasks/t4?include') || ++reads > 1) return before(method, bare, full);
      const old = JSON.stringify(before(method, bare, full).body);
      return new Response(new ReadableStream({ start(stream) { (window as any).__endBody = () => { stream.enqueue(new TextEncoder().encode(old)); stream.close(); }; } }));
    };
    (window as any).__deftDeliver('task:updated', { id: 't4' });
  });
  await page.waitForFunction(() => (window as any).__endBody);
  await drawn(page);
  await pick(page, 'Status', 'Done');
  await until(page, TURNS.status!.firstShown);
  await page.evaluate(() => {
    (window as any).__statuses = [];
    new MutationObserver(() => (window as any).__statuses.push(document.querySelector('section[aria-label="Task"] [role="group"][aria-label="Status"]')!.textContent)).observe(document.getElementById('root')!, { subtree: true, childList: true, characterData: true });
    (window as any).__endBody();
  });
  await drawn(page);
  const statuses: string[] = await page.evaluate(() => (window as any).__statuses);
  assert.ok(statuses.every((one) => one.includes('Done')), statuses.join());
});

test('a newer title takes away the message of the older one as soon as it is sent, also when it fails', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await writeTitle('First')(page);
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await closeTask(page);
  await messages(page).getByText('The title “First” was not saved.').waitFor();
  await goTo(page, AT_T4);
  await heading(page, 'Saddle stitch and trim').waitFor();
  await writeTitle('Second')(page);
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  assert.equal(await titleBox(page).inputValue(), 'Second');
  assert.equal(await messages(page).getByText('First').count(), 0);
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
  // Closed again: the message is about the second one.
  await closeTask(page);
  await messages(page).getByText('The title “Second” was not saved.').waitFor();
  await works(page);
  await again(page);
  await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Second');
});

test('"Status saved." is said once, for the change that was not saved before', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('was not saved').waitFor();
  await works(page);
  await pick(page, 'Status', 'In Progress');
  await messages(page).getByText('Status saved.').waitFor();
  // The pointer on it keeps it there.
  await messages(page).getByText('Status saved.').hover();
  await page.evaluate(() => { (document.querySelector('[data-toast]') as HTMLElement).dataset.first = 'yes'; });
  await panelOf(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button').focus();
  await page.keyboard.press('Enter');
  // The choices take the focus a moment after they open.
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]'));
  await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'In Review', exact: true }).press('Enter');
  await until(page, (s) => s.column === 'in_review');
  assert.equal(await page.locator('[data-toast][data-first]').count(), 1, 'the message is the one from before');
  assert.equal(await messages(page).getByText('Status saved.').count(), 1);
  // One that is not saved takes its place.
  await refuse(page, T4_LOST);
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  assert.equal(await messages(page).getByText('Status saved.').count(), 0);
});

test('the version that was chosen stays when the task is closed and opened while another change is on its way', async (t) => {
  const { page, errors } = await orderedServer(t);
  await elsewhere(page, { description: '<p>Theirs.</p>' }, '');
  const first = await catchNext(page, PATCH_T4);
  await typeAtEnd(page, ' First.');
  await first.caught();
  const priority = await catchNext(page, PATCH_T4);
  await pick(page, 'Priority', 'P3 — Low');
  await typeAtEnd(page, ' Later.');
  await page.waitForTimeout(950);
  await first.release();
  await priority.caught();
  await otherVersion(page).getByRole('button', { name: 'Use the other version', exact: true }).click();
  await backToT4(page);
  assert.equal(await descriptionOf(page).textContent(), 'Theirs.');
  assert.equal(await panelOf(page).getByText('Saving description…').count(), 0);
  await typeAtEnd(page, ' And more.');
  await page.waitForTimeout(950);
  await priority.release();
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Theirs. And more.</p>');
  const texts: string[] = await page.evaluate(() => (window as any).__patches.map((one: any) => one.change.description).filter(Boolean));
  assert.deepEqual([...new Set(texts.slice(1))], ['<p>Theirs. And more.</p>'], 'the words that were not chosen are not sent');
  assert.deepEqual(errors, []);
});

test('a 502 HTML answer from a proxy on a task panel save tells the person and offers Try again', async (t) => {
  const { page, errors } = await orderedServer(t);
  const proxy502 = (on: boolean) => page.evaluate((down: boolean) => {
    const w = window as any;
    w.__proxy502 = down;
    if (w.__proxyWrapped) return;
    w.__proxyWrapped = true;
    const before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (
      w.__proxy502 && method === 'PATCH' && bare === '/api/tasks/t4'
        ? new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } })
        : before(method, bare, full)
    );
  }, on);

  await proxy502(true);
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved. Check your connection and try again.').waitFor();
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 1);
  await proxy502(false);
  await again(page);
  await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).status, 'done');

  await proxy502(true);
  await writeTitle('Trim on press 3')(page);
  await panelOf(page).getByText('This title is not saved. Check your connection and try again.').waitFor();
  assert.equal(await panelOf(page).getByRole('button', { name: 'Try again' }).count(), 1);
  await closeTask(page);
  await messages(page).getByText('The title “Trim on press 3” was not saved. Check your connection and try again.').waitFor();
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 1);
  await proxy502(false);
  await again(page);
  await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Trim on press 3');
  assert.deepEqual(errors, []);
});

test('a column offers a new task only where one can start', async (t) => {
  const { page } = await open(t);
  await column(page, 'todo').getByRole('button', { name: 'Add task to To Do' }).waitFor();
  for (const id of STATUSES) assert.equal(await column(page, id).getByRole('button', { name: /^Add task to/ }).count(), ['done', 'cancelled'].includes(id) ? 0 : 1, id);
  await column(page, 'in_review').getByRole('button', { name: /^Add task to/ }).click();
  await page.getByRole('dialog', { name: 'New task' }).getByRole('button', { name: /In Review/ }).waitFor();
});

const titlesIn = (page: any, id: string): Promise<string[]> => column(page, id).locator('[data-task-card]').evaluateAll((cards: Element[]) => cards.map((el) => el.getAttribute('data-task-card')!));

test('a card dropped between two tasks that share a place stays there, and a drop that fails puts all back', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { keeps: true, tasks });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't2', 't3', 't4']);
  await page.evaluate(() => { (window as any).__deftTestData.refused = { 'PATCH /api/tasks/t4': { status: 500, body: { error: 'Unavailable' } } }; });
  await dropOn(page, 't4', 't2');
  await page.getByText('Update failed. Your previous value was restored.').waitFor();
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't2', 't3', 't4']);
  await works(page);
  await page.waitForTimeout(150);
  await hold(page, 'PATCH /api/tasks/t4');
  await dropOn(page, 't4', 't2');
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't4', 't2', 't3'], 'at once, before the answer');
  await letGo(page);
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't4', 't2', 't3']);
  const { after_task_id: afterId, sort_order: place } = await page.evaluate(() => (window as any).__deftLastPatch);
  assert.deepEqual([afterId, place], ['t1', undefined]);
  // The next drop has places to go between.
  await dropOn(page, 't3', 't4');
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2']);
  assert.deepEqual(errors, []);
});

test('a card says what its task waits for and that it repeats, and follows the task it waits for', async (t) => {
  const waits = (open: boolean) => [{ id: 'away', key: 'BCN-2', open }];
  const mine = { assignee_id: 'u-priya', assignee_name: 'Priya Shah' };
  for (const at of ['/tasks?project=p1&view=board', '/tasks?view=my']) {
    const { page, errors } = await open(t, { at, tasks: [
      { ...task(4, 'Saddle stitch and trim', 'todo'), ...mine, blockers: waits(true), recurrence: 'weekly' },
      { ...task(3, 'Print run on Press 2', 'in_progress'), ...mine, blockers: [...waits(true), { id: 'x', key: 'BCN-9', open: true }] },
      { ...task(7, 'Spot-check colour', 'done'), ...mine, blockers: waits(true) },
    ] });
    await card(page, 't4').getByText('Blocked by BCN-2', { exact: true }).waitFor();
    await card(page, 't4').getByText('Recurring', { exact: true }).waitFor();
    await card(page, 't3').getByText('Blocked by 2 tasks', { exact: true }).waitFor();
    assert.equal(await card(page, 't7').getByText(/^Blocked/).count(), 0, 'finished work waits for nothing');
    await page.waitForTimeout(300);
    // The other task, of a project that is not open here, was finished.
    await page.evaluate((blockers: unknown) => {
      (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').blockers = blockers;
      (window as any).__deftDeliver('task:updated', { id: 'away', project_id: 'p2', changed_fields: ['status'] });
    }, waits(false));
    await card(page, 't4').getByText(/^Blocked/).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  }
});

test('in the table a double click on a title opens the task, and one click, Enter or Space edits the title', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', keeps: true });
  const title = page.getByRole('button', { name: 'Saddle stitch and trim', exact: true });
  const field = page.getByLabel('Title for FEST-4');
  await title.dblclick({ delay: 40 });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await field.count(), 0, 'the first of two clicks does not edit');
  await panelOf(page).getByRole('button', { name: /^Close/ }).first().click();
  await title.click();
  await field.fill('Stitch and trim');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Stitch and trim', exact: true }).waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  for (const key of ['Enter', 'Space']) {
    await page.getByRole('button', { name: 'Print run on Press 2', exact: true }).focus();
    await page.keyboard.press(key);
    assert.equal(await page.getByLabel('Title for FEST-3').count(), 1, `${key} edits at once`);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
});

test('the width of a column is used when its number is finished, in the table and by the keyboard', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table' });
  const wide = async (name: string) => (await box(page.getByRole('columnheader', { name }))).width;
  await page.getByRole('columnheader', { name: 'Assignee' }).waitFor();
  const before = await wide('Assignee');
  await page.getByRole('button', { name: /^Views/ }).click();
  const field = (name: string) => page.getByLabel(`${name} width`, { exact: true });
  await field('Assignee').focus();
  await field('Assignee').selectText();
  await page.keyboard.type('300', { delay: 30 });
  assert.equal(await field('Assignee').inputValue(), '300', 'it stays as typed');
  assert.equal(await wide('Assignee'), before);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await wide('Assignee'), 300);
  for (const [name, typed, used] of [['Status', '64', 64], ['Labels', '5', 64], ['Title', '9000', 800], ['ID', '150', 150], ['Due', '', 110]] as const) {
    await field(name).fill(typed);
    await field('Assignee').focus();
    await page.waitForTimeout(50);
    assert.equal(await field(name).inputValue(), String(used), name);
    if (name !== 'Due') assert.equal(await wide(name), used, name);
  }
  assert.equal(await wide('Assignee'), 300, 'the others leave it as it is');
  const [key, title] = [await box(page.getByRole('columnheader', { name: 'ID' })), await box(page.getByRole('columnheader', { name: 'Title' }))];
  assert.equal(title.x, key.x + key.width);
  for (const [typed, leave, used] of [['200', () => page.mouse.click(5, 5), 200], ['250', () => page.keyboard.press('Escape'), 200]] as const) {
    await field('Assignee').fill(typed);
    await leave();
    await field('Assignee').waitFor({ state: 'detached' });
    // The menu is gone a moment before the width is used.
    for (let i = 0; i < 40 && await wide('Assignee') !== used; i += 1) await page.waitForTimeout(50);
    await page.waitForTimeout(100);
    assert.equal(await wide('Assignee'), used, 'a click outside uses it, Escape does not');
    await page.getByRole('button', { name: /^Views/ }).click();
  }
  assert.deepEqual(errors, []);
});

test('the filter Project is there in My Tasks, and neither offered nor used inside a project', async (t) => {
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  for (const [at, offered] of [['view=board&project=p1', 0], ['view=table&project=p1', 0], ['view=board&project=p1&filterProject=p2', 0], ['view=my', 1]] as const) {
    const { page } = await open(t, { at: `/tasks?${at}`, projects: [PROJECT, beacon], tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
    await page.getByText('Saddle stitch and trim').first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Project', exact: true }).count(), offered, at);
    assert.equal(await page.getByText('Clear all').count(), 0, at);
  }
});

test('My Tasks stays My Tasks in every view, on a screen and on a phone', async (t) => {
  const mine = { assignee_id: 'u-priya', due_date: `${new Date().toISOString().slice(0, 7)}-15T00:00:00.000Z` };
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  const tasks = [{ ...task(4, 'Saddle stitch and trim', 'todo'), ...mine }, { ...task(1, 'Book the hall', 'todo'), ...mine, id: 'b1', project_id: 'p2', project_prefix: 'BCN', project_name: 'Beacon' }];
  for (const width of [1190, 390]) {
    const { page, errors } = await open(t, { at: '/tasks?view=my&priority=p1', width, projects: [PROJECT, beacon], tasks, keeps: true, answers: { 'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }] } });
    const choose = async (name: string) => {
      if (width > 390) return page.getByRole('tab', { name, exact: true }).click();
      await page.getByRole('button', { name: /^Task view/ }).click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await page.getByRole('region', { name: 'Beacon' }).waitFor();
    for (const name of ['Table', 'Timeline', 'Calendar', 'Board']) {
      await choose(name);
      await page.waitForFunction((layout: string | null) => new URLSearchParams(location.search).get('layout') === layout, name === 'Board' ? null : name.toLowerCase());
      for (const title of ['Saddle stitch and trim', 'Book the hall']) await page.getByText(title).first().waitFor();
      if (name !== 'Board') for (const key of ['FEST-4', 'BCN-1']) await page.getByText(key, { exact: true }).first().waitFor({ state: 'attached' });
      await page.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor();
      const search = new URLSearchParams(await page.evaluate(() => location.search));
      assert.deepEqual([search.get('view'), search.get('priority'), search.get('project')], ['my', 'p1', null], `${name} at ${width}`);
      assert.equal(await page.getByRole('button', { name: /^Add task on/ }).count(), 0, 'no project is open to add to');
      if (name === 'Calendar') assert.equal(await page.getByText('Unassigned').count(), 0, 'the list names the person by id alone');
    }
    assert.equal(await sent(page, 'GET', '/api/tasks/table'), 0, 'it is read whole in each');
    assert.deepEqual(errors, []);
  }
});

test('the table of My Tasks sorts, changes a task and takes its density without leaving', async (t) => {
  const tasks = TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' }));
  const answers = { 'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }] };
  const { page, errors } = await open(t, { at: '/tasks?view=my&layout=table', tasks, answers, keeps: true });
  // The list names the person by id alone.
  await page.locator('.task-table-row').first().getByText('P', { exact: true }).waitFor();
  await page.getByRole('columnheader').getByRole('button', { name: 'Title' }).click();
  const titles = () => page.locator('.task-table-row').evaluateAll((rows: Element[]) => rows.map((row) => /Print|Saddle|Spot/.exec(row.textContent!)![0]));
  assert.deepEqual(await titles(), ['Print', 'Saddle', 'Spot']);
  await page.getByLabel('Priority for Print run on Press 2').selectOption('p0');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.priority === 'p0');
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: 'compact' }).click();
  await page.waitForTimeout(100);
  const search = new URLSearchParams(await page.evaluate(() => location.search));
  assert.deepEqual([search.get('view'), search.get('layout')], ['my', 'table']);
  await changed(page, 't4', null);
  await page.waitForFunction(() => document.querySelectorAll('.task-table-row').length === 2);
  assert.deepEqual(errors, []);
});

test('typing over a date of the filter uses no date on the way, and a menu that closes keeps the finished one', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2026-12-26')));
  const keys = await dateKeys(page);
  const asked = () => page.evaluate(() => [...new Set((window as any).__deftApiCalls.map((c: any) => /date_from=([^&]*)/.exec(c.path)?.[1]).filter(Boolean))]);
  await page.getByRole('button', { name: /^Due/ }).first().click();
  const from = page.getByLabel('From', { exact: true });
  await from.focus();
  // With its first number typed, a day or a month is already a whole date.
  await page.keyboard.type(keys('2027-11-15'), { delay: 120 });
  assert.equal(await from.inputValue(), '2027-11-15');
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2027-11-15')));
  assert.deepEqual(await asked(), ['2026-12-26', '2027-11-15']);
  await page.getByLabel('To', { exact: true }).focus();
  await from.focus();
  await page.keyboard.type(keys('2028-10-12'), { delay: 20 });
  await page.mouse.click(5, 5);
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2028-10-12')));
  assert.deepEqual(await asked(), ['2026-12-26', '2027-11-15', '2028-10-12']);
  await page.getByRole('button', { name: /^Due/ }).first().click();
  await from.focus();
  await page.keyboard.type('2029-7-1', { delay: 20 });
  await page.mouse.click(5, 5);
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2029-07-01')));
  assert.deepEqual(await asked(), ['2026-12-26', '2027-11-15', '2028-10-12', '2029-07-01']);
  assert.deepEqual(errors, []);
});

test('a project archived while another page was open is not shown when Tasks opens again', async (t) => {
  const { page, errors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL] });
  await card(page, 't4').waitFor();
  await comeBack(page, () => page.evaluate((left: unknown) => {
    (window as any).__deftTestData.projects = [left];
    (window as any).__deftProjectChange({ id: 'p1', action: 'archived' });
    window.history.replaceState(null, '', '/tasks');
  }, BEACON));
  // The server has not answered yet.
  assert.equal(await page.getByText(PROJECT.name).count(), 0);
  assert.equal(await card(page, 't4').count(), 0);
  await h1(page, 'Beacon').waitFor();
  await answer(page);
  await card(page, 'b1').waitFor();
  assert.deepEqual(errors, []);
});

const askedFrom = (page: any): Promise<string[]> => page.evaluate(() => [...new Set((window as any).__deftApiCalls.filter((c: any) => c.path.startsWith('/api/tasks/table')).map((c: any) => new URLSearchParams(c.path.split('?')[1]).get('date_from')))] as string[]);

test('Escape in a date of the filter closes the menu and uses nothing of what was typed', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2026-12-26')));
  const keys = await dateKeys(page);
  const from = page.getByLabel('From', { exact: true });
  for (const typed of [keys('2027-11-15'), '2027-11-15']) {
    await page.getByRole('button', { name: /^Due/ }).first().click();
    await from.focus();
    await page.keyboard.type(typed);
    await page.keyboard.press('Escape');
    await from.waitFor({ state: 'detached' });
    await page.waitForTimeout(900);
    assert.deepEqual(await askedFrom(page), ['2026-12-26'], typed);
  }
  assert.equal(new URLSearchParams(await page.evaluate(() => location.search)).get('dateFrom'), '2026-12-26');
  assert.deepEqual(errors, []);
});

test('a date of the filter that is emptied with the keyboard is taken away, and half of one changes nothing', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  const from = page.getByLabel('From', { exact: true });
  const inAddress = () => page.evaluate(() => new URLSearchParams(location.search).get('dateFrom'));
  const empty = async (parts: number) => {
    await page.getByRole('button', { name: /^Due/ }).first().click();
    await from.focus();
    for (let part = 0; part < parts; part += 1) { await page.keyboard.press('Backspace'); await page.keyboard.press('ArrowRight'); }
  };
  await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  await empty(1);
  await page.waitForTimeout(900);
  assert.equal(await inAddress(), '2026-12-26', 'half of a date');
  await page.mouse.click(5, 5);
  await from.waitFor({ state: 'detached' });
  assert.equal(await inAddress(), '2026-12-26');
  await empty(3);
  assert.equal(await inAddress(), '2026-12-26', 'not before the pause');
  await page.waitForFunction(() => !location.search.includes('dateFrom'));
  assert.equal(await from.count(), 1, 'the menu stays open');
  await goTo(page, '/tasks?project=p1&view=table&dateFrom=2026-12-27');
  await page.keyboard.press('Escape');
  await from.waitFor({ state: 'detached' });
  await empty(3);
  await page.mouse.click(5, 5);
  await page.waitForFunction(() => !location.search.includes('dateFrom'));
  assert.deepEqual(errors, []);
});

test('a date of the filter that is emptied and typed anew at once keeps the old one until the new one is whole', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  const from = page.getByLabel('From', { exact: true });
  const inAddress = () => page.evaluate(() => new URLSearchParams(location.search).get('dateFrom'));
  await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  const keys = (await dateKeys(page))('2027-11-15');
  const emptyAndBegin = async () => {
    await page.getByRole('button', { name: /^Due/ }).first().click();
    await from.focus();
    for (let part = 0; part < 3; part += 1) { await page.keyboard.press('Backspace'); await page.keyboard.press('ArrowRight'); }
    for (let part = 0; part < 3; part += 1) await page.keyboard.press('ArrowLeft');
    await page.keyboard.type(keys.slice(0, 2));
    assert.equal(await from.evaluate((field: HTMLInputElement) => field.validity.badInput), true, 'half typed');
  };
  await emptyAndBegin();
  await page.waitForTimeout(900);
  assert.equal(await inAddress(), '2026-12-26', 'longer than the pause');
  await page.keyboard.type(keys.slice(2));
  await page.waitForFunction(() => location.search.includes('dateFrom=2027-11-15'));
  assert.deepEqual(await askedFrom(page), ['2026-12-26', '2027-11-15']);
  await page.keyboard.press('Escape');
  await from.waitFor({ state: 'detached' });
  await emptyAndBegin();
  await page.mouse.click(5, 5);
  await from.waitFor({ state: 'detached' });
  await page.waitForTimeout(900);
  assert.equal(await inAddress(), '2027-11-15', 'left while half typed');
  assert.deepEqual(errors, []);
});

test('fast typing in the search of a filter keeps every letter', async (t) => {
  const members = ['Priya Shah', 'Rahul Mehta', 'Rahel Stern'].map((name, at) => ({ id: `u${at}`, name, email: null, avatar_url: null, kind: 'human' }));
  const { page, errors } = await open(t, { answers: { 'GET /api/members': members, 'GET /api/tasks/labels': [{ id: 'l1', name: 'Print', color: '#336699' }, { id: 'l2', name: 'Paper', color: '#993366' }] } });
  for (const [menu, label, typed, left] of [['Assignee', 'Search members...', 'rahul mehta', 'Rahul Mehta'], ['Labels', 'Search labels...', 'paper', 'Paper']] as const) {
    await page.getByRole('button', { name: menu, exact: true }).click();
    const search = page.getByLabel(label);
    await search.click();
    await page.keyboard.type(typed);
    assert.equal(await search.inputValue(), typed);
    assert.ok(await search.evaluate((el: Element) => el === document.activeElement));
    const choices = await page.getByRole('dialog', { name: menu }).getByRole('checkbox').allTextContents();
    assert.deepEqual(choices.filter((name: string) => name !== 'My tasks').map((name: string) => name.endsWith(left)), [true]);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
});

test('the first click on a title does not edit it once the person went on to something else', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table' });
  const title = page.getByRole('button', { name: 'Saddle stitch and trim', exact: true });
  const field = page.getByLabel('Title for FEST-4');
  for (const goOn of [
    () => page.getByRole('button', { name: /^Priority/ }).first().click(),
    () => page.getByLabel('Priority for Print run on Press 2').focus(),
    () => page.keyboard.press('c'),
  ]) {
    await title.click();
    await goOn();
    await page.waitForTimeout(450);
    assert.equal(await field.count(), 0);
    await page.keyboard.press('Escape');
  }
  await title.click();
  await field.waitFor();
  assert.deepEqual(errors, []);
});

test('a saved view that hides the number or the title shows the table with both', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', answers: { 'GET /api/tasks/saved-views': [{ id: 'v1', name: 'Lean', user_id: 'u-priya', is_shared: false,
    config: { version: 1, view: 'table', filters: {}, projectId: 'p1', columns: ['number', 'title', 'labels'].map((id, position) => ({ id, visible: false, position })) } }] } });
  await page.getByRole('columnheader', { name: 'Labels' }).waitFor();
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: 'Lean', exact: true }).click();
  await page.getByRole('columnheader', { name: 'Labels' }).waitFor({ state: 'detached' });
  for (const name of ['ID', 'Title']) assert.equal(await page.getByRole('columnheader', { name, exact: true }).count(), 1, name);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a project archived in one tab leaves the other tab too, and archiving the last one leaves an empty page', async (t) => {
  const { page, errors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL] });
  const { page: other, errors: otherErrors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL], beside: page });
  await card(page, 't4').waitFor();
  await card(other, 't4').waitFor();
  for (const tab of [page, other]) await tab.evaluate((left: unknown) => { (window as any).__deftTestData.projects = [left]; }, BEACON);
  await page.evaluate(() => (window as any).__deftProjectChange({ id: 'p1', action: 'archived' }));
  for (const tab of [page, other]) {
    await card(tab, 'b1').waitFor();
    assert.equal(await tab.getByText(PROJECT.name).count(), 0);
  }
  for (const tab of [page, other]) await tab.evaluate(() => { (window as any).__deftTestData.projects = []; });
  await other.evaluate(() => (window as any).__deftProjectChange({ id: 'p2', action: 'archived' }));
  for (const tab of [page, other]) {
    await tab.getByRole('button', { name: 'Import tasks from CSV' }).waitFor();
    assert.equal(await tab.locator('[data-task-card]').count(), 0);
    assert.equal(await tab.getByText(NOT_HERE).count(), 0);
  }
  assert.deepEqual([errors, otherErrors], [[], []]);
});

test('the places that come with one move leave a card alone that is moved at the same time', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { keeps: true, tasks });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as any;
    w.__go = {};
    w.__deftHold = Object.fromEntries(['t3', 't4'].map((id) => [`PATCH /api/tasks/${id}`, new Promise((resolve) => { w.__go[id] = resolve; })]));
    // Each answer is made from what its own request sent.
    const server = w.__deftApiOverride;
    w.__deftApiOverride = async (method: string, bare: string, full: string) => {
      const patch = w.__deftLastPatch;
      const held = method === 'PATCH' ? w.__deftHold?.[`${method} ${bare}`] : undefined;
      if (!held) return server(method, bare, full);
      await held;
      delete w.__deftHold[`${method} ${bare}`];
      w.__deftLastPatch = patch;
      return server(method, bare, full);
    };
  });
  await dropOn(page, 't4', 't2');
  await page.waitForTimeout(200);
  await dropOn(page, 't3', 't4');
  await page.waitForTimeout(200);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2']);
  await page.evaluate(() => (window as any).__go.t4());
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2'], 'its own answer is still on its way');
  await page.evaluate(() => (window as any).__go.t3());
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2']);
  assert.deepEqual(errors, []);
});

test('two cards moved at the same time stay where they were dropped when the second answer comes first', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { keeps: true, tasks });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as any;
    w.__go = {};
    const server = w.__deftApiOverride;
    // The server does each change as it arrives; only its answers are late.
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      const said = structuredClone(server(method, bare, full));
      return method === 'PATCH' ? new Promise((resolve) => { w.__go[bare.split('/').pop()!] = () => resolve(said); }) : said;
    };
  });
  await dropOn(page, 't4', 't2');
  await page.waitForFunction(() => (window as any).__go.t4);
  await dropOn(page, 't3', 't4');
  await page.waitForFunction(() => (window as any).__go.t3);
  const dropped = ['t1', 't3', 't4', 't2'];
  assert.deepEqual(await titlesIn(page, 'todo'), dropped);
  for (const id of ['t3', 't4']) {
    await page.evaluate((one: string) => (window as any).__go[one](), id);
    await page.waitForTimeout(300);
    assert.deepEqual(await titlesIn(page, 'todo'), dropped, `the answer for ${id}`);
  }
  const reads = (await boardReads(page)).length;
  await page.evaluate(() => { const say = (window as any).__deftDeliver; say('disconnect'); say('connect'); say('presence:init', []); });
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.startsWith('/api/projects/p1/tasks?')).length > n, reads);
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'read again');
  assert.deepEqual(errors, []);
});

test('after moves that overlapped the board shows the order of the server, read once, and one move alone reads nothing', async (t) => {
  const drags = {
    'of cards with places of their own': { own: true, first: ['t4', 't2'], second: ['t3', 't4'] },
    'the second making room among cards without': { own: false, first: ['t4', 't3'], second: ['t3', 't2'] },
    'the first further down, the second making room for it': { own: false, first: ['t2', 't3'], second: ['t4', 't3'] },
  };
  type Case = { refused: number[]; answers: number[]; unread?: boolean };
  const cases: Case[] = [[], [1], [2], [1, 2]].flatMap((refused) => [[1, 2], [2, 1]].map((answers) => ({ refused, answers })));
  cases.push({ refused: [1], answers: [1, 2], unread: true }, { refused: [2], answers: [2, 1], unread: true }, { refused: [], answers: [1] }, { refused: [1], answers: [1] });
  for (const [name, { own, first, second }] of Object.entries(drags)) for (const { refused, answers, unread } of cases) {
    await t.test(`${name}, refused: ${refused.join(' and ') || 'none'}, answered: ${answers.join(' then ')}${unread ? ', list not read' : ''}`, async (at) => {
      const id = (drag: number) => (drag === 1 ? first : second)[0]!;
      const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: own ? number * 16 : 0 }));
      const { page, errors } = await open(at, { keeps: true, tasks });
      await card(page, 't4').waitFor();
      await page.waitForTimeout(300);
      await page.evaluate(([no, lost]: any[]) => {
        const w = window as any;
        w.__go = {};
        const server = w.__deftApiOverride;
        // The server does each change as it arrives; only its answers are late.
        w.__deftApiOverride = (method: string, bare: string, full: string) => {
          if (method !== 'PATCH') return lost && full.startsWith('/api/projects/p1/tasks?') ? { status: 500, body: {} } : server(method, bare, full);
          const one = bare.split('/').pop()!;
          const said = no.includes(one) ? { status: 500, body: { error: 'Unavailable' } } : structuredClone(server(method, bare, full));
          return new Promise((resolve) => { w.__go[one] = () => resolve(said); });
        };
      }, [refused.map(id), unread]);
      const before = (await boardReads(page)).length;
      for (const [one, onto] of [first, second].slice(0, answers.length)) {
        await dropOn(page, one!, onto!);
        await page.waitForFunction((card: string) => (window as any).__go[card], one);
      }
      const dropped = await titlesIn(page, 'todo');
      for (const drag of answers) {
        await page.evaluate((one: string) => (window as any).__go[one](), id(drag));
        await page.waitForTimeout(200);
        if (refused.length === 0) assert.deepEqual(await titlesIn(page, 'todo'), dropped, `answer ${drag}`);
      }
      await page.waitForTimeout(500);
      const onTheServer = await page.evaluate(() => (window as any).__deftTestData.tasks.toSorted((a: any, b: any) => a.sort_order - b.sort_order || a.number - b.number).map((row: any) => row.id));
      assert.deepEqual(await titlesIn(page, 'todo'), onTheServer);
      assert.deepEqual(await boardReads(page, before), answers.length > 1 ? ['all'] : []);
      assert.deepEqual(errors, []);
    });
  }
});

test('a change saved in the open task during a move leaves its card where the move put it', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks });
  await panelOf(page).getByRole('group', { name: 'Priority', exact: true }).waitFor();
  await hold(page, 'PATCH /api/tasks/t3');
  await dropOn(page, 't3', 't2');
  const dropped = ['t1', 't3', 't2', 't4'];
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped);
  const move = await page.evaluate(() => (window as any).__deftLastPatch);
  await pick(page, 'Priority', 'P0 — Urgent');
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').priority === 'p0');
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'saved during the move');
  // The server does the move only now.
  await page.evaluate((patch: unknown) => { (window as any).__deftLastPatch = patch; }, move);
  await letGo(page);
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'the move is answered');
  assert.deepEqual(errors, []);
});

test('a read that began before a move and answers during it moves no card, and the order of the server follows', async (t) => {
  for (const whole of [false, true]) for (const during of [1, 2]) await t.test(`${whole ? 'the whole list' : 'some tasks'}, answered during move ${during}`, async (at) => {
    const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
    const { page, errors } = await open(at, { keeps: true, tasks });
    await card(page, 't4').waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const w = window as any;
      w.__go = {};
      const server = w.__deftApiOverride;
      // The server answers as things are when it is asked; the answers are late, and no list is read after the first.
      w.__deftApiOverride = (method: string, bare: string, full: string) => {
        const list = method === 'GET' && bare === '/api/projects/p1/tasks';
        if (list && w.__go.list) return { status: 500, body: {} };
        const said = structuredClone(server(method, bare, full));
        return list || method === 'PATCH' ? new Promise((resolve) => { w.__go[list ? 'list' : bare.split('/').pop()!] = () => resolve(said); }) : said;
      };
    });
    const go = async (one: string) => { await page.evaluate((key: string) => (window as any).__go[key](), one); await page.waitForTimeout(250); };
    const asked = (one: string) => page.waitForFunction((key: string) => (window as any).__go[key], one);
    await page.evaluate((all: boolean) => {
      const say = (window as any).__deftDeliver;
      if (all) { say('disconnect'); say('connect'); say('presence:init', []); }
      else for (const id of ['t1', 't2', 't3']) say('task:updated', { id, project_id: 'p1' });
    }, whole);
    await asked('list');
    await dropOn(page, 't4', 't2');
    await asked('t4');
    if (during === 1) await go('list');
    assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't4', 't2', 't3']);
    await dropOn(page, 't3', 't4');
    await asked('t3');
    if (during === 2) await go('list');
    const dropped = ['t1', 't3', 't4', 't2'];
    assert.deepEqual(await titlesIn(page, 'todo'), dropped);
    await go('t4');
    assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'the first is answered');
    await go('t3');
    await page.waitForTimeout(500);
    const onTheServer = await page.evaluate(() => (window as any).__deftTestData.tasks.toSorted((a: any, b: any) => a.sort_order - b.sort_order || a.number - b.number).map((row: any) => row.id));
    assert.deepEqual(await titlesIn(page, 'todo'), onTheServer);
    assert.deepEqual(errors, []);
  });
});

test('the board of My Tasks shows the main person of a task, and a subtask moves to another column without a place', async (t) => {
  const mine = { assignee_id: 'u-priya', sort_order: 0 };
  const tasks = [{ ...task(4, 'Saddle stitch and trim', 'todo'), ...mine, parent_task_id: 't9' }, { ...task(3, 'Print run on Press 2', 'in_progress'), ...mine }, { ...task(7, 'Spot-check colour', 'in_progress'), ...mine }];
  const { page, errors } = await open(t, { at: '/tasks?view=my', tasks, keeps: true, answers: { 'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }] } });
  await card(page, 't3').getByTitle('Priya Shah').first().waitFor();
  await dropOn(page, 't4', 't7');
  await page.waitForFunction(() => (window as any).__deftLastPatch);
  const { expected_updated_at: _version, ...change } = await page.evaluate(() => (window as any).__deftLastPatch);
  assert.deepEqual(change, { status: 'in_progress' });
  assert.deepEqual(errors, []);
});

test('the export of the table of My Tasks has the order on the screen', async (t) => {
  const { page } = await open(t, { at: '/tasks?view=my&layout=table', tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
  await page.getByRole('columnheader').getByRole('button', { name: 'Title' }).click();
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: 'Group rows' }).click();
  await page.getByRole('menuitemradio', { name: 'Status', exact: true }).click();
  await page.keyboard.press('Escape');
  await answerExport(page);
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await page.getByRole('button', { name: 'Exporting...' }).waitFor();
  const { tz: _tz, ...asked } = await exportQuery(page);
  assert.deepEqual(asked, { mine: 'true', group: 'project:asc', sort: 'status:asc:last,title:asc:last' });
});

// A change of a field is saved in place of what the page knows, and of nothing else.
/** Somebody else changes the open task. Told to the page or not. */
const colleague = (page: any, change: object, tell = false) => page.evaluate(([fields, told]: [any, boolean]) => {
  const one = (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4');
  Object.assign(one, fields, fields.metadata && { metadata: { ...one.metadata, ...fields.metadata } }, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
  if (told) (window as any).__deftDeliver('task:updated', { id: 't4', changed_fields: Object.keys(fields) });
}, [change, tell]);
const patches = (page: any): Promise<Array<{ change: any; expected: any; order?: { browser: string; at: number } }>> => page.evaluate(() => (window as any).__patches ?? []);
const pressUseMine = (page: any) => messages(page).getByRole('button', { name: 'Use mine' });

test('a change that arrives after a newer one of the same field changes nothing and says nothing', async (t) => {
  for (const [kind, turn] of Object.entries(TURNS)) {
    if (kind === 'label') continue;
    const { page, errors } = await orderedServer(t, { offline: true });
    const slow = await catchNext(page, PATCH_T4, 'released');
    await turn.first(page);
    await slow.caught();
    await backToT4(page);
    await turn.second(page);
    // The page goes away: the second goes out beside the first, and arrives before it.
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    await until(page, turn.secondShown);
    await slow.release();
    await until(page, turn.secondShown);
    const held = await kept(page);
    assert.equal({ title: held.title, status: held.status, 'custom field': held.metadata.paper }[kind], { title: 'Second', status: 'in_progress', 'custom field': 'Second' }[kind]);
    assert.equal(await page.locator('[data-toast]').count(), 0, kind);
    const [first, second] = (await patches(page)).map(({ expected }) => Object.values(expected.metadata ?? expected)[0]);
    assert.deepEqual([first, second], { title: [['Saddle stitch and trim'], ['Saddle stitch and trim', 'First']], status: [['todo'], ['todo', 'done']], 'custom field': [['Coated'], ['Coated', 'First']] }[kind]);
    assert.deepEqual(errors, []);
  }
});

test('a colleague who changed another field does not stand in the way', async (t) => {
  const { page } = await orderedServer(t);
  await colleague(page, { priority: 'p3', title: 'Trim first', metadata: { copies: '900' } });
  await pick(page, 'Status', 'Done');
  await until(page, TURNS.status!.firstShown);
  await writeField('Paper', 'First')(page);
  await until(page, TURNS['custom field']!.firstShown);
  const held = await kept(page);
  assert.deepEqual([held.status, held.priority, held.title, held.metadata], ['done', 'p3', 'Trim first', { paper: 'First', copies: '900' }]);
  assert.equal(await page.locator('[data-toast]').count(), 0);
});

test('a field that a colleague changed keeps their value, the message names it, and Use mine puts the own one in its place', async (t) => {
  for (const { theirs, make, message, then, asks, mine } of [
    { theirs: { status: 'in_review' }, make: (page: any) => pick(page, 'Status', 'Done'), message: 'Status was changed to “In Review” meanwhile, so “Done” was not saved.',
      then: { status: 'cancelled' }, asks: 'Status was changed to “Cancelled” meanwhile, so “Done” was not saved.', mine: { status: 'done' } },
    { theirs: { metadata: { paper: null } }, make: writeField('Paper', 'First'), message: 'Paper was cleared meanwhile, so “First” was not saved.',
      then: { metadata: { paper: 'Matt' } }, asks: 'Paper was changed to “Matt” meanwhile, so “First” was not saved.', mine: { metadata: { paper: 'First', copies: '200' } } },
    { theirs: { recurrence: 'daily' }, make: (page: any) => pick(page, 'Repeats', 'None'), message: 'Repeats was changed to “Daily” meanwhile, so it was not cleared.',
      then: { recurrence: 'monthly' }, asks: 'Repeats was changed to “Monthly” meanwhile, so it was not cleared.', mine: { recurrence: null } },
  ]) {
    const { page, errors } = await orderedServer(t, { tasks: [{ ...TASKS[0]!, recurrence: 'weekly', metadata: { paper: 'Coated', copies: '200' } }, ...TASKS.slice(1)] });
    await colleague(page, theirs);
    await make(page);
    const said = messages(page).locator('[data-toast]');
    await said.getByText(message).waitFor();
    assert.equal(await said.getByRole('button').count(), 2, 'one button beside Dismiss');
    // Changed once more: only the value that was named is replaced, so it is asked again.
    await colleague(page, then);
    await pressUseMine(page).click();
    await said.getByText(asks).waitFor();
    assert.equal(await said.count(), 1);
    await pressUseMine(page).click();
    await said.waitFor({ state: 'detached' });
    const held = await kept(page);
    for (const [field, value] of Object.entries(mine)) assert.deepEqual(held[field], value);
    assert.deepEqual(errors, []);
  }
});

test('Try again over a title that somebody changed meanwhile asks first', async (t) => {
  const { page, errors } = await orderedServer(t, { refused: T4_LOST });
  await writeTitle('First')(page);
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await closeTask(page);
  await messages(page).getByText('The title “First” was not saved.').waitFor();
  await works(page);
  await colleague(page, { title: 'Trim on Friday' }, true);
  await again(page);
  await messages(page).getByText('The title was changed to “Trim on Friday” meanwhile, so “First” was not saved.').waitFor();
  assert.equal((await kept(page)).title, 'Trim on Friday');
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'First');
  assert.deepEqual(errors, []);
});

test('a title that a colleague changed while it is being written is not replaced, also when the writing goes on', async (t) => {
  const { page, errors } = await orderedServer(t);
  await panelOf(page).getByRole('heading').first().click();
  await colleague(page, { title: 'Trim on Friday' }, true);
  await until(page, (shown) => shown.card.includes('Trim on Friday'));
  const said = 'The title was changed to “Trim on Friday” meanwhile, so yours is not saved.';
  await titleBox(page).fill('Trim by');
  await panelOf(page).getByRole('alert').getByText(said).waitFor();
  await titleBox(page).fill('Trim by noon');
  await page.waitForFunction(() => (window as any).__patches.length === 2);
  await panelOf(page).getByRole('alert').getByText(said).waitFor();
  assert.equal((await kept(page)).title, 'Trim on Friday');
  await panelOf(page).getByRole('button', { name: 'Use mine' }).click();
  await heading(page, 'Trim by noon').waitFor();
  assert.equal((await kept(page)).title, 'Trim by noon');
  // Escape leaves theirs.
  await panelOf(page).getByRole('heading').first().click();
  await colleague(page, { title: 'Trim on Monday' });
  await titleBox(page).fill('Trim later');
  await panelOf(page).getByRole('button', { name: 'Use mine' }).waitFor();
  await titleBox(page).press('Escape');
  await heading(page, 'Trim on Monday').waitFor();
  assert.equal((await kept(page)).title, 'Trim on Monday');
  assert.deepEqual(errors, []);
});

test('changes made one after the other, or after an answer that was lost, are no surprise to each other', async (t) => {
  const { page, errors } = await orderedServer(t);
  for (const status of ['In Progress', 'In Review', 'Done']) { await pick(page, 'Status', status); await until(page, (s) => s.status.includes(status)); }
  for (const words of ['One', 'Two']) { await writeTitle(words)(page); await heading(page, words).waitFor(); }
  // Saved, but the answer is lost.
  await refuse(page, T4_LOST);
  await pick(page, 'Priority', 'P0 — Urgent');
  await messages(page).getByText('was not saved').waitFor();
  await colleague(page, { priority: 'p0' });
  await works(page);
  await pick(page, 'Priority', 'P3 — Low');
  await until(page, (s) => s.priority.includes('P3'));
  assert.deepEqual((await patches(page)).at(-1)!.expected, { priority: ['p1', 'p0'] });
  assert.deepEqual([(await kept(page)).status, (await kept(page)).title, (await kept(page)).priority], ['done', 'Two', 'p3']);
  assert.equal(await page.getByText('meanwhile').count(), 0);
  assert.deepEqual(errors, []);
});

test('the message about a changed title fits a phone', async (t) => {
  const { page } = await orderedServer(t, { width: 390 });
  await colleague(page, { title: 'A title that somebody else made rather long, to see how it stands beside the button' });
  await writeTitle('Mine')(page);
  await panelOf(page).getByRole('button', { name: 'Use mine' }).waitFor();
  if (process.env.DEFT_TEST_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_TEST_SHOTS, 'task-changed.png') });
  const [alert, button] = [await box(panelOf(page).getByRole('alert')), await box(panelOf(page).getByRole('button', { name: 'Use mine' }))];
  assert.ok(alert.x >= 0 && alert.x + alert.width <= 390 && button.x + button.width <= alert.x + alert.width);
});

/** The table with one title written over. */
const retitleInTable = async (t: any, extra: Options, words = 'Trim by noon') => {
  const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table', ...extra }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  const field = page.getByLabel('Title for FEST-4');
  await field.fill(words);
  await field.press('Enter');
  return { page, errors, field };
};

test('a title of the table that is not saved is named with its reason, the box keeps the words, and Try again saves it', async (t) => {
  for (const [refused, reason] of [['network-error', 'Check your connection and try again.'], [{ status: 500, body: { error: 'Failed to update task' } }, 'The server could not do it. Try again.']] as const) {
    const { page, errors, field } = await retitleInTable(t, { refused: { 'PATCH /api/tasks/t4': refused } });
    const said = messages(page).locator('[data-toast]');
    await said.getByText(`The title “Trim by noon” was not saved. ${reason}`).waitFor();
    assert.equal(await page.getByText('restored').count(), 0);
    assert.equal(await field.inputValue(), 'Trim by noon');
    await again(page);
    await page.waitForFunction(() => document.querySelectorAll('[data-toast]').length === 1);
    await said.getByText('was not saved').waitFor();
    await works(page);
    await again(page);
    await said.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Trim by noon', exact: true }).waitFor();
    assert.equal(await field.count(), 0, 'the box closes with it');
    assert.equal((await kept(page)).title, 'Trim by noon');
    assert.deepEqual(errors, []);
  }
});

test('the message about a title of the table goes when a later title was saved', async (t) => {
  const { page, field } = await retitleInTable(t, { refused: T4_LOST });
  await messages(page).getByText('was not saved').waitFor();
  await works(page);
  await field.fill('Trim on Friday');
  await field.press('Enter');
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Trim on Friday');
});

test('a title of the table that somebody else changed asks before it takes its place', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  await colleague(page, { title: 'Theirs' });
  await page.getByLabel('Title for FEST-4').fill('Mine');
  await page.getByLabel('Title for FEST-4').press('Enter');
  await messages(page).getByText('The title was changed to “Theirs” meanwhile, so “Mine” was not saved.').waitFor();
  assert.equal((await kept(page)).title, 'Theirs');
  await page.waitForFunction(() => (window as any).__deftApiCalls.at(-1).method === 'GET');
  await drawn(page);
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Mine');
});

test('a change in the table goes by its own field: what somebody else changed beside it is no reason to refuse it', async (t) => {
  const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  const priority = page.getByLabel('Priority for Saddle stitch and trim');
  const was = (await kept(page)).priority;
  await colleague(page, { title: 'Theirs' });
  await priority.selectOption('p0');
  await page.getByRole('button', { name: 'Theirs', exact: true }).waitFor();
  const now = await kept(page);
  assert.deepEqual([now.priority, now.title], ['p0', 'Theirs']);
  assert.deepEqual((await patches(page)).at(-1)!.expected, { priority: [was] });
  assert.equal(await messages(page).locator('[data-toast]').count(), 0);

  // The same field: theirs stays, and is shown.
  await colleague(page, { priority: 'p2' });
  await page.getByLabel('Priority for Theirs').selectOption('p3');
  await messages(page).getByText('Not saved. Someone else changed it meanwhile.').waitFor();
  await page.waitForFunction(() => (document.querySelector('[aria-label="Priority for Theirs"]') as HTMLSelectElement).value === 'p2');
  assert.equal((await kept(page)).priority, 'p2');
  // Made again on what is there now, it is saved, and the message about it goes.
  await page.getByLabel('Priority for Theirs').selectOption('p3');
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached', timeout: 3_000 });
  assert.equal((await kept(page)).priority, 'p3');
  assert.deepEqual(errors, []);
});

test('a status chosen in the open task can be taken back in the table while it is on its way', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table&task=FEST-4', width: 1440 });
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  const cell = page.locator('tr', { hasText: 'Saddle stitch and trim' }).locator('[data-column-id="status"] button');
  await cell.click();
  const menu = page.getByRole('menu', { name: 'Status' });
  assert.equal(await menu.getByRole('menuitem', { name: 'Done', exact: true }).isDisabled(), true);
  await menu.getByRole('menuitem', { name: 'To Do', exact: true }).click();
  await slow.release();
  await page.waitForFunction(() => (window as any).__patches.length === 2);
  await drawn(page);
  assert.equal((await kept(page)).status, 'todo');
});

test('a change of several tasks that is not sent after all does not hold the next one of them', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table&task=FEST-4' });
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await closeTask(page);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select Saddle stitch and trim' }).locator('xpath=..').click();
  await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Priority' }).click();
  await page.getByRole('menuitem').first().click();
  await page.getByRole('button', { name: 'Apply change' }).click();
  await drawn(page);
  // The sign-in ends while it waits for the change before it.
  await page.evaluate(() => (window as any).__endSession());
  await slow.release();
  await page.getByRole('button', { name: 'Apply change' }).waitFor({ state: 'detached' });
  assert.equal(await sent(page, 'PATCH', '/api/tasks/bulk'), 0);
  await page.evaluate(() => (window as any).__sessionBack());
  await goTo(page, '/tasks?project=p1&view=table&task=FEST-4');
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Priority', 'P3 — Low');
  await page.waitForFunction(() => (window as any).__patches.length === 2);
  assert.equal((await kept(page)).priority, 'p3');
});

test('three quick steps of a status are all taken, also when the last is not allowed from the first', async (t) => {
  const { page, errors } = await orderedServer(t);
  // As the server has it: from Cancelled a task can go to Backlog, To Do or In Progress, never straight to Done.
  await page.evaluate(() => {
    const plain = (window as any).__deftApiOverride, next: Record<string, string[]> = { todo: ['in_progress', 'done', 'backlog', 'cancelled'], cancelled: ['backlog', 'todo', 'in_progress'], backlog: ['todo', 'in_progress', 'done', 'cancelled'] };
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      const change = (window as any).__deftLastPatch, expected = (window as any).__deftLastExpected;
      if (method !== 'PATCH' || !change.status) return plain(method, bare, full);
      return new Promise<void>((resolve) => { ((window as any).__steps ??= []).push(resolve); }).then(() => {
        const from = (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status;
        if (!next[from]?.includes(change.status)) return { status: 400, body: { error: 'Invalid status transition', code: 'INVALID_TRANSITION', current_status: from, requested_status: change.status, allowed_next_statuses: next[from] } };
        Object.assign(window, { __deftLastPatch: change, __deftLastExpected: expected });
        return plain(method, bare, full);
      });
    };
  });
  for (const status of ['Cancelled', 'Backlog', 'Done']) await pick(page, 'Status', status);
  for (let step = 1; step <= 3; step += 1) {
    await page.waitForFunction((count: number) => (window as any).__steps?.length === count, step);
    await page.evaluate(() => (window as any).__steps.at(-1)());
  }
  await until(page, (shown) => shown.status.includes('Done') && shown.column === 'done');
  assert.equal((await kept(page)).status, 'done');
  assert.equal(await page.locator('[data-toast]').count(), 0);
  assert.deepEqual(errors, []);
});

/** Another tab of this browser renews the token of the person here, or signs somebody else in. */
/** Longer than a title waits before it is saved. */
const pastTheTyping = (page: any) => page.waitForTimeout(900);
const LEAVINGS: Record<string, (page: any) => Promise<void>> = {
  'after half a second': pastTheTyping,
  'on closing the task': closeTask,
  'on leaving the page': (page) => page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); }),
};

for (const [what, act] of Object.entries<(page: any) => Promise<number>>({
  'a title': async (page) => {
    await page.getByLabel('Title for FEST-4').fill('Mine');
    await storeToken(page, 'u-jonas');
    await page.getByLabel('Title for FEST-4').press('Enter');
    await messages(page).getByText('“Mine” was not saved').waitFor();
    return 0;
  },
  'Use mine': async (page) => {
    await colleague(page, { title: 'Theirs' });
    await page.getByLabel('Title for FEST-4').fill('Mine');
    await page.getByLabel('Title for FEST-4').press('Enter');
    await pressUseMine(page).waitFor();
    await storeToken(page, 'u-jonas');
    await pressUseMine(page).click();
    await messages(page).getByText('“Mine” was not saved. Check your connection').waitFor();
    return 1;
  },
  'a change of several tasks': async (page) => {
    await page.getByLabel('Title for FEST-4').press('Escape');
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select Saddle stitch and trim' }).locator('xpath=..').click();
    await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Priority' }).click();
    await page.getByRole('menuitem').first().click();
    await storeToken(page, 'u-jonas');
    await page.getByRole('button', { name: 'Apply change' }).click();
    await page.getByRole('button', { name: 'Apply change' }).waitFor({ state: 'detached' });
    return 0;
  },
})) test(`${what} in the table is not sent for somebody who signed in in another tab meanwhile`, async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  const before = await act(page);
  await drawn(page);
  assert.equal((await patches(page) ?? []).length + await sent(page, 'PATCH', '/api/tasks/bulk'), before);
  assert.notEqual((await kept(page)).title, 'Mine');
});

test('a title that waits is sent only for the person who typed it', async (t) => {
  for (const [when, leave] of Object.entries(LEAVINGS)) for (const [person, count] of [['u-mira', 0], ['u-priya', 1]] as const) {
    const { page, errors } = await orderedServer(t);
    await panelOf(page).getByRole('heading').first().click();
    await titleBox(page).fill('Trim by noon');
    await storeToken(page, person);
    await leave(page);
    await pastTheTyping(page);
    assert.equal((await patches(page)).length, count, `${when}, ${person}`);
    assert.equal((await kept(page)).title, count ? 'Trim by noon' : 'Saddle stitch and trim');
    assert.equal(await page.locator('[data-toast]').count(), 0, when);
    assert.deepEqual(errors, []);
  }
});

test("a field of the project that waits when the task closes is sent only for the person who typed it", async (t) => {
  for (const [person, count] of [['u-mira', 0], ['u-priya', 1]] as const) {
    const { page, errors } = await orderedServer(t);
    await panelOf(page).getByLabel('Paper', { exact: true }).fill('Matt');
    await storeToken(page, person);
    await closeTask(page);
    await drawn(page);
    assert.equal((await patches(page)).length, count, person);
    assert.equal((await kept(page)).metadata.paper, count ? 'Matt' : 'Coated');
    assert.equal(await page.locator('[data-toast]').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('words typed during a save that has no answer yet, and its refusal, stay with the person who typed them', async (t) => {
  for (const [person, count] of [['u-mira', 1], ['u-priya', 2]] as const) for (const closes of [false, true]) {
    const { page, errors } = await orderedServer(t);
    await panelOf(page).getByRole('heading').first().click();
    const slow = await catchNext(page, PATCH_T4, 'released');
    await titleBox(page).fill('Trim');
    await slow.caught();
    await titleBox(page).fill('Trim by noon');
    // In the way of the first one, so it is refused.
    if (person === 'u-mira') await colleague(page, { title: 'Theirs' });
    await storeToken(page, person);
    if (closes) await closeTask(page);
    await pastTheTyping(page);
    await slow.release();
    await pastTheTyping(page);
    assert.equal((await patches(page)).length, count, person);
    assert.equal((await kept(page)).title, count === 2 ? 'Trim by noon' : 'Theirs');
    assert.equal(await page.locator('[data-toast]').count(), 0);
    assert.equal(await page.getByText('is not saved').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a field that waits behind another change of the task is not sent once somebody else has signed in', async (t) => {
  const { page } = await orderedServer(t);
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await writeField('Paper', 'Matt')(page);
  await storeToken(page, 'u-mira');
  await slow.release();
  await drawn(page);
  assert.equal((await patches(page)).length, 1);
  assert.equal((await kept(page)).metadata.paper, 'Coated');
  assert.equal(await page.locator('[data-toast]').count(), 0);
});

test('a link shown to copy by hand goes when the task is not there any more, also when the panel stays for a half-written comment', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); document.execCommand = () => false; });
  await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
  await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
  await page.keyboard.type('Half a thought');
  await panelOf(page).getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Copy link' }).click();
  const byHand = page.getByRole('dialog', { name: 'Couldn’t copy' });
  await byHand.waitFor();
  await refuseTask(page);
  await panelOf(page).getByText('This task is no longer available').waitFor();
  await byHand.waitFor({ state: 'detached' });
});

test('a subtask that a colleague set back after it was done here can be set done again', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0]!, subtasks: [child] }, ...TASKS.slice(1)], unlisted: [child] });
  const server = (status?: string) => page.evaluate((next: string | undefined) => {
    const { tasks, unlisted } = (window as any).__deftTestData;
    if (next) unlisted[0].status = next;
    tasks[0].subtasks = [{ ...unlisted[0] }];
    return unlisted[0].status;
  }, status);
  await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
  const mark = (name: string) => panelOf(page).getByRole('button', { name: `${name} Fold the cover`, exact: true });
  await mark('Complete').click();
  await mark('Reopen').waitFor();
  assert.equal(await server(), 'done');
  await server('in_progress');
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4' }));
  await mark('Complete').click();
  await mark('Reopen').waitFor();
  assert.equal(await server(), 'done');
  assert.equal(await page.getByText('was not saved').count(), 0);
  assert.deepEqual(errors, []);
});

test('Use mine of a title replaces just the one that the message named, also when it is pressed before the task is read again', async (t) => {
  for (const third of [null, 'Trim on Monday']) {
    const { page, errors } = await orderedServer(t);
    await writeTitle('First')(page);
    await heading(page, 'First').waitFor();
    await colleague(page, { title: 'Trim on Friday' });
    const read = await catchNext(page, 'GET /api/tasks/t4', 'released');
    await writeTitle('Mine')(page);
    await panelOf(page).getByRole('alert').getByText('The title was changed to “Trim on Friday” meanwhile').waitFor();
    await read.caught();
    if (third) await colleague(page, { title: third });
    await panelOf(page).getByRole('button', { name: 'Use mine' }).click();
    await page.waitForFunction(() => (window as any).__patches.length === 3);
    assert.deepEqual((await patches(page)).at(-1)!.expected, { title: ['Trim on Friday'] });
    if (third) {
      await panelOf(page).getByRole('alert').getByText(`The title was changed to “${third}” meanwhile`).waitFor();
      assert.equal((await kept(page)).title, third);
      await panelOf(page).getByRole('button', { name: 'Use mine' }).click();
      await page.waitForFunction(() => (window as any).__patches.length === 4);
      assert.deepEqual((await patches(page)).at(-1)!.expected, { title: [third] });
    }
    await heading(page, 'Mine').waitFor();
    assert.equal((await kept(page)).title, 'Mine');
    await read.release();
    await heading(page, 'Mine').waitFor();
    assert.deepEqual(errors, []);
  }
});

test('Use mine of a title in the table works at once, before the table is read again, and replaces just the title that was named', async (t) => {
  for (const third of [null, 'Trim on Monday']) {
    const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
    await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
    await page.keyboard.press('Enter');
    await colleague(page, { title: 'Theirs' });
    const read = await catchNext(page, 'GET /api/tasks/table', 'released');
    await page.getByLabel('Title for FEST-4').fill('Mine');
    await page.getByLabel('Title for FEST-4').press('Enter');
    await messages(page).getByText('The title was changed to “Theirs” meanwhile, so “Mine” was not saved.').waitFor();
    await read.caught();
    // Another field in between does not matter; another title does.
    await colleague(page, { priority: 'p3', ...(third && { title: third }) });
    await pressUseMine(page).click();
    await page.waitForFunction(() => (window as any).__patches.length === 2);
    const { order: _order, ...asked } = (await patches(page)).at(-1)!;
    assert.deepEqual(asked, { change: { title: 'Mine' }, expected: { title: ['Theirs'] } });
    if (third) {
      await messages(page).getByText(`The title was changed to “${third}” meanwhile, so “Mine” was not saved.`).waitFor();
      assert.equal((await kept(page)).title, third);
      await pressUseMine(page).click();
    }
    await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
    assert.deepEqual([(await kept(page)).title, (await kept(page)).priority], ['Mine', 'p3']);
    await read.release();
    await page.getByRole('button', { name: 'Mine', exact: true }).waitFor();
    assert.equal(await page.getByLabel('Title for FEST-4').count(), 0, 'the box closes with it');
    assert.deepEqual(errors, []);
  }
});

test('Try again of a title in the table asks first when somebody else gave the task another one meanwhile', async (t) => {
  const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table', refused: T4_LOST }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Title for FEST-4').fill('Mine');
  await page.getByLabel('Title for FEST-4').press('Enter');
  await messages(page).getByText('The title “Mine” was not saved.').waitFor();
  await page.getByLabel('Title for FEST-4').press('Escape');
  await works(page);
  await colleague(page, { title: 'Theirs' }, true);
  await page.locator('tr', { hasText: 'FEST-4' }).getByText('Theirs', { exact: true }).waitFor();
  await again(page);
  await messages(page).getByText('The title was changed to “Theirs” meanwhile, so “Mine” was not saved.').waitFor();
  assert.equal((await kept(page)).title, 'Theirs');
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Mine');
  assert.deepEqual(errors, []);
});

test('a title of the table that is the new one by then counts as saved', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  await colleague(page, { title: 'Theirs' });
  await page.getByLabel('Title for FEST-4').fill('Mine');
  await page.getByLabel('Title for FEST-4').press('Enter');
  await pressUseMine(page).waitFor();
  await colleague(page, { title: 'Mine' });
  await refuse(page, { 'PATCH /api/tasks/t4': { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } } });
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Mine', exact: true }).waitFor();
});

// A change, and the value before it chosen again while the first is still on its way, which then arrives last.
/** A day picked in the calendar of a date. As in the browser, the day that the field stands on already is no choice. */
const pickDay = (page: any, name: string, day: string) => panelOf(page).getByRole('button', { name }).locator('xpath=following-sibling::input').evaluate((field: HTMLInputElement, value: string) => {
  if (field.value === value) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
}, day);
const typeTitle = (words: string) => async (page: any) => {
  await panelOf(page).getByRole('heading').first().click();
  // Letter by letter it is another title in between.
  await titleBox(page).fill(`${words}.`);
  await titleBox(page).fill(words);
  await titleBox(page).press('Enter');
};
type Back = { there: (page: any) => Promise<void>; back: (page: any) => Promise<void>; holds: (row: any) => unknown; was: unknown; shown: (page: any) => Promise<unknown>; says: unknown };
const BACKS: Record<string, Back> = {
  status: { there: (page) => pick(page, 'Status', 'Backlog'), back: (page) => pick(page, 'Status', 'To Do'), holds: (row) => row.status, was: 'todo',
    shown: async (page) => (await shownOfT4(page)).column, says: 'todo' },
  assignee: { there: (page) => pick(page, 'Assignee', 'Jonas Weber'), back: (page) => pick(page, 'Assignee', 'Mei Tan'), holds: (row) => row.assignee_id, was: 'u-mei',
    shown: async (page) => (await fieldOf(page, 'Assignee').textContent()).includes('Mei Tan'), says: true },
  'due date': { there: (page) => pickDay(page, 'Due date', '2027-01-02'), back: (page) => pickDay(page, 'Due date', '2026-12-28'), holds: (row) => row.due_date.slice(0, 10), was: '2026-12-28',
    shown: async (page) => (await panelOf(page).getByRole('button', { name: /^Due date/ }).getAttribute('aria-label')).includes('Dec 28'), says: true },
  'start date': { there: (page) => pickDay(page, 'Start date', '2027-01-02'), back: (page) => pickDay(page, 'Start date', '2026-12-20'), holds: (row) => row.start_date.slice(0, 10), was: '2026-12-20',
    shown: async (page) => (await panelOf(page).getByRole('button', { name: /^Start date/ }).getAttribute('aria-label')).includes('Dec 20'), says: true },
  // One title waits for the other in the same box, so the task is opened again in between.
  title: { there: writeTitle('Fold'), back: async (page) => { await backToT4(page); await typeTitle('Saddle stitch and trim')(page); }, holds: (row) => row.title, was: 'Saddle stitch and trim',
    shown: async (page) => (await shownOfT4(page)).title, says: 'Saddle stitch and trim' },
  'field of the project': { there: writeField('Paper', 'Matt'), back: writeField('Paper', 'Coated'), holds: (row) => row.metadata.paper, was: 'Coated', shown: async (page) => (await shownOfT4(page)).paper, says: 'Coated' },
  'choice of the project': { there: async (page) => { await panelOf(page).getByLabel('Finish', { exact: true }).selectOption('Gloss'); }, back: async (page) => { await panelOf(page).getByLabel('Finish', { exact: true }).selectOption('Raw'); },
    holds: (row) => row.metadata.finish, was: 'Raw', shown: (page) => panelOf(page).getByLabel('Finish', { exact: true }).inputValue(), says: 'Raw' },
};
const people = ['Mei Tan', 'Jonas Weber'].map((name) => ({ id: `u-${name.split(' ')[0]!.toLowerCase()}`, name, avatar_url: null, kind: 'human' }));
const backServer = async (t: any, order: 'kept' | 'lost', extra: Options = {}, opensTask = !extra.at) => {
  const first = { ...TASKS[0]!, metadata: { paper: 'Coated', copies: '200', finish: 'Raw' }, assignee_id: 'u-mei', assignee_name: 'Mei Tan', due_date: '2026-12-28T00:00:00.000Z', start_date: '2026-12-20T00:00:00.000Z' };
  const opened = await orderedServer(t, { clock: true, tasks: [first, ...TASKS.slice(1)], answers: { 'GET /api/tasks/labels': [URGENT], 'GET /api/members': people },
    customFields: [...PAPER, { id: 'copies', label: 'Copies', type: 'text' }, { id: 'finish', label: 'Finish', type: 'select', options: ['Raw', 'Gloss'] }], ...extra }, opensTask);
  await opened.page.evaluate((how: string) => { (window as any).__order = how; }, order);
  return opened;
};
const answeredAll = (page: any, count: number) => page.waitForFunction((n: number) => (window as any).__patches.length === n, count).then(() => drawn(page));

for (const [kind, { there, back, holds, was, shown, says }] of Object.entries(BACKS)) {
  for (const [how, order, leave] of [['', 'kept', false], [', when the page goes away', 'kept', true], [', and the server was started again', 'lost', false]] as const) {
    test(`${kind}: a value that is changed back while the change is on its way stays as chosen last${how}`, async (t) => {
      const { page, errors } = await backServer(t, order);
      const slow = await catchNext(page, PATCH_T4, 'released');
      await there(page);
      await slow.caught();
      await back(page);
      await drawn(page);
      if (leave) await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
      else await pastTheWait(page);
      await answeredAll(page, 2);
      assert.deepEqual([holds(await kept(page)), await shown(page)], [was, says]);
      await slow.release();
      if (order === 'lost') await answeredAll(page, 3);
      await drawn(page);
      assert.deepEqual([holds(await kept(page)), await shown(page)], [was, says]);
      assert.equal(await page.locator('[data-toast]').count(), 0);
      const places = (await patches(page)).map((one) => one.order!);
      assert.ok(places.every((one, i) => one.browser === places[0]!.browser && (i === 0 || one.at > places[i - 1]!.at)), JSON.stringify(places));
      assert.deepEqual(errors, []);
    });
  }
}

test('a change back of which the first arrives late takes no value of a colleague away', async (t) => {
  for (const order of ['kept', 'lost'] as const) {
    const { page } = await backServer(t, order);
    const slow = await catchNext(page, PATCH_T4, 'released');
    await BACKS.status!.there(page);
    await slow.caught();
    await BACKS.status!.back(page);
    await pastTheWait(page);
    await answeredAll(page, 2);
    await colleague(page, { status: 'cancelled' }, true);
    await slow.release();
    await until(page, ({ column }) => column === 'cancelled');
    assert.equal((await kept(page)).status, 'cancelled');
    assert.equal(await page.locator('[data-toast]').count(), 0);
  }
});

for (const [kind, theirs] of Object.entries({ status: { status: 'backlog' }, assignee: { assignee_id: 'u-jonas', assignee_name: 'Jonas Weber' }, 'field of the project': { metadata: { paper: 'Matt' } } })) {
  test(`${kind}: a colleague's choice stays, also when it is the same as the one that arrives late`, async (t) => {
    const { there, back, holds, was } = BACKS[kind]!;
    for (const told of [true, false]) {
      const { page, errors } = await backServer(t, 'lost');
      const slow = await catchNext(page, PATCH_T4, 'released');
      await there(page);
      await slow.caught();
      await back(page);
      await pastTheWait(page);
      await answeredAll(page, 2);
      assert.equal(holds(await kept(page)), was);
      await colleague(page, theirs, told);
      const chosen = holds(await kept(page));
      assert.notEqual(chosen, was);
      await slow.release();
      await drawn(page);
      await drawn(page);
      assert.deepEqual([holds(await kept(page)), (await patches(page)).length], [chosen, 2]);
      // The page shows it too.
      if (kind === 'status') await until(page, ({ column }) => column === 'backlog');
      else if (kind === 'assignee') await fieldOf(page, 'Assignee').getByText('Jonas Weber').waitFor();
      else await until(page, ({ paper }) => paper === 'Matt');
      assert.equal(await page.locator('[data-toast]').count(), 0);
      assert.deepEqual(errors, []);
    }
  });
}

test('a card that is moved and moved back at once stays where it was put last', async (t) => {
  for (const order of ['kept', 'lost'] as const) {
    const { page, errors } = await backServer(t, order, { at: '/tasks?project=p1&view=board', tasks: [...TASKS, task(9, 'Pack the boxes', 'todo')] });
    const slow = await catchNext(page, PATCH_T4, 'released');
    await dropOn(page, 't4', 't3');
    await slow.caught();
    await dropOn(page, 't4', 't9');
    await pastTheWait(page);
    await answeredAll(page, 2);
    const inTodo = () => page.waitForFunction(() => document.querySelector('[data-column="todo"] [data-task-card="t4"]'));
    await inTodo();
    await slow.release();
    await inTodo();
    assert.equal((await kept(page)).status, 'todo');
    if (order === 'kept') assert.equal(await page.locator('[data-toast]').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a table cell that is given the value it has already says nothing of a failure', async (t) => {
  const { page } = await backServer(t, 'kept', { at: '/tasks?project=p1&view=table' });
  // It was changed to this elsewhere, and the page has not heard of it.
  await page.evaluate(() => { (window as any).__deftTestData.tasks[0].priority = 'p0'; });
  await page.getByLabel('Priority for Saddle stitch and trim').first().selectOption('p0');
  await answeredAll(page, 1);
  await page.waitForFunction(() => !(document.querySelector('[aria-label="Priority for Saddle stitch and trim"]') as HTMLSelectElement).disabled);
  assert.equal(await page.getByLabel('Priority for Saddle stitch and trim').first().inputValue(), 'p0');
  assert.equal(await page.locator('[data-toast]').count(), 0);
});

/** Opens the search for a dependency on the first task; every search waits until `answer` lets it go, by its words. */
async function depSearch(t: any) {
  const { page, errors } = await open(t, { at: `${AT_T4}#dependencies`, answers: {
    'GET /api/tasks/t4/dependencies': { blocks: [], relates_to: [], blocked_by: [{ relationship_id: 'd1', task_id: 't3', number: 3, title: 'Print run on Press 2', status: 'todo', priority: 'p1', assignee_name: null, project_prefix: 'FEST' }] },
  } });
  await panelOf(page).getByRole('button', { name: 'Remove FEST-3' }).waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__searches = {};
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      const words = new URL(full, 'http://x').searchParams.get('q');
      if (bare !== '/api/tasks/search' || !words || words.startsWith('FEST-')) return before(method, bare, full);
      return new Promise((resolve) => {
        w.__searches[words] = (fails: boolean) => resolve(fails ? { status: 500, body: {} } : { body: [{ id: `found-${words}`, number: 90, title: `Found by ${words}`, status: 'todo', priority: 'p2', project_prefix: 'FEST' }] });
      });
    };
  });
  await panelOf(page).getByRole('button', { name: 'Add', exact: true }).click();
  const field = panelOf(page).getByRole('textbox', { name: 'Search tasks by title or ID' });
  return {
    page, errors, field,
    type: async (words: string) => { await field.fill(words); await page.waitForFunction((one: string) => (window as any).__searches[one], words); },
    answer: async (words: string, fails = false) => { await page.evaluate(([one, bad]: [string, boolean]) => (window as any).__searches[one](bad), [words, fails]); await drawn(page); },
    found: (words: string) => panelOf(page).getByRole('button', { name: new RegExp(`Found by ${words}`) }),
    searching: panelOf(page).getByRole('status', { name: 'Searching' }),
  };
}

test('the search for a dependency shows what the newest words found, and searches until then', async (t) => {
  const { page, errors, type, answer, found, searching } = await depSearch(t);
  await type('press');
  await type('paper');
  await answer('press');
  assert.deepEqual([await found('press').count(), await searching.count()], [0, 1]);
  await answer('paper');
  await found('paper').waitFor();
  await searching.waitFor({ state: 'detached' });
  // The other way round: the newest is there first.
  await type('proof');
  await type('stock');
  await answer('stock');
  await found('stock').waitFor();
  await answer('proof');
  assert.deepEqual([await found('stock').count(), await found('proof').count(), await searching.count()], [1, 0, 0]);
  // An older one that fails does not end the newest either.
  await type('ink');
  await type('glue');
  await searching.waitFor();
  await answer('ink', true);
  assert.equal(await searching.count(), 1);
  await answer('glue');
  await found('glue').waitFor();
  assert.deepEqual(errors, []);
});

test('a dependency that was added leaves alone a search begun since, and another task opened since', async (t) => {
  const { page, errors, field, type, answer, found } = await depSearch(t);
  const panel = panelOf(page);
  const reads = () => sent(page, 'GET', '/api/tasks/t4/dependencies');
  await type('press');
  await answer('press');
  await hold(page, 'POST /api/tasks/t4/dependencies');
  await found('press').click();
  await type('paper');
  const before = await reads();
  await letGo(page);
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/tasks/t4/dependencies').length > n, before);
  await drawn(page);
  assert.equal(await field.inputValue(), 'paper');
  await answer('paper');
  await found('paper').waitFor();

  await hold(page, 'POST /api/tasks/t4/dependencies');
  await found('paper').click();
  await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
  await heading(page, 'Print run on Press 2').waitFor();
  await type('stock');
  await answer('stock');
  await found('stock').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await field.inputValue(), await found('stock').count()], ['stock', 1]);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await panel.getByText('No dependencies', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a dependency removed in the task before does not set the open one to loading', async (t) => {
  const { page, errors } = await depSearch(t);
  const panel = panelOf(page);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await hold(page, 'DELETE /api/tasks/t4/dependencies/d1');
  await panel.getByRole('button', { name: 'Remove FEST-3' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'DELETE'));
  await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
  await heading(page, 'Print run on Press 2').waitFor();
  await panel.getByText('No dependencies', { exact: true }).waitFor();
  await letGo(page);
  await drawn(page);
  assert.equal(await panel.getByText('No dependencies', { exact: true }).count(), 1);
  assert.deepEqual(errors, []);
});

test('of two reads of the dependencies of a task the older one, late, changes nothing', async (t) => {
  const row = (number: number) => ({ relationship_id: `d${number}`, task_id: `t${number}`, number, title: `Task ${number}`, status: 'todo', priority: 'p1', assignee_name: null, project_prefix: 'FEST' });
  const DEPENDENCIES = 'GET /api/tasks/t4/dependencies';
  const blockedBy = (...numbers: number[]) => ({ [DEPENDENCIES]: { blocks: [], relates_to: [], blocked_by: numbers.map(row) } });
  for (const fails of [false, true]) {
    const { page, errors } = await open(t, { at: `${AT_T4}#dependencies`, answers: blockedBy(3, 7) });
    const panel = panelOf(page);
    const removed = async (key: string, reads: number) => {
      await hold(page, DEPENDENCIES);
      await panel.getByRole('button', { name: `Remove ${key}` }).click();
      await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/tasks/t4/dependencies').length === n, reads);
    };
    await panel.getByRole('button', { name: 'Remove FEST-7' }).waitFor({ state: 'attached' });
    const before = await sent(page, 'GET', '/api/tasks/t4/dependencies');
    await removed('FEST-3', before + 1);
    const letOlderGo = await page.evaluateHandle(() => (window as any).__deftLetGo);
    await removed('FEST-7', before + 2);
    await answers(page, blockedBy());
    await letGo(page);
    await panel.getByText('No dependencies', { exact: true }).waitFor();
    if (fails) await refuse(page, { [DEPENDENCIES]: { status: 500, body: { error: 'Unavailable' } } });
    else await answers(page, blockedBy(7));
    await letOlderGo.evaluate((go: () => void) => go());
    await drawn(page);
    assert.deepEqual([await panel.getByText('No dependencies', { exact: true }).count(), await panel.getByText('Dependencies could not load.').count()], [1, 0]);
    assert.deepEqual(errors, []);
  }
});

test('a sign-off answered after another task was opened leaves the activity of that task as it is', async (t) => {
  const { page, errors } = await open(t, { at: `${AT_T4}#activity`, answers: { 'GET /api/tasks/t4/sign-offs': { requests: [REQUEST], can_ask: false } } });
  const panel = panelOf(page);
  await panel.getByText('No activity yet').waitFor();
  await hold(page, 'POST /api/tasks/t4/sign-offs/r1/answer');
  await panel.getByRole('button', { name: 'Sign off', exact: true }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tasks/t4/sign-offs/r1/answer'));
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  // Only a list without lines says that it loads.
  await panel.getByText('No activity yet').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await panel.getByText('No activity yet').count(), await panel.getByText('Loading activity...').count()], [1, 0]);
  assert.deepEqual(errors, []);
});

test('a sign-off refused for its file after another task was opened leaves the attachments of that task on their way', async (t) => {
  const ASK = 'POST /api/tasks/t4/sign-offs';
  const { page, errors } = await open(t, { at: `${AT_T4}#attachments`, refused: { [ASK]: { status: 409, body: { error: 'This file is gone', code: 'FILE_UNAVAILABLE' } } },
    answers: { 'GET /api/tasks/t4/sign-offs/people': { people: [{ id: 'u-mei', name: 'Mei Tan' }] }, 'GET /api/tasks/t3/attachments': [POSTER] } });
  await panelOf(page).getByRole('button', { name: 'Ask for sign-off' }).click();
  const form = page.getByRole('dialog', { name: 'Ask for sign-off' });
  await form.getByLabel('Who signs off').selectOption('u-mei');
  await hold(page, ASK);
  await form.getByRole('button', { name: 'Ask', exact: true }).click();
  await form.getByRole('button', { name: 'Asking…' }).waitFor();
  const refuseNow = await page.evaluateHandle(() => (window as any).__deftLetGo);
  await hold(page, 'GET /api/tasks/t3/attachments');
  await openT3(page);
  await panelOf(page).getByText('Loading attachments...').waitFor();
  await refuseNow.evaluate((go: () => void) => go());
  await drawn(page);
  await letGo(page);
  await fileRow(page, 'poster.pdf').waitFor();
  assert.deepEqual(errors, []);
});

for (const [change, request, says] of [
  ['added', 'POST /api/tasks/t4/dependencies', 'The dependency was not added.'],
  ['removed', 'DELETE /api/tasks/t4/dependencies/d1', 'The dependency was not removed.'],
] as const) {
  test(`a dependency that could not be ${change} is told also after its task was left, and the open task stays as it is`, async (t) => {
    const { page, errors, field, type, answer, found } = await depSearch(t);
    const panel = panelOf(page);
    const reads = async () => [await sent(page, 'GET', '/api/tasks/t4/dependencies'), await sent(page, 'GET', '/api/tasks/t3/dependencies')];
    await page.evaluate((key: string) => { (window as any).__deftTestData.refused = { [key]: { status: 500, body: { error: 'Unavailable' } } }; }, request);
    await hold(page, request);
    if (change === 'added') {
      await type('press');
      await answer('press');
      await found('press').click();
    } else {
      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await panel.getByRole('button', { name: 'Remove FEST-3' }).click();
    }
    const [method, path] = request.split(' ');
    await page.waitForFunction(([m, p]: string[]) => (window as any).__deftApiCalls.some((c: any) => c.method === m && c.path === p), [method, path]);
    await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
    await heading(page, 'Print run on Press 2').waitFor();
    if (change === 'removed') await panel.getByRole('button', { name: 'Add', exact: true }).click();
    await type('stock');
    await answer('stock');
    await found('stock').waitFor();
    const before = await reads();
    await letGo(page);
    await page.locator('[data-toast]').getByText(says).waitFor();
    await drawn(page);
    assert.deepEqual([await field.inputValue(), await found('stock').count()], ['stock', 1]);
    // The list says 'No dependencies' or 'Loading dependencies...' only without a search.
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await panel.getByText('No dependencies', { exact: true }).count(), 1);
    assert.deepEqual(await reads(), before, 'no dependencies are read again');
    assert.deepEqual(errors, []);
  });
}

test('a search for a dependency that still waits is not sent once the task is closed', async (t) => {
  const { page, field } = await depSearch(t);
  // In one step: a slow machine must not let the 300 ms pass between the typing and the closing.
  await field.evaluate((box: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'press');
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[aria-label="Close task"]')!.click();
  });
  await panelOf(page).waitFor({ state: 'detached' });
  // Longer than the 300 ms a search waits for more letters.
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => (window as any).__deftApiCalls.filter((c: any) => c.path === '/api/tasks/search?q=press').length), 0);
});

for (const end of ['cleared', 'closed', 'left for another task'] as const) {
  test(`a search for a dependency that was ${end} finds nothing any more`, async (t) => {
    const { page, errors, field, type, answer, found, searching } = await depSearch(t);
    const panel = panelOf(page);
    await type('press');
    await searching.waitFor();
    if (end === 'cleared') await field.fill('');
    else if (end === 'closed') {
      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await panel.getByRole('button', { name: 'Add', exact: true }).click();
    } else {
      await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
      await heading(page, 'Print run on Press 2').waitFor();
      await field.waitFor();
    }
    await searching.waitFor({ state: 'detached' });
    await answer('press');
    assert.equal(await found('press').count(), 0);
    assert.equal(await field.inputValue(), '');
    assert.equal(await panel.getByText('No matching tasks found').count(), 0);
    assert.deepEqual(errors, []);
  });
}

test('the tags of a task are never those of the task before', async (t) => {
  const tag = (name: string) => [{ id: name, name, color: '#111111' }];
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags/entity/task/t4': tag('stitched'), 'GET /api/tags/entity/task/t3': tag('printed') } });
  const panel = panelOf(page);
  const has = (name: string) => panel.getByRole('button', { name: `Remove ${name}` });
  await has('stitched').waitFor();
  // Those of the next task are on their way: the ones before are gone.
  await hold(page, 'GET /api/tags/entity/task/t3');
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  await panel.getByRole('button', { name: 'Tag', exact: true }).waitFor();
  assert.equal(await has('stitched').count(), 0);
  await letGo(page);
  await has('printed').waitFor();
  // Those of the first task, read again, arrive after the second is open again.
  await hold(page, 'GET /api/tags/entity/task/t4');
  await card(page, 't4').click();
  await heading(page, 'Saddle stitch and trim').waitFor();
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  await has('printed').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await has('printed').count(), await has('stitched').count()], [1, 0]);
  assert.deepEqual(errors, []);
});

test('a tag added to a task is not put on the one opened before its answer', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags': [{ id: 'bound', name: 'bound', color: '#111111' }], 'GET /api/tags/entity/task/t3': [{ id: 'printed', name: 'printed', color: '#111111' }] } });
  const panel = panelOf(page);
  const has = (name: string) => panel.getByRole('button', { name: `Remove ${name}` });
  await hold(page, 'POST /api/tags/bound/apply');
  await panel.getByRole('button', { name: 'Tag', exact: true }).click();
  await page.getByRole('button', { name: '#bound' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tags/bound/apply'));
  await page.keyboard.press('Escape');
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  await has('printed').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await has('bound').count(), await has('printed').count()], [0, 1]);
  assert.deepEqual(errors, []);
});

test('a tag added before the tags of the task have arrived stays, together with those', async (t) => {
  const tag = (name: string) => ({ id: name, name, color: '#111111' });
  const TAGS = 'GET /api/tags/entity/task/t4';
  const { page, errors } = await open(t, { at: AT_T4, held: TAGS, answers: { 'GET /api/tags': [tag('bound')], [TAGS]: [tag('stitched'), tag('bound')] } });
  const has = (name: string) => panelOf(page).getByRole('button', { name: `Remove ${name}` });
  await panelOf(page).getByRole('button', { name: 'Tag', exact: true }).click();
  await page.getByRole('button', { name: '#bound' }).waitFor();
  // Only the first read waits.
  await page.evaluate(() => { (window as any).__deftHold = undefined; });
  await page.getByRole('button', { name: '#bound' }).click();
  await has('bound').waitFor();
  await has('stitched').waitFor();
  await answers(page, { [TAGS]: [tag('stitched')] });
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await has('bound').count(), await has('stitched').count()], [1, 1]);
  assert.deepEqual(errors, []);
});

/** Lets go what is held; the read of the tags that follows is held instead, and is on its way when this returns. */
async function letGoAndHoldRead(page: any, read: string) {
  const path = read.replace('GET ', '');
  const before = await sent(page, 'GET', path);
  await page.evaluate(() => { (window as any).__letFirstGo = (window as any).__deftLetGo; });
  await hold(page, read);
  await page.evaluate(() => (window as any).__letFirstGo());
  await page.waitForFunction(([p, n]: any[]) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === p).length > n, [path, before]);
}

test('two tags added quickly are both there', async (t) => {
  const tag = (name: string) => ({ id: name, name, color: '#111111' });
  const TAGS = 'GET /api/tags/entity/task/t4';
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags': [tag('bound'), tag('stitched')] } });
  const has = (name: string) => panelOf(page).getByRole('button', { name: `Remove ${name}` });
  await panelOf(page).getByRole('button', { name: 'Tag', exact: true }).click();
  await hold(page, 'POST /api/tags/bound/apply');
  await page.getByRole('button', { name: '#bound' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tags/bound/apply'));
  await answers(page, { [TAGS]: [tag('stitched')] });
  await page.getByRole('button', { name: '#stitched' }).click();
  await has('stitched').waitFor();
  // 'printed' came from someone else: it shows that the read has arrived.
  await answers(page, { [TAGS]: [tag('bound'), tag('stitched'), tag('printed')] });
  await letGoAndHoldRead(page, TAGS);
  await has('bound').waitFor();
  assert.deepEqual([await has('bound').count(), await has('stitched').count(), await has('printed').count()], [1, 1, 0], 'while the tags are read again');
  await letGo(page);
  await has('printed').waitFor();
  assert.deepEqual([await has('bound').count(), await has('stitched').count()], [1, 1], 'once they are read');
  assert.deepEqual(errors, []);
});

test('a tag taken off while another was being added stays off', async (t) => {
  const tag = (name: string) => ({ id: name, name, color: '#111111' });
  const TAGS = 'GET /api/tags/entity/task/t4';
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags': [tag('bound'), tag('stitched')], [TAGS]: [tag('stitched')] } });
  const has = (name: string) => panelOf(page).getByRole('button', { name: `Remove ${name}` });
  await has('stitched').waitFor();
  await panelOf(page).getByRole('button', { name: 'Tag', exact: true }).click();
  await hold(page, 'POST /api/tags/bound/apply');
  await page.getByRole('button', { name: '#bound' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tags/bound/apply'));
  await page.keyboard.press('Escape');
  await answers(page, { [TAGS]: [] });
  await has('stitched').click();
  await has('stitched').waitFor({ state: 'detached' });
  await answers(page, { [TAGS]: [tag('bound')] });
  await letGoAndHoldRead(page, TAGS);
  await has('bound').waitFor();
  assert.equal(await has('stitched').count(), 0);
  await letGo(page);
  assert.deepEqual(errors, []);
});

test('the weekly figure beside a project is never that of the project before', async (t) => {
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  const { page, errors } = await open(t, { projects: [PROJECT, beacon], held: 'GET /api/projects/p1/velocity', answers: { 'GET /api/projects/p1/velocity': { average: 4 }, 'GET /api/projects/p2/velocity': { average: 9 } } });
  const weekly = page.getByTitle('Finished in a usual week');
  const project = (name: string) => page.getByRole('heading', { level: 1 }).getByText(name).waitFor();
  await project(PROJECT.name);
  await goTo(page, '/tasks?project=p2&view=board');
  await project('Beacon');
  await weekly.getByText('~9 tasks/week').waitFor();
  await letGo(page);
  await drawn(page);
  assert.equal(await weekly.innerText(), ', ~9 tasks/week');
  // While the figure of the next project is on its way there is none.
  await hold(page, 'GET /api/projects/p1/velocity');
  await goTo(page, '/tasks?project=p1&view=board');
  await project(PROJECT.name);
  await weekly.waitFor({ state: 'detached' });
  await letGo(page);
  await weekly.getByText('~4 tasks/week').waitFor();
  // A project that is not there has none.
  await goTo(page, '/tasks?project=gone&view=board');
  await project('Select project');
  await weekly.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('table status menus and mobile select offer To Do and resume choices in board order', { timeout: 30_000 }, async (t) => {
  const rows = [
    task(4, 'Saddle stitch and trim', 'cancelled'),
    task(3, 'Print run on Press 2', 'done'),
    task(7, 'Spot-check colour against the proof', 'in_review'),
    task(8, 'Trim the bleed', 'in_progress'),
  ];
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', width: 1190, keeps: true, tasks: rows });
  for (const [id, title, current, choices, target, wanted] of [
    ['t4', 'Saddle stitch and trim', 'Cancelled', ['Backlog', 'To Do', 'In Progress', 'Cancelled'], 'In Progress', 'in_progress'],
    ['t3', 'Print run on Press 2', 'Done', ['Backlog', 'To Do', 'In Progress', 'Done'], 'To Do', 'todo'],
    ['t7', 'Spot-check colour against the proof', 'In Review', ['To Do', 'In Progress', 'In Review', 'Done', 'Cancelled'], 'To Do', 'todo'],
    ['t8', 'Trim the bleed', 'In Progress', ['Backlog', 'To Do', 'In Progress', 'In Review', 'Done', 'Cancelled'], 'To Do', 'todo'],
  ] as const) {
    const cell = page.locator('tr', { hasText: title }).locator('[data-column-id="status"] button');
    await cell.click();
    const menu = page.getByRole('menu', { name: 'Status' });
    await menu.getByRole('menuitem', { name: current, exact: true }).waitFor();
    assert.deepEqual(
      await menu.getByRole('menuitem').allInnerTexts().then((names: string[]) => names.map((name: string) => name.trim())),
      choices,
      title,
    );
    assert.equal(await menu.getByRole('menuitem', { name: current, exact: true }).isDisabled(), true, title);
    await menu.getByRole('menuitem', { name: target, exact: true }).click();
    await menu.waitFor({ state: 'detached' });
    await page.waitForFunction(
      ([rowId, status]: [string, string]) => (window as any).__deftTestData.tasks.find((row: any) => row.id === rowId)?.status === status,
      [id, wanted] as [string, string],
    );
  }
  assert.deepEqual(errors, []);

  const mobile = await open(t, {
    at: '/tasks?project=p1&view=table',
    width: 390,
    height: 844,
    touch: true,
    keeps: true,
    tasks: [task(4, 'Saddle stitch and trim', 'cancelled')],
  });
  const select = mobile.page.getByLabel('Status for Saddle stitch and trim');
  await select.waitFor();
  assert.equal(await select.inputValue(), 'cancelled');
  assert.deepEqual(await select.locator('option').allInnerTexts(), ['Backlog', 'To Do', 'In Progress', 'Cancelled']);
  await select.selectOption('todo');
  await mobile.page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4')?.status === 'todo');
  assert.equal(await select.inputValue(), 'todo');
  assert.deepEqual(mobile.errors, []);
});

test('a cancelled task resumes with keyboard on desktop and touch sheet on phone, and rolls back when restart is refused', { timeout: 30_000 }, async (t) => {
  const desktop = await open(t, {
    at: AT_T4,
    width: 1190,
    keeps: true,
    tasks: [task(4, 'Saddle stitch and trim', 'cancelled')],
  });
  await heading(desktop.page, 'Saddle stitch and trim').waitFor();
  const statusButton = fieldOf(desktop.page, 'Status').getByRole('button');
  await statusButton.focus();
  await statusButton.press('Enter');
  const menu = desktop.page.getByRole('dialog', { name: 'Status' });
  await menu.getByRole('button', { name: 'Cancelled', pressed: true }).waitFor();
  await desktop.page.waitForFunction(() => document.activeElement?.getAttribute('aria-pressed') === 'true');
  await desktop.page.keyboard.press('ArrowUp');
  await desktop.page.keyboard.press('ArrowUp');
  await desktop.page.keyboard.press('Enter');
  await menu.waitFor({ state: 'detached' });
  await fieldOf(desktop.page, 'Status').getByText('To Do').waitFor();
  await column(desktop.page, 'todo').locator('[data-task-card="t4"]').waitFor();
  assert.equal((await kept(desktop.page)).status, 'todo');
  assert.deepEqual(desktop.errors, []);

  const phone = await open(t, {
    at: AT_T4,
    width: 390,
    height: 844,
    touch: true,
    keeps: true,
    tasks: [task(4, 'Saddle stitch and trim', 'cancelled')],
    refused: { 'PATCH /api/tasks/t4': { status: 500, body: { error: 'Failed to update task', code: 'INTERNAL_ERROR' } } },
  });
  await heading(phone.page, 'Saddle stitch and trim').waitFor();
  await fieldOf(phone.page, 'Status').getByRole('button').tap();
  const sheet = phone.page.getByRole('dialog', { name: 'Status' });
  await sheet.getByRole('button', { name: 'Cancelled', pressed: true }).waitFor();
  assert.deepEqual(
    await sheet.getByRole('button').allInnerTexts().then((names: string[]) => names.map((name: string) => name.trim())),
    ['Backlog', 'To Do', 'In Progress', 'Cancelled'],
  );
  await sheet.getByRole('button', { name: 'To Do', exact: true }).tap();
  await sheet.waitFor({ state: 'detached' });
  await messages(phone.page).getByText('Status “To Do” was not saved. The server could not do it. Try again.').waitFor();
  await fieldOf(phone.page, 'Status').getByText('Cancelled').waitFor();
  assert.equal((await kept(phone.page)).status, 'cancelled');
  await column(phone.page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'attached', timeout: 5_000 });
  await column(phone.page, 'todo').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });

  await works(phone.page);
  await fieldOf(phone.page, 'Status').getByRole('button').tap();
  await sheet.getByRole('button', { name: 'To Do', exact: true }).tap();
  await sheet.waitFor({ state: 'detached' });
  await fieldOf(phone.page, 'Status').getByText('To Do').waitFor();
  await messages(phone.page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(phone.page)).status, 'todo');
  await column(phone.page, 'todo').locator('[data-task-card="t4"]').waitFor({ state: 'attached', timeout: 5_000 });
  await column(phone.page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });
  assert.deepEqual(phone.errors, []);
});

test('a board drop rolls back a refused cancelled-to-done move and saves a cancelled-to-todo resume', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await open(t, {
    width: 1190,
    keeps: true,
    tasks: [
      task(4, 'Saddle stitch and trim', 'cancelled'),
      task(3, 'Print run on Press 2', 'todo'),
      task(7, 'Spot-check colour against the proof', 'done'),
    ],
    refused: {
      'PATCH /api/tasks/t4': {
        status: 400,
        body: {
          error: 'Invalid status transition',
          code: 'INVALID_TRANSITION',
          current_status: 'cancelled',
          requested_status: 'done',
          allowed_next_statuses: ['backlog', 'todo', 'in_progress'],
        },
      },
    },
  });
  await card(page, 't4').waitFor();
  await card(page, 't3').waitFor();
  await card(page, 't7').waitFor();
  await dropOn(page, 't4', 't7');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'done');
  assert.equal(await page.evaluate(() => (window as any).__deftLastPatch?.status), 'done');
  await messages(page).getByText("Not saved. A task in Cancelled can't go straight to Done. It can go to Backlog, To Do or In Progress.").waitFor();
  await column(page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'visible', timeout: 5_000 });
  await column(page, 'done').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal((await kept(page, 't4')).status, 'cancelled');

  await works(page);
  await dropOn(page, 't4', 't3');
  await column(page, 'todo').locator('[data-task-card="t4"]').waitFor({ state: 'visible', timeout: 5_000 });
  await column(page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4')?.status === 'todo');
  assert.deepEqual(errors, []);
});
