import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// A list of an app's records, left for one record and opened again after that record was saved or archived. The real
// hooks and cache in Chromium; the API keeps the records.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript(`import { useState } from 'react';
import { useAuth } from '@/lib/auth-context';
import { refreshModuleCaches, useModuleRecords } from '@/hooks/use-modules';
function List({ slug, name = slug, filters = [] }) {
  const { records, isLoading, loadMore, nextCursor } = useModuleRecords(slug, 'people', { search: '', filters, today: '2026-12-01' });
  // What the page around it does while it loads: it renders again.
  const [, again] = useState(0);
  if (!window.__again) { window.__again = true; queueMicrotask(() => again(1)); }
  window.__shown = (window.__shown ?? []).concat([records.map((record) => record.data.role)]);
  return <>
    <ul aria-label={name}>{isLoading ? <li>Loading</li> : records.map((record) => <li key={record.id}>{record.data.role}</li>)}</ul>
    {nextCursor && <button onClick={loadMore}>More of {name}</button>}
  </>;
}
function Page() {
  const { user, sessionCacheScope } = useAuth();
  const [open, setOpen] = useState('list');
  window.__go = (to) => { window.__again = false; window.__shown = []; setOpen(to); };
  window.__refresh = () => refreshModuleCaches('contacts');
  if (!user || !sessionCacheScope) return null;
  if (open === 'filtered') return <List key="f" slug="contacts" name="buyers" filters={[{ field: 'role', operator: 'eq', value: 'Buyer' }]} />;
  return open === 'record' ? <p>One record</p> : <>
    <List slug="contacts" /><List slug="contacts-archive" />{open === 'twice' && <List slug="contacts" name="beside" />}
  </>;
}`, '<Page />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

async function lists(pageSize = 50) {
  const roles = new Map<string, string>([['r1', 'Buyer'], ['r2', 'Chef']]);
  const page = await openPage(browser, script, '/modules/contacts/people', ({ path, body }) => {
    const slug = /^\/api\/modules\/([^/]+)\/records\/query$/.exec(path)?.[1];
    if (!slug) return null;
    const shown = slug === 'contacts' ? [...roles] : [['z1', 'Kept']] as [string, string][];
    const wanted = body.filters.length ? shown.filter(([, role]) => role === body.filters[0].value) : shown;
    const from = Number(body.cursor ?? 0);
    const next = from + pageSize < wanted.length ? String(from + pageSize) : null;
    return { body: { records: wanted.slice(from, from + pageSize).map(([id, role]) => ({ id, collection_key: 'people', revision: 1, data: { role } })), next_cursor: next } };
  });
  const rows = (slug = 'contacts') => page.tab.getByRole('list', { name: slug, exact: true }).getByRole('listitem').allInnerTexts();
  const go = async (to: string) => {
    await page.tab.evaluate((where: string) => (window as any).__go(where), to);
    if (to !== 'record') return;
    // The list is off the page, as it is long before someone has saved a record.
    await page.tab.getByText('One record').waitFor();
    await page.tab.waitForTimeout(50);
  };
  const asked = (slug: string) => page.sent.filter((one) => one.path === `/api/modules/${slug}/records/query`).length;
  await page.tab.getByText('Buyer').waitFor();
  await page.tab.getByText('Kept').waitFor();
  return { ...page, roles, rows, go, asked, refresh: () => page.tab.evaluate(() => (window as any).__refresh()) };
}

for (const [what, change, now] of [
  ['saved', (roles: Map<string, string>) => roles.set('r1', 'Head of buying'), ['Head of buying', 'Chef']],
  ['archived', (roles: Map<string, string>) => roles.delete('r1'), ['Chef']],
] as const) {
  test(`a list left for a record shows it as ${what} when it is opened again, and never the old value`, async () => {
    const { tab, roles, rows, go, refresh } = await lists();
    await go('record');
    change(roles);
    await refresh();
    await go('list');
    await tab.getByRole('list', { name: 'contacts', exact: true }).getByText('Chef').waitFor();
    assert.deepEqual(await rows(), now);
    assert.equal(await tab.evaluate(() => (window as any).__shown.some((shown: string[]) => shown.includes('Buyer'))), false);
  });
}

test('an open list is refreshed in place, and the lists of other apps are left alone', async () => {
  const { tab, roles, rows, go, asked, refresh } = await lists();
  roles.set('r1', 'Head of buying');
  await tab.evaluate(() => { (window as any).__shown = []; });
  const others = asked('contacts-archive');
  await refresh();
  await tab.getByText('Head of buying').waitFor();
  assert.deepEqual(await rows(), ['Head of buying', 'Chef']);
  assert.equal(await tab.evaluate(() => (window as any).__shown.some((shown: string[]) => shown.length === 0)), false, 'it does not empty meanwhile');
  assert.equal(asked('contacts-archive'), others);
  await go('record');
  await refresh();
  await go('list');
  assert.deepEqual(await rows('contacts-archive'), ['Kept'], 'still there at once');
});

const everShown = (tab: any, role: string) => tab.evaluate((old: string) => (window as any).__shown.some((shown: string[]) => shown.includes(old)), role);

test('a record brought back from the archive is in the list when it is opened again', async () => {
  const { tab, roles, rows, go, refresh } = await lists();
  await go('record');
  roles.delete('r1');
  await refresh();
  await go('list');
  await tab.getByText('Chef').waitFor();
  assert.deepEqual(await rows(), ['Chef']);
  await go('record');
  roles.set('r1', 'Buyer');
  await refresh();
  await go('list');
  await tab.getByText('Chef').waitFor();
  assert.deepEqual((await rows()).sort(), ['Buyer', 'Chef']);
});

test('a list of more than one page is right on each page, open or opened again', async () => {
  const { tab, roles, rows, go, refresh } = await lists(1);
  await tab.getByRole('button', { name: 'More of contacts' }).click();
  await tab.getByText('Chef').waitFor();
  roles.set('r1', 'Head of buying').set('r2', 'Head chef');
  await refresh();
  await tab.getByText('Head chef').waitFor();
  assert.deepEqual(await rows(), ['Head of buying', 'Head chef']);
  await go('record');
  roles.set('r2', 'Cook');
  await refresh();
  await go('list');
  await tab.getByText('Head of buying').waitFor();
  const more = tab.getByRole('button', { name: 'More of contacts' });
  if (await more.count()) await more.click();
  await tab.getByText('Cook').waitFor();
  assert.deepEqual(await rows(), ['Head of buying', 'Cook']);
  assert.equal(await everShown(tab, 'Head chef'), false);
});

test('a filtered list drops a record that no longer fits, and shows one that fits now', async () => {
  const { tab, roles, rows, go, refresh } = await lists();
  await go('filtered');
  await tab.getByText('Buyer').waitFor();
  assert.deepEqual(await rows('buyers'), ['Buyer']);
  await go('record');
  roles.set('r1', 'Head of buying').set('r2', 'Buyer').set('r3', 'Buyer');
  await refresh();
  await go('filtered');
  await tab.getByText('Buyer').first().waitFor();
  assert.deepEqual(await rows('buyers'), ['Buyer', 'Buyer']);
  await go('list');
  await tab.getByText('Head of buying').waitFor();
  assert.deepEqual(await rows(), ['Head of buying', 'Buyer', 'Buyer']);
});

test('a list shown twice does not empty when one of the two has been closed', async () => {
  const { tab, roles, rows, go, refresh } = await lists();
  await go('twice');
  await tab.getByRole('list', { name: 'beside' }).getByText('Chef').waitFor();
  await go('list');
  await tab.getByRole('list', { name: 'beside' }).waitFor({ state: 'detached' });
  await tab.evaluate(() => { (window as any).__shown = []; });
  roles.set('r1', 'Head of buying');
  await refresh();
  await tab.getByText('Head of buying').waitFor();
  assert.deepEqual(await rows(), ['Head of buying', 'Chef']);
  assert.equal(await tab.evaluate(() => (window as any).__shown.some((shown: string[]) => shown.length === 0)), false);
});
