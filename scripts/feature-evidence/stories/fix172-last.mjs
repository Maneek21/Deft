export const title = 'Nothing is lost: logging out, the last choice for a task, fast typing and late messages';
export const hosted = false;
// Requests are held back on purpose, and logging out ends the ones on their way.
export const expected = [/net::ERR_(FAILED|ABORTED)/, /Failed to fetch/];

const LONG = 'The big hall has forty chairs, two long tables and one ladder. ';
let made;

export async function setup({ api, company }) {
  const task = (title) => api('owner', 'POST', '/api/tasks', { project_id: company.project, title, status: 'todo', priority: 'p2', assignee_id: company.people.member.id });
  const drive = (await api('owner', 'GET', '/api/drives')).drives.find((entry) => entry.kind === 'open');
  const sheet = await api('owner', 'POST', '/api/documents/import-csv', { drive_id: drive.id, title: 'Hall list', csv: 'Notes,More\n,\n,\n', has_header: true });
  made = { lamps: await task('Collect the lamps'), signs: await task('Collect the road signs'), sheet: sheet.document.id };
}

export async function run({ open, photo, video, step, check, seen, api, company, until, sleep, clock }) {
  const { spaces } = company;
  const launch = `/chat?space=${spaces.launch}`;
  const panel = (page) => page.getByRole('region', { name: 'Task', exact: true });
  const question = (page) => page.getByRole('dialog', { name: 'Log out without saving?', exact: true });
  const logOut = async (page) => {
    await page.locator('aside').getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
  };
  const status = async (page, value) => {
    await panel(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button').click();
    await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: value, exact: true }).click();
  };
  const openTask = async (page, task) => {
    await page.goto(`/tasks?project=${company.project}&view=board&task=FAIR-${task.number}`);
    await panel(page).getByRole('heading', { name: task.title, exact: true }).waitFor();
  };
  /** What the page sends of this kind waits in the page until `go`. A held request of the browser itself would count as loading, and no picture is taken then. */
  const hold = async (page, method, ending) => {
    await page.evaluate(([verb, end]) => {
      const send = window.fetch.bind(window);
      const gate = new Promise((resolve) => { window.heldGo = resolve; });
      window.heldCount = 0;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url ?? String(input);
        if ((init?.method ?? input.method ?? 'GET') === verb && url.split('?')[0].endsWith(end)) { window.heldCount += 1; await gate; }
        return send(input, init);
      };
    }, [method, ending]);
    return { go: () => page.evaluate(() => window.heldGo()), count: () => page.evaluate(() => window.heldCount) };
  };
  const write = async (page, text) => {
    await page.locator('.deft-composer-editor').first().click();
    await page.keyboard.type(text, { delay: 40 });
    await page.keyboard.press('Enter');
  };

  await video('Logging out while a message is on its way', ['member'], async (priya) => {
    await priya.goto(launch);
    await priya.locator('.deft-composer-editor').first().waitFor();
    const messages = await hold(priya, 'POST', `/api/messages/${spaces.launch}`);

    await step(priya, 'The connection is slow. Priya sends a message');
    await write(priya, 'The van comes at eight on Friday.');
    await check('The message is still on its way', () => until(async () => await messages.count() === 1, 'the request'));

    await step(priya, 'Priya logs out. Deft asks first, and says what waits');
    await logOut(priya);
    await check('The question names the message', () => question(priya).getByText(/A message is not sent yet\./).waitFor());
    await sleep(2_500);

    await step(priya, 'Priya stays');
    await question(priya).getByRole('button', { name: 'Stay' }).click();
    await check('The question is gone, and Priya is still here', () => question(priya).waitFor({ state: 'detached' }));

    await step(priya, 'Priya logs out again. The message gets through while the question is open');
    await logOut(priya);
    await question(priya).waitFor();
    await sleep(1_500);
    await messages.go();
    await check('The question says that everything is saved', () => question(priya).getByText('Everything is saved now.').waitFor());
    await sleep(2_500);

    await step(priya, 'Now nothing can be lost, and Priya logs out');
    await question(priya).getByRole('button', { name: 'Log out anyway' }).click();
    await check('Priya is at the sign-in page', () => priya.waitForURL(/\/login/));
    await check('The message is in the room', async () => {
      const { messages: all } = await api('owner', 'GET', `/api/messages/${spaces.launch}`);
      return all.filter((one) => one.content.includes('The van comes at eight on Friday.')).length === 1;
    });
    await sleep(3_500);
  });

  // The question on a light and a dark screen, for a task and a message.
  for (const theme of ['light', 'dark']) {
    const page = await open('member', { theme });
    await openTask(page, made.signs);
    const changes = await hold(page, 'PATCH', `/api/tasks/${made.signs.id}`);
    await status(page, theme === 'light' ? 'In Progress' : 'In Review');
    await logOut(page);
    await check(`The question names the task, ${theme}`, () => question(page).getByText(/A change to a task is not saved yet\./).waitFor());
    await photo(page, 'the question before logging out');
    await question(page).getByRole('button', { name: 'Stay' }).click();
    await changes.go();
    await check(`The change is saved after staying, ${theme}`, () => until(async () => (await api('owner', 'GET', `/api/tasks/${made.signs.id}`)).status === (theme === 'light' ? 'in_progress' : 'in_review'), 'the status'));
  }

  // A value changed and changed back while the first change is still on its way.
  const quick = await open('member');
  await openTask(quick, made.lamps);
  const slow = await hold(quick, 'PATCH', `/api/tasks/${made.lamps.id}`);
  await status(quick, 'Done');
  await until(async () => await slow.count() >= 1, 'the first change');
  await status(quick, 'In Progress');
  await slow.go();
  await sleep(2_500);
  await check('The last choice is on the screen', () => panel(quick).getByRole('group', { name: 'Status', exact: true }).getByText('In Progress').waitFor());
  await check('The last choice is on the server', async () => (await api('owner', 'GET', `/api/tasks/${made.lamps.id}`)).status === 'in_progress');
  await openTask(quick, made.lamps);
  await check('It is the same after a reload', () => panel(quick).getByRole('group', { name: 'Status', exact: true }).getByText('In Progress').waitFor());
  await photo(quick, 'the status chosen last stays');

  // A text whose keys arrive all at once in a cell.
  const sheet = await open('member');
  await sheet.goto(`/d/${made.sheet}`);
  const cell = sheet.locator('[data-cell="0:0"]');
  await cell.click();
  const text = LONG.repeat(2).trim();
  await sheet.evaluate(async (letters) => {
    for (const letter of letters) {
      document.execCommand('insertText', false, letter);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    }
  }, text);
  await sheet.keyboard.press('Enter');
  await check('Every letter is in the cell', () => until(async () => (await cell.innerText()).trim() === text, 'the whole text'));
  await cell.click();
  await photo(sheet, 'every letter of a fast text');

  // A scheduled message whose time went by three hours ago, as after a long stop of the server.
  const late = await api('member', 'POST', '/api/scheduled-messages', { space_id: spaces.launch, content: '<p>Doors open in ten minutes.</p>', scheduled_for: new Date(Date.now() + 3_600_000).toISOString() });
  await clock.back('scheduled_messages', (late.scheduled ?? late).id, 'scheduled_for', { hours: 4 });
  await clock.run('scheduled-message-send');
  await check('Nobody gets the late message', async () => {
    const { messages: all } = await api('owner', 'GET', `/api/messages/${spaces.launch}`);
    return !all.some((one) => one.content.includes('Doors open in ten minutes.'));
  });
  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto('/inbox?lane=updates');
    await check(`Priya is told, with the words${screen.phone ? ', phone' : ''}`, async () => { await seen(page, 'Your scheduled message was not sent'); await seen(page, /Doors open in ten minutes\./); });
    await photo(page, 'a late message is not sent, and its words are kept');
  }
}
