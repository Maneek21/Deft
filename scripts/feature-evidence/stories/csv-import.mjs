export const title = 'Import tasks from a CSV, and undo it';
export const hosted = false;

const ROWS = [
  ['Order the bunting', 'Leo Marchetti', 'To do', '04/01/2027', 'Decoration', '40 metres, green and white'],
  ['Hang the bunting', 'Priya Anand', 'Waiting', '08/01/2027', 'Decoration', 'Needs the tall ladder'],
  ['Rent the lights', 'Tom L.', 'In progress', '05/01/2027', 'Decoration', ''],
  ['Test the lights in the hall', 'Tom L.', 'To do', '09/01/2027', 'Decoration', ''],
  ['Print the posters', 'Leo Marchetti', 'To do', '04/01/2027', 'Print', 'Already on the board'],
  ['Hand out the leaflets', 'Priya Anand', 'To do', '06/01/2027', 'Print', ''],
  ['Design the banner', 'Priya Anand', 'In progress', '03/01/2027', 'Print', ''],
  ['Proofread the programme', 'Nadia Okafor', 'To do', 'soon', 'Print', ''],
  ['Book the band', 'Sam Lee', 'Waiting', '02/01/2027', 'Music', 'They play from two to four'],
  ['Rent the sound desk', 'Tom L.', 'To do', '07/01/2027', 'Music', ''],
  ['Write the running order', 'Nadia Okafor', 'To do', '08/01/2027', 'Music', ''],
  ['Ask for the noise permit', 'Nadia Okafor', 'Done', '01/12/2026', 'Permits', ''],
  ['Ask for the street permit', 'Nadia Okafor', 'Done', '02/12/2026', 'Permits', ''],
  ['', 'Leo Marchetti', 'To do', '07/01/2027', 'Food', 'Something about cups'],
  ['Choose the food stalls', 'Leo Marchetti', 'In progress', '04/01/2027', 'Food', ''],
  ['Order paper plates', 'Leo Marchetti', 'To do', '06/01/2027', 'Food', ''],
  ['Find a second fridge', 'Tom L.', 'Waiting', '08/01/2027', 'Food', ''],
  ['Make the price list', 'Priya Anand', 'To do', '08/01/2027', 'Food', ''],
  ['Ask for volunteers', 'Nadia Okafor', 'In progress', '03/01/2027', 'People', ''],
  ['Plan the shifts', 'Nadia Okafor', 'To do', '07/01/2027', 'People', ''],
  ['Brief the first aiders', 'Leo Marchetti', 'To do', '09/01/2027', 'People', ''],
  ['Mark the parking places', 'Tom L.', 'To do', '10/01/2027', 'Hall', ''],
  ['Borrow twenty tables', 'Leo Marchetti', 'Done', '03/12/2026', 'Hall', ''],
  ['Collect the hall keys', 'Priya Anand', 'To do', '09/01/2027', 'Hall', ''],
  ['Clean up after the fair', '', 'To do', '11/01/2027', 'Hall', 'Everyone who has time'],
];
const cell = (text) => (/[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
const csv = (rows) => rows.map((row) => row.map(cell).join(',')).join('\n');
const FAIR = csv([['Job', 'Who', 'Status', 'Due date', 'Area', 'Remarks'], ...ROWS]);
/** What Deft writes when a project is exported. */
const OWN = csv([
  ['Key', 'Title', 'Description', 'Status', 'Priority', 'Assignee', 'Other assignees', 'Start date', 'Due date', 'Estimate', 'Labels', 'Project', 'Parent key', 'Created', 'Updated', 'Completed'],
  ['SPR-1', 'Open the spring market', 'The mayor cuts the ribbon', 'In Progress', 'P1', 'Leo Marchetti', 'Priya Anand', '2027-03-01', '2027-03-20', '3', 'Market', 'Spring market', '', '2026-11-02', '2026-12-01', ''],
  ['SPR-2', 'Send the invitations', '', 'To Do', 'P2', 'Priya Anand', '', '', '2027-02-12', '1', 'Print', 'Spring market', 'SPR-1', '2026-11-02', '2026-12-01', ''],
  ['SPR-3', 'Paint the signs', '', 'Backlog', 'P3', 'Sam Lee', '', '', '', '', '', 'Spring market', '', '2026-11-03', '2026-12-01', ''],
]);
/** What monday.com writes: the board and the group above the header, and the header again for each group. */
const MONDAY = csv([
  ['Summary', '', '', '', ''], ['This week', '', '', '', ''], ['Name', 'Person', 'Status', 'Date', 'Priority'],
  ['Pick the prizes', 'Priya Anand', 'Working on it', '2027-01-05', 'High'], ['Wrap the prizes', 'Tomas Lindqvist', 'Done', '2027-01-07', 'Low'],
  ['Next week', '', '', '', ''], ['Name', 'Person', 'Status', 'Date', 'Priority'], ['Thank the sponsors', 'Nadia Okafor', 'Not started', '2027-01-14', 'Medium'],
]);
const file = (name, text) => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
const form = (text, options) => {
  const data = new FormData();
  data.set('file', new File([text], 'tasks.csv', { type: 'text/csv' }));
  data.set('options', JSON.stringify(options));
  return data;
};

/** Hana, a guest, is given one task: so she sees the project, but may not add to it. */
export async function setup({ api, company }) {
  await api('owner', 'POST', '/api/tasks', { project_id: company.project, title: 'Take the photos', status: 'todo', priority: 'p2', assignee_id: company.people.guest.id });
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const board = `/tasks?project=${company.project}&view=board`;
  const dialogOf = (page) => page.getByRole('dialog', { name: 'Import tasks from CSV' });
  const importButton = (page) => page.getByRole('button', { name: 'Import CSV' });
  // On a phone the import is in the menu of the project.
  const openImport = async (page, screen) => {
    if (!screen.phone) return importButton(page).click();
    await page.getByRole('button', { name: 'Project actions' }).click();
    await page.getByRole('menuitem', { name: 'Import CSV' }).click();
  };
  const tasksOf = async () => { const answer = await api('member', 'GET', `/api/projects/${company.project}/tasks`); return answer.tasks ?? answer; };
  const choose = async (page, one) => {
    await importButton(page).click();
    await dialogOf(page).locator('input[type=file]').setInputFiles(one);
    await dialogOf(page).getByRole('button', { name: 'Continue' }).click();
  };
  const pick = async (page, label, option) => {
    const field = dialogOf(page).getByLabel(label);
    await field.scrollIntoViewIfNeeded();
    await field.hover();
    await field.selectOption(option);
  };
  const inView = async (page, text) => { const line = dialogOf(page).getByText(text).first(); await line.scrollIntoViewIfNeeded(); await line.waitFor(); };

  // Every screen of the way there, before anything is imported.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(board);
    await openImport(page, screen);
    await dialogOf(page).locator('input[type=file]').setInputFiles(file('fair-plan.csv', FAIR));
    await seen(page, 'fair-plan.csv');
    await photo(page, 'Choose a file and a project');
    await dialogOf(page).getByRole('button', { name: 'Continue' }).click();
    await seen(page, 'Step 2 of 3');
    await dialogOf(page).getByText(/^Ignored:/).click();
    await pick(page, /^Job/, { label: 'Title' });
    await pick(page, /^Who/, { label: 'Assignee' });
    await pick(page, /^Area/, { label: 'Labels' });
    await dialogOf(page).getByLabel(/^Tom L\./).waitFor();
    await photo(page, 'Match the columns');
    await dialogOf(page).getByText(/^What day is/).scrollIntoViewIfNeeded();
    await dialogOf(page).getByLabel(/day first/).check();
    await pick(page, /^Waiting/, { label: 'Backlog' });
    await photo(page, 'The order of day and month, and a status Deft does not know');
    await pick(page, /^Tom L\./, { label: 'Tomas Lindqvist' });
    await dialogOf(page).getByLabel(/^Sam Lee/).scrollIntoViewIfNeeded();
    await photo(page, 'Match the people');
    await dialogOf(page).getByRole('button', { name: 'Check' }).click();
    await seen(page, 'Step 3 of 3');
    await check('The check names the line of a person who is not here', () => dialogOf(page).getByText('“Sam Lee” isn’t someone you can assign here. The task comes in without them.').waitFor());
    await photo(page, 'Check before anything is added');
  }

  for (const [name, text, title, expected] of [
    ['spring-market.csv', OWN, 'A file that Deft exported goes straight to the check', '“Sam Lee” isn’t someone you can assign here'],
    ['monday-board.csv', MONDAY, 'A file from monday.com, whose board is called Summary', '3 tasks will be added to Autumn fair'],
  ]) {
    const page = await open('member');
    await page.goto(board);
    await choose(page, file(name, text));
    if (name.startsWith('monday')) {
      await seen(page, 'Step 2 of 3');
      await photo(page, 'The columns of a file from monday.com are known');
      await dialogOf(page).getByRole('button', { name: 'Check' }).click();
    }
    await seen(page, 'Step 3 of 3');
    await check(title, () => dialogOf(page).getByText(expected).first().waitFor());
    await photo(page, title);
  }

  await video('Priya imports the plan of the fair', ['member'], async (priya) => {
    await priya.goto(board);
    await seen(priya, 'Print the posters');
    const dialog = dialogOf(priya);

    await step(priya, 'Priya has a plan of 25 lines in a spreadsheet. In the project she chooses Import CSV');
    await importButton(priya).click();
    await check('The import opens on this project', async () => { await dialog.waitFor(); return await dialog.getByLabel('Add the tasks to').locator('option:checked').textContent() === 'Autumn fair'; });

    await step(priya, 'She picks the file she saved as CSV');
    await dialog.getByText('Choose a CSV file').hover();
    await dialog.locator('input[type=file]').setInputFiles(file('fair-plan.csv', FAIR));
    await check('The name of the file shows', () => seen(priya, 'fair-plan.csv'));

    await step(priya, 'Deft knows Status and Due date, but not the other columns. She opens those');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByText(/^Ignored:/).click();
    await check('Deft asks for the column with the title', () => dialog.getByRole('button', { name: 'Choose the column that holds the title.' }).waitFor());

    await step(priya, 'She says that Job is the title, Who is the assignee and Area is a label');
    await pick(priya, /^Job/, { label: 'Title' });
    await pick(priya, /^Who/, { label: 'Assignee' });
    await pick(priya, /^Area/, { label: 'Labels' });
    await check('The people of the file are listed', () => dialog.getByLabel(/^Tom L\./).waitFor());

    await step(priya, 'Is 04/01/2027 in January or in April? She writes the day first');
    await dialog.getByText(/^What day is/).scrollIntoViewIfNeeded();
    await dialog.getByLabel('4 January 2027 (day first)').check();
    await check('The day comes first', () => dialog.getByLabel('4 January 2027 (day first)').isChecked());

    await step(priya, 'Deft does not know the status Waiting. She puts those tasks in Backlog');
    await pick(priya, /^Waiting/, { label: 'Backlog' });
    await check('Waiting goes to Backlog', async () => await dialog.getByLabel(/^Waiting/).inputValue() === 'backlog');

    await step(priya, 'Tom L. in the file is Tomas Lindqvist here');
    await pick(priya, /^Tom L\./, { label: 'Tomas Lindqvist' });
    await check('Everything that has to be matched is matched', () => until(() => dialog.getByRole('button', { name: 'Check' }).isEnabled(), 'Check can be pressed'));

    await step(priya, 'She presses Check and reads what would happen. Nothing is added yet');
    await dialog.getByRole('button', { name: 'Check' }).click();
    await check('23 tasks would be added', () => dialog.getByText('23 tasks will be added to Autumn fair').waitFor());
    await check('Nothing is added yet', async () => (await tasksOf()).length === 7);

    await step(priya, 'Each row with a problem has its line: a word that is no date, a person who is not here, a row without a title');
    await inView(priya, 'Line 15');
    await check('Line 9 has no date, line 10 names a person who is not here, line 15 has no title', async () => {
      for (const text of ['“soon” is not a date', '“Sam Lee” isn’t someone you can assign here', 'No title. This row is left out.']) await dialog.getByText(text).waitFor();
      const lines = await dialog.getByRole('list', { name: 'Rows to look at' }).getByRole('listitem').allTextContents();
      return ['Line 9', 'Line 10', 'Line 15'].every((line, at) => lines[at]?.startsWith(line));
    });

    await step(priya, 'She is happy with that and imports');
    await dialog.getByRole('button', { name: 'Import 23 tasks' }).click();
    await check('The import says what it did and that it can be undone', async () => { await dialog.getByText('23 tasks added to Autumn fair').waitFor(); await dialog.getByText(/You can undo this until/).waitFor(); });

    await step(priya, 'The tasks are on the board, each with its status, date and person');
    await dialog.getByRole('button', { name: 'Show tasks' }).click();
    await check('An imported task is in In Progress', () => priya.locator('[data-column="in_progress"]').getByText('Rent the lights').waitFor());
    await check('The project has 23 more tasks', async () => (await tasksOf()).length === 30);
  });

  await check('Tomas is told once about all his tasks', async () => {
    const answer = await api('member2', 'GET', '/api/notifications');
    const mine = (answer.notifications ?? answer).filter((one) => /Priya Anand assigned you 5 tasks/.test(one.title));
    return mine.length === 1;
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(board);
    await seen(page, screen.phone ? /To Do/ : 'Rent the lights');
    await photo(page, 'The board after the import');
  }

  // Whoever may not add tasks to the project is refused, before the file is read.
  const options = { project_id: company.project };
  const refused = (person, status) => api(person, 'POST', '/api/task-imports/check', form(FAIR, options)).then(() => false, (error) => error.status === status);
  await check('A guest who sees the project but may not add tasks to it is refused', () => refused('guest', 403));
  await check('Someone in another workspace is told there is no such project', () => refused('outsider', 404));
  const hana = await open('guest');
  await hana.goto(board);
  await seen(hana, 'Take the photos');
  await check('The guest has no Import CSV', async () => await importButton(hana).count() === 0);
  await photo(hana, 'The same project for a guest, without Import CSV');

  const [made] = (await api('member', 'GET', '/api/task-imports')).imports;
  await check('Another member cannot undo the import of Priya', () => api('member2', 'POST', `/api/task-imports/${made.id}/undo`, {}).then(() => false, (error) => error.status === 404));

  await video('Priya undoes the import, and used tasks stay', ['member', 'member2'], async (priya, tomas) => {
    for (const page of [priya, tomas]) { await page.goto(board); await seen(page, 'Rent the lights'); }
    const card = (page, text) => page.locator('[data-task-card]').filter({ hasText: text }).first();
    const status = (page) => page.getByRole('group', { name: 'Status', exact: true }).getByRole('button');

    await step(tomas, 'Tomas, on the right, opens one of the imported tasks');
    await card(tomas, 'Rent the lights').click();
    await check('The task is open', () => status(tomas).first().waitFor());

    await step(tomas, 'He has rented the lights, so he sets it to Done');
    await status(tomas).first().click();
    await tomas.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'Done' }).click();
    await check('The task is in Done on both screens', () => Promise.all([priya, tomas].map((page) => page.locator('[data-column="done"]').getByText('Rent the lights').waitFor({ state: 'attached' }))));
    await tomas.keyboard.press('Escape');

    await step(tomas, 'He writes a comment on another imported task');
    await card(tomas, 'Find a second fridge').click();
    const box = tomas.getByRole('textbox', { name: 'Add a comment' });
    if (!await box.isVisible()) await tomas.getByText(/^Add a comment/).last().click();
    await box.click();
    await tomas.keyboard.type('My aunt has one.', { delay: 50 });
    await tomas.getByRole('button', { name: 'Comment', exact: true }).click();
    await check('The comment is there', () => seen(tomas, 'My aunt has one.'));

    await step(priya, 'Priya, on the left, sees that the plan was an old one. She opens Import CSV again');
    await tomas.keyboard.press('Escape');
    await importButton(priya).click();
    await check('Her import is in the list', () => dialogOf(priya).getByText('23 tasks in Autumn fair').waitFor());

    await step(priya, 'She chooses Undo. Deft asks first');
    await dialogOf(priya).getByRole('button', { name: /^Undo import of 23 tasks/ }).click();
    const ask = priya.getByRole('dialog', { name: 'Undo this import?' }).or(priya.getByRole('alertdialog', { name: 'Undo this import?' }));
    await check('Deft says that changed tasks stay', () => ask.getByText(/except those that somebody changed since/).waitFor());

    await step(priya, 'She confirms. The two tasks that Tomas worked on stay, and the page says so');
    await ask.getByRole('button', { name: 'Undo import' }).click();
    await check('The page says what was deleted and what was kept', () => dialogOf(priya).getByText('Import undone. 21 tasks deleted. 2 tasks changed since and were kept.').waitFor());

    await step(priya, 'On both boards only those two are left of the import');
    await dialogOf(priya).getByRole('button', { name: 'Close' }).last().click();
    await check('The other imported tasks are gone from both screens', () => Promise.all([priya, tomas].map((page) => page.locator('[data-task-card]').filter({ hasText: 'Hang the bunting' }).first().waitFor({ state: 'detached' }))));
    await check('The project has its seven tasks and the two that were used', async () => {
      const titles = (await tasksOf()).map((task) => task.title);
      return titles.length === 9 && ['Rent the lights', 'Find a second fridge', 'Print the posters'].every((one) => titles.includes(one));
    });
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(board);
    await seen(page, screen.phone ? /To Do/ : 'Find a second fridge');
    await photo(page, 'The board after the undo');
  }
}
