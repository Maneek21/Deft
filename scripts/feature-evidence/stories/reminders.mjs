import { SUPPLIERS, appsOf, day, show } from '../apps.mjs';

export const title = 'An app reminds the right person before a date';
export const hosted = false;

const LONG = 3500;
const JOB = 'app-date-reminders';
const AGENT = 'Office Helper';
const APP = structuredClone(SUPPLIERS);
{
  const [collection] = APP.collections;
  collection.fields.splice(2, 0, { key: 'owner', label: 'Owner', type: 'member' });
  for (const view of collection.views) if (view.key !== 'renewals') view.fields.splice(2, 0, 'owner');
}
const PEOPLE = ['owner', 'admin', 'member', 'member2'];
let agentKey = '';

/** The agent asks Deft as its own program does, over MCP. */
async function askAsAgent(name, args) {
  const answer = await fetch('http://localhost:4011/api/mcp/v1', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${agentKey}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result, error } = await answer.json();
  const text = (result?.content ?? []).map((one) => one.text).join(' ');
  if (error || result?.isError) throw new Error(`The agent was refused: ${error?.message ?? text}`);
  return text;
}

export async function setup({ api, company }) {
  // 9:00 is meant where the person is: here in the timezone of the run, in which it is about ten in the morning.
  for (const person of PEOPLE) await api(person, 'PATCH', '/api/auth/me', { timezone: process.env.TZ });
  const apps = appsOf(api);
  await apps.install(APP);
  await api('owner', 'PATCH', '/api/modules/suppliers', { agent_access: 'write' });
  const { member, member2 } = company.people;
  for (const [name, days, owner, status] of [
    ['Marlow Catering', 25, member, 'in_use'], ['Pinegate Studio Hire', 7, member, 'ended'], ['Quill Newsletter', 60, null, 'in_use'],
    ['Lantern Hosting', 7, member2, 'in_use'], ['Brightwell Print', 7, member, 'in_use'], ['Coastline Couriers', 5, null, 'in_use'],
  ]) await apps.add('admin', 'suppliers', 'suppliers', { name, status, monthly_cost: 180, renews_on: day(days), ...(owner ? { owner: owner.id } : {}) });
  const made = await api('owner', 'POST', '/api/agent-employees', {
    name: AGENT, role: 'executive_assistant', system_prompt: 'Keeps an eye on contracts.', trust_level: 'autonomous', access_policy: { preset: 'workspace' }, mcp_resource_scopes: ['write:modules'],
  });
  agentKey = made.api_key;
}

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api, clock, company }) {
  const { member, admin } = company.people;
  const address = '/api/modules/suppliers/date-reminders';
  const page9 = '/settings/apps/reminders/suppliers';
  const reminders = async () => (await api('owner', 'GET', address)).reminders;
  const notices = async (person) => {
    const answer = await api(person, 'GET', '/api/notifications');
    return (Array.isArray(answer) ? answer : answer.notifications).filter((one) => one.type === 'reminder');
  };
  const pick = (page, label) => page.getByRole('combobox', { name: label, exact: true });
  const settings = async (page) => { await page.goto(page9); await page.getByRole('heading', { name: 'Reminders for Suppliers' }).waitFor(); };
  const add = async (page) => { await page.getByRole('button', { name: 'Add a reminder', exact: true }).click(); await page.getByRole('heading', { name: 'New reminder' }).waitFor(); };
  const needsYou = async (page) => { await page.goto('/inbox?tab=needs_you'); await page.getByRole('tab', { name: /^Needs you/ }).waitFor(); };
  /** The list itself, not the alert that shows for a moment. */
  const inbox = (page, text) => page.getByRole('tabpanel').getByText(text).first();
  const runJob = () => until(() => clock.run(JOB).then(() => true), 'the look at the reminders runs', 90_000);
  const TITLE = 'Suppliers, Renews on: in 7 days';
  const names = async (page) => (await page.locator('tbody tr td:first-child').filter({ visible: true }).allInnerTexts()).map((name) => name.trim());
  const fill = async (page, slow = 0) => {
    await pick(page, 'Date').selectOption({ label: 'Renews on' });
    await page.getByRole('spinbutton', { name: 'Days before' }).fill('7');
    await sleep(slow);
    await pick(page, 'Remind').selectOption({ label: 'Owner' });
    await sleep(slow);
    await pick(page, 'If there is nobody, remind').selectOption({ label: admin.name });
    await sleep(slow);
    await pick(page, 'Not when').selectOption({ label: 'Status' });
    await sleep(slow);
    await pick(page, 'Status is').selectOption({ label: 'Ended' });
  };
  const WOULD = 'Would name 3 records now: Coastline Couriers, Brightwell Print, Lantern Hosting.';

  // 1. The form, on each screen. Nothing is saved here.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await settings(page);
    await add(page);
    await fill(page);
    await check('It says which records it would name now', () => seen(page, WOULD));
    await photo(page, 'A new reminder: 7 days before Renews on, remind the Owner', { whole: true });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  await check('A member cannot set reminders', () => api('member', 'GET', address).then(() => false, (error) => error.status === 403));

  await video('Nadia sets a reminder: 7 days before Renews on, remind the Owner', ['owner'], async (nadia) => {
    await nadia.goto('/settings/apps');
    const link = nadia.getByRole('link', { name: 'Reminders for Suppliers' });
    await link.waitFor();
    await show(link);
    await step(nadia, 'On the card of an app with dates, Nadia opens Reminders');
    await link.click();
    await check('No reminders yet', () => seen(nadia, 'No reminders yet.'));
    await sleep(LONG / 2);
    await step(nadia, 'She adds one: 7 days before Renews on, remind whoever is the Owner');
    await add(nadia);
    await sleep(800);
    await pick(nadia, 'Date').selectOption({ label: 'Renews on' });
    await nadia.getByRole('spinbutton', { name: 'Days before' }).fill('7');
    await sleep(800);
    await pick(nadia, 'Remind').selectOption({ label: 'Owner' });
    await check('The form holds it', async () => await nadia.getByRole('spinbutton', { name: 'Days before' }).inputValue() === '7');
    await sleep(LONG / 2);
    await step(nadia, 'Where a supplier has no owner, Leo is reminded. Those that ended are left out');
    await fill(nadia, 900);
    await check('Deft says which records that would be now', () => seen(nadia, WOULD));
    await sleep(LONG);
    await step(nadia, 'She saves');
    await nadia.getByRole('button', { name: 'Save', exact: true }).click();
    await check('It is saved, in words that can be read', async () => {
      await seen(nadia, 'Reminder saved. It starts at the next 9:00.');
      await nadia.getByRole('heading', { name: 'Suppliers: 7 days before Renews on' }).waitFor();
      await seen(nadia, `Remind whoever is in Owner. If there is nobody, remind ${admin.name}.`);
      await seen(nadia, 'Not when Status is Ended.');
      const [one, ...more] = await reminders();
      return more.length === 0 && one.is_on && one.days_before === 7 && one.recipient_field === 'owner' && one.skip_value === 'ended';
    });
    await sleep(LONG);
  });
  const [reminder] = await reminders();
  await check('Nobody is told before the next 9:00', async () => {
    await runJob();
    return (await notices('member')).length === 0;
  });
  // Deft puts the next look into its list of jobs within half a minute.
  await sleep(35_000);

  // 2. Nine o'clock. The reminder is made older, as if it had been set before this morning's 9:00, and the job runs as it does each quarter of an hour.
  await video('At 9:00 Priya gets one notice, and it opens the list', ['member'], async (priya) => {
    await needsYou(priya);
    await step(priya, 'It is just before 9:00. Priya owns a supplier that renews in 7 days. No reminder yet');
    await check('No reminder', async () => await inbox(priya, TITLE).count() === 0 && (await notices('member')).length === 0);
    await sleep(LONG);
    await step(priya, 'It is 9:00. One notice comes, and it names the supplier');
    await clock.back('app_date_reminders', reminder.id, ['starts_at', 'looked_at'], { hours: 12 });
    await runJob();
    await check('One notice, about Brightwell Print and nothing else', async () => {
      await inbox(priya, TITLE).waitFor();
      await inbox(priya, /^Brightwell Print: /).waitFor();
      const got = await notices('member');
      return got.length === 1 && got[0].title === TITLE && got[0].body.startsWith('Brightwell Print: ') && !/Pinegate|Marlow|Lantern/.test(got[0].body);
    });
    await sleep(LONG * 1.4);
    await step(priya, 'She presses it. The list opens with just that supplier');
    await inbox(priya, TITLE).click();
    await check('The list shows Brightwell Print', () => expect.poll(() => names(priya)).toEqual(['Brightwell Print']));
    await sleep(LONG);
    await step(priya, 'Another press opens the supplier: time to decide, a week ahead');
    await priya.getByRole('link', { name: 'Brightwell Print', exact: true }).click();
    await check('Priya is its owner', async () => { await priya.getByRole('heading', { name: 'Brightwell Print', exact: true }).waitFor(); await seen(priya, member.name); });
    await sleep(LONG * 1.4);
  });
  await check('Tomas got one about his supplier, and Leo one about the supplier without an owner', async () => {
    const [tomas, leo, nadia] = [await notices('member2'), await notices('admin'), await notices('owner')];
    return tomas.length === 1 && tomas[0].body.startsWith('Lantern Hosting: ') && leo.length === 1 && leo[0].title === 'Suppliers, Renews on: in 5 days' && leo[0].body.startsWith('Coastline Couriers: ') && nadia.length === 0;
  });

  // 3. An agent proposes one.
  const proposal = () => askAsAgent('app_reminder_propose', { module_id: APP.id, collection_key: 'suppliers', date_field: 'renews_on', days_before: 30, person: admin.name, stand_in: company.people.owner.name });
  const WORDS = `Suppliers: 30 days before Renews on, remind ${admin.name}. If there is nobody, remind ${company.people.owner.name}.`;
  const card = (page) => page.locator('[data-approval-card]').filter({ hasText: WORDS });
  await video('An agent proposes a reminder, and it waits for Nadia', ['owner'], async (nadia) => {
    await needsYou(nadia);
    await step(nadia, 'The agent Office Helper has the highest trust there is. It proposes a reminder for the suppliers');
    await proposal();
    await check('The proposal comes to Nadia, in words', () => card(nadia).waitFor());
    await check('Nothing is set yet', async () => (await reminders()).length === 1);
    await sleep(LONG * 1.5);
    await step(nadia, 'It still waits for the press of an owner or admin. Priya, a member, is not asked');
    await check('Priya sees no such card and may not say yes', async () => {
      const waiting = await api('owner', 'GET', '/api/agent/actions/pending');
      const one = (Array.isArray(waiting) ? waiting : waiting.actions).find((action) => action.action === 'app_reminder_propose');
      return api('member', 'POST', `/api/agent/actions/${one.id}/approve`, {}).then(() => false, (error) => error.status >= 400 && error.status < 500);
    });
    await sleep(LONG);
    await step(nadia, 'Nadia presses Set reminder, and says yes once more');
    await card(nadia).getByRole('button', { name: 'Set reminder', exact: true }).click();
    await nadia.getByRole('heading', { name: 'Set reminder?' }).waitFor();
    await sleep(1500);
    await nadia.getByRole('button', { name: 'Set reminder', exact: true }).last().click();
    await check('Now it is set, on her word', () => until(async () => (await reminders()).some((one) => one.days_before === 30 && one.recipient_user_id === admin.id), 'the reminder is saved'));
    await sleep(LONG);
    await step(nadia, 'Among the reminders of the app stand both');
    await settings(nadia);
    await check('Both are listed', async () => { for (const days of [7, 30]) await nadia.getByRole('heading', { name: `Suppliers: ${days} days before Renews on` }).waitFor(); });
    await sleep(LONG);
  });

  // 4. The same on photos.
  await askAsAgent('app_reminder_propose', { module_id: APP.id, collection_key: 'suppliers', date_field: 'renews_on', days_before: 14, person_field: 'owner', stand_in: admin.name });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await needsYou(page);
    await check('The notice names the supplier', async () => { await inbox(page, TITLE).waitFor(); await inbox(page, /^Lantern Hosting: /).waitFor(); });
    await photo(page, 'The notice in the Inbox');
    await inbox(page, TITLE).click();
    await check('It opens the list with that supplier', async () => { await seen(page, 'Lantern Hosting'); await until(async () => await page.getByText('Brightwell Print').filter({ visible: true }).count() === 0, 'only that one'); });
    await photo(page, 'The list that the notice opens');
    const nadia = await open('owner', screen);
    await needsYou(nadia);
    await check('The proposal waits', () => seen(nadia, `Suppliers: 14 days before Renews on, remind whoever is in Owner. If there is nobody, remind ${admin.name}.`));
    await photo(nadia, 'A proposal of an agent waits for an owner');
    await settings(nadia);
    await nadia.getByRole('heading', { name: 'Suppliers: 30 days before Renews on' }).waitFor();
    await photo(nadia, 'The reminders of the app');
  }
}
