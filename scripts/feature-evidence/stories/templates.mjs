export const title = 'Save the tasks of a project as a template and use it again';
export const hosted = false;
// The second of two people who change a template at the same time is refused with a 409, on purpose.
export const expected = [/409 PATCH \/api\/task-templates\//, /status of 409 .*\/api\/task-templates\//];

const TEMPLATE = 'Open day plan';
const DAY = 86_400_000;
const dayFrom = (day, days) => new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);
const today = new Date().toLocaleDateString('en-CA');
/** As Deft writes a date: Jan 4, 2027. */
const written = (day) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
/** As a person types it in a date field: 01042027. */
const typed = (day) => `${day.slice(5, 7)}${day.slice(8)}${day.slice(0, 4)}`;

const began = dayFrom(today, 1);
const nextWeek = dayFrom(today, 7);
/** What the first project holds: title, days after its first day, labels. */
const PLAN = [
  ['Write the invitation', 2, ['Press'], { priority: 'p1', description: '<p>One page, with the opening hours and the address.</p>' }],
  ['Order chairs and tables', 4, ['Hall'], { estimation: '2h' }],
  ['Put up the signs', 7, ['Hall', 'Press'], {}],
  ['Repair the old projector', 3, [], { priority: 'p3' }],
];
const SUBTASK = ['Choose the photos', 1];

const made = {};

export async function setup({ api }) {
  made.source = (await api('member', 'POST', '/api/projects', { name: 'Open day', prefix: 'OPEN', description: 'Visitors in the studio', color: '#0f766e' })).id;
  made.target = (await api('member', 'POST', '/api/projects', { name: 'Winter market', prefix: 'MKT', description: 'Three stalls in the yard', color: '#b45309' })).id;
  const labels = {};
  for (const [name, color] of [['Press', '#2563eb'], ['Hall', '#b45309']]) labels[name] = (await api('member', 'POST', '/api/tasks/labels', { name, color })).id;
  const add = async (name, after, names, more, parent) => {
    const { estimation, ...fields } = more;
    const task = await api('member', 'POST', '/api/tasks', { project_id: made.source, title: name, status: 'todo', priority: 'p2', due_date: dayFrom(began, after), ...fields, ...(parent ? { parent_task_id: parent } : {}) });
    const id = (task.task ?? task).id;
    if (estimation) await api('member', 'PATCH', `/api/tasks/${id}`, { estimation });
    for (const label of names) await api('member', 'POST', `/api/tasks/${id}/labels`, { label_id: labels[label] });
    return id;
  };
  for (const [index, [name, after, names, more]] of PLAN.entries()) {
    const id = await add(name, after, names, more);
    if (index) continue;
    await api('member', 'PATCH', `/api/tasks/${id}`, { start_date: began });
    await add(...SUBTASK, [], {}, id);
  }
}

const refused = (status, code) => (error) => error.status === status && (!code || error.code === code);

