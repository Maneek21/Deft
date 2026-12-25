import { Buffer } from 'node:buffer';

/** False on the branch that shows the version before the change. */
const NEW = false;

export const title = NEW ? 'A task goes straight to Done, and its files are easy to find' : 'Before: Done needed In Progress first, and the files were out of view';
export const hosted = false;
export const expected = NEW ? [] : [/400/];

const POSTERS = 'Print the posters';
const BADGES = 'Order the name badges';
const PARTY = 'Plan the after-party';
const PRICES = 'prices.txt';
const HOLD = 1200;
const keys = {};
const subtasks = {};

const upload = (api, as, task, name, text) => {
  const form = new FormData();
  form.append('file', new Blob([text], { type: 'text/plain' }), name);
  return api(as, 'POST', `/api/upload?task_id=${task}`, form);
};

export async function setup({ api, company }) {
  const tasks = await api('owner', 'GET', `/api/projects/${company.project}/tasks`);
  for (const task of tasks.tasks ?? tasks) keys[task.title] = `FAIR-${task.number}`;
  const parent = company.tasks[BADGES];
  for (const [name, status] of [['Count the names', 'done'], ['Ask two printers', 'todo'], ['Check the spelling', 'backlog'], ['Choose the lanyards', 'cancelled']]) {
    subtasks[name] = (await api('member', 'POST', '/api/tasks', { project_id: company.project, title: name, status, parent_task_id: parent })).id;
  }
  await upload(api, 'member', parent, 'names.txt', 'Priya, Leo, Tomas, Nadia\n');
  await upload(api, 'admin', parent, 'logo.txt', 'Fernhill Studio\n');
  for (const text of ['The printer needs the names by Thursday.', 'I have the logo, see the files.']) await api('admin', 'POST', `/api/tasks/${parent}/comments`, { content: text });
}

