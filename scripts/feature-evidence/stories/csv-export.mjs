import { readFile } from 'node:fs/promises';

export const title = 'Export tasks as a CSV file';
export const hosted = false;
// The refusal of an empty export, which one photo shows.
export const expected = [/^422 GET \/api\/tasks\/table\/export$/, /^console: .*status of 422.* \/api\/tasks\/table\/export$/];

const FORMULA = '=SUM(A1:A9) goes on the price list';
/** A date this many days from now, as the app stores it. */
const day = (from) => new Date(Date.now() + from * 86_400_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

export async function setup({ api, company, db }) {
  const { people, project, spaces, tasks } = company;
  const label = {};
  for (const [name, color] of [['Print', '#0f766e'], ['Outdoors', '#b45309']]) label[name] = (await api('owner', 'POST', '/api/tasks/labels', { name, color })).id;
  const add = async (title, { who = null, to = project, start, labels = [], ...more } = {}) => {
    const { id } = await api('owner', 'POST', '/api/tasks', { project_id: to, title, status: 'todo', priority: 'p2', assignee_id: who && people[who].id, ...more });
    if (start || labels.length) await api('owner', 'PATCH', `/api/tasks/${id}`, { ...(start && { start_date: start }), ...(labels.length && { label_ids: labels.map((name) => label[name]) }) });
    return id;
  };
  const sign = await add('Paint the welcome sign', { who: 'member', due_date: day(5), start: day(1), labels: ['Outdoors', 'Print'], description: '<p>Green on white.</p><ul><li>Two metres wide</li><li>Rain proof</li></ul>' });
  await add('Buy the green paint', { who: 'member2', parent_task_id: sign, due_date: day(2), status: 'done' });
  await add('Cut the board to size', { who: 'member2', parent_task_id: sign, due_date: day(3) });
  await add('Write the programme', { who: 'member', due_date: day(8), start: day(4), labels: ['Print'], description: 'Salt & Pepper play at <noon>, not at one' });
  await api('owner', 'PATCH', `/api/tasks/${tasks['Order the name badges']}`, { due_date: day(3), start_date: day(1) });
  await add(FORMULA, { who: 'admin', due_date: day(6) });
  await add('Agree the fees with the band', { who: 'admin', description: 'Only for the two of us' });
  await db(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}' WHERE title = 'Agree the fees with the band'`);
  await db(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, spaces.launch]);
  await api('owner', 'POST', `/api/tasks/${tasks['Test the ticket page']}/assignees`, { user_id: people.member.id });
  const book = await api('owner', 'POST', '/api/projects', { name: 'Winter book', prefix: 'BOOK', description: 'Forty pages', color: '#7c3aed' });
  await add('Choose the cover photo', { who: 'member', to: book.id, due_date: day(12) });
}

/** The rows of a CSV file, each as { column: value }. */
function rowsOf(text) {
  const lines = [[]];
  for (const [, quoted, bare, end] of text.replace(/^\uFEFF/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|$)/g)) {
    lines.at(-1).push(quoted === undefined ? bare : quoted.replaceAll('""', '"'));
    if (end === '\r\n') lines.push([]);
  }
  const [head, ...rows] = lines.filter((line) => line.length > 1);
  return rows.map((row) => Object.fromEntries(head.map((name, n) => [name, row[n]])));
}
const html = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('\n', '<br>');

