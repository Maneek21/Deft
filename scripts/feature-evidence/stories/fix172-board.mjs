// The task lists: board, table, timeline, filters and My Tasks. With EVIDENCE_SET=before the same photos are taken of an
// older commit; what is right only since then is not checked there.
export const title = 'Task lists: the board, the table and My Tasks';
export const hosted = false;

const SET = process.env.EVIDENCE_SET === 'before' ? 'before' : 'after';
const HOURS = 24 * 60 * 60 * 1000;
const day = (days) => { const date = new Date(Date.now() + days * HOURS); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };
let second;

export async function setup({ api, company, db }) {
  second = (await api('owner', 'POST', '/api/projects', { name: 'Museum night', prefix: 'MUSE', description: 'Open until midnight', color: '#7c3aed' })).id;
  const add = async (project_id, title, more = {}) => (await api('owner', 'POST', '/api/tasks', { project_id, title, assignee_id: company.people.member.id, ...more })).id;
  const list = await add(second, 'Agree the guest list', { status: 'in_progress', due_date: day(0) });
  const invites = await add(second, 'Send the invitations', { status: 'todo', due_date: day(3) });
  await api('owner', 'PATCH', `/api/tasks/${company.tasks['Draw the floor plan']}`, { start_date: day(-1), due_date: day(4) });
  await add(second, 'Thank the helpers', { status: 'todo', due_date: day(30) });
  await add(second, 'Order the torches', { status: 'todo', due_date: day(-2) });
  await add(second, 'Collect ideas for next year', { status: 'backlog' });
  const tidy = await add(second, 'Tidy the cloakroom', { status: 'todo', due_date: day(1) });
  await api('owner', 'POST', `/api/tasks/${invites}/dependencies`, { target_task_id: list, type: 'blocked_by' });
  await api('owner', 'PATCH', `/api/tasks/${tidy}`, { recurrence: 'weekly' });
  // Tasks from before each had a place of its own.
  await db('UPDATE tasks SET sort_order = 0');
}

