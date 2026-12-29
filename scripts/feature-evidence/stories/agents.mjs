import { appsOf, day, show } from '../apps.mjs';

export const title = 'An agent works with the records of an app, and people see what it wants to do';
export const hosted = false;

const LONG = 3500;
const AGENT = 'Office Helper';
const BOX = 'Can change records in apps';
const NOTE = 'Prices go up in spring. Ask for a new offer.';
const RAW_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const APP = {
  schema_version: '2', id: 'workspace.suppliers', slug: 'suppliers', version: '1.0.0', name: 'Suppliers',
  description: 'Who we buy from, who looks after it and when it renews.', icon: 'briefcase',
  collections: [{
    key: 'suppliers', name: 'Suppliers', singular_name: 'Supplier',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'status', label: 'Status', type: 'single_select', required: true, default: 'active', options: [
        { value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }, { value: 'ended', label: 'Ended' },
      ] },
      { key: 'owner', label: 'Owner', type: 'member' },
      { key: 'renews_on', label: 'Renews on', type: 'date' },
      { key: 'note', label: 'Note', type: 'text' },
      { key: 'company', label: 'Company', type: 'resource_ref', target: { module_id: 'com.deft.contacts', resource_type: 'companies' } },
    ],
    search: { title_field: 'name', subtitle_fields: ['status'], fields: ['name', 'status', 'note'] },
    views: [
      { key: 'all', name: 'All suppliers', type: 'table', fields: ['name', 'status', 'owner', 'renews_on', 'note'] },
      { key: 'form', name: 'Add a supplier', type: 'form', fields: ['name', 'status', 'owner', 'renews_on', 'note'] },
      { key: 'detail', name: 'Supplier', type: 'detail', fields: ['status', 'owner', 'renews_on', 'note', 'company'] },
    ],
  }],
  navigation: { default_collection: 'suppliers', default_view: 'all' },
};
const ids = {};
let agentId = '';
let agentKey = '';

/** The agent calls Deft as its own program does, over MCP. What it hears is returned, also when it is a refusal. */
async function askAsAgent(name, args) {
  const answer = await fetch('http://localhost:4011/api/mcp/v1', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${agentKey}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result, error } = await answer.json();
  // The answer stands first. What may follow it only points to the records.
  const text = error?.message ?? result?.content?.[0]?.text ?? '';
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain words */ }
  return { refused: Boolean(error || result?.isError), text, json };
}

