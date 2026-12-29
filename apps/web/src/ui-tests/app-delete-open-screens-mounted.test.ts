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
