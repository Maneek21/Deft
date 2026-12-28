import { SUPPLIERS, appsOf, day } from '../apps.mjs';

export const title = 'The form of an app asks before it drops what you typed';
export const hosted = false;

const LONG = 3000;
const NAME = 'Tidewater Signs';
const NOTE = 'Ask Rosa for a price first.';
const SECOND_NOTE = 'Call the workshop on Monday.';
const OLD = 'Prints our posters.';
const NEW_LOST = 'What you filled in for this supplier will be lost.';
const EDIT_LOST = 'Your changes to this supplier will be lost.';
const ids = {};

export async function setup({ api }) {
  const apps = appsOf(api);
  await apps.install(SUPPLIERS);
  for (const name of ['Brightwell Print', 'Coastline Couriers', 'Marlow Catering']) {
    ids[name] = await apps.add('admin', 'suppliers', 'suppliers', { name, status: 'in_use', monthly_cost: 180, renews_on: day(20), notes: OLD });
  }
}

export async function run({ open, photo, video, step, check, seen, until, sleep, api }) {
  const apps = appsOf(api);
  const field = (page, key) => page.locator(`#module-field-${key}`);
  const form = (page) => page.getByRole('dialog', { name: /^(New|Edit) Supplier$/ });
  const question = (page) => page.getByRole('dialog', { name: 'Leave without saving?' });
  const cancel = (page) => form(page).getByRole('button', { name: 'Cancel', exact: true });
  const asked = (page, text) => question(page).getByText(text).waitFor();
  const gone = async (page) => { await until(async () => await question(page).count() + await form(page).count() === 0, 'the form and the question close'); };
  const keep = async (page) => { await question(page).getByRole('button', { name: 'Keep editing' }).click(); await question(page).waitFor({ state: 'detached' }); };
  const leave = async (page) => { await question(page).getByRole('button', { name: 'Leave' }).click(); };
  const holds = async (page, name, note) => await field(page, 'name').inputValue() === name && await field(page, 'notes').inputValue() === note;
  const list = async (page) => { await page.goto('/modules/suppliers/suppliers?view=all'); await seen(page, 'Marlow Catering'); };
  const record = async (page) => { await page.goto(`/modules/suppliers/suppliers/${ids['Brightwell Print']}`); await page.getByRole('heading', { name: 'Brightwell Print', exact: true }).waitFor(); await seen(page, OLD); };
  // A form that opens again shows for a moment what was thrown away before, and then moves the focus to its first field.
  // The story types only after both: a text filled in before is put back to the saved one, or lands in the first field.
  const ready = (page, note) => until(async () => await field(page, 'notes').inputValue() === note && await field(page, 'name').evaluate((node) => node === document.activeElement), 'the form shows what is saved, with the focus in its first field');
  const start = async (page, button) => {
    await page.getByRole('button', { name: button, exact: true }).click();
    await form(page).waitFor();
    await ready(page, button === 'Edit' ? OLD : '');
  };
  const more = async (page) => { const details = form(page).locator('summary', { hasText: 'More details' }); if (await details.count()) await details.click(); };
  const type = async (page, key, text, delay = 40) => { await field(page, key).fill(''); await field(page, key).pressSequentially(text, { delay }); };
  // The open form lies over the side menu, so the mouse does not reach it. A screen reader does, and presses like this.
  const press = (control) => control.evaluate((node) => node.click());
  const names = async () => (await apps.records('suppliers', 'suppliers')).map((one) => one.data.name).sort().join();
  const before = await names();

  await video('Nothing typed is dropped without a question', ['member'], async (priya) => {
    await list(priya);
    await step(priya, 'Priya adds a supplier. She types a name and a note');
    await start(priya, 'New supplier');
    await type(priya, 'name', NAME, 60);
    await more(priya);
    await type(priya, 'notes', NOTE);
    await check('The form holds both', () => holds(priya, NAME, NOTE));
    await step(priya, 'She presses Escape. Deft asks before it closes the form');
    await priya.keyboard.press('Escape');
    await check('The question says what will be lost', () => asked(priya, NEW_LOST));
    await sleep(LONG);
    await step(priya, 'Keep editing: everything is still there');
    await keep(priya);
    await check('Name and note stand as typed', () => holds(priya, NAME, NOTE));
    await sleep(LONG);
    await step(priya, 'She presses Cancel. Deft asks again, and now she chooses Leave');
    await cancel(priya).click();
    await check('The question is back', () => asked(priya, NEW_LOST));
    await sleep(LONG / 2);
    await leave(priya);
    await check('She is back at the list, and nothing was saved', async () => { await gone(priya); await seen(priya, 'Marlow Catering'); return await names() === before; });
    await sleep(LONG / 2);
    await step(priya, 'A form with nothing typed closes at once');
    await start(priya, 'New supplier');
    await sleep(LONG / 2);
    await priya.keyboard.press('Escape');
    await check('No question', () => gone(priya));
    await step(priya, 'The same when she changes a supplier: she writes a new note and presses Cancel');
    await priya.getByRole('link', { name: /Brightwell Print/ }).first().click();
    await priya.getByRole('heading', { name: 'Brightwell Print', exact: true }).waitFor();
    await start(priya, 'Edit');
    await type(priya, 'notes', NOTE);
    await cancel(priya).click();
    await check('The question is about her changes', () => asked(priya, EDIT_LOST));
    await sleep(LONG);
    await step(priya, 'She keeps editing, and then a link leads to the tasks. Deft asks first');
    await keep(priya);
    await check('Her note is still there', async () => await field(priya, 'notes').inputValue() === NOTE);
    await sleep(LONG / 2);
    await press(priya.getByRole('link', { name: 'Tasks', exact: true }).first());
    await check('The question came, and she is still at the supplier', async () => { await asked(priya, EDIT_LOST); return new URL(priya.url()).pathname.endsWith(ids['Brightwell Print']); });
    await sleep(LONG / 2);
    await step(priya, 'After Leave, Deft goes on to the tasks');
    await leave(priya);
    await check('She is at the tasks, and the supplier is as it was', async () => {
      await priya.waitForURL(/\/tasks/);
      await gone(priya);
      return (await apps.record('suppliers', ids['Brightwell Print'])).data.notes === OLD;
    });
    await sleep(LONG);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    // 1. A new record.
    await list(page);
    await start(page, 'New supplier');
    await page.keyboard.press('Escape');
    await check('With nothing typed the form closes at once', () => gone(page));
    await start(page, 'New supplier');
    await field(page, 'name').fill(NAME);
    await more(page);
    await field(page, 'notes').fill(NOTE);
    await photo(page, 'A new supplier, typed and not saved');
    await page.keyboard.press('Escape');
    await check('Escape: the question comes', () => asked(page, NEW_LOST));
    await photo(page, 'New: Escape, and the question');
    await keep(page);
    await check('Keep editing: everything is still there', () => holds(page, NAME, NOTE));
    await photo(page, 'New: Keep editing, everything is still there');
    await cancel(page).click();
    await check('Cancel: the question comes', () => asked(page, NEW_LOST));
    await leave(page);
    await check('Leave: back at the list, nothing saved', async () => { await gone(page); await seen(page, 'Marlow Catering'); return await names() === before; });
    await photo(page, 'New: Leave, and back at the list');

    // 2. A record that is there.
    await record(page);
    await start(page, 'Edit');
    await cancel(page).click();
    await check('An untouched record closes at once', () => gone(page));
    await start(page, 'Edit');
    await field(page, 'notes').fill(NOTE);
    await page.keyboard.press('Escape');
    await check('Escape: the question is about the changes', () => asked(page, EDIT_LOST));
    await photo(page, 'Edit: Escape, and the question');
    await keep(page);
    await check('Keep editing: the note is still there', () => holds(page, 'Brightwell Print', NOTE));
    await photo(page, 'Edit: Keep editing, the note is still there');
    await cancel(page).click();
    await check('Cancel: the question comes', () => asked(page, EDIT_LOST));
    await leave(page);
    await check('Leave: the record is as it was', async () => { await gone(page); await seen(page, OLD); return (await apps.record('suppliers', ids['Brightwell Print'])).data.notes === OLD; });
    await photo(page, 'Edit: Leave, and the record is as it was');
    if (screen.phone) continue;

    // 3. The ways out in the side menu. On a phone the menu is closed while a form is open.
    await start(page, 'Edit');
    await field(page, 'notes').fill(SECOND_NOTE);
    await press(page.getByRole('button', { name: 'More options', exact: true }).last());
    await press(page.getByText('Log out', { exact: true }).last());
    const out = page.getByRole('dialog', { name: 'Log out without saving?' });
    await check('Log out names the record that is not saved', () => out.getByText('A record of an app is not saved yet.').waitFor());
    await photo(page, 'Log out names the record that is not saved');
    await out.getByRole('button', { name: 'Stay' }).click();
    await out.waitFor({ state: 'detached' });
    await check('Stay: the note is still there', () => holds(page, 'Brightwell Print', SECOND_NOTE));
    await press(page.getByRole('link', { name: 'Tasks', exact: true }).first());
    await check('A link asks first', () => asked(page, EDIT_LOST));
    await photo(page, 'A link in the side menu asks first');
    await leave(page);
    await check('After Leave, the tasks', async () => { await page.waitForURL(/\/tasks/); await gone(page); });
    await photo(page, 'After Leave, the tasks');
  }
}
