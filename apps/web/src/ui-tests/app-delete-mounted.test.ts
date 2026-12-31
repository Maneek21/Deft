import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript, type Reply, type Sent } from './real-page';

// Settings > Apps in Chromium: deleting an app, bringing it back, and who sees any of it. The API answers as the
// module-installations routes do.
let browser: any;
let apps = '';
before(async () => {
  browser = await launch();
  apps = await pageScript(`import { AppsClient } from '@/app/(app)/settings/apps/apps-client';
import { AppHeaderProvider } from '@/components/app-header-context';
import { getSocket } from '@/lib/socket';
// What the page's one connection to the server hears.
window.hear = (event, payload) => getSocket(localStorage.getItem('deft-access-token')).listeners(event).forEach((listener) => listener(payload));`, '<AppHeaderProvider><AppsClient /></AppHeaderProvider>');
});
after(async () => { await browser?.close(); });

const installed = (slug: string, name: string, more = {}) => ({ id: `i-${slug}`, slug, module_id: `workspace.${slug}`, source: 'sideloaded', enabled: true, agent_access: 'none', active_version_id: 'v1', manifest_digest: 'sha256:a', owning_app_installation_id: null,
  manifest: { schema_version: '1', id: `workspace.${slug}`, slug, version: '1.0.0', name, collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text' }] }] }, ...more });
const deletedRow = (id: string, name: string, more = {}) => ({ id, name, slug: 'x', deleted_at: '2027-01-01T10:00:00.000Z', deleted_by: { id: 'bo', name: 'Bo' }, erase_on: '2099-01-31T10:00:00.000Z', ...more });
const COUNTS = { records: 12, archived_records: 0, linked_tasks: 1, links_from_other_apps: 0, reminders: 2, waiting_requests: 0 };
const deletion = (more = {}) => ({ app: { id: 'i-hiring', name: 'Hiring pipeline', slug: 'hiring', active_version_id: 'v1', enabled: true }, counts: COUNTS, blocked: null, ...more });
const DELETE = '/api/module-installations/i-hiring/delete';

async function open(answer: (sent: Sent) => Reply | Promise<Reply> = () => null, role = 'owner') {
  const state = { modules: [installed('hiring', 'Hiring pipeline'), installed('kit', 'Kit part', { owning_app_installation_id: 'package' })] as any[], unreadable: [] as any[], bundled: [] as any[], deleted: [] as any[] };
  const page = await openPage(browser, apps, '/settings/apps', async (sent) => {
    const own = await answer(sent);
    if (own) return own;
    if (sent.path === '/api/auth/me') return { body: { user: { id: 'ada', name: 'Ada', email: 'ada@example.test', timezone: 'Europe/Paris', role }, org: { id: 'org', name: 'Org', slug: 'org' } } };
    if (sent.path === '/api/modules') return { body: { modules: state.modules, unreadable_modules: state.unreadable } };
    if (sent.path === '/api/modules/bundled') return { body: { modules: state.bundled } };
    if (sent.path === '/api/module-installations/deleted') return { body: { deleted_apps: state.deleted } };
    if (sent.path === '/api/module-installations/i-hiring/deletion') return { body: deletion() };
    return null;
  });
  const { tab, sent } = page;
  await tab.getByRole('heading', { name: 'Hiring pipeline' }).waitFor();
  const dialog = tab.getByRole('dialog', { name: /^Delete “/ });
  return {
    ...page, state, dialog,
    /** Another person deleted an app or brought one back. */
    changed: () => tab.evaluate(() => (window as any).hear('module:changed', { change: 'deleted' })),
    posts: (path = DELETE) => sent.filter((one) => one.method === 'POST' && one.path === path),
    ask: async () => { await tab.getByRole('button', { name: 'Delete app Hiring pipeline' }).click(); await dialog.waitFor(); },
    field: dialog.getByRole('textbox', { name: 'Type “Hiring pipeline” to delete it' }),
    press: dialog.getByRole('button', { name: 'Delete app' }),
  };
}

test('the dialog says what goes, waits for the name, and the app is gone and can be brought back', async () => {
  const page = await open((sent) => {
    if (sent.path !== DELETE) return null;
    page.state.modules = page.state.modules.slice(1);
    page.state.deleted = [deletedRow('i-hiring', 'Hiring pipeline')];
    return { body: { deleted_app: page.state.deleted[0] } };
  });
  const { tab, dialog, field, press } = page;
  assert.equal(await tab.getByRole('button', { name: /^Delete app/ }).count(), 1, 'not for the app of a package');
  assert.equal(await tab.getByText('Recently deleted', { exact: true }).count(), 0, 'nothing to bring back');
  await page.ask();
  await field.waitFor();
  assert.deepEqual(await dialog.getByRole('list').first().getByRole('listitem').allInnerTexts(), ['12 records', '1 linked task (it stays)', '2 reminders']);
  assert.equal(await press.isDisabled(), true);
  await field.fill('Hiring');
  assert.equal(await press.isDisabled(), true);
  await field.fill(' Hiring pipeline ');
  await press.click();
  await tab.getByText('“Hiring pipeline” is deleted. You can bring it back until Jan 31, 2099.').waitFor();
  assert.deepEqual(page.posts().map((one) => one.body), [{ typed_name: 'Hiring pipeline', active_version_id: 'v1' }]);
  assert.equal(await dialog.count(), 0);
  assert.equal(await tab.getByRole('button', { name: 'Turn off Hiring pipeline' }).count(), 0);
  const list = tab.getByRole('region', { name: /Recently deleted/ });
  assert.match(await list.innerText(), /Deleted by Bo on Jan 1.*\n+You can bring it back until Jan 31, 2099/);
  assert.equal(await tab.getByRole('link', { name: 'Go to Recently deleted' }).getAttribute('href'), '#recently-deleted');
});

test('two presses in one moment send one request, and Escape does not close it meanwhile', async () => {
  let let_go = () => {};
  const page = await open((sent) => sent.path === DELETE ? new Promise((done) => { let_go = () => done({ body: { deleted_app: deletedRow('i-hiring', 'Hiring pipeline') } }); }) : null);
  await page.ask();
  await page.field.fill('Hiring pipeline');
  await page.press.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await page.field.press('Enter');
  await page.tab.keyboard.press('Escape');
  await page.dialog.getByRole('button', { name: 'Deleting…' }).waitFor();
  assert.equal(page.posts().length, 1);
  let_go();
  await page.dialog.waitFor({ state: 'detached' });
  assert.equal(page.posts().length, 1);
});

test('the dialog stays until the list is fresh, and the focus goes where it goes when a card is gone', async () => {
  let let_go: (() => void) | null = null;
  let removed = false;
  const page = await open((sent) => {
    if (sent.path === DELETE) { removed = true; page.state.modules = page.state.modules.slice(1); return { body: { deleted_app: deletedRow('i-hiring', 'Hiring pipeline') } }; }
    return removed && sent.path === '/api/modules' ? new Promise((done) => { let_go = () => done({ body: { modules: page.state.modules } }); }) : null;
  });
  await page.ask();
  await page.field.fill('Hiring pipeline');
  await page.press.click();
  for (let tries = 0; tries < 250 && !let_go; tries += 1) await page.tab.waitForTimeout(20);
  await page.tab.waitForTimeout(100);
  assert.equal(await page.dialog.getByRole('button', { name: 'Deleting…' }).count(), 1);
  let_go!();
  await page.dialog.waitFor({ state: 'detached' });
  await page.tab.getByText('“Hiring pipeline” is deleted.').waitFor();
  assert.equal(await page.tab.getByRole('button', { name: 'Delete app Hiring pipeline' }).count(), 0);
  await page.tab.waitForFunction(() => document.activeElement?.textContent === 'Apps');
});

test('a refresh that fails after a deletion does not keep the dialog open', async () => {
  let removed = false;
  const page = await open((sent) => {
    if (sent.path === DELETE) { removed = true; return { body: { deleted_app: deletedRow('i-hiring', 'Hiring pipeline') } }; }
    return removed && sent.method === 'GET' ? { status: 500, body: { error: 'x' } } : null;
  });
  await page.ask();
  await page.field.fill('Hiring pipeline');
  await page.press.click();
  await page.dialog.waitFor({ state: 'detached' });
  await page.tab.getByText('“Hiring pipeline” is deleted.').waitFor();
});

test('the search stays while a word is in it, also when a deletion leaves only four apps', async () => {
  const page = await open();
  const four = ['Hiring pipeline', 'Vendors', 'Gear', 'Rooms'].map((name) => installed(name === 'Hiring pipeline' ? 'hiring' : name.toLowerCase(), name));
  page.state.modules = [...four, installed('visits', 'Visits')];
  await page.changed();
  const search = page.tab.getByRole('searchbox', { name: 'Find an app' });
  await search.fill('Hiring');
  await page.tab.getByRole('heading', { name: 'Gear' }).waitFor({ state: 'detached' });
  page.state.modules = four;
  const read = page.sent.length;
  await page.changed();
  for (let tries = 0; tries < 250 && page.sent.length === read; tries += 1) await page.tab.waitForTimeout(20);
  await page.tab.waitForTimeout(150);
  assert.equal(await search.count(), 1);
  assert.equal(await search.inputValue(), 'Hiring');
  await search.fill('');
  await page.tab.getByRole('heading', { name: 'Gear' }).waitFor();
  assert.equal(await search.count(), 0);
});

test('Escape closes the question and gives the focus back', async () => {
  const page = await open();
  await page.ask();
  await page.field.waitFor();
  await page.tab.keyboard.press('Escape');
  await page.dialog.waitFor({ state: 'detached' });
  await page.tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Delete app Hiring pipeline');
  assert.equal(page.posts().length, 0);
});

test('an app that cannot be deleted now says why, and has no field', async () => {
  const message = 'A public form still brings answers into this app. Turn it off first.';
  const page = await open((sent) => sent.path.endsWith('/deletion') ? { body: deletion({ blocked: { code: 'MODULE_HAS_PUBLIC_FORM', message } }) } : null);
  await page.ask();
  await page.dialog.getByText(message).waitFor();
  assert.equal(await page.dialog.getByRole('textbox').count(), 0);
  assert.equal(await page.press.count(), 0);
});

test('a name the server does not take, and a lost connection, can be tried again', async () => {
  let reply: Reply = { status: 400, body: { error: 'x', code: 'MODULE_DELETE_NAME_MISMATCH' } };
  const page = await open((sent) => sent.path === DELETE ? reply : null);
  await page.ask();
  await page.field.fill('Hiring pipeline');
  await page.press.click();
  await page.dialog.getByText('The name does not match. Type it exactly as it is shown.').waitFor();
  await page.tab.route(`**${DELETE}`, (route: any) => route.abort('internetdisconnected'));
  await page.press.click();
  await page.dialog.getByText('There was no answer from the server. Check your connection and try again.').waitFor();
  assert.equal(await page.field.inputValue(), 'Hiring pipeline');
  await page.tab.unroute(`**${DELETE}`);
  // The first try had reached the server after all.
  reply = { status: 404, body: { error: 'x', code: 'MODULE_NOT_FOUND' } };
  await page.press.click();
  await page.dialog.getByText('This app is not there any more. Look under Recently deleted.').waitFor();
  assert.equal(await page.dialog.getByRole('textbox').count(), 0);
});

test('an app that was changed in the meantime is loaded again, and its new name is asked for', async () => {
  let version = 1;
  const page = await open((sent) => {
    if (sent.path.endsWith('/deletion')) return { body: deletion({ app: { ...deletion().app, name: version === 1 ? 'Hiring pipeline' : 'People we hire', active_version_id: `v${version}` } }) };
    if (sent.path !== DELETE) return null;
    if (sent.body.active_version_id === 'v2') return { body: { deleted_app: deletedRow('i-hiring', 'People we hire') } };
    version = 2;
    return { status: 409, body: { error: 'x', code: 'MODULE_CHANGED' } };
  });
  await page.ask();
  await page.field.fill('Hiring pipeline');
  await page.press.click();
  await page.dialog.getByText('The app was changed in the meantime. This is how it is now. Type the name again to delete it.').waitFor();
  const field = page.dialog.getByRole('textbox', { name: 'Type “People we hire” to delete it' });
  assert.equal(await field.inputValue(), '');
  await field.fill('People we hire');
  await page.press.click();
  await page.tab.getByText('“People we hire” is deleted.').waitFor();
});

test('somebody who may not delete any more is told so, before and after the name', async () => {
  const refusal = { status: 403, body: { error: 'x', code: 'MODULE_ACCESS_DENIED' } };
  const sentence = 'You are not allowed to delete apps any more. Ask an owner or an admin.';
  const late = await open((sent) => sent.path === DELETE ? refusal : null);
  await late.ask();
  await late.field.fill('Hiring pipeline');
  await late.press.click();
  await late.dialog.getByText(sentence).waitFor();
  assert.equal(await late.dialog.getByRole('textbox').count(), 0);
  const early = await open((sent) => sent.path.endsWith('/deletion') ? refusal : null);
  await early.ask();
  await early.dialog.getByText(sentence).waitFor();
});

test('what the dialog needs did not load: it can be asked for again', async () => {
  let broken = true;
  const page = await open((sent) => broken && sent.path.endsWith('/deletion') ? { status: 500, body: { error: 'App request failed' } } : null);
  await page.ask();
  await page.dialog.getByText('This app could not be loaded. Try again.').waitFor();
  broken = false;
  await page.dialog.getByRole('button', { name: 'Try again' }).click();
  await page.field.waitFor();
});

test('an app that cannot be read can only be deleted', async () => {
  const page = await open((sent) => sent.path === '/api/modules' ? { body: { modules: [installed('hiring', 'Hiring pipeline')], unreadable_modules: [{ id: 'i-old', slug: 'old-app' }] } }
    : sent.path === '/api/module-installations/i-old/deletion' ? { body: deletion({ app: { id: 'i-old', name: 'Old app', slug: 'old-app', active_version_id: null, enabled: true } }) } : null);
  await page.tab.getByRole('button', { name: 'Delete app old-app' }).click();
  await page.dialog.getByRole('textbox', { name: 'Type “Old app” to delete it' }).waitFor();
  assert.equal(await page.dialog.getByText(/For a copy/).count(), 0, 'its lists cannot be opened');
});

test('the dialog says what stays, and how to get a copy of an app that is on or off', async () => {
  let enabled = true;
  const page = await open((sent) => sent.path.endsWith('/deletion') ? { body: deletion({ app: { ...deletion().app, enabled } }) } : null);
  await page.ask();
  await page.dialog.getByText('What stays: words quoted in messages and documents, the app’s name in old requests of agents, and a record’s title in a task’s history.', { exact: true }).waitFor();
  await page.dialog.getByText('For a copy, open each list first and choose “Export this list”, up to 10,000 rows each.', { exact: true }).waitFor();
  await page.dialog.getByRole('button', { name: 'Cancel' }).click();
  enabled = false;
  await page.ask();
  await page.dialog.getByText('For a copy, turn the app on first, open each list and choose “Export this list”, up to 10,000 rows each.', { exact: true }).waitFor();
});

test('the dialog says that a copy leaves out archived records', async () => {
  const page = await open((sent) => sent.path.endsWith('/deletion') ? { body: deletion({ counts: { ...COUNTS, archived_records: 3 } }) } : null);
  await page.ask();
  await page.dialog.getByText('For a copy, open each list first and choose “Export this list”, up to 10,000 rows each. Archived records are not in it, unless you restore them first.', { exact: true }).waitFor();
});

test('Recently deleted brings an app back, and says when it is still off', async () => {
  const page = await open((sent) => {
    if (sent.path === '/api/module-installations/d1/restore') { page.state.deleted = page.state.deleted.slice(1); return { body: { installation: { id: 'd1', slug: 'vendors', enabled: true } } }; }
    if (sent.path === '/api/module-installations/d2/restore') { page.state.deleted = []; return { body: { installation: { id: 'd2', slug: 'gear', enabled: false } } }; }
    return null;
  });
  page.state.deleted = [deletedRow('d1', 'Vendors'), deletedRow('d2', 'Gear', { deleted_by: null, erase_on: '2026-01-01T00:00:00.000Z' }), deletedRow('d3', 'Late')];
  await page.changed();
  const list = page.tab.getByRole('region', { name: /Recently deleted/ });
  await list.waitFor();
  assert.match(await list.getByRole('listitem').nth(1).innerText(), /Deleted on Jan 1.*\n+Will be erased soon/);
  await list.getByRole('button', { name: 'Bring back Vendors' }).click();
  await page.tab.getByText('“Vendors” is back. Agents have no access to it yet.').waitFor();
  await list.getByRole('button', { name: 'Bring back Gear' }).click();
  await page.tab.getByText('“Gear” is back and still turned off. Agents have no access to it yet.').waitFor();
  await list.waitFor({ state: 'detached' });
});

test('an app that was erased meanwhile cannot be brought back, and leaves the list', async () => {
  const page = await open((sent) => {
    if (!sent.path.endsWith('/restore')) return null;
    page.state.deleted = [];
    return { status: 404, body: { error: 'x', code: 'MODULE_NOT_FOUND' } };
  });
  page.state.deleted = [deletedRow('d1', 'Vendors')];
  await page.changed();
  await page.tab.getByRole('button', { name: 'Bring back Vendors' }).click();
  await page.tab.getByText('“Vendors” can’t be brought back any more.').waitFor();
  assert.equal(await page.tab.getByRole('button', { name: 'Bring back Vendors' }).count(), 0);
});

const contacts = { slug: 'contacts', module_id: 'com.deft.contacts', name: 'Contacts', version: '1.0.0', installed: false };

test('a starter that was deleted is brought back, not added', async () => {
  const page = await open((sent) => sent.path === '/api/modules/bundled' ? { body: { modules: [{ ...contacts, recently_deleted: { id: 'd9' } }] } }
    : sent.path === '/api/module-installations/d9/restore' ? { body: { installation: { id: 'd9', slug: 'contacts', enabled: true } } } : null);
  assert.equal(await page.tab.getByRole('button', { name: 'Install Contacts' }).count(), 0);
  await page.tab.getByRole('button', { name: 'Bring back Contacts' }).click();
  await page.tab.getByText('“Contacts” is back.').waitFor();
});

test('an add, a template and an upload of a deleted app say the words of the server and lead to Recently deleted', async () => {
  const sentence = 'This app was deleted and can still be brought back.';
  const refused = { status: 409, body: { error: sentence, code: 'MODULE_RECENTLY_DELETED', details: { id: 'd1', name: 'Vendors' } } };
  const page = await open((sent) => sent.path === '/api/modules/bundled' ? { body: { modules: [contacts] } } : sent.method === 'POST' && /\/(install|sideload)$/.test(sent.path) ? refused : null);
  const { tab } = page;
  // Deleted by somebody else a moment ago: the list has it when the link is there.
  page.state.deleted = [deletedRow('d1', 'Vendors')];
  const said = async () => {
    const message = tab.getByRole('status').filter({ hasText: sentence });
    await message.getByRole('link', { name: 'Go to Recently deleted' }).waitFor();
    assert.doesNotMatch(await message.innerText(), /Refresh/);
    await tab.getByRole('region', { name: /Recently deleted/ }).waitFor();
    await tab.getByRole('button', { name: 'Dismiss message' }).click();
  };
  await tab.getByRole('button', { name: 'Install Contacts' }).click();
  await said();
  await tab.getByRole('button', { name: 'Preview the Hiring pipeline template' }).click();
  await tab.getByRole('button', { name: /^Install Hiring/ }).click();
  await said();
  await tab.evaluate(() => { Object.defineProperty(window, 'isSecureContext', { value: true }); });
  await tab.getByLabel('Choose an app file').setInputFiles({ name: 'v.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(installed('vendors', 'Vendors').manifest)) });
  await tab.getByRole('button', { name: 'Install Vendors' }).click();
  await said();
});

test('a member sees none of it and asks for none of it', async () => {
  const page = await open((sent) => sent.path === '/api/modules/bundled' ? { body: { modules: [contacts] } } : null, 'member');
  page.state.deleted = [deletedRow('d1', 'Vendors')];
  await page.tab.waitForTimeout(200);
  assert.equal(await page.tab.getByRole('button', { name: /Delete app|Bring back/ }).count(), 0);
  assert.equal(await page.tab.getByRole('region', { name: /Recently deleted/ }).count(), 0);
  assert.equal(page.sent.some((one) => one.path.startsWith('/api/module-installations')), false);
});

test('text typed in the file editor stays when somebody else deletes the app', async () => {
  const page = await open();
  await page.tab.getByRole('button', { name: 'Edit Hiring pipeline' }).click();
  const editor = page.tab.getByRole('textbox', { name: 'Hiring pipeline app file' });
  await editor.fill('{ "mine": true }');
  page.state.modules = [];
  await page.changed();
  await page.tab.getByText('Your text is still here: copy it before you close.').waitFor();
  assert.equal(await editor.inputValue(), '{ "mine": true }');
  assert.equal(await page.tab.getByRole('button', { name: 'Save' }).isDisabled(), true);
});

test('a list of deleted apps that did not load is said; a server that has none is not a failure', async () => {
  const said = 'Some apps did not load, so this list may be incomplete.';
  let status = 404;
  const page = await open((sent) => sent.path === '/api/module-installations/deleted' ? { status, body: { error: 'x' } } : null);
  await page.tab.waitForTimeout(200);
  assert.equal(await page.tab.getByText(said).count(), 0);
  status = 500;
  await page.changed();
  await page.tab.getByText(said).waitFor();
});
