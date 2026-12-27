import { SUPPLIERS, appsOf, day, show } from '../apps.mjs';

export const title = 'Change an app by its file: Check says what is wrong before anything is saved';
export const hosted = false;
// The server refuses the try with the choice that a record still uses. That is what the story shows.
export const expected = [
  /^400 POST \/api\/modules\/suppliers\/upgrade\/check$/,
  /^console: Failed to load resource: the server responded with a status of 400 \(Bad Request\) /,
];

const LONG = 3500;
// This app names no fields for its form, so the form shows every field, a new one too.
const APP = structuredClone(SUPPLIERS);
APP.collections[0].views = APP.collections[0].views.filter(({ type }) => type !== 'form' && type !== 'detail');
const NAMES = ['Brightwell Print', 'Marlow Catering', 'Lantern Hosting', 'Quill Newsletter', 'Tidewater Signs'];
const PAUSED = 'Marlow Catering';
const GOOD = (version) => `Looks good. Saving will update Suppliers to v${version}.`;
const SAVED = (version) => `Saved. Suppliers is now v${version}, and every record was kept.`;

export async function setup({ api }) {
  const apps = appsOf(api);
  await apps.install(APP);
  for (const [n, name] of NAMES.entries()) {
    await apps.add('admin', 'suppliers', 'suppliers', { name, status: name === PAUSED ? 'paused' : 'in_use', monthly_cost: 60 + 45 * n, renews_on: day(10 + 7 * n), notes: `Paid from the shared card. Number ${n + 1}.` });
  }
}

