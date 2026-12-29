import { appsOf, show } from '../apps.mjs';

export const title = 'Nine starter apps, to look at before you add one';
export const hosted = false;

const NINE = ['Client work', 'Customer feedback', 'Content calendar', 'Vendor tracker', 'Equipment', 'Hiring pipeline', 'Shoot planner', 'Event planner', 'User interviews'];
const LONG = 3500;

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api }) {
  const apps = appsOf(api);
  const starter = (page, name) => page.getByRole('button', { name: `Preview the ${name} template`, exact: true });
  const more = (page) => page.getByRole('button', { name: /^More starters/ });
  const samples = (page) => page.getByRole('heading', { name: 'How it looks with sample records' });
  const column = (page, name) => page.getByRole('region', { name: `${name} cards` });
  const has = async (slug) => (await apps.installed()).some((app) => app.slug === slug);
  const appsPage = async (page) => { await page.goto('/settings/apps'); await starter(page, 'Client work').waitFor(); };
  const nine = async (page) => { for (const name of NINE) await starter(page, name).waitFor(); return await page.getByRole('button', { name: /^Preview the .+ template$/ }).count() === 9; };
  const names = async (page) => (await page.locator('tbody tr td:first-child').filter({ visible: true }).allInnerTexts()).map((name) => name.trim());

  // 1. Before anything is added.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await appsPage(page);
    await more(page).click();
    await check('Nine starters are offered', () => nine(page));
    await photo(page, 'The nine starters', { whole: true });
    await starter(page, 'Hiring pipeline').click();
    await samples(page).waitFor();
    await check('The look shows the sample candidates', async () => { for (const name of ['Jo L.', 'Riley C.', 'Dana W.', 'Sam O.', 'Alex P.']) await seen(page, name); });
    await check('It says that nothing is added yet', () => seen(page, /Nothing is installed until you press Install\./));
    await photo(page, 'A look at Hiring pipeline before adding it', { whole: true });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  await check('Looking added nothing', async () => !(await has('hiring-pipeline')));

  // 2. Hiring pipeline.
  await video('Nadia adds a hiring pipeline', ['owner'], async (nadia) => {
    await appsPage(nadia);
    await show(starter(nadia, 'Content calendar'));
    await step(nadia, 'Under Settings, Apps, Nadia finds starters. Six stand first, three more are behind a button');
    await more(nadia).click();
    await check('There are nine', () => nine(nadia));
    await show(more(nadia));
    await sleep(LONG);
    await step(nadia, 'She opens Hiring pipeline, only to look');
    await starter(nadia, 'Hiring pipeline').click();
    await check('The look is open and nothing is added', async () => { await nadia.getByText('Template preview').waitFor(); return !(await has('hiring-pipeline')); });
    await sleep(LONG);
    await step(nadia, 'Sample candidates show how it will look');
    await show(samples(nadia), 'start');
    await check('Sam has an offer', () => nadia.getByRole('region', { name: 'Stage: Offer' }).getByText('Sam O.').waitFor());
    await sleep(LONG);
    await step(nadia, 'She presses Install');
    const install = nadia.getByRole('button', { name: 'Install Hiring pipeline', exact: true });
    await show(install);
    await install.click();
    await check('It is added with its sample records', async () => {
      await seen(nadia, 'Hiring pipeline is installed with 7 sample records.');
      return (await apps.records('hiring-pipeline', 'candidates')).length === 5 && (await apps.records('hiring-pipeline', 'roles')).length === 2;
    });
    await sleep(LONG);
    await step(nadia, 'She opens it: every candidate stands under a stage');
    await nadia.getByRole('link', { name: 'Open Hiring pipeline' }).click();
    await check('Dana is at the interview, Riley at the phone screen', async () => {
      await column(nadia, 'Interview').getByText('Dana W.').waitFor();
      await column(nadia, 'Phone screen').getByText('Riley C.').waitFor();
    });
    await sleep(LONG);
    await step(nadia, 'She opens a candidate, Dana. Everything stands on one page');
    await column(nadia, 'Interview').getByRole('link').first().click();
    await check('The page shows the role and the note', async () => {
      await nadia.getByRole('heading', { name: 'Dana W.', exact: true }).waitFor();
      await seen(nadia, 'Product designer');
      await seen(nadia, 'Good first talk. Nobody booked the second one.');
    });
    await sleep(LONG);
  });

  // 3. Vendor tracker, and what renews soon.
  await video('Nadia adds a vendor tracker and sees what renews soon', ['owner'], async (nadia) => {
    await appsPage(nadia);
    await show(starter(nadia, 'Vendor tracker'));
    await step(nadia, 'Now Vendor tracker. Nadia opens it to look');
    await starter(nadia, 'Vendor tracker').click();
    await show(samples(nadia), 'start');
    await check('The sample vendors show', () => seen(nadia, 'Acme Hosting'));
    await sleep(LONG);
    await step(nadia, 'She presses Install');
    const install = nadia.getByRole('button', { name: 'Install Vendor tracker', exact: true });
    await show(install);
    await install.click();
    await check('It is added with its sample records', async () => {
      await seen(nadia, 'Vendor tracker is installed with 10 sample records.');
      return (await apps.records('vendor-tracker', 'vendors')).length === 6;
    });
    await sleep(LONG);
    await step(nadia, 'She opens it and takes the table');
    await nadia.getByRole('link', { name: 'Open Vendor tracker' }).click();
    await nadia.getByRole('tab', { name: 'All vendors' }).click();
    await check('Six vendors', () => expect.poll(async () => (await names(nadia)).length).toBe(6));
    await sleep(LONG);
    await step(nadia, 'One press: Renews next 30 days');
    await nadia.getByRole('button', { name: 'Renews next 30 days', exact: true }).click();
    await check('Only the two that renew soon are left', () => expect.poll(async () => (await names(nadia)).sort()).toEqual(['Acme Hosting', 'Design tool']));
    await sleep(LONG);
    await step(nadia, 'All records brings the others back');
    await nadia.getByRole('button', { name: 'All records', exact: true }).click();
    await check('Six again', () => expect.poll(async () => (await names(nadia)).length).toBe(6));
    await sleep(LONG);
  });

  // 4. The apps as they are now.
  const dana = (await apps.records('hiring-pipeline', 'candidates')).find((one) => one.data.name === 'Dana W.');
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto('/modules/hiring-pipeline/candidates?view=pipeline');
    await column(page, 'Offer').getByText('Sam O.').waitFor({ state: 'attached' });
    await photo(page, 'Hiring pipeline, the board');
    await page.goto(`/modules/hiring-pipeline/candidates/${dana.id}`);
    await seen(page, 'Good first talk. Nobody booked the second one.');
    await photo(page, 'The page of a candidate');
    await page.goto('/modules/vendor-tracker/vendors?view=all');
    await seen(page, 'Office insurance');
    if (screen.phone) await page.getByRole('combobox', { name: 'Quick filter' }).selectOption({ label: 'Renews next 30 days' });
    else await page.getByRole('button', { name: 'Renews next 30 days', exact: true }).click();
    await check('The vendors that renew soon stay, the others go', async () => {
      const shown = (name) => page.getByText(name, { exact: true }).filter({ visible: true }).count();
      await until(async () => await shown('Office insurance') === 0, 'the list is narrowed');
      for (const name of ['Acme Hosting', 'Design tool']) await seen(page, name);
      for (const name of ['Newsletter tool', 'Office internet', 'Office cleaning']) if (await shown(name)) return false;
      return true;
    });
    await photo(page, 'Vendor tracker, what renews in the next 30 days');
  }
}
