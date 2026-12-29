import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript, type Sent } from './real-page';

// What is open while an app is deleted or brought back somewhere else, or while the connection was lost: every place
// that shows something of the app reads it again. The server says it as `module:changed` without a slug.
let browser: any;
let record = '';
let workspace = '';
let task = '';
let inbox = '';
let reminders = '';
const HEAR = `import { getSocket } from '@/lib/socket';
import { useModuleRealtime, useInstalledModules } from '@/hooks/use-modules';
window.hear = (event, payload) => {
  const socket = window.heard ??= getSocket(localStorage.getItem('deft-access-token'));
  // There is no server here: its own attempts end, and the test alone says when the connection is lost and back.
  socket.connect = () => socket;
  socket.disconnect();
  socket.listeners(event).forEach((listener) => listener(payload));
};
// The sidebar, which is beside every page: the apps by name, and one listener for all of them.
const Sidebar = () => { useModuleRealtime(); const { modules } = useInstalledModules(); return <nav aria-label="Apps">{modules.map((module) => <p key={module.id}>{module.manifest.name}</p>)}</nav>; };
`;
before(async () => {
  [browser, record, workspace, task, inbox, reminders] = await Promise.all([
    launch(),
    pageScript(`${HEAR}import RecordPage from '@/app/(app)/modules/[slug]/[collectionKey]/[recordId]/page';`, '<><Sidebar /><RecordPage /></>'),
    pageScript(`${HEAR}import { ModuleWorkspace } from '@/components/modules/module-workspace';`, '<><Sidebar /><ModuleWorkspace /></>'),
    pageScript(`${HEAR}import { TaskModuleRecordLinks } from '@/components/task-module-record-links';`, '<TaskModuleRecordLinks taskId="t1" canEdit />'),
    pageScript(`${HEAR}import { useAttention } from '@/hooks/use-attention';
import { useInboxCount } from '@/hooks/use-inbox-count';
const Inbox = () => { const { items } = useAttention({ lane: 'needs_you', state: 'open' }); const { count } = useInboxCount(); return <main><p>Badge {count}</p>{items.map((item) => <p key={item.id}>{item.title}</p>)}</main>; };`, '<Inbox />'),
    pageScript(`${HEAR}import { AppDateReminders } from '@/components/apps/app-date-reminders';`, '<><Sidebar /><AppDateReminders slug="clients" /></>'),
  ]);
});
after(async () => { await browser?.close(); });

const manifest = (slug: string, name: string, fields: unknown[] = []) => ({ schema_version: '2', id: `org.example.${slug}`, slug, version: '1.0.0', name,
  collections: [{ key: 'rows', name: 'Rows', singular_name: 'Row', fields: [{ key: 'title', label: 'Title', type: 'text', required: true }, ...fields], views: [{ key: 'all', name: 'All', type: 'table', fields: ['title'] }] }] });
const installed = (slug: string, name: string, fields?: unknown[]) => ({ id: `i-${slug}`, slug, module_id: `org.example.${slug}`, source: 'sideloaded', enabled: true, agent_access: 'none', active_version_id: 'v1', manifest_digest: 'sha256:a', owning_app_installation_id: null, manifest: manifest(slug, name, fields) });
const invoices = installed('invoices', 'Invoice desk', [{ key: 'company', label: 'Billed to', type: 'resource_ref', target: { module_id: 'org.example.clients', resource_type: 'rows' } }]);
const clients = installed('clients', 'Clients');
const ref = { schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: 'i-clients' }, resource_type: 'rows', resource_id: 'c1' };
const GONE = { status: 404, body: { error: 'App not found', code: 'MODULE_NOT_FOUND' } };