/** A plain page with the rows of a downloaded file, or an empty one before there is a file. */
async function showFile(page, file, { columns = ['Key', 'Title', 'Status', 'Assignee', 'Due date', 'Parent key'], heading = file?.name } = {}) {
  if (page.url() !== 'about:blank') await page.goto('about:blank');
  await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>File</title>
    <style>body{margin:0;font:17px/1.4 system-ui,'Liberation Sans',sans-serif;background:#fff;color:#111827}header{padding:16px 20px;background:#f3f4f6;border-bottom:1px solid #d1d5db}b{font-size:20px}small{color:#4b5563}
    div{padding:20px;overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid #d1d5db;padding:8px 10px;text-align:left;vertical-align:top}th{background:#f3f4f6}.sub{background:#ecfdf5}</style>
    <header>${file ? `<b>${html(heading)}</b><br><small>${file.rows.length} rows. A stand-in for a spreadsheet, made from the downloaded file. Subtasks are green.</small>` : '<b>No file yet</b><br><small>A stand-in for a spreadsheet</small>'}</header>
    ${file ? `<div><table><thead><tr>${columns.map((name) => `<th>${name}</th>`).join('')}</tr></thead><tbody>${file.rows.map((row) => `<tr${row['Parent key'] ? ' class="sub"' : ''}>${columns.map((name) => `<td>${html(row[name])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : ''}</html>`);
}

async function exportFile(page) {
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const saved = await download;
  return { name: saved.suggestedFilename(), rows: rowsOf(await readFile(await saved.path(), 'utf8')) };
}
const same = (one, other, what) => {
  if (JSON.stringify(one) !== JSON.stringify(other)) throw new Error(`${what}: ${JSON.stringify(one)} and ${JSON.stringify(other)}`);
};
/** The titles of the tasks that are not subtasks, without the apostrophe that keeps a spreadsheet from running one. */
const parents = (file) => file.rows.filter((row) => !row['Parent key']).map((row) => row.Title.replace(/^'=/, '='));

export async function run({ open, photo, video, step, check, seen, until, drag, api, company }) {
  const table = `/tasks?project=${company.project}&view=table`;
  const onScreen = (page) => page.locator('.task-table-row [data-column-id="title"]').allInnerTexts().then((titles) => titles.map((one) => one.trim()));
  const cards = (page) => page.locator('[data-task-card]').getByRole('button', { name: /^Open/ }).evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
  const choose = async (page, menu, option) => {
    await page.locator('button[aria-haspopup="dialog"].deft-pill', { hasText: new RegExp(`^${menu}`) }).click();
    await page.getByRole('dialog', { name: menu }).getByRole('checkbox', { name: option }).click();
    await page.keyboard.press('Escape');
  };
  const spreadsheet = { person: 'visitor', name: 'The downloaded file, opened' };

  await video('Priya exports her open tasks from the table of a project', ['member', spreadsheet], async (priya, sheet) => {
    let file;
    await priya.goto(table);
    await seen(priya, 'Print the posters');
    await showFile(sheet);

    await step(priya, 'Priya, on the left, sees every task of the autumn fair');
    await check('The table has the tasks of several people', async () => (await onScreen(priya)).length > 8);

    await step(priya, 'She filters by status: only To Do');
    await choose(priya, 'Status', 'To Do');
    await check('A finished task is gone', () => until(async () => !(await onScreen(priya)).includes('Book the hall'), 'the filter works'));

    await step(priya, 'She filters by person: only her own');
    await choose(priya, 'Assignee', company.people.member.name);
    await check('Three tasks are left', () => until(async () => (await onScreen(priya)).length === 3, 'three tasks'));

    await step(priya, 'She sorts by due date, the nearest first');
    await priya.getByRole('columnheader').getByRole('button', { name: 'Due' }).click();
    await check('The badges come first', () => until(async () => (await onScreen(priya))[0] === 'Order the name badges', 'the new order'));

    await step(priya, 'She presses Export CSV and gets a file');
    file = await exportFile(priya);
    await check('Deft says which file it is', () => seen(priya, `Tasks exported to ${file.name}`));
    await check('The name has the project and the day', () => /^autumn-fair-tasks-\d{4}-\d\d-\d\d\.csv$/.test(file.name));

    await step(sheet, 'On the right is that file: the same tasks in the same order');
    await showFile(sheet, file);
    await check('The file has the tasks of the screen, in the same order', async () => same(await onScreen(priya), parents(file), 'screen and file'));

    await step(sheet, 'The two subtasks of the sign follow it, in green');
    await check('The subtasks come straight after their parent', () => {
      const at = file.rows.findIndex((row) => row.Title === 'Paint the welcome sign');
      same(file.rows.slice(at + 1, at + 3).map((row) => [row.Title, row['Parent key']]).sort(), ['Buy the green paint', 'Cut the board to size'].map((name) => [name, file.rows[at].Key]), 'subtasks');
    });

    await step(sheet, 'The file also has the start date, the labels and the description');
    await showFile(sheet, file, { columns: ['Title', 'Start date', 'Due date', 'Labels', 'Description'] });
    await check('They are what was written in the tasks', () => {
      const of = (name) => file.rows.find((row) => row.Title === name);
      same([of('Paint the welcome sign').Labels, of('Paint the welcome sign').Description, of('Paint the welcome sign')['Start date']], ['Outdoors; Print', 'Green on white.\nTwo metres wide\nRain proof', day(1)], 'the sign');
      same(of('Write the programme').Description, 'Salt & Pepper play at <noon>, not at one', 'the programme');
    });
  });

  await video('My Tasks and its file hold the same tasks, also one she shares', ['member', spreadsheet], async (priya, sheet) => {
    let file;
    await priya.goto('/tasks?view=my');
    await seen(priya, 'Test the ticket page');
    await showFile(sheet);

    await step(priya, 'Priya, on the left, opens My Tasks: her tasks from every project');
    await check('Both projects are there', async () => { await seen(priya, 'Winter book'); await seen(priya, 'Autumn fair'); });

    await step(priya, 'She opens one that is assigned to Tomas. She is its second assignee');
    await priya.getByText('Test the ticket page').first().click();
    const panel = priya.getByRole('region', { name: 'Task', exact: true });
    await check('The task is assigned to Tomas', () => panel.getByText(company.people.member2.name).first().waitFor());

    await step(priya, 'She closes it again');
    await priya.keyboard.press('Escape');
    await check('The task is closed', () => panel.waitFor({ state: 'hidden' }));

    await step(priya, 'The task is done, so she drags it to Done');
    const board = priya.getByRole('region', { name: 'Autumn fair' });
    const card = board.locator('[data-task-card]').filter({ hasText: 'Test the ticket page' });
    await card.hover();
    await drag(priya, card.getByRole('button', { name: 'Drag to move task' }), board.locator('[data-column="done"]'), { x: 80, y: 90 });
    await check('It is in Done and still in My Tasks', () => board.locator('[data-column="done"]').getByText('Test the ticket page').waitFor());

    await step(priya, 'She presses Export CSV');
    file = await exportFile(priya);
    await check('Deft says which file it is', () => seen(priya, `Tasks exported to ${file.name}`));

    await step(sheet, 'The file is on the right. The shared task is in it, with both names');
    await showFile(sheet, file, { columns: ['Title', 'Status', 'Assignee', 'Other assignees', 'Project'] });
    await check('It is done, Tomas is the assignee and Priya the other one', () => {
      const row = file.rows.find((one) => one.Title === 'Test the ticket page');
      same([row.Status, row.Assignee, row['Other assignees']], ['Done', company.people.member2.name, company.people.member.name], 'the shared task');
    });

    await step(sheet, 'Every task on the left is on the right, and the other way round');
    await check('The screen and the file hold the same tasks', async () => {
      const shown = await cards(priya);
      if (shown.length !== parents(file).length) throw new Error(`${shown.length} on the screen, ${parents(file).length} in the file`);
      for (const name of parents(file)) if (!shown.some((one) => one.includes(name))) throw new Error(`${name} is not on the screen`);
    });
  });

  await video('A guest gets only the tasks they can see', ['owner', 'guest'], async (nadia, hana) => {
    for (const page of [nadia, hana]) { await page.goto(table); await seen(page, 'Print the posters'); }

    await step(nadia, 'Nadia, the owner, sees every task, also a private one about the fees');
    await nadia.locator('.task-table-row').filter({ hasText: 'Agree the fees with the band' }).hover();
    await check('The private task is in the table of Nadia', async () => (await onScreen(nadia)).includes('Agree the fees with the band'));

    await step(hana, 'Hana, a guest, has the same project open. That task is not there');
    await check('The private task is not in the table of Hana', async () => !(await onScreen(hana)).includes('Agree the fees with the band'));

    await step(nadia, 'Nadia, on the left, exports it');
    const all = await exportFile(nadia);
    await check('Nadia gets a file', () => seen(nadia, `Tasks exported to ${all.name}`));

    await step(hana, 'Hana, on the right, does the same');
    const some = await exportFile(hana);
    await check('Hana gets a file', () => seen(hana, `Tasks exported to ${some.name}`));
    const [shownToNadia, shownToHana] = [await onScreen(nadia), await onScreen(hana)];

    await step(nadia, 'This is what stands in the file of Nadia');
    const columns = ['Key', 'Title', 'Assignee'];
    await showFile(nadia, all, { columns, heading: 'The file of Nadia, owner' });
    await check('It has what Nadia saw', () => same(shownToNadia, parents(all), 'screen and file'));

    await step(hana, 'And this in the file of Hana: one row less');
    await showFile(hana, some, { columns, heading: 'The file of Hana, guest' });
    await check('It has what Hana saw', () => same(shownToHana, parents(some), 'screen and file'));

    await step(hana, 'The private task about the fees is only on the left');
    await check('Only this task is missing for the guest', () => {
      same(all.rows.filter((row) => !some.rows.some((one) => one.Key === row.Key)).map((row) => row.Title), ['Agree the fees with the band'], 'missing for the guest');
    });

    await step(nadia, 'All the other rows are the same on both sides, in the same order');
    await check('The two lists are equal without that task', () => same(all.rows.filter((row) => row.Title !== 'Agree the fees with the band'), some.rows, 'the two files'));
  });

  const desk = await open('member');
  await desk.goto(table);
  await seen(desk, 'Print the posters');
  await photo(desk, 'The table of a project with Export CSV');
  const whole = await exportFile(desk);
  await seen(desk, `Tasks exported to ${whole.name}`);
  await photo(desk, 'The message after an export');

  const file = await open('member');
  await showFile(file, { ...whole, rows: whole.rows.filter((row) => /SUM|Print the posters/.test(row.Title)) }, { columns: ['Key', 'Title', 'Assignee'], heading: `${whole.name}, two of its rows` });
  await check('A title that starts with = has an apostrophe before it, so that a spreadsheet does not run it', () => whole.rows.some((row) => row.Title === `'${FORMULA}`));
  await photo(file, 'A title that starts with an equals sign, as it stands in the file');

  await desk.goto(`${table}&status=cancelled`);
  await until(async () => (await onScreen(desk)).length === 0, 'the table is empty');
  await desk.getByRole('button', { name: 'Export CSV' }).click();
  await check('With nothing to export Deft says so', () => seen(desk, 'No tasks match. Change the filters and try again.'));
  await photo(desk, 'Nothing to export');

  const dark = await open('member', { theme: 'dark' });
  await dark.goto(table);
  await seen(dark, 'Print the posters');
  await photo(dark, 'The table of a project with Export CSV');
  await dark.goto('/tasks?view=my');
  await seen(dark, 'Test the ticket page');
  await photo(dark, 'My Tasks with Export CSV');

  const phone = await open('member', { phone: true });
  for (const [address, text, name] of [[table, 'Print the posters', 'The table on a phone'], ['/tasks?view=my', /To Do/, 'My Tasks on a phone']]) {
    await phone.goto(address);
    await seen(phone, text);
    // The row of filters scrolls sideways; the button is at its end.
    await phone.getByRole('button', { name: 'Export CSV' }).scrollIntoViewIfNeeded();
    await photo(phone, name);
  }
  await check('The export works on a phone', async () => (await exportFile(phone)).rows.length > 0);

  const path = `/api/tasks/table/export?project_id=${company.project}`;
  await check('Someone in another workspace is refused by the API', () => api('outsider', 'GET', path).then(() => false, (error) => error.status === 404));
  await check('An admin reads in the audit log who exported how many tasks', async () => {
    const entries = await api('admin', 'GET', `/api/audit?entity_type=project&actor_id=${company.people.guest.id}`);
    const { rows, list } = entries.find((entry) => entry.action === 'tasks.exported').metadata;
    same([list, typeof rows, rows > 0], ['project', 'number', true], 'the entry');
  });
  await check('A member cannot read the audit log', () => api('member', 'GET', '/api/audit').then(() => false, (error) => error.status === 403));
}