export async function setup({ api, company }) {
  for (const person of ['owner', 'admin', 'member', 'member2']) await api(person, 'PATCH', '/api/auth/me', { timezone: process.env.TZ });
  const apps = appsOf(api);
  if (!(await apps.installed()).some((app) => app.slug === 'contacts')) await api('owner', 'POST', '/api/modules/bundled/contacts/install');
  await apps.install(APP);
  await api('owner', 'PATCH', '/api/modules/suppliers', { agent_access: 'write' });
  const { member, member2 } = company.people;
  for (const [name, days, owner, note] of [
    ['Marlow Catering', 25, member, 'Good for up to 80 guests.'], ['Pinegate Studio Hire', 40, member, 'Book two weeks ahead.'], ['Quill Newsletter', 60, member2, 'Sent every second Friday.'],
    ['Lantern Hosting', 18, member2, 'Backups are included.'], ['Brightwell Print', 7, member2, NOTE],
  ]) ids[name] = await apps.add('admin', 'suppliers', 'suppliers', { name, status: 'active', renews_on: day(days), owner: owner.id, note });
  // Brightwell Print is linked to its company in the app Contacts.
  const linked = await apps.add('admin', 'contacts', 'companies', { name: 'Brightwell Group' });
  const contacts = (await apps.installed()).find((app) => app.slug === 'contacts').id;
  const address = `/api/modules/suppliers/records/${ids['Brightwell Print']}/resource-relations/company`;
  await api('admin', 'PUT', address, {
    refs: [{ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: contacts }, resource_type: 'companies', resource_id: linked }],
    expected_revision: (await api('admin', 'GET', address)).relation.revision, idempotency_key: 'evidence-link-company',
  });
  // Leo adds the agent, so what it proposes waits for him. No right to change records is asked for.
  const made = await api('admin', 'POST', '/api/agent-employees', {
    name: AGENT, role: 'executive_assistant', system_prompt: 'Keeps the list of suppliers in order.', access_policy: { preset: 'workspace' },
  });
  agentId = made.employee?.id ?? made.id;
  agentKey = made.api_key;
}

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api, company }) {
  const { admin, member, member2 } = company.people;
  const apps = appsOf(api);
  const record = (name) => apps.record('suppliers', ids[name]);
  const boxes = (page) => page.getByRole('group', { name: 'Documents and apps' });
  const box = (page, name = BOX) => boxes(page).getByRole('checkbox', { name, exact: true });
  const developer = async (page) => { await page.goto(`/settings/agent-employees/${agentId}/developer`); await box(page).waitFor(); await show(boxes(page)); };
  const rights = async () => { const now = await api('owner', 'GET', `/api/agent-employees/${agentId}/developer`); return [now.document_access.read, now.document_access.write, now.change_app_records]; };
  const needsYou = async (page) => { await page.goto('/inbox?tab=needs_you'); await page.getByRole('tab', { name: /^Needs you/ }).waitFor(); };
  const card = (page, name) => page.locator('[data-approval-card]').filter({ hasText: `${AGENT} wants to change "${name}" in Suppliers` });
  const waiting = async () => { const all = await api('admin', 'GET', '/api/agent/actions/pending'); return (Array.isArray(all) ? all : all.actions).filter((one) => one.action === 'module_record_update'); };
  const supplier = async (page, name) => { await page.goto(`/modules/suppliers/suppliers/${ids[name]}`); await page.getByRole('heading', { name, exact: true }).waitFor(); };
  const list = (args) => askAsAgent('module_record_query', { module_id: APP.id, collection_key: 'suppliers', ...args });
  /** The agent reads the record, as it must, and sends its change under a key of its own. */
  const change = async (name, key, wish) => {
    const found = (await list({ search: name })).json.items[0];
    const app = (await askAsAgent('module_list', {})).json.modules.find((one) => one.slug === 'suppliers');
    return { record_id: found.id, expected_revision: found.revision, expected_manifest_digest: app.manifest_digest, idempotency_key: key, ...wish };
  };
  const RENEWS = day(37);

  // 1. What the agent hears when it reads.
  await check('One call that asks for one record also tells how many there are: 5', async () => { const { json } = await list({ limit: 1 }); return json.items.length === 1 && json.total === 5; });
  await check('A filter with the name of a person is told that it needs the id', async () => {
    const answer = await list({ filters: [{ field: 'owner', operator: 'eq', value: member2.name }] });
    if (!answer.refused || !answer.text.includes(`${member2.name} is not a member id; take it from member_list`)) throw new Error(answer.text);
  });
  await check('With the id it finds the three suppliers of Tomas', async () => (await list({ filters: [{ field: 'owner', operator: 'eq', value: member2.id }], limit: 1 })).json.total === 3);

  // 2. The box.
  const first = await change('Brightwell Print', 'renewal-brightwell', { patch: { status: 'paused', owner: member.id, renews_on: RENEWS }, unset_fields: ['note'] });
  await video('Nadia lets the agent change records in apps', ['owner', 'admin'], async (nadia, leo) => {
    await developer(nadia);
    await needsYou(leo);
    await step(nadia, `Nadia, on the left, opens the agent ${AGENT}. The box "${BOX}" is off`);
    await check('The box is off', async () => !(await box(nadia).isChecked()) && !(await rights())[2]);
    await sleep(LONG);
    await step(nadia, 'The agent tries to change a supplier. It is refused, and told which box would allow it');
    await check('The refusal names the box and who can switch it on', async () => {
      const answer = await askAsAgent('module_record_update', first);
      if (!answer.refused || !answer.text.includes(`An owner or admin can switch on "${BOX}" for this agent in Deft: Settings, Agent employees, the agent, Developer.`)) throw new Error(answer.text);
    });
    await check('No card, and the supplier is as it was', async () => (await waiting()).length === 0 && (await record('Brightwell Print')).data.status === 'active');
    await sleep(LONG);
    await step(nadia, 'Nadia ticks that box and no other');
    await box(nadia).click();
    await check('Only this box is ticked', async () => await box(nadia).isChecked() && !(await box(nadia, 'Can read workspace documents').isChecked()) && !(await box(nadia, 'Can edit workspace documents').isChecked()));
    await sleep(LONG / 2);
    await step(nadia, 'She presses Save access');
    await boxes(nadia).getByRole('button', { name: 'Save access' }).click();
    await check('The agent has this right now, and no right to documents', () => expect.poll(rights).toEqual([false, false, true]));
    await sleep(LONG);
    await step(leo, 'The agent sends the same change again. Now it comes as a card to Leo, on the right, who added the agent');
    await check('The agent is told that a person has to say yes', async () => {
      const answer = await askAsAgent('module_record_update', first);
      if (answer.refused || answer.json?.status !== 'queued_for_approval') throw new Error(answer.text);
    });
    await check('The card is there', () => card(leo, 'Brightwell Print').waitFor());
    await sleep(LONG * 1.5);
    await step(leo, 'Until he says yes, the supplier stays as it is');
    await check('Nothing is changed yet', async () => { const { data } = await record('Brightwell Print'); return data.status === 'active' && data.owner === member2.id && data.note === NOTE; });
    await sleep(LONG);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const nadia = await open('owner', screen);
    await developer(nadia);
    await check('The box is on, the two for documents are off', async () => await box(nadia).isChecked() && !(await box(nadia, 'Can read workspace documents').isChecked()));
    await photo(nadia, 'The boxes on the Developer page of the agent');
    const leo = await open('admin', screen);
    await needsYou(leo);
    await card(leo, 'Brightwell Print').waitFor();
    await photo(leo, 'The card in the inbox');
    await card(leo, 'Brightwell Print').getByRole('button', { name: 'Details', exact: true }).click();
    await check('Details says who proposed it', () => seen(leo, `Proposed by ${AGENT}`));
    await show(card(leo, 'Brightwell Print'));
    await photo(leo, 'The card with its Details', { whole: true });
  }

  // 3. The person it waits for.
  await video('Leo sees what would change, and approves', ['admin'], async (leo) => {
    await needsYou(leo);
    const one = card(leo, 'Brightwell Print');
    await one.waitFor();
    const words = async () => (await one.innerText()).replace(/\s+/g, ' ');
    await step(leo, 'A card waits for Leo. It names the supplier, Brightwell Print, and the app, Suppliers');
    await check('The supplier and the app are named', async () => (await words()).includes(`${AGENT} wants to change "Brightwell Print" in Suppliers`));
    await sleep(LONG);
    await step(leo, 'The old value stands crossed out beside the new one. The owner goes from Tomas to Priya, by name');
    await check('Both people are named, old and new', async () => {
      if (!(await one.locator('s').allInnerTexts()).some((old) => old.includes(member2.name)) || !(await words()).includes(member.name)) throw new Error(await words());
    });
    await check('The old and the new status', async () => /active.*paused/i.test(await words()));
    await sleep(LONG);
    await step(leo, 'The note would be emptied. Its old text stands there too');
    await check('The old note is crossed out, and the field is called cleared', async () => (await one.locator('s').allInnerTexts()).some((old) => old.includes(NOTE)) && /cleared/.test(await words()));
    await sleep(LONG);
    await step(leo, 'Details tells who proposed it. No long id stands anywhere on the card');
    await one.getByRole('button', { name: 'Details', exact: true }).click();
    await check('No raw id on the card', async () => { await seen(leo, `Proposed by ${AGENT}`); if (RAW_ID.test(await words())) throw new Error(await words()); });
    await sleep(LONG);
    await step(leo, 'Leo presses Update record');
    await one.getByRole('button', { name: 'Update record', exact: true }).click();
    await check('The change is made', () => until(async () => (await record('Brightwell Print')).data.status === 'paused', 'the record is changed'));
    await sleep(LONG);
    await step(leo, 'He opens the supplier. It has the new values, and the note is empty');
    await supplier(leo, 'Brightwell Print');
    await check('The page shows Priya and Paused, and the old note is gone', async () => {
      await seen(leo, member.name);
      await seen(leo, 'Paused');
      const { data } = await record('Brightwell Print');
      return data.owner === member.id && data.renews_on === RENEWS && !data.note && await leo.getByText(NOTE).count() === 0;
    });
    await sleep(LONG);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await supplier(page, 'Brightwell Print');
    await check('The record has the new values, and is still linked to its company', async () => { await seen(page, member.name); await seen(page, 'Paused'); await seen(page, 'Brightwell Group'); });
    await photo(page, 'The supplier after the change', { whole: true });
  }

  // 4. A no is a no.
  const second = await change('Lantern Hosting', 'end-lantern', { patch: { status: 'ended' } });
  await askAsAgent('module_record_update', second);
  await video('Leo dismisses a change, and the agent is told', ['admin'], async (leo) => {
    await needsYou(leo);
    await card(leo, 'Lantern Hosting').waitFor();
    await step(leo, 'The agent wants to set Lantern Hosting to Ended. Leo wants to keep it');
    await check('The card waits', async () => (await waiting()).length === 1);
    await sleep(LONG);
    await step(leo, 'He presses Dismiss');
    await card(leo, 'Lantern Hosting').getByRole('button', { name: 'Dismiss', exact: true }).click();
    await check('Nothing waits any more', () => until(async () => (await waiting()).length === 0, 'the card is gone'));
    await sleep(LONG);
    await step(leo, 'The agent sends the same change once more. It is told that a person said no');
    await check('It hears how it ended', async () => {
      const answer = await askAsAgent('module_record_update', second);
      if (!answer.refused || answer.json?.code !== 'PROPOSAL_REJECTED' || !answer.text.includes('A person rejected this change. Nothing was changed.')) throw new Error(answer.text);
    });
    await sleep(LONG);
    await step(leo, 'Leo loads his inbox again. There is no second card');
    await needsYou(leo);
    await sleep(LONG);
    await check('No second card', async () => await card(leo, 'Lantern Hosting').count() === 0 && (await waiting()).length === 0);
    await step(leo, 'The supplier is still active');
    await supplier(leo, 'Lantern Hosting');
    await check('Lantern Hosting is unchanged', async () => { await seen(leo, 'Active'); return (await record('Lantern Hosting')).data.status === 'active'; });
    await sleep(LONG);
  });
}