export async function run({ open, photo, video, step, check, seen, sleep, expect, api }) {
  const apps = appsOf(api);
  const file = (page) => page.getByRole('textbox', { name: 'Suppliers app file' });
  const press = (page, name) => page.getByRole('button', { name, exact: true });
  const answer = (page, text) => page.getByRole('region', { name: /^Suppliers v/ }).getByText(text).waitFor();
  const openFile = async (page) => { await press(page, 'Edit Suppliers').click(); await file(page).waitFor(); };
  const appsPage = async (page) => { await page.goto('/settings/apps'); await press(page, 'Edit Suppliers').waitFor(); };
  /** Marks a text in the file, as with the mouse, and brings it into view. */
  const mark = (page, text) => file(page).evaluate((area, wanted) => {
    const at = area.value.indexOf(wanted);
    if (at < 0) throw new Error(`Not in the file: ${wanted}`);
    area.focus();
    area.setSelectionRange(at, at + wanted.length);
    area.scrollTop = Math.max(0, (area.value.slice(0, at).split('\n').length - 7) * parseFloat(getComputedStyle(area).lineHeight));
  }, text);
  const replace = async (page, from, to, delay = 0) => {
    await mark(page, from);
    if (delay) await sleep(900);
    if (to) await page.keyboard.type(to, { delay }); else await page.keyboard.press('Delete');
  };
  // The file as the editor shows it, and the parts of it that this story changes.
  const text = JSON.stringify((await apps.installed()).find((app) => app.slug === 'suppliers').manifest, null, 2);
  const LAST = /"label": "Notes",[^}]*\}/.exec(text)[0];
  const field = (type) => `${LAST},\n        {\n          "key": "paid_by_card",\n          "label": "Paid by card",\n          "type": "${type}"\n        }`;
  const CHOICE = / {12}\{[^{}]*"paused"[^{}]*\},\n/.exec(text)[0];
  const ENDED = / {12}\{[^{}]*"ended"/.exec(text)[0];
  const before = await apps.records('suppliers', 'suppliers');
  const kept = async () => {
    const plain = (rows) => rows.map(({ id, data }) => ({ id, data })).sort((a, b) => a.id.localeCompare(b.id));
    expect(plain(await apps.records('suppliers', 'suppliers'))).toEqual(plain(before));
  };
  const version = async () => (await apps.installed()).find((app) => app.slug === 'suppliers').manifest.version;
  const wrongType = /^Suppliers → Paid by card → type: must be one of "text", .*"boolean"/;
  const misfit = /The file is fine, but 1 record in this app does not fit it:\s+Suppliers → Status: has a value the new version does not allow in "Marlow Catering"\s+Nothing was saved\./;

  // 1. Every answer of Check. Nothing is saved here.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await appsPage(page);
    await openFile(page);
    await replace(page, LAST, field('checkbox'));
    await press(page, 'Check').click();
    await check('Check names the field that is wrong', () => answer(page, wrongType));
    await show(press(page, 'Check'), 'end');
    await photo(page, 'Check finds a mistake in the file');
    await replace(page, '"type": "checkbox"', '"type": "boolean"');
    await replace(page, CHOICE, '');
    await press(page, 'Check').click();
    await check('Check names the record that does not fit', () => answer(page, misfit));
    await show(press(page, 'Check'), 'end');
    await photo(page, 'Check finds a record that does not fit');
    await replace(page, ENDED, `${CHOICE}${ENDED}`);
    await press(page, 'Check').click();
    await check('Check says what Save will do', () => answer(page, GOOD('1.0.1')));
    await show(press(page, 'Check'), 'end');
    await photo(page, 'Check says what Save will do');
  }
  await check('Checking saved nothing', async () => { await kept(); return await version() === '1.0.0'; });

  await video('Nadia adds a field to her app, and Check keeps her from a mistake', ['owner'], async (nadia) => {
    await appsPage(nadia);
    await show(press(nadia, 'Edit Suppliers'));
    await step(nadia, 'Nadia opens the file of her app Suppliers. It has five records');
    await openFile(nadia);
    await check('The file is there', async () => (await file(nadia).inputValue()).includes('"slug": "suppliers"'));
    await sleep(LONG / 2);
    await step(nadia, 'She adds a field, Paid by card, but writes a kind of field that Deft does not know');
    await mark(nadia, LAST);
    await sleep(700);
    await nadia.keyboard.press('ArrowRight');
    await nadia.keyboard.type(field('checkbox').slice(LAST.length), { delay: 25 });
    await check('It stands in the file', async () => (await file(nadia).inputValue()).includes('"type": "checkbox"'));
    await step(nadia, 'Check names the field and the kinds she can choose from');
    await press(nadia, 'Check').click();
    await check('The line about Paid by card', () => answer(nadia, wrongType));
    await show(press(nadia, 'Check'), 'end');
    await sleep(LONG * 1.3);
    await step(nadia, 'She mends it. She also takes out the choice Paused');
    await replace(nadia, '"type": "checkbox"', '"type": "boolean"', 40);
    await sleep(800);
    await replace(nadia, CHOICE, '', 1);
    await check('Paused is out of the file', async () => !(await file(nadia).inputValue()).includes('"paused"'));
    await sleep(800);
    await step(nadia, 'Check again: one supplier is still paused, and Deft says which');
    await press(nadia, 'Check').click();
    await check('It names Marlow Catering', () => answer(nadia, misfit));
    await show(press(nadia, 'Check'), 'end');
    await sleep(LONG * 1.6);
    await step(nadia, 'She puts Paused back. Now Check says what Save will do');
    await mark(nadia, ENDED);
    await nadia.keyboard.press('ArrowLeft');
    await nadia.keyboard.type(CHOICE, { delay: 15 });
    await press(nadia, 'Check').click();
    await check('It would become version 1.0.1', () => answer(nadia, GOOD('1.0.1')));
    await check('Until now nothing was saved', async () => await version() === '1.0.0');
    await sleep(LONG);
    await step(nadia, 'She saves');
    await press(nadia, 'Save').click();
    await check('The app is changed and every record is as it was', async () => { await answer(nadia, SAVED('1.0.1')); await kept(); return await version() === '1.0.1'; });
    await sleep(LONG);
    await step(nadia, 'In the app, all five are there, and the form has the new field');
    await nadia.goto('/modules/suppliers/suppliers?view=all');
    for (const name of NAMES) await seen(nadia, name);
    await sleep(1200);
    await nadia.getByRole('link', { name: PAUSED, exact: true }).click();
    await nadia.getByRole('button', { name: 'Edit', exact: true }).click();
    await check('Paid by card can be filled in', () => nadia.getByRole('dialog', { name: 'Edit Supplier' }).getByText('Paid by card').waitFor());
    await show(nadia.getByRole('dialog', { name: 'Edit Supplier' }).getByText('Paid by card'));
    await sleep(LONG);
  });

  // 2. After Save.
  const page = await open('owner');
  await appsPage(page);
  await openFile(page);
  await replace(page, '"label": "Cost per month"', '"label": "Cost each month"');
  await press(page, 'Save').click();
  await check('Saved again, and every record is as it was', async () => { await answer(page, SAVED('1.0.2')); await kept(); });
  await show(press(page, 'Check'), 'end');
  await photo(page, 'Saved, and every record was kept');
  await page.goto('/modules/suppliers/suppliers?view=all');
  await check('The list has the new name of the column and all five records', async () => { await seen(page, 'Cost each month'); for (const name of NAMES) await seen(page, name); });
  await photo(page, 'The list after the change');
}
