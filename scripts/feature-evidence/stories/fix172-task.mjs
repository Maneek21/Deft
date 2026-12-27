// The open task and what is asked and said around it. FIX172_PHASE=before runs the photos that also make sense on the
// commit before this work, with what that commit does; without it every photo shows and checks the result.
const before = process.env.FIX172_PHASE === 'before';
const phase = before ? 'before' : 'after';

export const title = `The open task (${phase})`;
export const hosted = false;
// Answers that are lost, refused or not found on purpose.
export const expected = [/net::ERR_FAILED/, /net::ERR_CONNECTION/, /Failed to fetch/, /\/api\/tasks\//, /status of 40[0-9]/];

let made;
export async function setup({ api, company, db }) {
  const task = (body) => api('member', 'POST', '/api/tasks', { project_id: company.project, status: 'todo', priority: 'p2', ...body });
  const stand = await task({ title: 'Set up the info stand', assignee_id: company.people.member2.id });
  for (const name of ['Borrow two tables', 'Print the map']) await task({ title: name, parent_task_id: stand.id });
  const long = await task({ title: 'Collect the lamps' });
  await task({ title: 'Ask three shops', parent_task_id: long.id, status: 'cancelled' });
  const urgent = await api('owner', 'POST', '/api/tasks/labels', { name: 'Urgent', color: '#DC2626' });
  const outside = await api('owner', 'POST', '/api/tasks/labels', { name: 'Outdoors', color: '#10B981' });
  await api('member', 'PATCH', `/api/tasks/${long.id}`, { start_date: '2027-03-01', due_date: '2027-03-12' });
  await api('member', 'PATCH', `/api/tasks/${long.id}`, { label_ids: [urgent.id, outside.id] });
  await api('member', 'POST', '/api/tasks/saved-views', { name: 'Fair week', config: { version: 1, view: 'table', filters: { priorities: ['p1'] } }, project_id: company.project, is_shared: false });
  const tag = await api('owner', 'POST', '/api/tags', { name: 'lighting', color: '#eab308' });
  for (const id of [stand.id, long.id]) await api('member', 'POST', `/api/tags/${tag.id}/apply`, { entity_type: 'task', entity_id: id });
  await api('member', 'POST', `/api/spaces/${company.spaces.launch}/knowledge`, { type: 'fact', title: 'The gate opens at nine', content: 'Deliveries use the side door.' });
  const [{ org_id: org }] = await db('SELECT org_id FROM projects WHERE id = $1', [company.project]);
  await db(`INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url, label, is_active, last_synced_at, last_event_count)
    VALUES (gen_random_uuid()::text, $1, $2, 'https://calendar.example/town.ics', 'Town events', false, now() at time zone 'utc', 4)`, [org, company.people.member.id]);
  await api('owner', 'POST', '/api/workflows', {
    name: 'Tell Tomas', trigger_type: 'task.status_changed', trigger_config: { to_status: 'in_review' }, action_type: 'notify',
    action_config: { actions: [{ kind: 'notify', user_id: company.people.member2.id, title: 'Ready to look at' }] },
  });
  // A comment as an agent employee leaves it in the history, and what Defty would like to do in a room.
  await db(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, new_value) VALUES (gen_random_uuid()::text, $1, $2, $3, 'commented', 'comment', gen_random_uuid()::text)`, [org, long.id, company.people.member2.id]);
  const signs = await task({ title: 'Collect the road signs' });
  const said = await api('member', 'POST', `/api/messages/${company.spaces.launch}`, { content: '<p>The road signs are here.</p>' });
  await db(`INSERT INTO agent_actions (id, org_id, user_id, message_id, source, action, params, approval_tier) VALUES (gen_random_uuid()::text, $1, $2, $3, 'mention', 'update_task_status', $4, 'quick')`,
    [org, company.people.member.id, (said.message ?? said).id, JSON.stringify({ task_identifier: `FAIR-${signs.number}`, new_status: 'done' })]);
  made = { stand, long, signs };
}

export async function run({ open, photo, video, step, check, seen, api, company, until, sleep }) {
  const list = (view = 'board') => `/tasks?project=${company.project}&view=${view}`;
  const at = (task) => `${list()}&task=FAIR-${task.number}`;
  const panel = (page) => page.getByRole('region', { name: 'Task', exact: true });
  const said = (page) => page.getByRole('region', { name: 'Messages' });
  const shot = (page, name) => photo(page, `${phase} ${name}`);
  const read = (id) => api('member', 'GET', `/api/tasks/${id}`);
  const comments = (id) => api('member', 'GET', `/api/tasks/${id}/comments`);
  const both = (what, after, old) => check(before ? `The earlier commit does not do this yet: ${what}` : what, before ? old : after);
  const goTo = async (page, task) => { await page.goto(at(task)); await panel(page).getByRole('heading', { name: task.title, exact: true }).waitFor(); };
  const pick = async (page, field, value) => {
    await panel(page).getByRole('group', { name: field, exact: true }).getByRole('button').click();
    await page.getByRole('dialog', { name: field }).getByRole('button', { name: value, exact: true }).click();
  };
  /** The server does what it is asked, `times` times, and the answer never arrives; or, with `never`, it is not even asked. */
  const lose = async (page, method, address, { times = 1, never = false } = {}) => {
    let left = times;
    await page.route(address, async (route) => {
      if (route.request().method() !== method || left <= 0) return route.fallback();
      left -= 1;
      if (!never) await route.fetch();
      await route.abort();
    });
  };
  const newTask = (body) => api('member', 'POST', '/api/tasks', { project_id: company.project, status: 'todo', priority: 'p2', ...body });

  // ── A comment whose answer is lost ──
  {
    const task = await newTask({ title: 'Choose the music' });
    const page = await open('member');
    await goTo(page, task);
    await panel(page).getByRole('tab', { name: /^Comments/ }).click();
    await lose(page, 'POST', `**/api/tasks/${task.id}/comments`);
    await panel(page).getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('The brass band said yes.');
    await panel(page).getByRole('button', { name: 'Comment', exact: true }).click();
    await panel(page).getByRole('button', { name: 'Retry' }).click();
    await both('A comment sent again after a lost answer is there once', async () => { await until(async () => await panel(page).locator('[id^="task-comment-"]').count() === 1, 'one comment'); return (await comments(task.id)).length === 1; },
      async () => { await until(async () => await panel(page).locator('[id^="task-comment-"]').count() === 2, 'two comments'); });
    await shot(page, 'a comment sent again');
  }

  // ── A choice and a title that do not arrive ──
  for (const screen of before ? [{}] : [{}, { phone: true }]) {
    const task = await newTask({ title: 'Hang the bunting' });
    const page = await open('member', screen);
    await goTo(page, task);
    await lose(page, 'PATCH', `**/api/tasks/${task.id}`, { times: 2, never: true });
    await pick(page, 'Status', 'Done');
    await both('A status that did not arrive is named, and the field shows what is saved', async () => {
      await said(page).getByText('Status “Done” was not saved. Check your connection and try again.').waitFor();
      await panel(page).getByRole('group', { name: 'Status', exact: true }).getByText('To Do').waitFor();
    }, async () => { await sleep(1500); return await said(page).getByText('not saved').count() === 0; });
    await shot(page, 'a status that did not arrive');
    if (!before) {
      await said(page).getByRole('button', { name: 'Try again' }).click();
      await check('It still did not arrive, and says so', () => said(page).getByText('“Try again” did not work.').waitFor());
      await said(page).getByRole('button', { name: 'Try again' }).click();
      await check('Try again saves it', () => until(async () => (await read(task.id)).status === 'done', 'the status is saved'));
    }
  }
  {
    const task = await newTask({ title: 'Paint the sign' });
    const page = await open('member', { theme: 'dark' });
    await goTo(page, task);
    await lose(page, 'PATCH', `**/api/tasks/${task.id}`, { never: true });
    await panel(page).getByRole('heading', { name: task.title }).click();
    await panel(page).getByRole('textbox', { name: 'Task title' }).fill('Paint both signs');
    await panel(page).getByRole('textbox', { name: 'Task title' }).press('Enter');
    await both('A title that did not arrive stays in its box and says so', async () => {
      await panel(page).getByRole('alert').getByText('This title is not saved. Check your connection and try again.').waitFor();
      return await panel(page).getByRole('textbox', { name: 'Task title' }).inputValue() === 'Paint both signs';
    }, async () => { await sleep(1500); await panel(page).getByRole('heading', { name: 'Paint the sign' }).waitFor(); });
    await shot(page, 'a title that did not arrive');
    if (!before) {
      await panel(page).getByRole('button', { name: 'Try again' }).click();
      await check('Try again saves the title', async () => { await panel(page).getByRole('heading', { name: 'Paint both signs' }).waitFor(); return (await read(task.id)).title === 'Paint both signs'; });
      // Renamed, and the page loaded again at once.
      await panel(page).getByRole('heading', { name: 'Paint both signs' }).click();
      await panel(page).getByRole('textbox', { name: 'Task title' }).fill('Paint all the signs');
      await page.reload();
      await check('A name typed just before a reload is kept', async () => { await until(async () => (await read(task.id)).title === 'Paint all the signs', 'the new name'); await panel(page).getByRole('heading', { name: 'Paint all the signs' }).waitFor(); });
    }
  }

  // ── Another task and back, then Try again ──
  if (!before) {
    const [task, other] = [await newTask({ title: 'Test the loudspeaker' }), await newTask({ title: 'Charge the radios' })];
    const page = await open('member');
    await goTo(page, task);
    await lose(page, 'PATCH', `**/api/tasks/${task.id}`, { never: true });
    await pick(page, 'Status', 'In Progress');
    await said(page).getByText('Status “In Progress” was not saved.').waitFor();
    for (const next of [other, task]) {
      await page.locator(`[data-task-card="${next.id}"]`).getByRole('button', { name: new RegExp(next.title) }).first().click();
      await panel(page).getByRole('heading', { name: next.title, exact: true }).waitFor();
    }
    await said(page).getByRole('button', { name: 'Try again' }).click();
    await check('Try again after another task was open shows the new status in the task and on the board', async () => {
      await panel(page).getByRole('group', { name: 'Status', exact: true }).getByText('In Progress').waitFor();
      await page.locator('[data-column="in_progress"]').getByText(task.title).first().waitFor();
    });
    await shot(page, 'Try again after another task was open');
  }

  // ── The receipt of what Defty did ──
  if (!before) {
    const page = await open('member');
    await page.goto(`/chat?space=${company.spaces.launch}`);
    const receipt = page.locator('[data-action-receipt]').last();
    await page.locator('[data-approval-card]').filter({ hasText: /road signs|FAIR-/ }).last().getByRole('button', { name: 'Update task' }).click();
    await check('An approved change leaves a receipt', () => receipt.getByText(/moved/).waitFor());
    console.log(`Receipt: ${(await receipt.innerText()).replace(/\s+/g, ' ')}`);
    await shot(page, 'a receipt');
    await page.reload();
    await check('The receipt is there after a reload, and names the task', () => receipt.getByText(new RegExp(`FAIR-${made.signs.number}`)).waitFor());
    console.log(`Receipt after a reload: ${(await receipt.innerText()).replace(/\s+/g, ' ')}`);
    await shot(page, 'a receipt after a reload');
  }

  // ── Escape ──
  {
    const task = await newTask({ title: 'Count the chairs' });
    const page = await open('member');
    await goTo(page, task);
    await panel(page).getByRole('heading', { name: task.title }).click();
    await panel(page).getByRole('textbox', { name: 'Task title' }).fill('Count the tables');
    await panel(page).getByRole('textbox', { name: 'Task title' }).press('Escape');
    await sleep(1500);
    await both('After Escape the old title is on the screen and on the server', async () => { await panel(page).getByRole('heading', { name: 'Count the chairs' }).waitFor(); return (await read(task.id)).title === 'Count the chairs'; },
      async () => (await read(task.id)).title === 'Count the tables');
    await shot(page, 'the title after Escape');
  }

  // ── The start date, the history, a phone ──
  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await goTo(page, made.long);
    if (screen.phone) await panel(page).getByRole('button', { name: 'More details' }).click();
    const clear = panel(page).getByRole('button', { name: 'Clear start date' });
    await both('The start date has a button that clears it', () => clear.waitFor(), async () => { await seen(page, 'Start date'); return await clear.count() === 0; });
    await clear.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
    await shot(page, 'the start date');
    if (screen.phone) await panel(page).getByRole('button', { name: 'Less details' }).click();
    await panel(page).getByRole('tab', { name: 'Activity' }).click();
    await both('The history has dates and names, and no program text', async () => {
      await panel(page).getByText('Mar 12, 2027').last().waitFor();
      await panel(page).getByText(/Outdoors/).last().waitFor();
      await panel(page).getByText('commented', { exact: true }).waitFor();
      return !/T00:00|[0-9a-f]{8}-[0-9a-f]{4}/.test(await panel(page).getByRole('tabpanel').innerText());
    }, () => panel(page).getByText(/T00:00:00/).first().waitFor());
    await panel(page).getByRole('tabpanel').scrollIntoViewIfNeeded();
    await shot(page, 'the history');
    if (screen.phone) {
      await panel(page).getByRole('tab', { name: /^Subtasks/ }).click();
      const box = panel(page).getByLabel('Status of Ask three shops');
      await both('The status box of a subtask is wide enough for Cancelled', async () => (await box.boundingBox()).width >= 138, async () => (await box.boundingBox()).width < 130);
      await box.scrollIntoViewIfNeeded();
      await shot(page, 'the status of a subtask');
    }
  }

  // ── Refused steps ──
  {
    const page = await open('member');
    await page.goto(list('table'));
    await page.getByRole('row', { name: /Plan the after-party/ }).waitFor();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    for (const name of ['Plan the after-party', 'Book the hall']) await page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
    const bar = page.getByRole('region', { name: 'Selected tasks' });
    await bar.getByRole('button', { name: 'Status' }).click();
    await page.getByRole('menuitem', { name: 'In Review' }).click();
    await page.getByRole('button', { name: 'Apply change' }).click();
    await both('A refused change of many says why in plain words', () => said(page).getByText("At least one of these tasks can't go there from its status now.").waitFor(), () => said(page).getByText('in_review').waitFor());
    await shot(page, 'a refused change of two tasks');
  }

  // ── Deleting ──
  for (const screen of [{}, { theme: 'dark' }]) {
    const page = await open('member', screen);
    await goTo(page, made.stand);
    await panel(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const question = page.getByRole('dialog', { name: 'Delete this task?' });
    await both('The question names the subtasks', () => question.getByText('Its 2 subtasks stay and become tasks of their own: "Borrow two tables", "Print the map".').waitFor(), async () => { await question.waitFor(); return !/subtask/.test(await question.innerText()); });
    await shot(page, 'the question before deleting a task with subtasks');
    if (!screen.theme) { await question.getByRole('button', { name: 'Cancel' }).click(); continue; }
    await question.getByRole('button', { name: 'Delete task' }).click();
    await question.waitFor({ state: 'detached' });
    await both('The subtasks are on the board', async () => { for (const name of ['Borrow two tables', 'Print the map']) await page.locator('[data-column="todo"]').getByText(name).first().waitFor(); },
      async () => { await sleep(1500); await page.reload(); await seen(page, 'Print the posters'); return await page.getByText('Borrow two tables').count() === 0; });
    await shot(page, 'the board after deleting it');
  }
  {
    const page = await open('member');
    await page.goto(list('table'));
    await page.getByRole('row', { name: /Collect the lamps/ }).waitFor();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    for (const name of ['Collect the lamps', 'Order the name badges']) await page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
    await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'More' }).click();
    await page.getByRole('button', { name: 'Delete selected tasks' }).click();
    await both('The question about several tasks is in plain words', () => page.getByRole('dialog', { name: 'Delete 2 tasks?' }).getByText('They will be deleted for everyone. Their subtask stays and becomes a task of its own.').waitFor(), () => seen(page, /Soft-delete 2 selected tasks/));
    await shot(page, 'the question before deleting two tasks');
  }

  // ── A question before a view, a tag, an entry and a calendar go ──
  const asks = async (name, person, address, press, question, screen = {}) => {
    const page = await open(person, screen);
    await page.goto(address);
    await press(page);
    await check(`A question comes before ${name} goes`, () => page.getByRole('dialog', { name: question }).waitFor());
    await shot(page, `the question before ${name} goes`);
    await page.getByRole('dialog', { name: question }).getByRole('button', { name: 'Cancel' }).click();
  };
  if (!before) {
    await asks('a saved view', 'member', list(), async (page) => { await page.getByRole('button', { name: /^Views/ }).click(); await page.getByRole('button', { name: 'Delete Fair week' }).click(); }, 'Delete this view?');
    await asks('a tag', 'owner', '/settings/tags', (page) => page.getByRole('button', { name: 'Delete tag lighting' }).click(), 'Delete this tag?', { theme: 'dark' });
    await asks('a chat entry', 'member', `/chat?space=${company.spaces.launch}`, async (page) => {
      await seen(page, 'The poster draft is ready');
      await page.getByRole('button', { name: /knowledge/i }).filter({ visible: true }).first().click();
      await page.getByText('The gate opens at nine').click();
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
    }, 'Delete this entry?');
    await asks('an outside calendar', 'member', '/settings/calendar', (page) => page.getByTitle('Remove subscription').click(), 'Remove this calendar?', { phone: true });
  }

  // ── The notice of a rule ──
  {
    const task = await newTask({ title: 'Check the first aid box', status: 'in_progress' });
    await api('member', 'PATCH', `/api/tasks/${task.id}`, { status: 'in_review' });
    let link;
    await until(async () => { const answer = await api('member2', 'GET', '/api/notifications'); link = (answer.notifications ?? answer).find((one) => one.title === 'Ready to look at')?.link; return Boolean(link); }, 'the notice', 30_000);
    await both('The notice of a rule leads to its task', () => link === `/tasks?task=FAIR-${task.number}`, () => link === '/tasks');
    const page = await open('member2');
    await page.goto(link);
    await both('The task is open', () => panel(page).getByRole('heading', { name: task.title }).waitFor(), async () => { await seen(page, 'Print the posters'); return await panel(page).count() === 0; });
    await shot(page, 'where the notice of a rule leads');
  }

  // ── The number in the side menu, and an open task in a change of many ──
  {
    const page = await open('member');
    const task = await newTask({ title: 'Sweep the yard' });
    await goTo(page, task);
    const row = page.getByRole('button', { name: /Autumn fair/ }).filter({ hasText: /\d/ }).first();
    const count = async () => Number(/(\d+)\s*$/.exec((await row.innerText()).trim())?.[1]);
    const had = await count();
    for (const n of [1, 2, 3]) await newTask({ title: `Fill water barrel ${n}` });
    await api('member2', 'PATCH', '/api/tasks/bulk', { task_ids: [task.id, made.long.id], updates: { priority: 'p0' } });
    await both('The number beside the project counts the new tasks', () => until(async () => await count() === had + 3, 'three more'), async () => { await sleep(4000); return await count() === had; });
    await both('The open task shows what a change of many did', () => panel(page).getByRole('group', { name: 'Priority', exact: true }).getByText(/P0|Critical/).waitFor(), async () => /P2|Medium/.test(await panel(page).getByRole('group', { name: 'Priority', exact: true }).innerText()));
    await shot(page, 'the side menu and an open task after changes by others');
  }

  if (before) return;
  await video('A title and a comment survive a lost connection', ['member'], async (priya) => {
    const task = await newTask({ title: 'Label the stalls' });
    await goTo(priya, task);
    await step(priya, 'Priya renames the task while the connection is gone');
    await priya.context().setOffline(true);
    await panel(priya).getByRole('heading', { name: task.title }).click();
    await priya.keyboard.press('Control+A');
    await priya.keyboard.type('Label all twelve stalls', { delay: 60 });
    await priya.keyboard.press('Enter');
    await check('The words stay, and the task says that they are not saved', () => panel(priya).getByText('This title is not saved. Check your connection and try again.').waitFor());
    await step(priya, 'The connection is back. She tries again');
    await priya.context().setOffline(false);
    await panel(priya).getByRole('button', { name: 'Try again' }).click();
    await check('The new title is saved', async () => { await panel(priya).getByRole('heading', { name: 'Label all twelve stalls' }).waitFor(); return (await read(task.id)).title === 'Label all twelve stalls'; });
    await step(priya, 'She starts another title, and changes her mind with Escape');
    await panel(priya).getByRole('heading', { name: 'Label all twelve stalls' }).click();
    await priya.keyboard.press('Control+A');
    await priya.keyboard.type('Label the', { delay: 60 });
    await priya.keyboard.press('Escape');
    await check('The title is as it was', async () => { await sleep(1200); await panel(priya).getByRole('heading', { name: 'Label all twelve stalls' }).waitFor(); return (await read(task.id)).title === 'Label all twelve stalls'; });
    await step(priya, 'She writes a comment. The server keeps it, but its answer is lost');
    await panel(priya).getByRole('tab', { name: /^Comments/ }).click();
    await lose(priya, 'POST', `**/api/tasks/${task.id}/comments`);
    await panel(priya).getByRole('textbox', { name: 'Add a comment' }).click();
    await priya.keyboard.type('The numbers are in the blue box.', { delay: 50 });
    await panel(priya).getByRole('button', { name: 'Comment', exact: true }).click();
    await check('Her words stay in the box', () => panel(priya).getByText('Your comment was not saved. What you wrote is still here.').waitFor());
    await step(priya, 'She presses Retry');
    await panel(priya).getByRole('button', { name: 'Retry' }).click();
    await check('The comment is there once', async () => { await panel(priya).locator('[id^="task-comment-"]').first().waitFor(); return (await comments(task.id)).length === 1; });
    await step(priya, 'She sets the status to Done');
    await pick(priya, 'Status', 'Done');
    await check('The task is done', () => until(async () => (await read(task.id)).status === 'done', 'the status is saved'));
  });
}
