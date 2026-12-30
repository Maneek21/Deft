import { readFileSync } from 'node:fs';
import { appsOf, day, show } from '../apps.mjs';

export const title = 'Deleting an app: what goes with it, how it comes back, and when it is erased';
export const hosted = false;
// Priya has pages of the app open while Nadia deletes it. Deft then answers 404 for this app, and for nothing else.
export const expected = [
  /^404 GET \/api\/modules\/vendor-tracker(\/\S*)?$/,
  /^console: Failed to load resource: the server responded with a status of 404 \(Not Found\) \/api\/modules\/vendor-tracker(\/\S*)?$/,
];
// The clean-up erases nothing in the first hour after a start. The API is told that it started two hours earlier, so the
// job itself, taken from the job list by the real worker, can be shown.
export const settings = {
  NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("if (process.argv[1]?.endsWith('server.ts')) { const real = process.uptime.bind(process); process.uptime = () => real() + 7200; }")}`,
};

const LONG = 3500;
const AGENT = 'Office Helper';
const APP = 'Vendor tracker';
const DAMAGED = 'Customer feedback';
const VENDOR = 'Lantern Hosting';
const TASK = 'Print the posters';
const NOTICE = 'Vendors, Renews on: in 7 days';
const CARD = `${AGENT} wants to change "${VENDOR}" in ${APP}`;
const GONE = /^This app is not here$/;
const starter = (name) => JSON.parse(readFileSync(new URL(`../../../apps/web/src/lib/app-templates/${name}.json`, import.meta.url), 'utf8'));
const VENDORS = starter('vendor-tracker');
const FEEDBACK = starter('customer-feedback');
/** The starter Equipment with one more field: the vendor in the other app that a thing was bought from. */
const EQUIPMENT = starter('equipment');
{
  EQUIPMENT.schema_version = '2';
  const items = EQUIPMENT.collections.find((one) => one.key === 'items');
  items.fields.push({ key: 'bought_from', label: 'Bought from', type: 'resource_ref', target: { module_id: VENDORS.id, resource_type: 'vendors' } });
  items.views.find((view) => view.type === 'detail').fields.push('bought_from');
}
const ids = {};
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
  return { refused: Boolean(error || result?.isError), text, json };
}

export async function setup({ api, db, clock, until, company }) {
  for (const person of ['owner', 'admin', 'member', 'member2', 'guest']) await api(person, 'PATCH', '/api/auth/me', { timezone: process.env.TZ });
  const apps = appsOf(api);
  const { admin, member, member2 } = company.people;
  if (!(await apps.installed()).some((app) => app.slug === 'contacts')) await api('owner', 'POST', '/api/modules/bundled/contacts/install');
  for (const manifest of [VENDORS, EQUIPMENT, FEEDBACK]) await apps.install(manifest);
  for (const app of await apps.installed()) ids[app.slug] = app.id;
  await apps.add('admin', 'contacts', 'contacts', { name: 'Ada Example' });
  await apps.add('admin', 'customer-feedback', 'feedback', { title: 'Lovely posters', state: 'new' });

  for (const [name, days, owner, cost] of [[VENDOR, 7, member, 240], ['Oak & Quill Print', 40, member2, 900], ['Marlow Catering', 65, member2, 1500], ['Pinegate Studio Hire', 90, member2, 3200], ['Old Paper Shop', 120, member2, 80]]) {
    ids[name] = await apps.add('admin', 'vendor-tracker', 'vendors', { name, status: 'active', owner: owner.id, annual_cost: cost, currency: 'eur', renews_on: day(days) });
  }
  // A reminder, set as if before this morning's 9:00. Deft looks at the reminders while the rest is prepared.
  const { reminder } = await api('owner', 'POST', '/api/modules/vendor-tracker/date-reminders', { collection_key: 'vendors', date_field: 'renews_on', days_before: 7, recipient_field: 'owner', stand_in_user_id: admin.id });
  await clock.back('app_date_reminders', reminder.id, ['starts_at', 'looked_at'], { hours: 12 });
  const old = await apps.record('vendor-tracker', ids['Old Paper Shop']);
  await api('admin', 'DELETE', `/api/modules/vendor-tracker/records/${old.id}`, { expected_revision: old.revision, expected_manifest_digest: (await api('owner', 'GET', '/api/modules/vendor-tracker')).module.manifest_digest });

  for (const [n, [name, vendor]] of [['Web server', VENDOR], ['Label printer', 'Oak & Quill Print'], ['Studio lamp', 'Pinegate Studio Hire'], ['Tripod', null]].entries()) {
    ids[name] = await apps.add('admin', 'equipment', 'items', { name, state: 'here', kept_at: 'Shelf 2' });
    if (!vendor) continue;
    const address = `/api/modules/equipment/records/${ids[name]}/resource-relations/bought_from`;
    await api('admin', 'PUT', address, {
      refs: [{ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: ids['vendor-tracker'] }, resource_type: 'vendors', resource_id: ids[vendor] }],
      expected_revision: (await api('admin', 'GET', address)).relation.revision, idempotency_key: `evidence-link-${n}`,
    });
  }
  for (const [task, vendor] of [[TASK, VENDOR], ['Order the name badges', 'Oak & Quill Print']]) await api('member', 'POST', `/api/tasks/${company.tasks[task]}/module-records`, { resource_id: `module_record:${ids[vendor]}` });

  // Leo adds the agent, so what it proposes waits for him.
  await api('owner', 'PATCH', '/api/modules/vendor-tracker', { agent_access: 'write' });
  agentKey = (await api('admin', 'POST', '/api/agent-employees', {
    name: AGENT, role: 'executive_assistant', system_prompt: 'Keeps the list of vendors in order.', access_policy: { preset: 'workspace' }, mcp_resource_scopes: ['write:modules'],
  })).api_key;
  const now = await apps.record('vendor-tracker', ids[VENDOR]);
  const app = (await askAsAgent('module_list', {})).json.modules.find((one) => one.slug === 'vendor-tracker');
  const asked = await askAsAgent('module_record_update', { record_id: now.id, expected_revision: now.revision, expected_manifest_digest: app.manifest_digest, idempotency_key: 'hold-lantern', patch: { status: 'on_hold' } });
  if (asked.json?.status !== 'queued_for_approval') throw new Error(`The request does not wait: ${asked.text}`);

  await until(async () => {
    if ((await db(`SELECT 1 FROM notifications WHERE user_id = $1 AND title = $2`, [member.id, NOTICE])).length) return true;
    await clock.run('app-date-reminders').catch(() => {});
    return false;
  }, 'the notice comes to Priya', 90_000);

  // The stored file of Customer feedback no longer reads as an app file, as in small-repairs.mjs. It still holds its name.
  if (!/^[0-9a-f-]{36}$/.test(ids['customer-feedback'])) throw new Error('Not an id');
  await db(`SET LOCAL session_replication_role = 'replica';
    UPDATE module_versions SET manifest = '{"schema_version":"1","name":"${DAMAGED}"}'::jsonb WHERE installation_id = '${ids['customer-feedback']}' AND is_active`);
}

export async function run({ open, photo, video, step, check, seen, until, sleep, expect, api, clock, look, company }) {
  const apps = appsOf(api);
  const SCREENS = [{}, { theme: 'dark' }, { phone: true }];
  const vendorApp = ids['vendor-tracker'];
  const vendorPage = `/modules/vendor-tracker/vendors/${ids[VENDOR]}`;
  const names = /vendor[- ]tracker/i;
  const recordNames = /Lantern Hosting|Oak & Quill|Marlow Catering|Pinegate/;
  const text = (page) => page.locator('body').innerText();
  const settingsPage = async (page) => { await page.goto('/settings/apps'); await page.getByRole('button', { name: 'Turn off Equipment', exact: true }).waitFor(); };
  const dialog = (page) => page.getByRole('dialog');
  const field = (page) => dialog(page).getByRole('textbox');
  const confirm = (page) => dialog(page).getByRole('button', { name: 'Delete app', exact: true });
  const ask = async (page, name, block) => {
    const button = page.getByRole('button', { name: `Delete app ${name}`, exact: true });
    await show(button, block);
    await button.click();
    await field(page).waitFor();
  };
  const recently = (page) => page.getByRole('region', { name: /^Recently deleted/ });
  const row = (page, name) => recently(page).getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const tile = (page, name) => page.getByRole('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const inMenu = (page) => page.locator('a[href^="/modules/vendor-tracker"]').count();
  const links = (page) => page.getByRole('region', { name: 'Connected resources' });
  const item = async (page) => { await page.goto(`/modules/equipment/items/${ids['Web server']}`); await page.getByRole('heading', { name: 'Web server', exact: true }).waitFor(); await links(page).getByText('Bought from').waitFor(); };
  const records = (page) => page.getByRole('region', { name: 'App records' });
  const task = async (page) => {
    await page.goto(`/tasks?task=${company.tasks[TASK]}`);
    await page.getByRole('tab', { name: /^References/ }).click();
    await records(page).waitFor();
  };
  const needsYou = async (page) => { await page.goto('/inbox?tab=needs_you'); await page.getByRole('tab', { name: /^Needs you/ }).waitFor(); };
  const notice = (page) => page.getByRole('tabpanel').getByText(NOTICE).first();
  const card = (page) => page.locator('[data-approval-card]').filter({ hasText: CARD });
  const answer = (person, method, address, body) => api(person, method, address, body).then((json) => ({ status: 200, body: json }), (error) => ({ status: error.status, body: error.body }));
  const remove = async (person, id) => {
    const { app } = await api(person, 'GET', `/api/module-installations/${id}/deletion`);
    return api(person, 'POST', `/api/module-installations/${id}/delete`, { typed_name: app.name, active_version_id: app.active_version_id });
  };
  const deleted = async () => (await api('owner', 'GET', '/api/module-installations/deleted')).deleted_apps;
  const date = (iso) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: process.env.TZ }).format(new Date(iso));
  const counted = async () => (await look(`SELECT
    (SELECT count(*)::int FROM module_records WHERE installation_id = $1 AND NOT is_deleted) AS records,
    (SELECT count(*)::int FROM module_records WHERE installation_id = $1 AND is_deleted) AS archived,
    (SELECT count(DISTINCT c.target_id)::int FROM cross_references c JOIN module_records r ON c.source_id = 'module_record:' || r.id WHERE r.installation_id = $1 AND c.source_type = 'module_record' AND c.target_type = 'task') AS tasks,
    (SELECT count(*)::int FROM resource_relation_edges WHERE target_provider_instance_id = $1 AND NOT is_deleted) AS links,
    (SELECT count(*)::int FROM app_date_reminders WHERE installation_id = $1) AS reminders,
    (SELECT count(*)::int FROM agent_actions a JOIN module_records r ON r.id = a.params->>'record_id' WHERE r.installation_id = $1 AND a.approval_status = 'pending') AS waiting`, [vendorApp]))[0];
  /** What this person is told by the addresses that could name the app or its records. */
  const told = async (person) => {
    const answers = {};
    for (const address of ['/api/modules', '/api/modules/navigation', '/api/modules/bundled', '/api/modules/vendor-tracker', `/api/modules/vendor-tracker/records/${ids[VENDOR]}`, '/api/module-installations/deleted',
      `/api/module-installations/${vendorApp}/deletion`, '/api/notifications', '/api/attention?lane=needs_you', '/api/agent/actions/pending', '/api/search?q=Lantern', '/api/search?q=Vendor',
      `/api/tasks/${company.tasks[TASK]}/module-records`, `/api/modules/equipment/records/${ids['Web server']}`, `/api/modules/equipment/records/${ids['Web server']}/resource-relations/bought_from`]) {
      const got = await answer(person, 'GET', address);
      // The file of Equipment says itself which app its field points to. Apart from that, nothing may name it.
      const said = JSON.stringify(got.body ?? null).replaceAll(`"module_id":"${VENDORS.id}"`, '').replaceAll(`"target_module_id":"${VENDORS.id}"`, '');
      answers[address] = { status: got.status, said };
    }
    return answers;
  };
  const silent = (answers) => {
    const loud = Object.entries(answers).filter(([, { said }]) => names.test(said) || recordNames.test(said));
    if (loud.length) throw new Error(loud.map(([address, { said }]) => `${address.replaceAll(/[0-9a-f-]{36}/g, 'id')}: ${said.slice(Math.max(0, said.search(names.test(said) ? names : recordNames) - 60)).slice(0, 160)}`).join(' | '));
  };

  // 1. The question before anything is deleted.
  const before = await counted();
  const copy = 'For a copy, open each list first and choose “Export this list”, up to 10,000 rows each.';
  const archived = 'Archived records are not in it, unless you restore them first.';
  const LINES = ['4 records', '1 archived record', '2 linked tasks (they stay)', '3 links from other apps', '1 reminder', '1 request that waits for approval'];
  await check('The database holds 4 records, 1 archived, 2 linked tasks, 3 links, 1 reminder and 1 waiting request', () => expect(before).toEqual({ records: 4, archived: 1, tasks: 2, links: 3, reminders: 1, waiting: 1 }));
  for (const screen of SCREENS) {
    const nadia = await open('owner', screen);
    await settingsPage(nadia);
    await ask(nadia, APP);
    await check('The question lists these numbers and nothing else', async () => expect((await dialog(nadia).locator('ul').first().getByRole('listitem').allInnerTexts()).map((line) => line.trim())).toEqual(LINES));
    await check('Without a name the button is off', () => confirm(nadia).isDisabled());
    await photo(nadia, 'Delete app: what goes with it');
    const vendorCopy = dialog(nadia).getByText(`${copy} ${archived}`, { exact: true });
    await check('Vendor tracker explains how to include archived records in a copy', () => vendorCopy.waitFor());
    await show(vendorCopy);
    await photo(nadia, 'Delete app: a copy leaves out archived records');
    await dialog(nadia).getByRole('button', { name: 'Cancel', exact: true }).click();

    await ask(nadia, 'Equipment');
    const equipmentCopy = dialog(nadia).getByText(copy, { exact: true });
    await check('Equipment gives the copy instructions without the archive warning', async () => {
      await equipmentCopy.waitFor();
      return !(await dialog(nadia).innerText()).includes('Archived records are not in it');
    });
    await show(equipmentCopy);
    await photo(nadia, 'Delete app: an app without archived records');
    await dialog(nadia).getByRole('button', { name: 'Cancel', exact: true }).click();

    await ask(nadia, APP);
    await field(nadia).fill('Vendor list');
    await check('A wrong name keeps the button off', () => confirm(nadia).isDisabled());
    await field(nadia).fill(APP);
    await check('The right name turns it on', () => confirm(nadia).isEnabled());
    await show(confirm(nadia));
    await photo(nadia, 'Delete app: the right name turns the button on');
    await dialog(nadia).getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  await check('Looking and cancelling deleted nothing', async () => (await deleted()).length === 0 && (await counted()).records === 4);
  await check('The server refuses a wrong name', async () => {
    const { app } = await api('owner', 'GET', `/api/module-installations/${vendorApp}/deletion`);
    const said = await answer('owner', 'POST', `/api/module-installations/${vendorApp}/delete`, { typed_name: 'Vendor list', active_version_id: app.active_version_id });
    return said.status === 400 && said.body.code === 'MODULE_DELETE_NAME_MISMATCH';
  });
  await check('A member and the guest cannot delete it', async () => {
    for (const person of ['member', 'guest']) for (const [method, end, body] of [['GET', 'deletion'], ['POST', 'delete', { typed_name: APP, active_version_id: null }]]) if ((await answer(person, method, `/api/module-installations/${vendorApp}/${end}`, body)).status !== 403) return false;
  });

  await check('Before: the same questions to the server do name the app or its records to Priya, and never to the guest', async () => {
    const loud = Object.entries(await told('member')).filter(([, { status, said }]) => status === 200 && (names.test(said) || recordNames.test(said))).map(([address]) => address);
    const must = ['/api/modules', '/api/modules/navigation', '/api/modules/vendor-tracker', '/api/notifications', '/api/attention?lane=needs_you', '/api/search?q=Lantern', `/api/tasks/${company.tasks[TASK]}/module-records`, `/api/modules/equipment/records/${ids['Web server']}/resource-relations/bought_from`];
    const missing = must.filter((address) => !loud.includes(address));
    if (missing.length) throw new Error(`Not named by ${missing.join(', ')}`);
    silent(await told('guest'));
  });

  // 2. Deleted while others have it open. These three pages are not loaded again until the checks after the video.
  const priyaInbox = await open('member');
  await needsYou(priyaInbox);
  await check('Before: the reminder is in the Inbox of Priya', () => notice(priyaInbox).waitFor());
  await photo(priyaInbox, 'Before: the notice in the Inbox');
  const leoInbox = await open('admin');
  await needsYou(leoInbox);
  await check('Before: a request of the agent waits for Leo', () => card(leoInbox).waitFor());
  await photo(leoInbox, 'Before: a request of an agent waits');
  const priyaTask = await open('member');
  await task(priyaTask);
  await check('Before: the task shows the vendor', () => records(priyaTask).getByRole('link', { name: VENDOR }).waitFor());
  await photo(priyaTask, 'Before: the task with its linked record');

  await video('Nadia deletes an app that Priya has open', ['owner', 'member'], async (nadia, priya) => {
    await settingsPage(nadia);
    await show(nadia.getByRole('button', { name: `Delete app ${APP}`, exact: true }));
    await priya.goto(vendorPage);
    await priya.getByRole('heading', { name: VENDOR, exact: true }).waitFor();
    await step(priya, `Priya, on the right, reads a record of the app ${APP}. Nadia, on the left, is an owner`);
    await check('The app is in the menu of Priya', () => until(() => inMenu(priya), 'the app is in the menu'));
    await sleep(LONG);
    await step(nadia, 'Nadia presses Delete app. Deft says what goes with it');
    await ask(nadia, APP);
    await check('The six numbers', async () => { for (const line of LINES) await dialog(nadia).getByText(line, { exact: true }).waitFor(); });
    await sleep(LONG * 1.4);
    await step(nadia, 'She has to type the name. A wrong one keeps the button off');
    await field(nadia).pressSequentially('Vendors', { delay: 90 });
    await check('The button is off', () => confirm(nadia).isDisabled());
    await sleep(LONG);
    await step(nadia, 'The right name turns it on');
    await field(nadia).fill('');
    await field(nadia).pressSequentially(APP, { delay: 90 });
    await check('The button is on', () => confirm(nadia).isEnabled());
    await sleep(LONG / 2);
    await step(nadia, 'She deletes it. On the right, the page says so, and the app leaves the menu by itself');
    await confirm(nadia).click();
    await check('Priya reads that the app is gone, without a reload', () => priya.getByText(GONE).waitFor());
    await check('It is gone from her menu', () => until(async () => await inMenu(priya) === 0, 'the app leaves the menu'));
    await check('Nadia reads that it is deleted, and until when it is kept', async () => { const [one] = await deleted(); await seen(nadia, `“${APP}” is deleted. You can bring it back until ${date(one.erase_on)}.`); });
    await sleep(LONG * 1.4);
    await step(priya, 'Go to Apps leads Priya on, to the apps that are there');
    await priya.getByRole('link', { name: 'Go to Apps' }).click();
    await check('Equipment is there, the deleted app is not', async () => { await priya.getByRole('article').filter({ hasText: 'Equipment' }).first().waitFor(); return !names.test(await text(priya)); });
    await sleep(LONG);
    await step(priya, 'She opens a thing in Equipment that was linked to the vendor. The link reads Not available');
    await item(priya);
    await check('Not available, without a name', async () => { await links(priya).getByText('Not available', { exact: true }).waitFor(); return !recordNames.test(await text(priya)); });
    await show(links(priya));
    await sleep(LONG);
    await step(priya, 'The task is still there. It has no link to the vendor any more');
    await task(priya);
    await check('No app record on the task', () => records(priya).getByText('No app records attached.').waitFor());
    await show(records(priya));
    await sleep(LONG);
  });

  await check('The notice left the open Inbox of Priya without a reload', () => until(async () => await priyaInbox.getByText(NOTICE).count() === 0, 'the notice goes'));
  await photo(priyaInbox, 'After: the notice is gone');
  await check('The card left the open Inbox of Leo without a reload', () => until(async () => await card(leoInbox).count() === 0, 'the card goes'));
  await photo(leoInbox, 'After: the request is gone');
  await check('The link left the open task without a reload', () => records(priyaTask).getByText('No app records attached.').waitFor());
  await photo(priyaTask, 'After: the task without the link');
  await check('No answer of the server names the app or its records to Priya', async () => silent(await told('member')));
  await check('No answer of the server names them to the guest', async () => silent(await told('guest')));
  await check('The list of deleted apps is refused to both', async () => (await answer('member', 'GET', '/api/module-installations/deleted')).status === 403 && (await answer('guest', 'GET', '/api/module-installations/deleted')).status === 403);
  await check('The agent does not find the app', async () => !names.test((await askAsAgent('module_list', {})).text));
  const hana = await open('guest');
  await hana.goto('/inbox');
  await hana.getByRole('tab').first().waitFor();
  await check('Nothing on the page of the guest names the app', async () => !names.test(await text(hana)));

  // 3. The app whose stored file cannot be read, and the one that comes with Deft.
  const nadiaApps = await open('owner');
  await settingsPage(nadiaApps);
  await check('One line says that the file of an app cannot be read', () => seen(nadiaApps, '"customer-feedback" can\'t be read by this version of Deft. Its records are kept.'));
  await photo(nadiaApps, 'An app that cannot be read has Delete app, too');
  await ask(nadiaApps, 'customer-feedback');
  await check('The question knows its name and its record', async () => { await dialog(nadiaApps).getByText(`Delete “${DAMAGED}”?`).waitFor(); await dialog(nadiaApps).getByText('1 record', { exact: true }).waitFor(); });
  await field(nadiaApps).fill(DAMAGED);
  await confirm(nadiaApps).click();
  await check('It is in the list, with its name', () => row(nadiaApps, DAMAGED).waitFor());
  await remove('admin', ids.contacts);
  await check('Three apps are in the list, the newest first', async () => expect((await deleted()).map((one) => one.name)).toEqual(['Contacts', DAMAGED, APP]));

  for (const screen of SCREENS) {
    const priya = await open('member', screen);
    await priya.goto(vendorPage);
    await check('The address of the record says that the app is not here', () => priya.getByText(GONE).waitFor());
    await photo(priya, 'The page of a record whose app was deleted');
    await item(priya);
    await check('The linked record reads Not available', () => links(priya).getByText('Not available', { exact: true }).waitFor());
    await photo(priya, 'The linked record in the other app', { whole: true });
    await priya.goto('/settings/apps');
    await priya.getByRole('article').filter({ hasText: 'Equipment' }).first().waitFor();
    await check('A member sees nothing of what was deleted', async () => { const all = await text(priya); return !names.test(all) && !/Recently deleted|Bring back|Customer feedback/.test(all); });
    await photo(priya, 'Settings, Apps, as a member sees it', { whole: true });

    const nadia = await open('owner', screen);
    await settingsPage(nadia);
    await check('Each app says who deleted it, when, and until when it can be brought back', async () => {
      for (const one of await deleted()) {
        const words = await row(nadia, one.name).innerText();
        const who = one.name === 'Contacts' ? company.people.admin.name : company.people.owner.name;
        const when = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: process.env.TZ }).format(new Date(one.deleted_at));
        if (Date.parse(one.erase_on) - Date.parse(one.deleted_at) !== 30 * 86_400_000) throw new Error('It is not 30 days');
        for (const part of [`Deleted by ${who} on ${when}`, `You can bring it back until ${date(one.erase_on)}`]) if (!words.replaceAll('\u202f', ' ').includes(part.replaceAll('\u202f', ' '))) throw new Error(`${part} is not in: ${words}`);
      }
    });
    await show(recently(nadia));
    await photo(nadia, 'Recently deleted: who, when, and until when it can be brought back');
    await check('The tile of Contacts says Recently deleted, and offers Bring back instead of Install', async () => {
      await tile(nadia, 'Contacts').getByText('Recently deleted', { exact: true }).waitFor();
      await tile(nadia, 'Contacts').getByRole('button', { name: 'Bring back Contacts' }).waitFor();
      return await nadia.getByRole('button', { name: 'Install Contacts' }).count() === 0;
    });
    await show(tile(nadia, 'Contacts'));
    await photo(nadia, 'The tile of Contacts says Recently deleted');
    // Brought back once on each screen, for the line that says so, and deleted again.
    await show(row(nadia, APP));
    await row(nadia, APP).getByRole('button', { name: `Bring back ${APP}` }).click();
    await check('The line says that it is back, and that agents have no access', () => seen(nadia, `“${APP}” is back. Agents have no access to it yet.`));
    await photo(nadia, 'Bring back: the line on the page');
    if (screen.phone) await check('The app card is there again, with no access for agents', async () => await nadia.getByRole('combobox', { name: `What Defty and agents can do in ${APP}` }).inputValue() === 'none');
    await remove('owner', vendorApp);
  }

  // 4. Back again, and after its 30 days erased by the job that does it every day.
  await video('Nadia brings the app back. Another time it is erased', ['owner'], async (nadia) => {
    await settingsPage(nadia);
    await show(recently(nadia));
    await step(nadia, 'Under Recently deleted stand three apps, with the day until which each can be brought back');
    await check('Three apps', async () => await recently(nadia).getByRole('listitem').count() === 3);
    await sleep(LONG);
    await step(nadia, `Nadia presses Bring back beside ${APP}`);
    await row(nadia, APP).getByRole('button', { name: `Bring back ${APP}` }).click();
    await check('It is back. Agents have no access', async () => {
      await seen(nadia, `“${APP}” is back. Agents have no access to it yet.`);
      const app = (await apps.installed()).find((one) => one.id === vendorApp);
      return app.enabled !== false && app.agent_access === 'none';
    });
    await sleep(LONG);
    await step(nadia, 'She opens a vendor. The record is there again, with its task');
    await nadia.goto(vendorPage);
    await nadia.getByRole('heading', { name: VENDOR, exact: true }).waitFor();
    await check('The task is linked', () => nadia.getByRole('region', { name: 'Linked tasks' }).getByText(TASK).waitFor());
    await check('Its records, links and reminder are as before. Only the request is not', async () => expect(await counted()).toEqual({ ...before, waiting: 0 }));
    await show(nadia.getByRole('region', { name: 'Linked tasks' }));
    await sleep(LONG);
    await step(nadia, 'In Equipment, the link shows the vendor by name again');
    await item(nadia);
    await check('The name is there', () => links(nadia).getByRole('link', { name: VENDOR }).waitFor());
    await show(links(nadia));
    await sleep(LONG);
    await step(nadia, 'She deletes the app once more');
    await settingsPage(nadia);
    await ask(nadia, APP);
    await field(nadia).pressSequentially(APP, { delay: 80 });
    await confirm(nadia).click();
    await check('It is in the list again', () => row(nadia, APP).waitFor());
    await sleep(LONG / 2);
    await step(nadia, 'For this film, all three are now set back 31 days, and the daily clean-up runs');
    for (const id of [vendorApp, ids.contacts, ids['customer-feedback']]) await clock.back('module_installations', id, ['deleted_at'], { days: 31 });
    await clock.run('deleted-app-erase');
    await settingsPage(nadia);
    await check('Recently deleted is empty and gone from the page', async () => { await nadia.getByRole('button', { name: 'Install Contacts' }).waitFor(); return (await deleted()).length === 0 && await recently(nadia).count() === 0; });
    await sleep(LONG);
    await step(nadia, `The starter ${APP} can be added again. Nadia looks at it and installs it`);
    const preview = nadia.getByRole('button', { name: `Preview the ${APP} template`, exact: true });
    await show(preview);
    await preview.click();
    const install = nadia.getByRole('button', { name: `Install ${APP}`, exact: true });
    await install.waitFor();
    await show(install);
    await install.click();
    await check('It is a new app with its sample records', async () => {
      await seen(nadia, new RegExp(`^${APP} is installed with \\d+ sample records\\.`));
      const app = (await apps.installed()).find((one) => one.slug === 'vendor-tracker');
      return app.id !== vendorApp;
    });
    await sleep(LONG);
  });

  // The history of agents, the audit log and the receipt of a link in Equipment stay, as deleted-app-erase.ts says. They hold ids.
  const HISTORY = ['action_receipts', 'agent_actions', 'audit_log', 'resource_relation_receipts'];
  const tables = (await look(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`)).map((one) => one.name);
  const holding = async (pattern) => {
    const found = [];
    for (const name of tables) if ((await look(`SELECT 1 FROM "${name}" kept WHERE kept::text ~ $1 LIMIT 1`, [pattern])).length) found.push(name);
    return found;
  };
  await check('No row of the three erased apps is left, and only the history still names their ids', async () => {
    const left = (await holding([vendorApp, ids.contacts, ids['customer-feedback'], ids[VENDOR]].join('|'))).filter((name) => !HISTORY.includes(name));
    if (left.length) throw new Error(left.join(', '));
  });
  await check('No table holds a value of their records any more, the history neither', async () => expect(await holding('Lantern Hosting|Oak & Quill Print|Marlow Catering|Old Paper Shop|Lovely posters|Ada Example')).toEqual([]));
  await check('Priya sees the new app, and its old record is not there', async () => (await answer('member', 'GET', `/api/modules/vendor-tracker/records/${ids[VENDOR]}`)).status === 404);
  for (const screen of SCREENS) {
    const nadia = await open('owner', screen);
    await settingsPage(nadia);
    await check('Nothing is under Recently deleted, and Contacts can be installed', async () => { await nadia.getByRole('button', { name: 'Install Contacts' }).waitFor(); return await nadia.getByText('Recently deleted').count() === 0; });
    await photo(nadia, 'After the clean-up: nothing is under Recently deleted', { whole: true });
    if (!screen.phone) continue;
    await nadia.getByRole('button', { name: 'Install Contacts' }).click();
    await check('Contacts can be installed again, and is empty', async () => { await seen(nadia, 'Contacts is installed.'); return (await apps.records('contacts', 'contacts')).length === 0; });
  }
}