/** Two apps; the invoices link to a client. `deleted`: the clients app is gone. */
const server = (state: { deleted: boolean }) => ({ path }: Sent) => {
  if (path === '/api/modules') return { body: { modules: state.deleted ? [invoices] : [invoices, clients] } };
  if (state.deleted && path.startsWith('/api/modules/clients')) return GONE;
  if (path === '/api/modules/invoices') return { body: { module: invoices } };
  if (path === '/api/modules/clients') return { body: { module: clients } };
  // Without an answer the page would ask again by itself.
  if (path === '/api/modules/invoices/saved-views') return { body: { views: [] } };
  if (/\/resource-relations\/company$/.test(path)) return { body: { relation: { revision: 1, items: [state.deleted ? { state: 'unavailable', ref } : { state: 'available', ref, resource: { schema_version: 'deft.resource_safe_projection.v1', ref, label: 'Acme', href: '/modules/clients/rows/c1' } }] } } };
  if (/\/records(\/query)?$/.test(path)) return { body: { records: [{ id: 'r1', collection_key: 'rows', revision: 1, data: { title: state.deleted ? 'First, alone' : 'First' } }], next_cursor: null } };
  if (/\/records\/r1$/.test(path)) return { body: { record: { id: 'r1', resource_id: 'module_record:r1', collection_key: 'rows', revision: 1, data: { title: 'First' } } } };
  return null;
};
const changed = (tab: any) => tab.evaluate(() => (window as any).hear('module:changed', { change: 'deleted' }));
const reconnected = (tab: any) => tab.evaluate(() => { (window as any).hear('disconnect', 'transport close'); (window as any).hear('presence:init', {}); });

for (const [how, happens] of [['the event', changed], ['a lost connection', reconnected]] as const) {
  test(`after ${how}: the record of another app that links to it, and the sidebar`, async () => {
    const state = { deleted: false };
    const { tab } = await openPage(browser, record, '/modules/invoices/rows/r1', server(state), { slug: 'invoices', collectionKey: 'rows', recordId: 'r1' });
    await tab.getByRole('link', { name: /Acme/ }).waitFor();
    const nav = tab.getByRole('navigation', { name: 'Apps' });
    await nav.getByText('Clients').waitFor();
    state.deleted = true;
    await happens(tab);
    await tab.getByText('Not available').waitFor();
    await nav.getByText('Clients').waitFor({ state: 'detached' });
    state.deleted = false;
    await happens(tab);
    await tab.getByRole('link', { name: /Acme/ }).waitFor();
    await nav.getByText('Clients').waitFor();
  });

  test(`after ${how}: the list of another app`, async () => {
    const state = { deleted: false };
    const { tab } = await openPage(browser, workspace, '/modules/invoices/rows?view=all', server(state), { slug: 'invoices', collectionKey: 'rows' });
    await tab.getByText('First', { exact: true }).first().waitFor();
    state.deleted = true;
    await happens(tab);
    await tab.getByText('First, alone').first().waitFor();
  });

  test(`after ${how}: the app records on a task`, async () => {
    const link = (id: string, title: string) => ({ edge_id: `e-${id}`, record_id: id, resource_id: `module_record:${id}`, title, module_name: 'Clients', module_slug: 'clients', collection_name: 'Rows', collection_key: 'rows', url: `/modules/clients/rows/${id}`, created_at: '2026-12-01T10:00:00.000Z' });
    let links: unknown[] | null = [link('c1', 'Acme'), link('c2', 'Birch')];
    const { tab, sent } = await openPage(browser, task, '/tasks', ({ path }) => path !== '/api/tasks/t1/module-records' ? null : links ? { body: { links, next_offset: null } } : { status: 500, body: {} });
    await tab.getByRole('link', { name: /Birch/ }).waitFor();
    const reads = () => sent.filter((one) => one.path === '/api/tasks/t1/module-records').length;
    links = null;
    await happens(tab);
    for (let tries = 0; tries < 300 && reads() < 2; tries += 1) await tab.waitForTimeout(20);
    assert.equal(reads(), 2);
    await tab.waitForTimeout(100);
    assert.equal(await tab.getByRole('link').count(), 2, 'a read that failed takes nothing away');
    links = [link('c1', 'Acme')];
    await happens(tab);
    await tab.getByRole('link', { name: /Birch/ }).waitFor({ state: 'detached' });
    assert.equal(await tab.getByRole('link', { name: /Acme/ }).count(), 1);
  });

  test(`after ${how}: the Inbox and its number`, async () => {
    let waiting = 1;
    const { tab } = await openPage(browser, inbox, '/inbox', ({ path, query }) => path !== '/api/attention' ? path === '/api/agent/actions/pending' ? { body: { actions: [] } } : null
      : { body: { items: waiting && !query.count_only ? [{ id: 'a1', title: 'Add a client?', lane: 'needs_you' }] : [], counts: { needs_you: { count: waiting, unseen: waiting }, updates: { count: 0, unseen: 0 } }, next_cursor: null } });
    await tab.getByText('Add a client?').waitFor();
    await tab.getByText('Badge 1').waitFor();
    waiting = 0;
    await happens(tab);
    await tab.getByText('Add a client?').waitFor({ state: 'detached' });
    await tab.getByText('Badge 0').waitFor();
  });
}