export async function run({ open, photo, video, step, check, seen, api, until, sleep }) {
  const board = (project) => `/tasks?project=${project}`;
  const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });
  const openSave = async (page) => {
    await page.getByRole('button', { name: 'Project actions' }).click();
    await page.getByRole('menuitem', { name: 'Save as template' }).click();
    await dialog(page, 'Save as template').getByText('of 5 chosen').waitFor();
  };
  const templateOf = async (name, person = 'member') => (await api(person, 'GET', '/api/task-templates')).templates.find((one) => one.name === name);
  const card = (page, name) => page.getByRole('region', { name: 'Your workspace' }).getByRole('button', { name: new RegExp(`^${name}`) });

  await video('The tasks of a project become a template', ['member'], async (priya) => {
    await priya.goto(board(made.source));
    await seen(priya, 'Put up the signs');

    await step(priya, 'Priya planned an open day. She wants to use these tasks again');
    await priya.getByText('Order chairs and tables').first().hover();
    await check('The board shows the tasks with their labels and dates', async () => { await seen(priya, 'Hall'); await seen(priya, 'Write the invitation'); });

    await step(priya, 'In the menu of the project she chooses Save as template');
    await openSave(priya);
    const choose = dialog(priya, 'Save as template');
    await check('All five tasks are chosen, with the subtask under its task', () => choose.getByText('5 of 5 chosen').waitFor());

    await step(priya, 'She gives it a name');
    await choose.getByLabel('Name').fill('');
    await choose.getByLabel('Name').pressSequentially(TEMPLATE, { delay: 60 });
    await check('The name is filled in', async () => await choose.getByLabel('Name').inputValue() === TEMPLATE);

    await step(priya, 'The projector was broken only this time, so she leaves that task out');
    await choose.getByText('Repair the old projector').click();
    await check('Four tasks stay chosen', () => choose.getByText('4 of 5 chosen').waitFor());

    await step(priya, 'The preview shows all that is stored, and who will see it');
    await choose.getByRole('button', { name: 'Preview' }).click();
    const preview = dialog(priya, 'Check the template');
    await check('Due dates are now days from the start', () => preview.getByText('2 days after the start').first().waitFor());
    await check('It says who can see the template', () => preview.getByText('Everyone in the workspace except guests can see this template.').waitFor());
    await sleep(2_500); // Time to read the preview.

    await step(priya, 'She saves the template');
    await preview.getByRole('button', { name: 'Save template' }).click();
    await check('Deft says where to find it', () => seen(priya, `“${TEMPLATE}” saved.`));

    await step(priya, 'It is in Settings, under Task templates, for the whole workspace');
    await priya.goto('/settings/library');
    await card(priya, TEMPLATE).waitFor();
    await card(priya, TEMPLATE).hover();
    await check('The template has four tasks', () => card(priya, TEMPLATE).getByText('4 tasks').waitFor());
  });

  await video('The same tasks in another project, with new dates', ['member2'], async (tomas) => {
    await tomas.goto(board(made.target));
    await tomas.getByRole('button', { name: 'New task' }).first().waitFor();

    await step(tomas, 'Tomas starts a new project. It has no tasks yet');
    await check('The project is empty', async () => ((await api('member2', 'GET', `/api/projects/${made.target}/tasks`)).tasks ?? []).length === 0);

    await step(tomas, 'He chooses New task, then from template');
    await tomas.getByRole('button', { name: 'New task' }).first().click();
    await tomas.getByRole('button', { name: '+ from template' }).click();
    const picker = dialog(tomas, 'Apply a template');
    await check('The template Priya made is in the list', () => picker.getByRole('button', { name: new RegExp(`^${TEMPLATE}`) }).waitFor());

    await step(tomas, 'He picks the plan for the open day');
    await picker.getByRole('button', { name: new RegExp(`^${TEMPLATE}`) }).click();
    await check('He sees each task with the day it would be due', () => picker.getByText(`Due ${written(dayFrom(today, 2))}`).first().waitFor());
    await sleep(1_500);

    await step(tomas, `He types a start date next week: ${written(nextWeek)}`);
    await picker.getByLabel('Start date').click({ position: { x: 16, y: 16 } });
    await tomas.keyboard.type(typed(nextWeek), { delay: 180 });
    await check('Every due date moves along', async () => {
      await picker.getByText(`4 tasks, due ${written(dayFrom(nextWeek, 1))} to ${written(dayFrom(nextWeek, 7))}`).waitFor();
      await picker.getByText(`Due ${written(dayFrom(nextWeek, 2))}`).first().waitFor();
    });

    await step(tomas, 'He applies it, and the tasks appear on the board');
    await picker.getByRole('button', { name: 'Apply template' }).click();
    await check('The new tasks are on the board', async () => { await picker.waitFor({ state: 'hidden' }); await seen(tomas, 'Put up the signs'); await seen(tomas, 'Write the invitation'); });
    await check('The saved due dates count from the new start', () => until(async () => {
      const answer = await api('member2', 'GET', `/api/projects/${made.target}/tasks`);
      const list = answer.tasks ?? answer;
      const due = (name) => list.find((task) => task.title === name)?.due_date?.slice(0, 10);
      return due('Write the invitation') === dayFrom(nextWeek, 2) && due('Order chairs and tables') === dayFrom(nextWeek, 4) && due('Put up the signs') === dayFrom(nextWeek, 7);
    }, 'the due dates are moved'));

    await step(tomas, 'He opens one. Its due date, label and description came along');
    await tomas.locator('[data-task-card]').filter({ hasText: 'Write the invitation' }).first().click();
    await check('The open task has the new due date', async () => { await tomas.getByRole('button', { name: 'Task options' }).waitFor(); await seen(tomas, written(dayFrom(nextWeek, 2))); });
    await check('It has its label and its text', async () => { await seen(tomas, 'Press'); await seen(tomas, 'One page, with the opening hours and the address.'); });

    await step(tomas, 'The subtask is there too, under its task');
    await tomas.getByRole('tab', { name: /^Subtasks/ }).click();
    await check('The task has its subtask', () => seen(tomas, SUBTASK[0]));
  });

  await video('Two people change one template', ['member', 'admin'], async (priya, leo) => {
    for (const page of [priya, leo]) { await page.goto('/settings/library'); await card(page, TEMPLATE).waitFor(); }
    const editor = (page) => dialog(page, 'Edit template');
    const edit = async (page) => { await card(page, TEMPLATE).click(); await dialog(page, TEMPLATE).getByRole('button', { name: 'Edit', exact: true }).click(); await editor(page).getByLabel('Name').waitFor(); };

    await step(priya, 'Priya, on the left, made this template. She opens it to change it');
    await edit(priya);
    await check('The editor shows its tasks', () => editor(priya).getByRole('group', { name: 'Order chairs and tables' }).waitFor());

    await step(leo, 'Leo, an admin, on the right, opens it at the same time');
    await edit(leo);
    await check('Leo has the same editor', () => editor(leo).getByRole('group', { name: 'Order chairs and tables' }).waitFor());

    await step(priya, 'Priya gives a task a better title');
    const task = editor(priya).getByLabel('Task title', { exact: true }).nth(1);
    await task.fill('');
    await task.pressSequentially('Rent chairs and tables', { delay: 60 });
    await check('The new title is in the field', () => editor(priya).getByRole('group', { name: 'Rent chairs and tables' }).waitFor());

    await step(priya, 'She moves it to the top and saves');
    await editor(priya).getByRole('button', { name: 'Move Rent chairs and tables up' }).click();
    await sleep(1_500);
    await editor(priya).getByRole('button', { name: 'Save changes' }).click();
    await check('Her change is saved', async () => { await seen(priya, `“${TEMPLATE}” saved.`); return (await templateOf(TEMPLATE)).tasks[0].title === 'Rent chairs and tables'; });

    await step(leo, 'Leo has the older version open. He changes the name and saves');
    await editor(leo).getByLabel('Name', { exact: true }).fill('');
    await editor(leo).getByLabel('Name', { exact: true }).pressSequentially('Open day, short', { delay: 60 });
    await editor(leo).getByRole('button', { name: 'Save changes' }).click();
    await check('Leo is told that someone else changed it', () => seen(leo, 'Someone else changed this template while you were editing.'));
    await sleep(1_500);
    await check('Nothing of Priya is overwritten', async () => Boolean(await templateOf(TEMPLATE)));

    await step(leo, 'Leo loads the latest version and sees what Priya did');
    await editor(leo).getByRole('button', { name: 'Load the latest' }).click();
    await check('Her title is at the top of his list', () => editor(leo).getByRole('group', { name: 'Rent chairs and tables' }).waitFor());

    await step(priya, 'Built-in templates cannot be changed, so Priya duplicates one');
    await dialog(priya, TEMPLATE).getByRole('button', { name: 'Close' }).click();
    await priya.getByRole('region', { name: 'Built-in' }).getByRole('button').first().click();
    await priya.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await check('The copy opens and can be changed', async () => { await editor(priya).waitFor(); return /\(copy\)$/.test(await editor(priya).getByLabel('Name', { exact: true }).inputValue()); });

    await step(priya, 'The copy is hers and is listed with the others');
    await editor(priya).getByRole('button', { name: 'Cancel' }).click();
    await check('The copy is in the list of the workspace', () => card(priya, '.*\\(copy\\)').waitFor());
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(board(made.source));
    await openSave(page);
    await photo(page, 'Choosing the tasks');
    await dialog(page, 'Save as template').getByRole('button', { name: 'Preview' }).click();
    await dialog(page, 'Check the template').getByText('days after the start').first().waitFor();
    await photo(page, 'The preview before saving');

    await page.goto(board(made.target));
    await page.getByRole('button', { name: 'New task' }).first().click();
    await page.getByRole('button', { name: '+ from template' }).click();
    const picker = dialog(page, 'Apply a template');
    await picker.getByRole('button', { name: new RegExp(`^${TEMPLATE}`) }).click();
    await picker.getByLabel('Start date').fill(nextWeek);
    await picker.getByText(`Due ${written(dayFrom(nextWeek, 2))}`).first().waitFor();
    await photo(page, 'The picker with the dates');

    await page.goto('/settings/library');
    await card(page, TEMPLATE).waitFor();
    await photo(page, 'Task templates in Settings');
    await card(page, TEMPLATE).click();
    await dialog(page, TEMPLATE).getByRole('button', { name: 'Edit', exact: true }).click();
    await dialog(page, 'Edit template').getByRole('group', { name: 'Rent chairs and tables' }).waitFor();
    await photo(page, 'The editor');
  }

  const leo = await open('admin');
  await leo.goto('/settings/library');
  await card(leo, TEMPLATE).click();
  await dialog(leo, TEMPLATE).getByRole('button', { name: 'Edit', exact: true }).click();
  await dialog(leo, 'Edit template').getByLabel('Description (optional)').fill('For open days in spring');
  const before = await templateOf(TEMPLATE);
  await api('member', 'PATCH', `/api/task-templates/${before.id}`, { expected_updated_at: before.updated_at, description: 'For every open day' });
  await dialog(leo, 'Edit template').getByRole('button', { name: 'Save changes' }).click();
  await seen(leo, 'Someone else changed this template while you were editing.');
  await photo(leo, 'Someone else changed the template first');

  const { id, updated_at } = await templateOf(TEMPLATE);
  const guest = await open('guest', { phone: true });
  await guest.goto('/settings/library');
  await check('A guest sees only the built-in templates', async () => {
    await guest.getByRole('region', { name: 'Built-in' }).waitFor();
    return await guest.getByText(TEMPLATE).count() === 0 && await guest.getByRole('region', { name: 'Your workspace' }).count() === 0;
  });
  await photo(guest, 'The same page for a guest');
  await check('A guest gets "not found" for the template', () => api('guest', 'GET', `/api/task-templates/${id}`).then(() => false, refused(404)));
  await check('A guest cannot make a template', () => api('guest', 'POST', '/api/task-templates/preview', { project_id: made.source, task_ids: ['any'] }).then(() => false, refused(403)));
  await check('Another member cannot change the template of Priya', () => api('member2', 'PATCH', `/api/task-templates/${id}`, { expected_updated_at: updated_at, name: 'Mine' }).then(() => false, refused(403)));
  await check('Someone in another workspace gets "not found"', () => api('outsider', 'GET', `/api/task-templates/${id}`).then(() => false, refused(404)));
}
