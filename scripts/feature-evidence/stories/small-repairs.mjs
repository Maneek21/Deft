import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appsOf, day, show } from '../apps.mjs';

export const title = 'Small repairs in apps: one app that cannot be read, the export of a list, and a no that stays a no';
export const hosted = false;
// The page of the apps also asks for the apps that come with Deft, which a guest is refused.
export const expected = [/^403 GET \/api\/modules\/bundled$/, /^console: Failed to load resource: the server responded with a status of 403 \(Forbidden\) \/api\/modules\/bundled$/];

const LONG = 3500;
const AGENT = 'Office Helper';
const GONE = 'Vendor tracker';
const LINE = '"vendor-tracker" can\'t be read by this version of Deft. Its records are kept.';
const INCOMPLETE = 'Some apps did not load';
const REJECTED = 'A person rejected this change. Nothing was changed. Propose it again only when they ask for it, with a new idempotency_key.';
const WORDS = 'Tomas already has these on paper.';
const starter = (name) => JSON.parse(readFileSync(new URL(`../../../apps/web/src/lib/app-templates/${name}.json`, import.meta.url), 'utf8'));
const VENDORS = starter('vendor-tracker');
const FEEDBACK = starter('customer-feedback');
const INVOICES = {
  schema_version: '2', id: 'workspace.invoices', slug: 'invoices', version: '1.0.0', name: 'Invoices', description: 'What we were billed, and by whom.', icon: 'folder',
  collections: [{
    key: 'invoices', name: 'Invoices', singular_name: 'Invoice',
    fields: [
      { key: 'number', label: 'Invoice number', type: 'text', required: true },
      { key: 'vendor', label: 'Vendor', type: 'resource_ref', target: { module_id: VENDORS.id, resource_type: 'vendors' } },
      { key: 'amount', label: 'Amount', type: 'number' },
      { key: 'due_on', label: 'Due on', type: 'date' },
    ],
    search: { title_field: 'number', subtitle_fields: [], fields: ['number'] },
    views: [
      { key: 'all', name: 'All invoices', type: 'table', fields: ['number', 'vendor', 'amount', 'due_on'] },
      { key: 'form', name: 'Add an invoice', type: 'form', fields: ['number', 'amount', 'due_on'] },
      { key: 'detail', name: 'Invoice', type: 'detail', fields: ['number', 'vendor', 'amount', 'due_on'] },
    ],
  }],
  navigation: { default_collection: 'invoices', default_view: 'all' },
};
const VENDOR = 'Lantern Hosting';
const NOTES = ['The opening hours are hard to find', 'Please add a map of the hall', 'The ticket page is quick'];
const ids = {};
let vendorDigest = '';
let agentKey = '';

/** One call of the agent, as its own program sends it. */
async function askAsAgent(name, args) {
  const answer = await fetch('http://localhost:4011/api/mcp/v1', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${agentKey}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result, error } = await answer.json();
  const text = error?.message ?? result?.content?.[0]?.text ?? '';
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain words */ }
  return { refused: Boolean(error || result?.isError), text, json, all: JSON.stringify(result ?? error) };
}