// The connection was lost before the page opened, too: its failed attempts count.
const neverConnected = (tab: any) => tab.evaluate(() => { (window as any).hear('connect_error', new Error('no server')); (window as any).hear('connect_error', new Error('no server')); (window as any).hear('presence:init', {}); });
for (const [how, happens] of [['a lost connection', reconnected], ['a page that opened without one', neverConnected]] as const) {
  test(`after ${how} everything is read once`, async () => {
    const answers = server({ deleted: false });
    const item = { id: 'a1', title: 'Add a client?', lane: 'needs_you' };
    const [list, box] = await Promise.all([
      openPage(browser, workspace, '/modules/invoices/rows?view=all', answers, { slug: 'invoices', collectionKey: 'rows' }),
      openPage(browser, inbox, '/inbox', ({ path, query }) => path === '/api/agent/actions/pending' ? { body: { actions: [] } } : path !== '/api/attention' ? null
        : { body: { items: query.count_only ? [] : [item], counts: { needs_you: { count: 1, unseen: 1 }, updates: { count: 0, unseen: 0 } }, next_cursor: null } }),
    ]);
    await list.tab.getByText('First', { exact: true }).first().waitFor();
    await box.tab.getByText('Add a client?').waitFor();
    // The pages are done with opening once neither has asked for anything for a second.
    for (let had = -1; had !== list.sent.length + box.sent.length;) {
      had = list.sent.length + box.sent.length;
      await list.tab.waitForTimeout(1_000);
    }
    const [before, boxBefore] = [list.sent.length, box.sent.length];
    await Promise.all([happens(list.tab), happens(box.tab)]);
    // Longer than the time that such reads are spread over.
    await list.tab.waitForTimeout(5_000);
    const reads = (sent: Sent[], from: number) => sent.slice(from).map(({ path, query }) => `${path}${query.count_only ? ' count' : ''}`).sort();
    const again = reads(list.sent, before);
    assert.ok(again.includes('/api/modules') && again.some((path) => /\/records(\/query)?$/.test(path)), again.join(', '));
    assert.deepEqual(again, [...new Set(again)]);
    const inboxAgain = reads(box.sent, boxBefore);
    assert.ok(inboxAgain.includes('/api/attention'), inboxAgain.join(', '));
    assert.deepEqual(inboxAgain, [...new Set(inboxAgain)]);
  });
}

