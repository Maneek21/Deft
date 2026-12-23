export const title = 'Create a task and move it on the board';
export const hosted = false;

export async function setup({ api, company }) {
  await api('admin', 'POST', '/api/tasks', { project_id: company.project, title: 'Invite the neighbours', status: 'todo', priority: 'p2' });
}

export async function run({ open, photo, video, step, check, seen, api, company, until, drag }) {
  const board = `/tasks?project=${company.project}`;

  await video('A task made by one person moves on both screens', ['member', 'member2'], async (priya, tomas) => {
    const column = (page, id) => page.locator(`[data-column="${id}"]`);
    const card = (page, id) => column(page, id).getByText('Rent the lights');
    for (const page of [priya, tomas]) { await page.goto(board); await seen(page, 'Print the posters'); }

    await step(priya, 'Both look at the same board. Priya, on the left, adds a task');
    await priya.getByRole('button', { name: 'New task' }).click();
    const dialog = priya.getByRole('dialog', { name: 'New task' });
    await check('The form for a new task opens', () => dialog.getByLabel('Task title').waitFor());

    await step(priya, 'Priya types the title');
    await dialog.getByLabel('Task title').pressSequentially('Rent the lights', { delay: 60 });
    await check('The title is in the form', async () => await dialog.getByLabel('Task title').inputValue() === 'Rent the lights');

    await step(priya, 'Priya chooses the status To Do');
    await dialog.getByRole('group', { name: 'Status' }).getByRole('button').click();
    await priya.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'To Do' }).click();
    await check('The form says To Do', () => dialog.getByRole('group', { name: 'Status' }).getByText('To Do').waitFor());

    await step(priya, 'Priya saves it, and Tomas sees it without a reload');
    await dialog.getByRole('button', { name: /^Create/ }).click();
    await check('The new task is in To Do on both screens', () => Promise.all([priya, tomas].map((page) => card(page, 'todo').waitFor())));

    await step(priya, 'Priya drags it to In Progress');
    await card(priya, 'todo').hover();
    const handle = column(priya, 'todo').locator('[data-task-card]').filter({ hasText: 'Rent the lights' }).getByRole('button', { name: 'Drag to move task' });
    await drag(priya, handle, column(priya, 'in_progress'), { x: 140, y: 120 });
    await check('It is in In Progress on both screens', () => Promise.all([priya, tomas].map((page) => card(page, 'in_progress').waitFor())));

    await step(tomas, 'Tomas, on the right, opens it');
    await card(tomas, 'in_progress').click();
    await check('Tomas sees the open task', () => tomas.getByRole('button', { name: 'Task options' }).waitFor());
    await check('The saved status is In Progress', () => until(async () => {
      const answer = await api('member2', 'GET', `/api/projects/${company.project}/tasks`);
      return (answer.tasks ?? answer).find((task) => task.title === 'Rent the lights')?.status === 'in_progress';
    }, 'the server has the new status'));

    await step(tomas, 'Tomas closes it again. Both boards are the same');
    await tomas.keyboard.press('Escape');
    await check('The task is closed and still in In Progress', async () => { await tomas.getByRole('button', { name: 'Task options' }).waitFor({ state: 'hidden' }); await card(tomas, 'in_progress').waitFor(); });
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(board);
    await seen(page, screen.phone ? /To Do/ : 'Print the posters');
    await photo(page, 'The board of a project');
  }
  const other = await open('outsider');
  await other.goto('/tasks');
  await check('Someone in another workspace sees none of these tasks', async () => {
    await seen(other, /project/i);
    if (await other.getByText('Print the posters').count()) throw new Error('A task of another workspace shows');
  });
  await photo(other, 'The same page for someone in another workspace');
}