export async function setup({ api, db }) {
  const apps = appsOf(api);
  for (const manifest of [VENDORS, FEEDBACK, INVOICES]) await apps.install(manifest);
  for (const name of [VENDOR, 'Oak & Quill Print']) ids[name] = await apps.add('admin', 'vendor-tracker', 'vendors', { name, status: 'active' });
  for (const title of ['The queue at the door was long', 'Lovely posters']) ids[title] = await apps.add('admin', 'customer-feedback', 'feedback', { title, state: 'new' });
  const vendors = (await apps.installed()).find((app) => app.slug === 'vendor-tracker').id;
  for (const [n, number] of ['INV-301', 'INV-302'].entries()) {
    ids[number] = await apps.add('admin', 'invoices', 'invoices', { number, amount: 120 + 80 * n, due_on: day(9 + 6 * n) });
    if (n) continue;
    const address = `/api/modules/invoices/records/${ids[number]}/resource-relations/vendor`;
    await api('admin', 'PUT', address, {
      refs: [{ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: vendors }, resource_type: 'vendors', resource_id: ids[VENDOR] }],
      expected_revision: (await api('admin', 'GET', address)).relation.revision, idempotency_key: 'evidence-link-vendor',
    });
  }
  await api('owner', 'PATCH', '/api/modules/customer-feedback', { agent_access: 'write' });
  const made = await api('admin', 'POST', '/api/agent-employees', {
    name: AGENT, role: 'executive_assistant', system_prompt: 'Writes down what visitors say.', access_policy: { preset: 'workspace' },
    mcp_resource_scopes: ['read:tasks', 'write:tasks', 'write:modules'],
  });
  agentKey = made.api_key;

  // The stored file of Vendor tracker no longer reads as an app file, as in apps/api/test/fixtures/damaged-app-file.ts.
  // One text without values is one transaction, so the first line holds for the second only.
  vendorDigest = (await api('owner', 'GET', '/api/modules/vendor-tracker')).module.manifest_digest;
  if (!/^[0-9a-f-]{36}$/.test(vendors)) throw new Error('Not an id');
  await db(`SET LOCAL session_replication_role = 'replica';
    UPDATE module_versions SET manifest = '{"schema_version":"1","name":"Damaged"}'::jsonb WHERE installation_id = '${vendors}' AND is_active`);
  const [row] = await db('SELECT manifest FROM module_versions WHERE installation_id = $1 AND is_active', [vendors]);
  if (row.manifest.name !== 'Damaged') throw new Error('The stored file is not damaged');
}

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api, fileName, company }) {
  const apps = appsOf(api);
  const SCREENS = [{}, { theme: 'dark' }, { phone: true }];
  const text = (page) => page.locator('body').innerText();
  const line = (page) => page.getByText(LINE, { exact: true });
  const settings = async (page) => { await page.goto('/settings/apps'); await page.getByRole('button', { name: 'Turn off Invoices', exact: true }).waitFor(); };
  const list = async (page) => { await page.goto('/modules/invoices/invoices?view=all'); await seen(page, 'INV-302'); };
  const tools = async (page) => { await page.getByText('Tools & saved views').click(); await page.getByRole('button', { name: 'Export this list' }).waitFor(); };
  const save = async (page) => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export this list' }).click()]);
    return { name: await fileName(download), rows: readFileSync(await download.path(), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/) };
  };
  const refusal = (person, address) => api(person, 'GET', address).then((body) => ({ status: 200, body }), (error) => ({ status: error.status, body: error.body }));
  const namesIt = (value) => /vendor[- ]tracker/i.test(typeof value === 'string' ? value : JSON.stringify(value));

  // 1 and 2. The list of apps: apps of the server's own are off, and one app cannot be read.
  await check('Apps from your own server are off here: /api/apps answers 404', async () => (await refusal('admin', '/api/apps')).status === 404);
  await check('The answer to an admin names the app that is left out, and the others are there', async () => {
    const { modules, unreadable_modules: missing } = await api('admin', 'GET', '/api/modules');
    const slugs = modules.map((app) => app.slug);
    return slugs.includes('invoices') && slugs.includes('customer-feedback') && !slugs.includes('vendor-tracker') && missing.length === 1 && missing[0].slug === 'vendor-tracker';
  });
  await check('The answers to a member do not name it', async () => {
    const all = await api('member', 'GET', '/api/modules');
    const menu = await api('member', 'GET', '/api/modules/navigation');
    // The file of Invoices says itself which app its field Vendor points to. Apart from that, nothing may name it.
    const target = all.modules.find((app) => app.slug === 'invoices').manifest.collections[0].fields.find((field) => field.key === 'vendor').target;
    if (target.module_id !== VENDORS.id) return false;
    delete target.module_id;
    return Object.keys(all).join() === 'modules' && !namesIt(all) && !namesIt(menu);
  });
  await check('The guest gets no list of apps, and no name', async () => {
    const answers = [await refusal('guest', '/api/modules'), await refusal('guest', '/api/modules/navigation')];
    return answers[0].status === 403 && answers.every((answer) => !namesIt(answer.body));
  });
  for (const screen of SCREENS) {
    const leo = await open('admin', screen);
    await settings(leo);
    await check('One line says which app cannot be read, and that its records are kept', async () => { await line(leo).waitFor(); return await line(leo).count() === 1; });
    await check('The other apps are in the list, and nothing says that it is incomplete', async () => {
      await leo.getByRole('button', { name: 'Turn off Customer feedback', exact: true }).waitFor();
      return !(await text(leo)).includes(INCOMPLETE);
    });
    await show(line(leo));
    await photo(leo, 'Settings, Apps: one app cannot be read, the others are there');
    await photo(leo, 'Settings, Apps: the whole page', { whole: true });

    const priya = await open('member', screen);
    await priya.goto('/settings/apps');
    await seen(priya, 'Customer feedback');
    await check('A member sees the other apps, and no line', async () => !namesIt(await text(priya)) && !(await text(priya)).includes("can't be read") && !(await text(priya)).includes(INCOMPLETE));
    await photo(priya, 'The apps as a member sees them');

    const hana = await open('guest', screen);
    await hana.goto('/settings/apps');
    await seen(hana, 'Apps aren’t available to guests');
    await check('Nothing about it for the guest', async () => !namesIt(await text(hana)) && !(await text(hana)).includes("can't be read"));
    await photo(hana, 'The same page for the guest');
  }

  // 3. The file of a list that links to it.
  await video('One app cannot be read, and the others work on', ['admin', 'member'], async (leo, priya) => {
    await settings(leo);
    await line(leo).waitFor();
    await priya.goto('/dashboard');
    const menu = (name) => priya.getByRole('link', { name, exact: true }).first();
    await menu('Invoices').waitFor();
    await step(leo, 'Leo, an admin, on the left, opens Settings, Apps. One line says that Vendor tracker cannot be read, and that its records are kept');
    await show(line(leo));
    await check('The line is there once', async () => await line(leo).count() === 1);
    await sleep(LONG);
    await step(leo, 'The other apps are in the list below it');
    await show(leo.getByRole('button', { name: 'Turn off Invoices', exact: true }));
    await check('Invoices and Customer feedback are listed', () => leo.getByRole('button', { name: 'Turn off Customer feedback', exact: true }).waitFor());
    await sleep(LONG);
    await step(priya, 'Priya, a member, on the right, has the other apps in her menu. She opens Customer feedback');
    await check('Her menu does not name Vendor tracker', async () => !namesIt(await text(priya)));
    await menu('Customer feedback').click();
    await check('It opens as usual', () => seen(priya, 'Lovely posters'));
    await sleep(LONG);
    await step(priya, 'She opens Invoices. It works as usual too');
    await menu('Invoices').click();
    await check('Both invoices are there', async () => { await seen(priya, 'INV-301'); await seen(priya, 'INV-302'); });
    await sleep(LONG);
    await step(priya, 'She opens Tools & saved views and presses Export this list');
    await tools(priya);
    await sleep(1200);
    const file = await save(priya);
    await check('Deft says that the list is saved', () => seen(priya, /^List exported to /));
    await sleep(LONG);
    await step(priya, 'The file is saved. INV-301 is linked to a vendor in the app that cannot be read. In the file this vendor reads Not available');
    await check('The file has both invoices, and the linked vendor reads Not available', async () => file.rows.length === 3 && file.rows.some((row) => row.includes('INV-301') && row.includes('Not available')));
    await sleep(LONG);
    await step(leo, 'Leo opens Customer feedback from his list. It works for him as well');
    await leo.locator('a[href="/modules/customer-feedback"]').filter({ hasText: /^Open$/ }).click();
    await check('The same two notes are there', () => seen(leo, 'Lovely posters'));
    await sleep(LONG);
  });

  for (const screen of SCREENS) {
    const page = await open('member', screen);
    await list(page);
    await tools(page);
    const file = await save(page);
    await check('The list is saved as a file with a line for each invoice', () => /\.csv$/.test(file.name) && file.rows.length === 3 && file.rows[0].includes('Invoice number') && file.rows[0].includes('Vendor'));
    await check('INV-301 is linked: its vendor says Not available. INV-302 is not: its vendor is empty', () => {
      const [linked, free] = ['INV-301', 'INV-302'].map((number) => file.rows.find((row) => row.includes(number)));
      if (!linked.includes('Not available') || free.includes('Not available') || file.rows.join().includes(VENDOR)) throw new Error(file.rows.join(' / '));
    });
    await seen(page, /^List exported to /);
    await photo(page, 'Export this list, and the message that it is saved');
  }

  // 4. A no to several records at once, and to a link to a task.
  const digest = (await askAsAgent('module_list', {})).json.modules.find((app) => app.slug === 'customer-feedback').manifest_digest;
  await check('The agent is not told about the app that cannot be read', async () => !namesIt((await askAsAgent('module_list', {})).all));
  const needsYou = async (page) => { await page.goto('/inbox?tab=needs_you'); await page.getByRole('tab', { name: /^Needs you/ }).waitFor(); };
  const card = (page) => page.locator('[data-approval-card]').filter({ hasText: `${AGENT} wants to import 3 records` });
  const linkCard = (page) => page.locator('[data-approval-card]').filter({ hasText: `${AGENT} wants to link an app record to a task` });
  const waiting = async (action = 'module_record_bulk_create') => { const all = await api('admin', 'GET', '/api/agent/actions/pending'); return (Array.isArray(all) ? all : all.actions).filter((one) => one.action === action); };
  const heard = (answer) => { if (!answer.refused || (answer.json?.error ?? answer.text) !== REJECTED) throw new Error(answer.text); };
  const queued = (answer) => { if (answer.refused || answer.json?.status !== 'queued_for_approval') throw new Error(answer.text); };
  const notes = async () => (await apps.records('customer-feedback', 'feedback')).length;
  const batch = {
    module_id: FEEDBACK.id, collection_key: 'feedback', expected_manifest_digest: digest, idempotency_key: randomUUID(),
    rows: NOTES.map((words) => ({ data: { title: words, state: 'new' } })),
  };
  await check('The agent asks to add three notes, and is told that a person has to say yes', async () => queued(await askAsAgent('module_record_bulk_create', batch)));
  for (const screen of SCREENS) {
    const leo = await open('admin', screen);
    await needsYou(leo);
    await check('One card names the three records', async () => { await card(leo).waitFor(); return await card(leo).count() === 1; });
    await photo(leo, 'The agent asks to add three records at once');
  }
  await video('Leo dismisses several new records, and the agent does not ask twice', ['admin'], async (leo) => {
    await needsYou(leo);
    await card(leo).waitFor();
    await step(leo, 'The agent wants to add three notes at once. One card waits for Leo');
    await check('One card waits', async () => (await waiting()).length === 1);
    await sleep(LONG);
    await step(leo, 'Leo presses Dismiss');
    await card(leo).getByRole('button', { name: 'Dismiss', exact: true }).click();
    await check('Nothing waits any more, and nothing was added', async () => { await until(async () => (await waiting()).length === 0, 'the card is gone'); return await notes() === 2; });
    await sleep(LONG);
    await step(leo, 'The agent sends the same request again. It is told that a person rejected it');
    await check('The answer says so', async () => heard(await askAsAgent('module_record_bulk_create', batch)));
    await sleep(LONG);
    await step(leo, 'Leo loads his inbox again. There is no second card');
    await needsYou(leo);
    await sleep(LONG);
    await check('No second card', async () => await card(leo).count() === 0 && (await waiting()).length === 0);
    await step(leo, 'Later the agent makes a new request, under a new key. This one comes as a card');
    await check('The new request waits for a person', async () => queued(await askAsAgent('module_record_bulk_create', { ...batch, idempotency_key: randomUUID() })));
    await check('One new card', async () => { await card(leo).waitFor(); return await card(leo).count() === 1 && (await waiting()).length === 1; });
    await sleep(LONG);
    await step(leo, 'Leo presses Import records, and once more to confirm');
    await card(leo).getByRole('button', { name: 'Import records', exact: true }).click();
    await sleep(1500);
    await leo.getByRole('dialog').getByRole('button', { name: 'Import records', exact: true }).click();
    await check('The three notes are added, once', () => until(async () => await notes() === 5, 'the notes are added'));
    await sleep(LONG);
    await check('The page does not say that this failed', async () => { const said = (await text(leo)).match(/.*did not complete.*\n?.*/); if (said) throw new Error(said[0]); });
  });

  // The page has no field for a reason. The API takes one, and the agent does not get to read it.
  const written = { ...batch, idempotency_key: randomUUID() };
  const first = await askAsAgent('module_record_bulk_create', written);
  await api('admin', 'POST', `/api/agent/actions/${first.json.approval_id}/reject`, { reason: WORDS });
  await check('The agent hears that a person rejected it, without the words the person wrote', async () => {
    const answer = await askAsAgent('module_record_bulk_create', written);
    heard(answer);
    return !answer.all.includes(WORDS) && !answer.all.includes('Tomas') && (await waiting()).length === 0;
  });

  const posters = await api('admin', 'GET', `/api/tasks/${company.tasks['Print the posters']}`);
  const link = { resource_id: `module_record:${ids['Lovely posters']}`, task_identifier: `${posters.project_prefix}-${posters.number}`, idempotency_key: randomUUID() };
  await check('The agent asks to link a note to a task', async () => queued(await askAsAgent('module_record_task_link', link)));
  const leo = await open('admin');
  await needsYou(leo);
  await linkCard(leo).waitFor();
  await photo(leo, 'The agent asks to link a record to a task');
  await linkCard(leo).getByRole('button', { name: 'Dismiss', exact: true }).click();
  await until(async () => (await waiting('module_record_task_link')).length === 0, 'the card is gone');
  await check('The same link again: a person rejected it, and there is no second card', async () => {
    heard(await askAsAgent('module_record_task_link', link));
    await needsYou(leo);
    await sleep(1500);
    return await linkCard(leo).count() === 0 && (await waiting('module_record_task_link')).length === 0;
  });
  await check('Under a new key it is one new card', async () => {
    queued(await askAsAgent('module_record_task_link', { ...link, idempotency_key: randomUUID() }));
    await linkCard(leo).waitFor();
    return await linkCard(leo).count() === 1 && (await waiting('module_record_task_link')).length === 1;
  });

  // The page of the linked invoice, as with an app that is turned off (links.mjs).
  const invoice = async (page) => { await page.goto(`/modules/invoices/invoices/${ids['INV-301']}`); await page.getByRole('heading', { name: 'INV-301', exact: true }).waitFor(); return page.getByRole('region', { name: 'Connected resources' }); };
  const priya = await open('member');
  const linked = await invoice(priya);
  await photo(priya, 'The page of the invoice that is linked to it', { whole: true });
  await check('On the page of the invoice the vendor reads Not available, as in the file', () => linked.getByText('Not available', { exact: true }).waitFor({ timeout: 5_000 }));

  // The app gets a newer file, and everything is back.
  const form = new FormData();
  form.set('file', new Blob([JSON.stringify({ ...VENDORS, version: '9.0.0' })], { type: 'application/json' }), 'deft.module.json');
  form.set('expected_active_digest', vendorDigest);
  await api('owner', 'POST', '/api/modules/vendor-tracker/upgrade', form);
  await check('After an update of the app its two records are there', async () => (await apps.records('vendor-tracker', 'vendors')).map((one) => one.data.name).sort().join() === `${VENDOR},Oak & Quill Print`);
  for (const screen of SCREENS) {
    const page = await open('admin', screen);
    await settings(page);
    await check('Every app is listed, and no line says that something is missing', async () => {
      await page.getByRole('button', { name: `Turn off ${GONE}`, exact: true }).waitFor();
      return await line(page).count() === 0 && !(await text(page)).includes(INCOMPLETE);
    });
    await show(page.getByRole('button', { name: `Turn off ${GONE}`, exact: true }));
    await photo(page, 'Settings, Apps: every app is listed, after the update of the app');
  }
  const page = await open('member');
  await list(page);
  await tools(page);
  const file = await save(page);
  await check('The file of the list names the vendor again', () => file.rows.some((row) => row.includes('INV-301') && row.includes(VENDOR)));
  await check('And so does the page of the invoice', async () => (await invoice(page)).getByRole('link', { name: VENDOR }).waitFor());
  await photo(page, 'The page of the invoice after the update of the app', { whole: true });
}