test('an open list of the app says that it is gone, and leads to Apps', async () => {
  const state = { deleted: false };
  const { tab } = await openPage(browser, workspace, '/modules/clients/rows?view=all', server(state), { slug: 'clients', collectionKey: 'rows' });
  await tab.getByText('First', { exact: true }).first().waitFor();
  state.deleted = true;
  await changed(tab);
  await tab.getByRole('heading', { name: 'This app is not here' }).waitFor();
  assert.equal(await tab.getByRole('link', { name: 'Go to Apps' }).getAttribute('href'), '/settings/apps');
  state.deleted = false;
  await changed(tab);
  await tab.getByText('First', { exact: true }).first().waitFor();
});

test('text typed into a form of the app stays until the form is closed', async () => {
  const state = { deleted: false };
  const { tab } = await openPage(browser, record, '/modules/clients/rows/r1', server(state), { slug: 'clients', collectionKey: 'rows', recordId: 'r1' });
  await tab.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const form = tab.getByRole('dialog');
  await form.getByRole('textbox', { name: /Title/ }).fill('Typed by hand');
  state.deleted = true;
  await changed(tab);
  await form.getByText('This app is not there any more. Nothing can be saved. What you typed is still here.').waitFor();
  assert.equal(await form.getByRole('textbox', { name: /Title/ }).inputValue(), 'Typed by hand');
});

test('a follow-up that is being written stays too', async () => {
  const state = { deleted: false };
  const { tab } = await openPage(browser, record, '/modules/clients/rows/r1', server(state), { slug: 'clients', collectionKey: 'rows', recordId: 'r1' });
  await tab.getByRole('button', { name: 'Add follow-up' }).click();
  const title = tab.getByRole('textbox', { name: 'Task title' });
  await title.fill('Call them on Monday');
  state.deleted = true;
  await changed(tab);
  await tab.getByText('This app is not there any more. Nothing can be saved. What you typed is still here.').waitFor();
  assert.equal(await title.inputValue(), 'Call them on Monday');
  await tab.getByRole('button', { name: 'Cancel' }).click();
  await tab.getByRole('heading', { name: 'This app is not here' }).waitFor();
});

test('rows that are being imported stay', async () => {
  const state = { deleted: false };
  const { tab } = await openPage(browser, workspace, '/modules/clients/rows?view=all', server(state), { slug: 'clients', collectionKey: 'rows' });
  await tab.getByText('Tools & saved views').click();
  await tab.getByRole('button', { name: 'Import CSV' }).click();
  await tab.getByLabel('CSV file').setInputFiles({ name: 'rows.csv', mimeType: 'text/csv', buffer: Buffer.from('Title\nAcme\n') });
  const cell = tab.getByRole('textbox', { name: 'Row 1, Title' });
  await cell.fill('Acme by hand');
  state.deleted = true;
  await changed(tab);
  await tab.getByText('This app is not there any more. Nothing can be saved. Your rows are still here.').waitFor();
  assert.equal(await cell.inputValue(), 'Acme by hand');
});

test('the reminders page says that the app is gone, after an open form is closed', async () => {
  const state = { deleted: false };
  const dated = installed('clients', 'Clients', [{ key: 'due', label: 'Due', type: 'date' }]);
  const { tab } = await openPage(browser, reminders, '/settings/apps/reminders/clients', (sent) => {
    if (sent.path === '/api/auth/me') return { body: { user: { id: 'ada', name: 'Ada', email: 'ada@example.test', timezone: 'Europe/Paris', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } } };
    if (state.deleted) return server(state)(sent);
    if (sent.path === '/api/modules/clients/date-reminders') return { body: { reminders: [], people: [{ id: 'ada', name: 'Ada' }], max: 20 } };
    return sent.path === '/api/modules/clients' ? { body: { module: dated } } : server(state)(sent);
  });
  await tab.getByRole('button', { name: 'Add a reminder' }).click();
  state.deleted = true;
  await changed(tab);
  await tab.getByText('What you chose is still here.').waitFor();
  await tab.getByRole('button', { name: 'Cancel' }).click();
  await tab.getByRole('heading', { name: 'This app is not here' }).waitFor();
});
