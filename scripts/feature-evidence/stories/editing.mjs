import { SUPPLIERS, appsOf, day, show, typed } from '../apps.mjs';

export const title = 'Nothing typed is lost: clear refusals, and two people in one record';
export const hosted = false;
// A refused record and a record that somebody else changed first are what this story is about.
export const expected = [
  /^400 POST \/api\/modules\/suppliers\/records$/, /^409 PATCH \/api\/modules\/suppliers\/records\/\S+$/,
  /^console: Failed to load resource: the server responded with a status of (400 \(Bad Request\)|409 \(Conflict\)) /,
];

const LONG = 3500;
const OLD = 'Prints our posters.';
const LEO = 'Raised the price. The new contract is signed.';
const PRIYA = 'Ask for thicker paper next time.';
const EMAIL = 'Contact email must be a valid email address.';
const SENTENCE = 'ask Rosa for a price first because the big signs cost far more than the list on their page says';
const LABEL = /^Labels has a tag that is too long: ".+"\. A tag can have 80 characters\.$/;
const ids = {};

export async function setup({ api }) {
  const apps = appsOf(api);
  await apps.install(SUPPLIERS);
  for (const name of ['Brightwell Print', 'Coastline Couriers', 'Marlow Catering', 'Pinegate Studio Hire']) {
    ids[name] = await apps.add('admin', 'suppliers', 'suppliers', { name, status: 'in_use', monthly_cost: 180, renews_on: day(20), notes: OLD });
  }
}

