import { Buffer } from 'node:buffer';

export const title = 'Ask somebody to sign off a file or a task';
export const hosted = false;

const FILE = 'autumn-poster.png';
const NOTE = 'It goes to the printer tonight.';
const COMMENT = 'The opening time is missing.';
/** The pictures that are uploaded, by version. */
const posters = {};
/** The keys of the tasks (FAIR-1), by title. */
const keys = {};

const upload = (as, api, task, version) => {
  const form = new FormData();
  form.append('file', new Blob([posters[version]], { type: 'image/png' }), FILE);
  return api(as, 'POST', `/api/upload?task_id=${task}`, form);
};
const current = async (as, api, task) => (await api(as, 'GET', `/api/tasks/${task}/sign-offs`)).requests.at(-1);
const answer = async (as, api, task, body) => {
  const request = await current(as, api, task);
  return api(as, 'POST', `/api/tasks/${task}/sign-offs/${request.id}/answer`, { version: request.version, ...body });
};
/** True when the API refuses with this status. */
const refused = (asked, status) => asked.then(() => false, (error) => error.status === status);

export async function setup({ api, db, company, visitor }) {
  // Hana, a guest, sees the project through the room she is in.
  await db('INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)', [company.project, company.spaces.launch]);
  const tasks = await api('owner', 'GET', `/api/projects/${company.project}/tasks`);
  for (const task of tasks.tasks ?? tasks) keys[task.title] = `FAIR-${task.number}`;

  const paper = await visitor();
  await paper.setViewportSize({ width: 420, height: 594 });
  for (const [version, line, color] of [['first', 'Saturday', '#0f766e'], ['second', 'Saturday, from 10', '#0f766e'], ['third', 'Saturday, from 11', '#9a3412']]) {
    await paper.setContent(`<body style="margin:0;height:100vh;display:grid;place-content:center;text-align:center;background:${color};color:#fff;font:700 44px system-ui">Autumn fair<small style="font-size:24px;font-weight:400">${line}</small></body>`);
    posters[version] = await paper.screenshot();
  }
  await paper.close();

  const ids = company.tasks;
  await upload('member', api, ids['Print the posters'], 'first');
  await api('member', 'PATCH', `/api/tasks/${ids['Print the posters']}`, { description: '<p>Fifty posters, A3, on thick paper.</p>' });
  // Four more tasks, one for each mark.
  const ask = (task, as, whom) => api(as, 'POST', `/api/tasks/${ids[task]}/sign-offs`, { person_id: company.people[whom].id, note: 'Please have a look.' });
  await ask('Order the name badges', 'member', 'admin');
  await ask('Draw the floor plan', 'member', 'owner');
  await answer('owner', api, ids['Draw the floor plan'], { answer: 'signed_off' });
  await ask('Test the ticket page', 'member2', 'member');
  await answer('member', api, ids['Test the ticket page'], { answer: 'changes_wanted', comment: 'The second button does nothing.' });
  await ask('Book the hall', 'admin', 'owner');
  await answer('owner', api, ids['Book the hall'], { answer: 'signed_off' });
  await api('admin', 'PATCH', `/api/tasks/${ids['Book the hall']}`, { title: 'Book the big hall' });
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const board = `/tasks?project=${company.project}`;
  const id = company.tasks['Print the posters'];
  const poster = `${board}&task=${keys['Print the posters']}`;
  const part = (page) => page.getByRole('region', { name: 'Sign-off' });
  const button = (page, name) => part(page).getByRole('button', { name, exact: true });
  const askWindow = (page) => page.getByRole('dialog', { name: 'Ask for sign-off' });
  const notice = (page, words) => page.locator('[data-notification]').filter({ hasText: words }).first();
  const cardMark = (page, task = id) => page.locator(`[data-task-card="${task}"] [data-sign-off]`).first();
  const addFile = async (page, version) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add file' }).click();
    await (await chooser).setFiles({ name: FILE, mimeType: 'image/png', buffer: posters[version] });
  };

  await video('Priya asks Hana, and Hana asks for changes', ['member', 'guest'], async (priya, hana) => {
    await priya.goto(poster);
    await priya.getByRole('button', { name: 'Ask for sign-off' }).waitFor();
    await hana.goto('/inbox');
    await seen(hana, 'Notifications');

    await step(priya, 'Priya, on the left, wants an OK for a poster. Hana, on the right, is a guest');
    await priya.getByRole('button', { name: 'Ask for sign-off' }).click();
    await check('The window to ask opens', () => askWindow(priya).waitFor());

    await step(priya, 'Priya chooses Hana and the file');
    await askWindow(priya).getByLabel('Who signs off').selectOption({ label: 'Hana Mori' });
    const file = askWindow(priya).getByLabel('What to sign off');
    await file.selectOption(await file.locator('option', { hasText: FILE }).getAttribute('value'));
    await check('The file is chosen', async () => (await file.locator('option:checked').textContent()).startsWith(FILE));

    await step(priya, 'She adds a note and asks');
    await askWindow(priya).getByLabel('Note (optional)').pressSequentially(NOTE, { delay: 50 });
    await askWindow(priya).getByRole('button', { name: 'Ask', exact: true }).click();
    await check('The task says that it waits for Hana', () => part(priya).getByText('Waiting for Hana Mori to sign off.').waitFor());
    await check('Hana gets a notification with the note, without a reload', () => notice(hana, 'Priya Anand asked you to sign off').getByText(NOTE).waitFor());

    await step(hana, 'Hana opens the notification');
    await notice(hana, 'Priya Anand asked you to sign off').getByRole('link').click();
    await check('The task opens with two buttons for her answer', () => Promise.all(['Sign off', 'Ask for changes'].map((name) => button(hana, name).waitFor())));

    await step(hana, 'She opens the file. The browser saves it for her');
    const saved = hana.waitForEvent('download');
    await button(hana, FILE).click();
    await check('It is the file that Priya added', async () => {
      const chunks = [];
      for await (const chunk of await (await saved).createReadStream()) chunks.push(chunk);
      return Buffer.concat(chunks).equals(posters.first);
    });

    await step(hana, 'Something is missing, so Hana asks for changes');
    await button(hana, 'Ask for changes').click();
    await part(hana).getByLabel('What should change?').pressSequentially(COMMENT, { delay: 50 });
    await check('Her words are in the box', async () => await part(hana).getByLabel('What should change?').inputValue() === COMMENT);

    await step(hana, 'She sends it. Priya reads it on the task at once');
    await button(hana, 'Send').click();
    await check('Priya sees who asked for changes', () => part(priya).getByText(/^Hana Mori asked for changes on/).waitFor());
    await check('Priya sees what should change', () => part(priya).getByText(COMMENT).waitFor());
    await check('Priya can ask again', () => button(priya, 'Ask again').waitFor());
    await check('The status of the task is the same as before', async () => (await api('member', 'GET', `/api/tasks/${id}`)).status === 'todo');
  });

  await video('A new version is signed off, and then the file changes', ['member', { person: 'guest', phone: true }], async (priya, hana) => {
    await priya.goto(poster);
    await part(priya).getByText(COMMENT).waitFor();
    await hana.goto('/inbox');
    await seen(hana, 'Notifications');

    await step(priya, 'Priya, on the left, adds a new version of the poster');
    await priya.getByRole('tab', { name: /^Attachments/ }).click();
    await addFile(priya, 'second');
    await check('Both versions are on the task', () => until(async () => await priya.getByRole('tabpanel').last().getByText(FILE).count() === 2 || (await api('member', 'GET', `/api/tasks/${id}/attachments`)).length === 2, 'two files'));
    await check('The task says that the file changed', () => part(priya).getByText(/Changed since: there is a newer version/).waitFor());

    await step(priya, 'She asks again. The person and the newest file are chosen already');
    await button(priya, 'Ask again').click();
    await check('Hana is chosen', () => until(async () => await askWindow(priya).getByLabel('Who signs off').locator('option:checked').textContent() === 'Hana Mori', 'Hana is chosen'));
    await askWindow(priya).getByRole('button', { name: 'Ask', exact: true }).click();
    await check('Hana, on her phone, is asked again', () => notice(hana, 'Priya Anand asked you to sign off').waitFor());

    await step(hana, 'Hana opens it on her phone');
    await notice(hana, 'Priya Anand asked you to sign off').getByRole('link').click();
    await check('She can answer there too', () => button(hana, 'Sign off').waitFor());

    await step(hana, 'This time she signs off');
    await button(hana, 'Sign off').click();
    await check('Both read who signed off, and when', () => Promise.all([priya, hana].map((page) => part(page).getByText(/^Signed off by Hana Mori on/).waitFor())));

    await step(priya, 'Priya closes the task. The card on the board has the mark');
    await priya.getByRole('button', { name: 'Close task' }).click();
    await check('The card says Signed off', () => until(async () => await cardMark(priya).getAttribute('data-sign-off') === 'signed_off', 'the mark'));

    await step(priya, 'Later she replaces the file once more');
    await priya.locator(`[data-task-card="${id}"]`).first().getByText('Print the posters').click();
    await priya.getByRole('tab', { name: /^Attachments/ }).click();
    await addFile(priya, 'third');
    await check('The task says Changed since', () => part(priya).getByText(/Signed off by Hana Mori on .* Changed since/).waitFor());

    await step(priya, 'The sign-off no longer counts for this file. The task offers Ask again');
    await check('The button is there', () => button(priya, 'Ask again').waitFor());
    await check('The card says Changed since', () => until(async () => await cardMark(priya).getAttribute('data-sign-off') === 'changed', 'the mark'));
  });

  // The history, on every screen.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(poster);
    await button(page, 'Show history').click();
    await check(`The history has all four lines in order: ${JSON.stringify(screen)}`, async () => {
      const lines = await part(page).getByRole('listitem').allTextContents();
      return lines.length === 4 && lines[1].includes(COMMENT) && lines[3].includes('signed off');
    });
    await photo(page, 'The history on the task');
  }

  // Asked once more, for the screens of the two people and of somebody who is neither.
  const window = await open('member');
  await window.goto(poster);
  await button(window, 'Ask again').click();
  await askWindow(window).getByLabel('Note (optional)').fill('Please check the new time.');
  await until(async () => await askWindow(window).getByLabel('Who signs off').locator('option:checked').textContent() === 'Hana Mori', 'Hana is chosen');
  await photo(window, 'The window to ask');
  await askWindow(window).getByRole('button', { name: 'Ask', exact: true }).click();
  await part(window).getByText('Waiting for Hana Mori to sign off.').waitFor();

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('guest', screen);
    await page.goto('/inbox');
    await notice(page, 'Priya Anand asked you to sign off').waitFor();
    await photo(page, 'The question in the notifications of the guest');
    await page.goto(poster);
    await button(page, 'Sign off').waitFor();
    await photo(page, 'The guest can answer');
  }

  const owner = await open('owner');
  await owner.goto(poster);
  await part(owner).getByText('Waiting for Hana Mori to sign off.').waitFor();
  await check('The owner has no button to answer, and none to take the request back', async () => (await Promise.all(['Sign off', 'Ask for changes', 'Take back'].map((name) => button(owner, name).count()))).every((count) => count === 0));
  await check('The API refuses an answer of the owner', () => refused(answer('owner', api, id, { answer: 'signed_off' }), 403));
  await photo(owner, 'The owner sees the request and has no buttons to answer');

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(board);
    if (screen.phone) await page.locator('[data-sign-off]').first().waitFor(); else await cardMark(page).waitFor();
    if (!screen.phone) await check(`The board shows all four marks: ${screen.theme ?? 'light'}`, () => until(async () => {
      const states = await page.locator('[data-task-card] [data-sign-off]').evaluateAll((marks) => marks.map((mark) => mark.dataset.signOff));
      return ['waiting', 'signed_off', 'changes_wanted', 'changed'].every((state) => states.includes(state));
    }, 'four marks'));
    await photo(page, 'The marks on the board');
  }
  const table = await open('member2');
  await table.goto(`${board}&view=table`);
  await check('The rows of the table have the marks too', () => until(async () => await table.locator('[data-sign-off]').count() === 5, 'five marks'));
  await photo(table, 'The marks in the table');

  // Who must not have it.
  await check('Somebody of another workspace finds no sign-off by the API', () => refused(api('outsider', 'GET', `/api/tasks/${id}/sign-offs`), 404));
  await check('Nor can they answer it', async () => {
    const request = await current('member', api, id);
    return refused(api('outsider', 'POST', `/api/tasks/${id}/sign-offs/${request.id}/answer`, { answer: 'signed_off', version: request.version }), 404);
  });
  await api('owner', 'PATCH', `/api/tasks/${id}`, { metadata: { visibility: 'restricted', visible_user_ids: [company.people.member.id] } });
  await check('Once the task is limited to other people, the API tells the guest nothing of the sign-off', () => refused(api('guest', 'GET', `/api/tasks/${id}/sign-offs`), 404));
  const gone = await open('guest');
  await gone.goto('/inbox');
  await seen(gone, 'Notifications');
  await check('And the question is gone from the notifications of the guest', () => until(async () => (await api('guest', 'GET', '/api/attention?state=open')).items.every((item) => !/sign off/.test(item.title)) && await notice(gone, 'sign off').count() === 0, 'no question'));
  await photo(gone, 'The guest after the task was limited to other people');
  const then = await open('member');
  await then.goto(poster);
  await part(then).getByText(/^Hana Mori was asked to sign off on/).waitFor();
  await check('Priya is told that Hana can no longer open the task', () => part(then).getByText('Hana Mori can no longer open this task. Ask somebody else.').waitFor());
  await photo(then, 'The task after the guest can no longer open it');
}
