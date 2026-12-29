import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript, type Reply, type Sent } from './real-page';

// Screens that are open while their app is deleted somewhere else: what they still offer, and what they say.
let browser: any;
let record = '';
let task = '';
let reminders = '';
const HEAR = `import { getSocket } from '@/lib/socket';
import { useModuleRealtime } from '@/hooks/use-modules';
window.hear = (event, payload) => getSocket(localStorage.getItem('deft-access-token')).listeners(event).forEach((listener) => listener(payload));
const Live = () => { useModuleRealtime(); return null; };
`;
before(async () => {
  [browser, record, task, reminders] = await Promise.all([
    launch(),
    pageScript(`${HEAR}import RecordPage from '@/app/(app)/modules/[slug]/[collectionKey]/[recordId]/page';`, '<><Live /><RecordPage /></>'),
    pageScript(`${HEAR}import { TaskModuleRecordLinks } from '@/components/task-module-record-links';`, '<TaskModuleRecordLinks taskId="t1" canEdit />'),
    pageScript(`${HEAR}import { AppDateReminders } from '@/components/apps/app-date-reminders';`, '<><Live /><AppDateReminders slug="clients" /></>'),
  ]);
});
after(async () => { await browser?.close(); });

const clients = { id: 'i-clients', slug: 'clients', module_id: 'org.example.clients', source: 'sideloaded', enabled: true, agent_access: 'none', active_version_id: 'v1', manifest_digest: 'sha256:a', owning_app_installation_id: null,
  manifest: { schema_version: '2', id: 'org.example.clients', slug: 'clients', version: '1.0.0', name: 'Clients', collections: [{ key: 'rows', name: 'Rows', singular_name: 'Row',
    fields: [{ key: 'title', label: 'Title', type: 'text', required: true }, { key: 'due', label: 'Due', type: 'date' }], views: [{ key: 'all', name: 'All', type: 'table', fields: ['title'] }] }] } };
const GONE = { status: 404, body: { error: 'App not found', code: 'MODULE_NOT_FOUND' } };
const changed = (tab: any) => tab.evaluate(() => (window as any).hear('module:changed', { change: 'deleted' }));
const until = async (tab: any, met: () => boolean) => { for (let tries = 0; tries < 250 && !met(); tries += 1) await tab.waitForTimeout(20); assert.equal(met(), true); };

async function followUp(answer: (sent: Sent) => Reply = () => null) {
  const state = { deleted: false };
  const page = await openPage(browser, record, '/modules/clients/rows/r1', (one) => {
    const own = answer(one);
    if (own) return own;
    if (one.path === '/api/projects') return { body: [{ id: 'p1', name: 'Sales' }] };
    if (one.path === '/api/modules') return { body: { modules: state.deleted ? [] : [clients] } };
    if (one.path.startsWith('/api/modules/clients') && state.deleted) return GONE;
    if (one.path === '/api/modules/clients') return { body: { module: clients } };
    if (/\/records\/r1$/.test(one.path)) return { body: { record: { id: 'r1', resource_id: 'module_record:r1', collection_key: 'rows', revision: 1, data: { title: 'First' } } } };
    return null;
  }, { slug: 'clients', collectionKey: 'rows', recordId: 'r1' });
  const { tab, sent } = page;
  await tab.getByRole('button', { name: 'Add follow-up' }).click();
  const title = tab.getByRole('textbox', { name: 'Task title' });
  await title.fill('Call them on Monday');
  return {
    tab, state, title, posts: () => sent.filter((one) => one.method === 'POST' && one.path.startsWith('/api/tasks')).map((one) => one.path),
    /** As Enter in a field does, whatever the button says. */
    submit: async () => { await tab.evaluate(() => { document.querySelector('#module-followup-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await tab.waitForTimeout(100); },
  };
}

test('a follow-up makes no task while the app is gone, and can be made when it is back', async () => {
  const { tab, state, title, posts, submit } = await followUp();
  const create = tab.getByRole('button', { name: 'Create follow-up' });
  await tab.waitForFunction(() => (document.querySelector('[aria-label="Project"]') as HTMLSelectElement)?.value === 'p1');
  assert.equal(await create.isEnabled(), true);
  state.deleted = true;
  await changed(tab);
  await tab.getByText(/What you typed is still here\./).waitFor();
  assert.equal(await create.isDisabled(), true);
  await submit();
  assert.deepEqual(posts(), []);
  assert.equal(await title.inputValue(), 'Call them on Monday');
  state.deleted = false;
  await changed(tab);
  await tab.getByText(/What you typed is still here\./).waitFor({ state: 'detached' });
  assert.equal(await create.isEnabled(), true);
});

test('a link that failed is not tried again while the app is gone', async () => {
  const { tab, state, posts, submit } = await followUp(({ method, path }) => method !== 'POST' ? null
    : path === '/api/tasks' ? { body: { id: 't9' } } : path === '/api/tasks/t9/module-records' ? { status: 500, body: { error: 'x' } } : null);
  await tab.getByRole('button', { name: 'Create follow-up' }).click();
  const retry = tab.getByRole('button', { name: 'Retry linking' });
  await retry.waitFor();
  await tab.waitForFunction(() => !(document.querySelector('[form="module-followup-form"]') as HTMLButtonElement).disabled);
  state.deleted = true;
  await changed(tab);
  await tab.getByText(/What you typed is still here\./).waitFor();
  assert.equal(await retry.isDisabled(), true);
  await submit();
  assert.deepEqual(posts(), ['/api/tasks', '/api/tasks/t9/module-records']);
});

const found = { modules: [{ id: 'module_record:c1', title: 'Acme', module_name: 'Clients', collection_name: 'Rows', snippet: null }] };
async function search(answer: (nth: number) => Reply | Promise<Reply>) {
  let searches = 0;
  const { tab } = await openPage(browser, task, '/tasks', ({ path }) => path === '/api/search' ? answer(searches += 1) : path === '/api/tasks/t1/module-records' ? { body: { links: [], next_offset: null } } : null);
  await tab.getByRole('button', { name: 'Attach' }).click();
  await tab.getByRole('textbox', { name: 'Search app records' }).fill('Ac');
  return { tab, searches: () => searches, offer: tab.getByRole('button', { name: /Acme/ }) };
}

test('an open search for app records is run again when an app is deleted or brought back', async () => {
  let deleted = false;
  const { tab, offer } = await search(() => ({ body: deleted ? { modules: [] } : found }));
  await offer.waitFor();
  deleted = true;
  await changed(tab);
  await offer.waitFor({ state: 'detached' });
  assert.equal(await tab.getByRole('textbox', { name: 'Search app records' }).inputValue(), 'Ac');
  deleted = false;
  await changed(tab);
  await offer.waitFor();
});

test('a search that was asked before an app was deleted does not win over the one after it', async () => {
  let let_go = () => {};
  const { tab, searches, offer } = await search((nth) => nth === 1 ? new Promise((done) => { let_go = () => done({ body: found }); }) : { body: { modules: [] } });
  await until(tab, () => searches() === 1);
  await changed(tab);
  await until(tab, () => searches() === 2);
  await tab.getByText('No matching records.').waitFor();
  let_go();
  await tab.waitForTimeout(150);
  assert.equal(await offer.count(), 0);
});
