import { fitsWith, keyboard, sideways, whole } from '../phone.mjs';

export const title = 'On a phone: CSV, templates, health, hours, sign-off, rules and workload';
export const hosted = false;
export const phones = true;

const CSV = ['Job,Status,Due date,Area', 'Order the bunting,To do,04/01/2027,Decoration', 'Hang the bunting,Waiting,08/01/2027,Decoration', 'Book the band,To do,soon,Music'].join('\n');
const LATE = 'Send the poster to print';

export async function setup({ api, clock, company }) {
  await api('owner', 'PATCH', `/api/projects/${company.project}`, { lead_id: company.people.member.id });
  const { today } = await api('admin', 'GET', '/api/manager/team-workload');
  await api('admin', 'POST', '/api/tasks', { project_id: company.project, title: LATE, status: 'in_progress', priority: 'p1', assignee_id: company.people.member.id, due_date: new Date(Date.parse(today) - 3 * 86_400_000).toISOString().slice(0, 10) });
  await clock.run('manager-pulse');
}

export async function run({ open, photo, check, seen, until, company }) {
  const fits = fitsWith(check);
  const board = `/tasks?project=${company.project}`;
  for (const [device, theme, task] of [['pixel', 'light', 'FAIR-1'], ['iphone', 'dark', 'FAIR-2']]) {
    const page = await open('member', { device, theme });
    const actions = async (name) => { await page.getByRole('button', { name: 'Project actions' }).tap(); await page.getByRole('menuitem', { name }).tap(); };

    // A CSV in, and undone.
    await page.goto(board);
    await actions('Import CSV');
    const csv = page.getByRole('dialog', { name: 'Import tasks from CSV' });
    await csv.locator('input[type=file]').setInputFiles({ name: 'plan.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
    await csv.getByRole('button', { name: 'Continue' }).tap();
    await csv.getByText(/^Ignored:/).tap();
    await csv.locator('select').nth(2).selectOption('title');
    await csv.getByLabel(/day first/).check();
    await csv.getByLabel(/^Waiting/).selectOption('backlog');
    await csv.getByRole('button', { name: 'Check' }).tap();
    await csv.getByText('3 tasks will be added to Autumn fair').waitFor();
    await fits(page, `Import CSV, ${device}`);
    await photo(page, 'A CSV is checked');
    await sideways(page, async () => { await check(`Import can be pressed sideways, ${device}`, () => whole(csv.getByRole('button', { name: 'Import 3 tasks' }))); });
    await csv.getByRole('button', { name: 'Import 3 tasks' }).tap();
    await csv.getByRole('button', { name: 'Undo import' }).tap();
    await page.getByRole('dialog', { name: 'Undo this import?' }).or(page.getByRole('alertdialog', { name: 'Undo this import?' })).getByRole('button', { name: 'Undo import' }).tap();
    await check(`The import is undone, ${device}`, () => csv.getByText(/Import undone/).waitFor());

    // The project as a template, changed.
    await page.goto(board);
    await actions('Save as template');
    await page.getByRole('dialog', { name: 'Save as template' }).getByRole('textbox', { name: 'Name', exact: true }).fill(`Fair ${device}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Preview' }).tap();
    await page.getByRole('dialog').getByRole('button', { name: 'Save template' }).tap();
    await seen(page, /saved\. It is in Settings/);
    await page.goto('/settings/library');
    await page.getByRole('button', { name: new RegExp(`^Fair ${device}`) }).tap();
    await page.getByRole('dialog').getByRole('button', { name: 'Edit', exact: true }).tap();
    const editor = page.getByRole('dialog', { name: 'Edit template' });
    const label = editor.getByRole('textbox', { name: /^Add a label to/ }).or(editor.getByRole('combobox', { name: /^Add a label to/ })).first();
    await label.fill('Print');
    await label.press('Enter');
    await fits(page, `The template editor, ${device}`);
    const priority = editor.getByRole('button', { name: /^Priority of/ }).first();
    const box = await priority.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 6);
    await check(`A press on the low edge of the priority opens its menu, ${device}`, () => page.getByRole('menuitemradio', { name: 'P3' }).waitFor());
    await page.getByRole('menuitemradio', { name: 'P3' }).tap();
    await photo(page, 'The template editor');
    await editor.getByRole('button', { name: 'Save changes' }).tap();
    await check(`The template is saved, ${device}`, () => editor.waitFor({ state: 'detached' }));

    // How the project is doing.
    await page.goto(board);
    await page.getByRole('button', { name: 'Add an update' }).tap();
    const update = page.getByRole('dialog', { name: 'Add an update' });
    await update.getByText('At risk', { exact: true }).tap();
    await update.getByRole('textbox', { name: 'Note (optional)' }).tap();
    await page.keyboard.type(`The printer is late, says the ${device}.`);
    await keyboard(page, async () => { await fits(page, `An update, ${device}`); await photo(page, 'How the project is doing, over the keyboard'); await update.getByRole('button', { name: 'Post update' }).tap(); });
    await check(`The update shows, ${device}`, () => seen(page, `The printer is late, says the ${device}.`));

    // Hours and a sign-off on a task.
    await page.goto(`/tasks?task=${task}`);
    await page.getByRole('button', { name: 'Log time' }).tap();
    const hours = page.getByRole('dialog', { name: 'Log time' });
    await hours.getByLabel('Length').fill('1h 30m');
    await keyboard(page, async () => { await fits(page, `Log time, ${device}`); await photo(page, 'Hours on a task, over the keyboard'); });
    await sideways(page, async () => { await fits(page, `Log time, sideways, ${device}`); });
    await hours.getByRole('button', { name: 'Log time' }).tap();
    await page.getByRole('button', { name: 'Time: 1h 30m' }).waitFor();
    await page.getByRole('button', { name: 'Ask for sign-off' }).tap();
    const ask = page.getByRole('dialog', { name: 'Ask for sign-off' });
    await ask.getByLabel('Who signs off').selectOption({ label: 'Nadia Okafor' });
    await ask.getByRole('button', { name: 'Ask', exact: true }).tap();
    await seen(page, 'Waiting for Nadia Okafor to sign off.');
    const nadia = await open('owner', { device, theme });
    await nadia.goto('/inbox');
    await nadia.locator('[data-notification]').filter({ hasText: 'asked you to sign off' }).first().getByRole('link').tap();
    await photo(nadia, 'Asked to sign off');
    await nadia.getByRole('region', { name: 'Sign-off' }).getByRole('button', { name: 'Sign off', exact: true }).tap();
    await check(`Nadia signed off, ${device}`, () => seen(nadia, /Signed off by Nadia Okafor/));

    // The Hours page, reached by the menu of the views; tasks out as a CSV.
    await page.goto(board);
    await page.getByRole('button', { name: /^Task view:/ }).tap();
    await page.getByRole('menuitem', { name: 'Hours' }).or(page.getByRole('menuitemradio', { name: 'Hours' })).tap();
    await page.getByRole('heading', { name: 'Entries' }).waitFor();
    await fits(page, `Hours, ${device}`);
    await photo(page, 'Hours');
    await page.goto('/tasks?view=my');
    const out = page.getByRole('button', { name: 'Export CSV' });
    await out.scrollIntoViewIfNeeded();
    await check(`The tasks come as a file, ${device}`, async () => /\.csv$/.test((await Promise.all([page.waitForEvent('download'), out.tap()]))[0].suggestedFilename()));

    // A rule with a web address, and who is late.
    await nadia.goto('/settings/workflows');
    await nadia.getByRole('button', { name: 'New task rule' }).tap();
    const rule = nadia.getByRole('region', { name: /New task rule/ });
    await rule.getByLabel('Name').fill(`Tell the ${device}`);
    await rule.locator('label').filter({ hasText: 'Send to a web address' }).tap();
    await rule.getByLabel('Web address', { exact: true }).fill('https://example.com/deft');
    await fits(nadia, `A task rule, ${device}`);
    await photo(nadia, 'A task rule');
    // An address is looked up when the rule is saved, which this machine cannot do for a made-up one. So it is a comment.
    await rule.locator('label').filter({ hasText: 'Send to a web address' }).tap();
    await rule.locator('label').filter({ hasText: 'Add a comment' }).tap();
    await rule.getByLabel('Comment text').fill('Done. Please add a photo of it.');
    await rule.getByRole('button', { name: 'Create task rule' }).tap();
    await check(`The rule is saved, ${device}`, () => nadia.getByRole('button', { name: `Edit Tell the ${device}` }).waitFor());
    const leo = await open('admin', { device, theme });
    await leo.goto('/dashboard');
    const card = leo.locator('.widget-shell').filter({ has: leo.getByRole('heading', { name: 'Team', exact: true }) });
    await card.scrollIntoViewIfNeeded();
    await photo(leo, 'Who has overdue tasks');
    await card.getByRole('link', { name: /overdue$/ }).first().tap();
    await check(`The late task is listed, ${device}`, () => leo.locator('[data-task-card]').getByText(LATE).waitFor());
  }
}