export async function run({ open, photo, video, step, check, seen, until, sleep, typeDate, api }) {
  const apps = appsOf(api);
  const field = (page, key) => page.locator(`#module-field-${key}`);
  const form = (page, name) => page.getByRole('dialog', { name });
  const question = (page, label) => page.getByRole('group', { name: `Which value of ${label} should stay?` });
  const choice = (page, label, whose) => question(page, label).getByRole('radio', { name: new RegExp(`^${whose}`) });
  const help = (page, key) => page.locator(`#module-field-${key}-help`);
  const save = (page) => page.getByRole('button', { name: 'Save changes', exact: true });
  const create = (page) => page.getByRole('button', { name: 'Create supplier', exact: true });
  const record = async (page, name) => { await page.goto(`/modules/suppliers/suppliers/${ids[name]}`); await page.getByRole('heading', { name, exact: true }).waitFor(); await seen(page, OLD); };
  const edit = async (page) => { await page.getByRole('button', { name: 'Edit', exact: true }).click(); await form(page, 'Edit Supplier').waitFor();
    // The form puts the cursor in its first field one frame after it opens: what is typed before that lands there.
    await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]')); };
  const list = async (page) => { await page.goto('/modules/suppliers/suppliers?view=all'); await seen(page, 'Marlow Catering'); };
  const named = async (name) => (await apps.records('suppliers', 'suppliers')).find((one) => one.data.name === name);
  const type = async (page, key, text, delay) => { await field(page, key).fill(''); await field(page, key).pressSequentially(text, { delay }); };

  // 1. A record that is refused.
  await video('A refused record says which field, and why', ['member'], async (priya) => {
    await list(priya);
    await step(priya, 'Priya adds a supplier');
    await priya.getByRole('button', { name: 'New supplier', exact: true }).click();
    await check('The form is open', () => form(priya, 'New Supplier').waitFor());
    await step(priya, 'She types a name, an email without its ending, and a whole sentence as a label');
    await type(priya, 'name', 'Tidewater Signs', 50);
    await type(priya, 'contact_email', 'orders@tidewater', 50);
    await show(field(priya, 'labels'));
    await type(priya, 'labels', SENTENCE, 25);
    await check('The form holds it', async () => await field(priya, 'contact_email').inputValue() === 'orders@tidewater');
    await step(priya, 'She presses Create. Deft says at the field that the email is not complete');
    await create(priya).click();
    await show(field(priya, 'contact_email'));
    await check('The reason stands at the field', () => help(priya, 'contact_email').getByText(EMAIL).waitFor());
    await sleep(LONG);
    await step(priya, 'She mends the email and presses again. Now Deft names the label, and how long one may be');
    await type(priya, 'contact_email', 'orders@tidewater.example', 40);
    await create(priya).click();
    await check('It names the field and the reason, above the form and at the field', async () => {
      await priya.getByRole('alert').filter({ hasText: LABEL }).waitFor();
      await help(priya, 'labels').getByText(LABEL).waitFor();
    });
    await check('Nothing was saved', async () => !(await named('Tidewater Signs')));
    await sleep(LONG * 1.4);
    await step(priya, 'All she typed is still there. She makes the label short');
    await check('Name and email stand as typed', async () => await field(priya, 'name').inputValue() === 'Tidewater Signs' && await field(priya, 'contact_email').inputValue() === 'orders@tidewater.example');
    await show(field(priya, 'labels'));
    await type(priya, 'labels', 'ask for a price', 50);
    await step(priya, 'Now it is saved');
    await create(priya).click();
    await check('It is in the list and on the server', async () => {
      await seen(priya, 'Supplier created.');
      await seen(priya, 'Tidewater Signs');
      const saved = await named('Tidewater Signs');
      return saved.data.contact_email === 'orders@tidewater.example' && saved.data.labels.join() === 'ask for a price';
    });
    await sleep(LONG);
  });

  // 2. Two people, one record.
  await video('Two people change one supplier at the same time', ['admin', 'member'], async (leo, priya) => {
    for (const page of [leo, priya]) await record(page, 'Brightwell Print');
    await step(leo, 'Leo, on the left, and Priya, on the right, both open the same supplier to change it');
    await edit(leo);
    await edit(priya);
    await check('Both see the same note', async () => await field(leo, 'notes').inputValue() === OLD && await field(priya, 'notes').inputValue() === OLD);
    await step(priya, 'Priya writes a new date and a new note');
    await field(priya, 'renews_on').click();
    await typeDate(priya, typed(day(40)), 60);
    await show(field(priya, 'notes'));
    await type(priya, 'notes', PRIYA, 40);
    await check('It is in her form', async () => await field(priya, 'notes').inputValue() === PRIYA && await field(priya, 'renews_on').inputValue() === day(40));
    await step(leo, 'Leo changes the cost, the date and the note too, and saves first');
    await type(leo, 'monthly_cost', '210', 80);
    await field(leo, 'renews_on').click();
    await typeDate(leo, typed(day(365)), 60);
    await show(field(leo, 'notes'));
    await type(leo, 'notes', LEO, 30);
    await save(leo).click();
    await check('His version is saved', async () => {
      await seen(leo, 'Changes saved.');
      const { data } = await apps.record('suppliers', ids['Brightwell Print']);
      return data.notes === LEO && data.monthly_cost === 210 && data.renews_on === day(365);
    });
    await step(priya, 'Priya saves. Deft tells her that somebody was faster');
    await save(priya).click();
    await check('It says what is new and what both changed', async () => {
      await seen(priya, /Someone else changed this record while you were editing\. What you typed is still here\./);
      await seen(priya, /New values from them: Cost per month\./);
      await seen(priya, /You both changed: Renews on, Notes\. Choose which value to keep, then save\./);
    });
    await check('Nothing of Leo was overwritten', async () => (await apps.record('suppliers', ids['Brightwell Print'])).data.notes === LEO);
    await sleep(LONG * 1.6);
    await step(priya, 'For the date she keeps Theirs, the one Leo wrote');
    await show(question(priya, 'Renews on'));
    await sleep(1000);
    await choice(priya, 'Renews on', 'Theirs').click();
    await check('The date is Leo\'s', async () => await field(priya, 'renews_on').inputValue() === day(365));
    await sleep(LONG / 2);
    await step(priya, 'For the note she keeps Yours, her own words');
    await show(question(priya, 'Notes'), 'end');
    await sleep(1000);
    await choice(priya, 'Notes', 'Yours').click();
    await check('The note is hers', async () => await field(priya, 'notes').inputValue() === PRIYA);
    await sleep(LONG / 2);
    await step(priya, 'She saves. Both now see the same record');
    await save(priya).click();
    await check('Saved: her note, Leo\'s date and cost', async () => {
      await seen(priya, 'Changes saved.');
      const { data } = await apps.record('suppliers', ids['Brightwell Print']);
      return data.notes === PRIYA && data.renews_on === day(365) && data.monthly_cost === 210;
    });
    await check('Leo sees her note without loading again', () => seen(leo, PRIYA));
    await sleep(LONG);
  });

  // 3. The same on photos, each screen with a supplier of its own.
  for (const [name, screen] of [['Coastline Couriers', {}], ['Marlow Catering', { theme: 'dark' }], ['Pinegate Studio Hire', { phone: true }]]) {
    const page = await open('member', screen);
    if (!screen.theme) {
      await list(page);
      await page.getByRole('button', { name: 'New supplier', exact: true }).click();
      await field(page, 'name').fill('Harbour Lights');
      await field(page, 'contact_email').fill('orders@harbour');
      await field(page, 'labels').fill(SENTENCE);
      await create(page).click();
      await check('The email is named at its field', () => help(page, 'contact_email').getByText(EMAIL).waitFor());
      await photo(page, 'An email that is not complete');
      await field(page, 'contact_email').fill('orders@harbour.example');
      await create(page).click();
      await check('The refusal names the label and the reason', () => page.getByRole('alert').filter({ hasText: LABEL }).waitFor());
      await photo(page, 'A refused record names the field and the reason');
    }
    await record(page, name);
    await edit(page);
    await field(page, 'notes').fill(PRIYA);
    await apps.change('admin', 'suppliers', ids[name], { notes: LEO, monthly_cost: 210 });
    await save(page).click();
    await check('Both values stand side by side', async () => {
      await seen(page, /You both changed: Notes\. Choose which value to keep, then save\./);
      await choice(page, 'Notes', 'Theirs').waitFor();
    });
    await photo(page, 'Somebody else saved first');
    await choice(page, 'Notes', 'Yours').click();
    await show(question(page, 'Notes'), 'end');
    await photo(page, 'Yours or Theirs');
    await save(page).click();
    await check('Her note and his cost are saved', async () => {
      await seen(page, 'Changes saved.');
      const { data } = await apps.record('suppliers', ids[name]);
      return data.notes === PRIYA && data.monthly_cost === 210;
    });
    await until(async () => await form(page, 'Edit Supplier').count() === 0, 'the form closes');
    await photo(page, 'The record after both');
  }
}
