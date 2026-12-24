import { readFile } from 'node:fs/promises';

export const title = 'Write down hours on a task and see them added up';
export const hosted = false;

// Days as the people at the screens have them: the pages and this file share one timezone.
const key = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const now = new Date();
const daysAgo = (count) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - count);
/** This many days ago, but not before the Sunday this week began with. */
const thisWeek = (count) => key(daysAgo(Math.min(count, now.getDay())));
const lastMonth = (day) => key(new Date(now.getFullYear(), now.getMonth() - 1, day));
const typed = (day) => day.replace(/^(\d{4})-(\d\d)-(\d\d)$/, '$2$3$1');
/** "2h 15m" for 135, as the page writes it. */
const length = (minutes) => [Math.floor(minutes / 60) && `${Math.floor(minutes / 60)}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ');
const sum = (rows) => rows.reduce((all, row) => all + row.minutes, 0);

const TASK = 'Draw the floor plan';
const PHOTOS = 'Photograph the stalls';
/** [who, task, day, minutes, note] */
const EARLIER = [
  ['member', 'Order the name badges', lastMonth(3), 150, 'Asked three printers'], ['member', TASK, lastMonth(10), 240, 'First sketch of the hall'],
  ['member2', 'Test the ticket page', lastMonth(11), 330, 'Card payments'], ['member2', 'Test the ticket page', lastMonth(12), 195, null],
  ['admin', 'Book the hall', lastMonth(4), 90, 'Call with the owner of the hall'], ['admin', 'Test the ticket page', lastMonth(18), 75, 'Bought a ticket on three phones'],
  ['owner', 'Plan the after-party', lastMonth(24), 60, 'Shortlist of three places'],
  ['member2', 'Test the ticket page', thisWeek(2), 180, 'Refunds'], ['member2', 'Test the ticket page', thisWeek(1), 105, null],
  ['admin', 'Print the posters', thisWeek(1), 120, 'Picked up the proofs'], ['member', PHOTOS, thisWeek(1), 45, 'Walked the route with Hana'],
];
// On the first day of a month, the day Priya types in the first video is in the last one.
const LAST_MONTH = [...EARLIER, ['member', TASK, thisWeek(1), 45]].filter(([, , day]) => day.slice(0, 7) === lastMonth(1).slice(0, 7)).reduce((all, [, , , minutes]) => all + minutes, 0);

export async function setup({ api, db, company }) {
  // Tomas is an ordinary member who leads the project. Hana, a guest, has one task in it.
  await api('owner', 'PATCH', `/api/projects/${company.project}`, { lead_id: company.people.member2.id });
  company.tasks[PHOTOS] = (await api('owner', 'POST', '/api/tasks', { project_id: company.project, title: PHOTOS, status: 'todo', priority: 'p2', assignee_id: company.people.guest.id })).id;
  for (const [who, task, day, minutes, note] of EARLIER) {
    await db(`INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes, note)
      SELECT gen_random_uuid()::text, org_id, id, $2, $3, $4, $5 FROM tasks WHERE id = $1`, [company.tasks[task], company.people[who].id, day, minutes, note]);
  }
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const board = `/tasks?project=${company.project}`;
  const week = `from=${key(daysAgo(now.getDay()))}&to=${key(daysAgo(now.getDay() - 6))}`;
  const task = company.tasks[TASK];
  const refused = (status, person, method, address, body) => () => api(person, method, address, body).then(() => false, (error) => error.status === status);
  const card = (page, name) => page.locator('[data-task-card]').filter({ hasText: name }).first();
  const openTask = async (page, name) => { await page.goto(board); await card(page, name).click(); await page.getByRole('button', { name: 'Task options' }).waitFor(); };
  const total = (page) => page.locator('#hours-list p[aria-live="polite"]').innerText();
  const totals = (page, name) => page.getByRole('region', { name, exact: true });
  const tab = (page, name) => page.getByRole('tab', { name, exact: true });

  // 1. A member writes down their own hours.
  await video('A member writes down hours, corrects them and sees the week', ['member'], async (priya) => {
    await priya.goto(board);
    await seen(priya, TASK);
    const log = priya.getByRole('dialog', { name: 'Log time' });

    await step(priya, 'Priya opens the task she worked on');
    await card(priya, TASK).click();
    await check('The task has a Time line with a button to log time', () => priya.getByRole('button', { name: 'Log time' }).waitFor());

    await step(priya, 'She logs an hour and a half, with a note');
    await priya.getByRole('button', { name: 'Log time' }).click();
    await log.getByLabel('Length').pressSequentially('1h 30m', { delay: 60 });
    await log.getByLabel('Note').pressSequentially('Moved the stage to the north wall', { delay: 40 });
    await check('The form has the length, today and the note', async () => await log.getByLabel('Length').inputValue() === '1h 30m' && await log.getByLabel('Day').inputValue() === key(now));

    await step(priya, 'She saves it, and the task adds it to her time from before');
    await log.getByRole('button', { name: 'Log time' }).click();
    await check('The task says 5h 30m: 4h from last month and 1h 30m from today', () => priya.getByRole('button', { name: 'Time: 5h 30m' }).waitFor());

    await step(priya, 'It took longer. She opens the list and changes it to 2h 15m');
    await priya.getByRole('button', { name: 'Time: 5h 30m' }).click();
    await priya.getByRole('button', { name: /^Edit 1h 30m/ }).click();
    const edit = priya.getByRole('dialog', { name: 'Edit time' });
    await edit.getByLabel('Length').fill('');
    await edit.getByLabel('Length').pressSequentially('2h 15m', { delay: 60 });
    await edit.getByRole('button', { name: 'Save' }).click();
    await check('The entry says 2h 15m and the task 6h 15m', async () => { await edit.waitFor({ state: 'detached' }); await priya.getByRole('button', { name: 'Time: 6h 15m' }).waitFor(); });

    await step(priya, 'She adds another day: she types the day and presses Enter');
    await priya.getByRole('button', { name: 'Log time' }).click();
    await log.getByLabel('Length').pressSequentially('45m', { delay: 60 });
    await priya.keyboard.press('Tab');
    await priya.keyboard.type(typed(thisWeek(1)), { delay: 60 });
    await priya.keyboard.press('Enter');
    await check('The new entry is saved on the day she typed', async () => {
      await log.waitFor({ state: 'detached' });
      await priya.getByRole('button', { name: 'Time: 7h' }).waitFor();
      return (await api('member', 'GET', `/api/time/tasks/${task}`)).entries.some(({ day, minutes }) => day === thisWeek(1) && minutes === 45);
    });

    await step(priya, 'She closes the task and opens Hours');
    await priya.keyboard.press('Escape');
    await priya.getByRole('link', { name: 'Hours' }).click();
    await check('Her hours of this week are 3h 45m, with 45m on another task', async () => { await priya.getByRole('heading', { name: 'Entries' }).waitFor(); return /^3h 45m\s+in 3 entries/.test(await total(priya)); });

    await step(priya, 'Only her own hours are here: nobody else is named');
    await check('There is no list of other people to open', async () => await priya.getByRole('tab').count() === 0 && await priya.getByText(/Tomas|Leo|Nadia/).filter({ visible: true }).count() === 0);
  });

  // 2. The lead of the project.
  await video('The lead of a project sees who worked how long on what', ['member2'], async (tomas) => {
    await tomas.goto(board);
    await seen(tomas, TASK);

    await step(tomas, 'Tomas leads this project. He opens Hours');
    await tomas.getByRole('link', { name: 'Hours' }).click();
    await check('He begins with his own hours of this week, 4h 45m', async () => { await tomas.getByRole('heading', { name: 'Entries' }).waitFor(); return (await total(tomas)).startsWith('4h 45m'); });

    await step(tomas, 'He switches to the project');
    await tab(tomas, 'Project').click();
    await check('The project has 10h 30m this week', async () => { await totals(tomas, 'People').waitFor(); await until(async () => (await total(tomas)).startsWith('10h 30m'), 'the total of the project'); });

    await step(tomas, 'People: how long each of them worked');
    await totals(tomas, 'People').hover();
    await check('Tomas 4h 45m, Priya 3h 45m and Leo 2h', async () => /Tomas Lindqvist\s*4h 45m\s*Priya Anand\s*3h 45m\s*Leo Marchetti\s*2h/.test(await totals(tomas, 'People').innerText()));

    await step(tomas, 'Tasks: where the time went');
    await totals(tomas, 'Tasks').hover();
    await check('The ticket page took the most, then the floor plan with 3h', async () => /Test the ticket page\s*4h 45m[\s\S]*Draw the floor plan\s*3h/.test(await totals(tomas, 'Tasks').innerText()));

    await step(tomas, 'He looks at Priya alone');
    await tomas.getByRole('button', { name: 'Person: All people' }).click();
    await tomas.getByRole('menuitemradio', { name: 'Priya Anand' }).or(tomas.getByRole('menuitem', { name: 'Priya Anand' })).click();
    await check('The total is hers, 3h 45m, and so is every entry', async () => { await until(async () => (await total(tomas)).startsWith('3h 45m'), 'the total of Priya'); return await tomas.getByRole('table').getByText('Tomas Lindqvist').count() === 0; });

    await step(tomas, 'He takes the filter off again');
    await tomas.getByRole('button', { name: 'Clear' }).click();
    await check('The whole project is back, and he can change only his own entries', async () => {
      await until(async () => (await total(tomas)).startsWith('10h 30m'), 'the total of the project');
      return await tomas.getByRole('button', { name: /^Edit / }).count() === 2;
    });

    await step(tomas, 'He looks at last month too');
    await tomas.getByRole('button', { name: 'Period: This week' }).click();
    await tomas.getByText('Last month', { exact: true }).click();
    await check(`Last month has ${length(LAST_MONTH)}`, () => until(async () => (await total(tomas)).startsWith(length(LAST_MONTH)), 'the total of last month'));

    await step(tomas, 'He opens the task that took the most. It shows the time of each person');
    await tomas.getByRole('table').getByRole('link', { name: /Test the ticket page/ }).first().click();
    await tomas.getByRole('button', { name: 'Time: 14h 45m in all, 13h 30m yours' }).click();
    await check('Tomas and Leo are listed, each with their time', async () => /Tomas Lindqvist \(you\)\s*13h 30m\s*Leo Marchetti\s*1h 15m/.test(await tomas.getByRole('region', { name: 'Time of each person' }).innerText()));
  });

  // 3. An owner.
  await video('An owner takes last month out as a file', ['owner'], async (nadia) => {
    await nadia.goto('/tasks/hours');
    await tab(nadia, 'Everyone').waitFor();

    await step(nadia, 'Nadia owns the workspace. She opens the hours of everyone');
    await tab(nadia, 'Everyone').click();
    await check('This week has 10h 30m', () => until(async () => (await total(nadia)).startsWith('10h 30m'), 'the total of this week'));

    await step(nadia, 'She picks last month');
    await nadia.getByRole('button', { name: 'Period: This week' }).click();
    await nadia.getByText('Last month', { exact: true }).click();
    await check(`Last month has ${length(LAST_MONTH)}`, () => until(async () => (await total(nadia)).startsWith(length(LAST_MONTH)), 'the total of last month'));

    await step(nadia, 'All four people who wrote down hours are here');
    await totals(nadia, 'People').hover();
    await check('Tomas, Priya, Leo and Nadia are named', async () => { const text = await totals(nadia, 'People').innerText(); return ['Tomas', 'Priya', 'Leo', 'Nadia'].every((name) => text.includes(name)); });

    await step(nadia, 'She looks at Leo alone for a moment');
    await nadia.getByRole('button', { name: 'Person: All people' }).click();
    await nadia.getByText('Leo Marchetti', { exact: true }).last().click();
    await check('Leo has 2h 45m', () => until(async () => (await total(nadia)).startsWith('2h 45m'), 'the total of Leo'));

    await step(nadia, 'She takes the filter off: the file will have what the page shows');
    await nadia.getByRole('button', { name: 'Clear' }).click();
    await check('Everyone is back', () => until(async () => (await total(nadia)).startsWith(length(LAST_MONTH)), 'the total of last month'));

    await step(nadia, 'She downloads them as a CSV file');
    const [download] = await Promise.all([nadia.waitForEvent('download'), nadia.getByRole('button', { name: 'Download CSV' }).click()]);
    await check('A message names the file', () => seen(nadia, `Hours exported to ${download.suggestedFilename()}`));
    const rows = (await readFile(await download.path(), 'utf8')).trimEnd().split('\r\n').slice(1);

    await step(nadia, `The file has ${rows.length} rows, and they add up to the same ${length(LAST_MONTH)}`);
    await nadia.getByRole('heading', { name: 'Entries' }).hover();
    await check('The minutes in the file add up to the total on the page', async () => {
      // No text of this story has a comma, so the sixth value of a row is its minutes.
      const minutes = rows.reduce((all, row) => all + Number(row.split(',')[5]), 0);
      const page = await total(nadia);
      if (minutes !== LAST_MONTH || !page.startsWith(length(minutes)) || !page.includes(`in ${rows.length} entries`)) throw new Error(`The file has ${minutes} minutes in ${rows.length} rows, the page says ${page}`);
    });

    await step(nadia, 'She opens one of the tasks from the list');
    await nadia.getByRole('table').getByRole('link', { name: /Test the ticket page/ }).first().click();
    await check('The task shows the time of everyone on it', () => nadia.getByRole('button', { name: 'Time: 14h 45m in all, 0m yours' }).waitFor());
  });

  // Photos: each view on a light and a dark desktop and on a phone.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const nadia = await open('owner', screen);
    await nadia.goto('/tasks/hours?show=everyone&period=last_month');
    await nadia.getByRole('heading', { name: 'Entries' }).waitFor();
    await photo(nadia, 'Everyone, last month', { whole: true });

    const tomas = await open('member2', screen);
    await tomas.goto(`/tasks/hours?show=project&project=${company.project}`);
    await tomas.getByRole('heading', { name: 'Entries' }).waitFor();
    await photo(tomas, 'A project, this week, as its lead sees it', { whole: true });

    const priya = await open('member', screen);
    await priya.goto('/tasks/hours');
    await priya.getByRole('heading', { name: 'Entries' }).waitFor();
    await check('A member sees no tabs and nobody else', async () => await priya.getByRole('tab').count() === 0 && await priya.getByText(/Tomas|Leo|Nadia/).filter({ visible: true }).count() === 0);
    await photo(priya, 'A member sees only their own hours', { whole: true });

    await priya.goto('/tasks?task=FAIR-3');
    await priya.getByRole('button', { name: /^Time: / }).click();
    await photo(priya, 'The time on a task');
    await priya.getByRole('button', { name: 'Log time' }).click();
    const form = priya.getByRole('dialog', { name: 'Log time' });
    await form.getByLabel('Length').fill('a while');
    await form.getByRole('button', { name: 'Log time' }).click();
    await check('A length that is none is explained and not saved', () => form.getByRole('alert').getByText('This is not a length. For example 1:30, 1h 30m, 1.5 or 90m.').waitFor());
    await photo(priya, 'A length that cannot be read');
  }

  const priya = await open('member');
  await priya.goto('/tasks?task=FAIR-3');
  await priya.getByRole('button', { name: 'Log time' }).click();
  const form = priya.getByRole('dialog', { name: 'Log time' });
  await form.getByLabel('Length').fill('2h');
  await form.getByLabel('Day').fill(key(daysAgo(-7)));
  await form.getByRole('button', { name: 'Log time' }).click();
  await check('A day in the future is explained and not saved', () => form.getByRole('alert').getByText('The day can’t be in the future.').waitFor());
  await photo(priya, 'A day that has not come yet');
  await priya.goto('/tasks/hours?project=gone');
  await priya.getByRole('button', { name: 'Project: Unknown project' }).waitFor();
  await photo(priya, 'An old address with a project that is not in the list');

  await priya.goto(`/tasks/hours?period=dates&from=${lastMonth(1)}&to=${key(now)}`);
  await priya.getByRole('heading', { name: 'Entries' }).waitFor();
  await priya.getByLabel('From', { exact: true }).focus();
  await priya.keyboard.type('12311999');
  await priya.keyboard.press('Enter');
  await check('A first day before 2000 is explained, and the list stays', async () => { await priya.getByRole('alert').getByText('The day can’t be before Jan 1, 2000.').waitFor(); return await priya.getByLabel('From', { exact: true }).inputValue() === lastMonth(1); });
  await photo(priya, 'Two dates, one of them too early');

  // Who must not have it.
  const words = /minutes|time_entr|\bhours\b/i;
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const hana = await open('guest', screen);
    await hana.goto('/tasks?task=FAIR-7');
    await hana.getByRole('button', { name: 'Task options' }).waitFor();
    await seen(hana, PHOTOS);
    await check('Hana, a guest, sees her task without any trace of hours, though Priya has 45m on it', async () => await hana.getByText(/Log time|^Time$|45m|^Hours$/).count() === 0);
    await photo(hana, 'The task of a guest has no time on it');
    await hana.goto('/tasks/hours');
    await check('The page with the hours is not there for a guest', () => seen(hana, 'There is nothing here'));
    if (screen.phone) await photo(hana, 'A guest opens the address of the page');
  }
  await check('The API answers a guest about the task and its activity without a word of hours', async () => {
    for (const address of [`/api/tasks/${company.tasks[PHOTOS]}`, `/api/tasks/${company.tasks[PHOTOS]}/activity`]) if (words.test(JSON.stringify(await api('guest', 'GET', address)))) return false;
  });
  for (const [what, address] of [['the hours of a task', `/api/time/tasks/${company.tasks[PHOTOS]}`], ['a list of hours', `/api/time?scope=mine&${week}`], ['the file', `/api/time/export?scope=everyone&${week}`], ['the filters', '/api/time/filters']]) {
    await check(`The API has no such thing for a guest: ${what}`, refused(404, 'guest', 'GET', address));
  }
  await check('A member may not ask for the hours of everyone', refused(403, 'member', 'GET', `/api/time?scope=everyone&${week}`));
  await check('A member may not ask for the hours of a project they do not lead', refused(403, 'member', 'GET', `/api/time?scope=project&project_id=${company.project}&${week}`));
  await check('A member may not download the hours of everyone', refused(403, 'member', 'GET', `/api/time/export?scope=everyone&${week}`));
  await check('The lead of one project may not ask for the hours of everyone', refused(403, 'member2', 'GET', `/api/time?scope=everyone&${week}`));
  await check('Not even an owner can change or delete the entry of somebody else', async () => {
    const [entry] = (await api('member', 'GET', `/api/time/tasks/${task}`)).entries;
    return await refused(404, 'owner', 'PATCH', `/api/time/entries/${entry.id}`, { day: entry.day, minutes: 1, note: null })()
      && await refused(404, 'owner', 'DELETE', `/api/time/entries/${entry.id}`)()
      && sum((await api('member', 'GET', `/api/time/tasks/${task}`)).entries) === 420;
  });
  await check('Somebody from another workspace cannot reach the task or the project', async () => await refused(404, 'outsider', 'GET', `/api/time/tasks/${task}`)()
    && await refused(404, 'outsider', 'GET', `/api/time?scope=project&project_id=${company.project}&${week}`)()
    && (await api('outsider', 'GET', `/api/time?scope=mine&${week}`)).total_minutes === 0);
  const ruben = await open('outsider');
  await ruben.goto(`/tasks/hours?project=${company.project}`);
  await seen(ruben, 'No hours in this period');
  await check('In another workspace the same address names nobody and no project of this one', async () => await ruben.getByText(/Autumn fair|Priya|Tomas/).count() === 0);
  await photo(ruben, 'The same address in another workspace');
}