export async function run({ open, photo, video, step, check, seen, company, until, drag, expect }) {
  const right = (what, fn) => (SET === 'after' ? check(what, fn) : undefined);
  const shot = (page, name, options) => photo(page, `${SET}-${name}`, options);
  const count = async (locator, wanted) => { const found = await locator.count(); if (found !== wanted) throw new Error(`${found}, not ${wanted}`); };
  const column = (page, id) => page.locator(`[data-column="${id}"]`);
  const cards = (page, id) => column(page, id).locator('[data-task-card]').evaluateAll((all) => all.map((card) => card.querySelector('button[aria-label^="Open"]').textContent.trim()));
  const go = async (page, search, text) => { await page.goto(`/tasks?${search}`); await seen(page, text); await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {}); };
  const at = (page) => new URL(page.url()).searchParams;
  const board = `project=${second}&view=board`;
  const table = `project=${second}&view=table`;
  const pick = async (page, name) => { await page.getByRole('tab', { name, exact: true }).click(); await page.waitForTimeout(600); };

  if (SET === 'after') await video('A card between two others, and My Tasks in every view', ['member'], async (priya) => {
    await go(priya, board, 'Order the torches');
    const place = (name) => column(priya, 'todo').locator('[data-task-card]').filter({ hasText: name });
    const start = await cards(priya, 'todo');
    await step(priya, 'Send the invitations waits for another task, and its card says so');
    await check('The card names the task it waits for', () => place('Send the invitations').getByText('Blocked by MUSE-1', { exact: true }).waitFor());
    await step(priya, 'Priya drops the last card between two others');
    await place('Tidy the cloakroom').hover();
    await drag(priya, place('Tidy the cloakroom').getByLabel('Drag to move task'), place('Thank the helpers'), { x: 8, y: 20 });
    await check('It stays there', () => until(async () => (await cards(priya, 'todo')).indexOf('Tidy the cloakroom') === 1, 'the second card'));
    await step(priya, 'She drops it at the end again');
    await place('Tidy the cloakroom').hover();
    await drag(priya, place('Tidy the cloakroom').getByLabel('Drag to move task'), place('Order the torches'), { x: 8, y: 30 });
    await check('The column is as it was', () => until(async () => (await cards(priya, 'todo')).join() === start.join(), 'the first order'));
    await step(priya, 'She opens My Tasks');
    await priya.getByRole('link', { name: 'My Tasks' }).click();
    await check('Her tasks of both projects are there', () => Promise.all(['Museum night', 'Autumn fair'].map((name) => priya.getByRole('region', { name }).waitFor())));
    for (const name of ['Table', 'Timeline', 'Calendar']) {
      await step(priya, `She chooses ${name}, and is still in My Tasks`);
      await priya.getByRole('tab', { name, exact: true }).click();
      await check(`${name} shows her own tasks`, async () => {
        await until(() => at(priya).get('layout') === name.toLowerCase(), 'the address says it');
        await priya.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor();
        await priya.getByText('Agree the guest list').first().waitFor();
      });
    }
  });

  const page = await open('member');
  await go(page, board, 'Order the torches');

  // One: a new task starts only where one can start.
  await right('To Do offers a new task, Done and Cancelled do not', async () => {
    await column(page, 'todo').getByRole('button', { name: 'Add task to To Do' }).waitFor();
    for (const id of ['done', 'cancelled']) await count(column(page, id).getByRole('button', { name: /^Add task/ }), 0);
  });
  // Two: what a task waits for, and that it repeats.
  await right('The card says what its task waits for, and the other one that it repeats', async () => {
    await column(page, 'todo').getByText('Blocked by MUSE-1', { exact: true }).waitFor();
    await column(page, 'todo').getByText('Recurring', { exact: true }).waitFor();
  });
  await shot(page, 'board-marks-and-new-task');

  // Three: a card dropped between two others.
  const card = (name) => column(page, 'todo').locator('[data-task-card]').filter({ hasText: name });
  const first = await cards(page, 'todo');
  await card('Tidy the cloakroom').hover();
  const target = await card('Thank the helpers').boundingBox();
  await drag(page, card('Tidy the cloakroom').getByLabel('Drag to move task'), card('Thank the helpers'), { x: 8, y: Math.min(20, target.height / 2) });
  await page.waitForTimeout(800);
  const wanted = ['Send the invitations', 'Tidy the cloakroom', 'Thank the helpers', 'Order the torches'];
  await check('Before the drop it was the last one', () => first.join() === ['Send the invitations', 'Thank the helpers', 'Order the torches', 'Tidy the cloakroom'].join());
  await right('The card stays between the two it was dropped between', async () => { const now = await cards(page, 'todo'); if (now.join() !== wanted.join()) throw new Error(now.join(', ')); });
  await page.reload();
  await seen(page, 'Order the torches');
  await right('And it is there after a reload', async () => (await cards(page, 'todo')).join() === wanted.join());
  await shot(page, 'card-dropped-between-two');

  // Four: the project filter.
  await right('Inside a project there is no filter by project', () => count(page.getByRole('button', { name: 'Project', exact: true }), 0));
  await shot(page, 'filters-in-a-project');

  // Five: due date groups.
  await go(page, table, 'Order the torches');
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: /^Group rows/ }).click();
  await page.getByRole('option', { name: 'Due date' }).or(page.getByRole('menuitemradio', { name: 'Due date' })).or(page.getByRole('menuitem', { name: 'Due date' })).first().click();
  await page.keyboard.press('Escape');
  await page.mouse.click(700, 60);
  await seen(page, 'No due date');
  await page.waitForTimeout(800);
  await right('The groups stand from Overdue to No due date', async () => {
    const names = ['Overdue', 'Today', 'Next 7 days', 'Later', 'No due date'];
    const found = (await page.locator('.task-table-grid tbody td[colspan]').allTextContents()).filter((text) => names.includes(text));
    if (found.join() !== names.join()) throw new Error(found.join(', '));
  });
  await shot(page, 'groups-by-due-date');

  // Six: the width of a column.
  await go(page, table, 'Order the torches');
  await page.getByRole('button', { name: /^Views/ }).click();
  const width = page.getByLabel('Assignee width', { exact: true });
  await width.click();
  await width.selectText();
  await page.keyboard.type('300', { delay: 60 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  await right('300 is 300, in the field and in the table', async () => {
    const wide = (await page.getByRole('columnheader', { name: 'Assignee' }).boundingBox()).width;
    if (await width.inputValue() !== '300' || wide !== 300) throw new Error(`${await width.inputValue()}, ${wide}`);
  });
  await shot(page, 'column-width-300');

  // Seven: a double click opens the task.
  await go(page, table, 'Order the torches');
  await page.getByRole('button', { name: 'Order the torches', exact: true }).dblclick({ delay: 40 });
  await page.waitForTimeout(1200);
  await right('The task is open, and its title is not a field in the table', async () => {
    await page.getByRole('button', { name: 'Task options' }).waitFor();
    await count(page.getByLabel(/^Title for/), 0);
  });
  await shot(page, 'double-click-on-a-title');

  // Eight: a date that is half typed changes nothing.
  const asked = [];
  page.on('request', (request) => { const from = new URL(request.url()).searchParams.get('date_from'); if (from) asked.push(from); });
  await go(page, `${table}&dateFrom=${day(-3)}`, 'Order the torches');
  asked.length = 0;
  await page.getByRole('button', { name: /^Due/ }).first().click();
  await page.getByLabel('From', { exact: true }).focus();
  const later = new Date(new Date().getFullYear() + 1, 10, 15);
  const keys = await page.evaluate((iso) => new Intl.DateTimeFormat().formatToParts(new Date(`${iso}T12:00:00`)).filter((part) => ['day', 'month', 'year'].includes(part.type)).map((part) => part.value.padStart(2, '0')).join(''), `${later.getFullYear()}-11-15`);
  await page.keyboard.type(keys, { delay: 150 });
  await page.waitForTimeout(1200);
  await right('Only the finished date was asked for', async () => { if (new Set(asked).size !== 1 || asked[0] !== `${later.getFullYear()}-11-15`) throw new Error([...new Set(asked)].join(', ')); });
  await shot(page, 'date-typed-in-the-filter');

  // Text typed fast into the search of a filter.
  await go(page, board, 'Order the torches');
  await page.getByRole('button', { name: 'Assignee', exact: true }).click();
  const search = page.getByLabel('Search members...');
  await search.click();
  await page.keyboard.type('tomas lindqvist', { delay: 0 });
  await check('Fast typing arrives in order', () => until(async () => await search.inputValue() === 'tomas lindqvist', 'the search says what was typed'));
  await shot(page, 'fast-search-in-a-filter');

  // Nine: My Tasks in every view.
  await go(page, 'view=my', 'Museum night');
  await right('My Tasks has the filter by project', () => count(page.getByRole('button', { name: 'Project', exact: true }), 1));
  for (const name of ['Table', 'Timeline', 'Calendar']) {
    await go(page, 'view=my', 'Museum night');
    await pick(page, name);
    await right(`${name} is still My Tasks, with the tasks of both projects`, async () => {
      await page.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor();
      if (at(page).get('view') !== 'my') throw new Error(page.url());
      for (const text of ['Order the torches', 'Draw the floor plan']) await page.getByText(text).first().waitFor({ state: 'attached' });
    });
    await shot(page, `my-tasks-${name.toLowerCase()}`);
  }

  // The same on a dark screen and on a phone.
  const dark = await open('member', { theme: 'dark' });
  await go(dark, board, 'Order the torches');
  await right('The marks are there in the dark too', () => column(dark, 'todo').getByText('Blocked by MUSE-1', { exact: true }).waitFor());
  await shot(dark, 'board-marks');
  await go(dark, 'view=my', 'Museum night');
  await pick(dark, 'Table');
  await right('My Tasks as a table in the dark', () => dark.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor());
  await shot(dark, 'my-tasks-table');

  const phone = await open('member', { phone: true });
  await go(phone, board, 'Send the invitations');
  await phone.getByRole('button', { name: /^To Do, / }).click();
  await phone.waitForTimeout(600);
  await right('The card says what it waits for on a phone', () => expect(phone.getByText('Blocked by MUSE-1', { exact: true })).toBeInViewport());
  await shot(phone, 'board-marks');
  await go(phone, 'view=my', 'Museum night');
  await phone.getByRole('button', { name: /^Task view/ }).click();
  await phone.getByRole('menuitem', { name: 'Calendar', exact: true }).click();
  await phone.waitForTimeout(800);
  await right('The calendar on a phone is still My Tasks', async () => {
    await phone.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor();
    await phone.getByText('Agree the guest list').first().waitFor();
    await count(phone.getByText('Unassigned'), 0);
  });
  await shot(phone, 'my-tasks-calendar');

}