export async function run({ open, photo, video, step, check, seen, until, sleep, api, company }) {
  const board = `/tasks?project=${company.project}&view=board`;
  const at = (title) => `${board}&task=${keys[title]}`;
  const panel = (page) => page.getByRole('region', { name: 'Task', exact: true });
  const status = (page) => panel(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button');
  const menu = (page) => page.getByRole('dialog', { name: 'Status' });
  const tabs = (page) => panel(page).getByRole('tablist', { name: 'Task sections' });
  const files = (page) => tabs(page).getByRole('tab', { name: /^Attachments/ });
  const stored = async (id) => (await api('member', 'GET', `/api/tasks/${id}`)).status;
  const card = (page, title) => page.locator(`[data-task-card="${company.tasks[title]}"]`).first();
  /** With a stop over the column, so the video shows where the card goes. */
  const carry = async (page, title, column) => {
    const [from, to] = [await card(page, title).getByRole('button', { name: 'Drag to move task' }).boundingBox(), await page.locator(`[data-column="${column}"]`).boundingBox()];
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2, { steps: 8 });
    await page.mouse.down();
    await page.mouse.move(from.x + 20, from.y + 14, { steps: 4 });
    await page.mouse.move(to.x + 80, to.y + 90, { steps: 30 });
    await sleep(900);
    await page.mouse.up();
  };
  /** True while the tab is in view without scrolling the row of tabs. */
  const inView = async (page) => {
    const [row, tab] = [await tabs(page).boundingBox(), await files(page).boundingBox()];
    return await tabs(page).evaluate((el) => el.scrollLeft) === 0 && tab.x + tab.width <= row.x + row.width;
  };
  const openTask = async (page, title) => { await page.goto(at(title)); await panel(page).getByRole('heading', { name: title, exact: true }).waitFor(); await files(page).waitFor(); };

  await video(NEW ? 'Priya finishes small tasks in one step and finds the files' : 'Before: Priya cannot finish a small task in one step', ['member'], async (priya) => {
    await priya.goto(board);
    await seen(priya, POSTERS);

    await step(priya, `"${POSTERS}" is in To Do. It is finished, so Priya drags it to Done`);
    await carry(priya, POSTERS, 'done');
    if (NEW) {
      await check('It is in Done, on the board and on the server', async () => {
        await priya.locator('[data-column="done"]').getByText(POSTERS).waitFor();
        await until(async () => await stored(company.tasks[POSTERS]) === 'done', 'the task is done');
      });
    } else {
      await check('It goes back to To Do, with "Update failed"', async () => {
        await seen(priya, /Update failed/);
        await priya.locator('[data-column="todo"]').getByText(POSTERS).waitFor();
        return await stored(company.tasks[POSTERS]) === 'todo';
      });
      await photo(priya, 'The board after the drop');
    }
    await sleep(HOLD);

    await step(priya, `She opens "${PARTY}" in Backlog`);
    await card(priya, PARTY).click();
    await panel(priya).getByRole('heading', { name: PARTY, exact: true }).waitFor();
    await check('It is in Backlog', async () => /Backlog/.test(await status(priya).innerText()));

    await step(priya, NEW ? 'Its status offers Done' : 'Its status does not offer Done, and does not say why');
    await status(priya).click();
    await menu(priya).getByRole('button', { name: 'To Do' }).waitFor();
    await check(NEW ? 'Done is among the choices' : 'Done is missing', async () => await menu(priya).getByRole('button', { name: 'Done' }).count() === (NEW ? 1 : 0));
    await sleep(HOLD);
    if (NEW) {
      await step(priya, 'She picks it');
      await menu(priya).getByRole('button', { name: 'Done' }).click();
      await check('The task is done', async () => { await until(async () => /Done/.test(await status(priya).innerText()), 'the panel says Done'); return await stored(company.tasks[PARTY]) === 'done'; });
    } else await priya.keyboard.press('Escape');

    await step(priya, `She opens "${BADGES}" and its subtasks`);
    await priya.goto(at(BADGES));
    await panel(priya).getByRole('heading', { name: BADGES, exact: true }).waitFor();
    await tabs(priya).getByRole('tab', { name: /^Subtasks/ }).click();
    const box = panel(priya).getByRole('button', { name: 'Complete Ask two printers' });
    await box.waitFor();
    await check('The four subtasks are there', async () => await panel(priya).getByRole('button', { name: /^(Complete|Reopen) / }).count() === 4);

    await step(priya, NEW ? 'She ticks two of them, one from To Do and one from Backlog' : 'The boxes of the open ones cannot be ticked');
    if (NEW) {
      await box.click();
      await panel(priya).getByRole('button', { name: 'Reopen Ask two printers' }).waitFor();
      await panel(priya).getByRole('button', { name: 'Complete Check the spelling' }).click();
      await panel(priya).getByRole('button', { name: 'Reopen Check the spelling' }).waitFor();
      await check('Both are done', async () => await stored(subtasks['Ask two printers']) === 'done' && await stored(subtasks['Check the spelling']) === 'done');
      await check('A cancelled one still goes back to Backlog first', () => panel(priya).getByRole('button', { name: 'Complete Choose the lanyards' }).isDisabled());
    } else await check('The box is switched off', () => box.isDisabled());
    await sleep(HOLD);

    await step(priya, NEW ? 'Where are the files? Attachments is the third tab, with their number' : 'Where are the files? The tab is out of view');
    await check(NEW ? 'It shows without scrolling' : 'It does not show without scrolling', async () => await inView(priya) === NEW);
    await sleep(HOLD);

    await step(priya, NEW ? 'She opens it and adds the prices' : 'She has to move the row of tabs to find it');
    if (NEW) {
      await files(priya).click();
      const chooser = priya.waitForEvent('filechooser');
      await panel(priya).getByRole('button', { name: 'Add file' }).click();
      await (await chooser).setFiles({ name: PRICES, mimeType: 'text/plain', buffer: Buffer.from('100 badges, 64 euros\n') });
      await check('The file is there, and the tab says 3', async () => { await panel(priya).getByText(PRICES).waitFor(); await tabs(priya).getByRole('tab', { name: 'Attachments 3' }).waitFor(); });
    } else {
      await tabs(priya).hover();
      await priya.mouse.wheel(260, 0);
      await sleep(HOLD);
      await files(priya).click();
      await check('The two files are there', () => panel(priya).getByText('names.txt').waitFor());
    }
    await sleep(HOLD);
  });

  // The same on a light and a dark screen and a phone. Tasks that are still open.
  const again = company.tasks[POSTERS];
  if (NEW) for (const next of ['in_progress', 'backlog', 'todo']) await api('member', 'PATCH', `/api/tasks/${again}`, { status: next });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await openTask(page, POSTERS);
    await status(page).click();
    await menu(page).getByRole('button', { name: 'In Progress' }).waitFor();
    await check(NEW ? 'A task in To Do offers Done' : 'A task in To Do does not offer Done', async () => await menu(page).getByRole('button', { name: 'Done' }).count() === (NEW ? 1 : 0));
    await photo(page, 'The status of a task in To Do');
    await page.keyboard.press('Escape');

    await openTask(page, BADGES);
    await tabs(page).scrollIntoViewIfNeeded();
    await check(NEW ? 'The Attachments tab shows without scrolling the tabs' : 'The Attachments tab is out of view', async () => await inView(page) === NEW);
    if (NEW) { await files(page).click(); await panel(page).getByText('names.txt').waitFor(); await panel(page).getByText('names.txt').scrollIntoViewIfNeeded(); }
    await photo(page, 'The tabs of a task with files');
    if (NEW) {
      await tabs(page).getByRole('tab', { name: /^Subtasks/ }).click();
      await panel(page).getByText('Choose the lanyards').scrollIntoViewIfNeeded();
      await photo(page, 'The subtasks and their boxes');
    }
  }

  if (NEW) {
    // Several at once, and what stays refused.
    const [one, two] = [company.tasks[POSTERS], company.tasks[BADGES]];
    await check('Two open tasks at once go to Done', async () => {
      await api('member', 'PATCH', '/api/tasks/bulk', { task_ids: [one, two], updates: { status: 'done' } });
      return await stored(one) === 'done' && await stored(two) === 'done';
    });
    await check('A cancelled task does not go to Done', () => api('member', 'PATCH', `/api/tasks/${subtasks['Choose the lanyards']}`, { status: 'done' }).then(() => false, (error) => error.status === 400));
    await check('To Do does not go straight to In Review', async () => {
      await api('member', 'PATCH', `/api/tasks/${one}`, { status: 'backlog' });
      return api('member', 'PATCH', `/api/tasks/${one}`, { status: 'in_review' }).then(() => false, (error) => error.status === 400);
    });
  }
}
