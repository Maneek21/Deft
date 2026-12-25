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
function List({ slug }) {
  const { records, isLoading } = useModuleRecords(slug, 'people', { search: '', filters: [], today: '2026-12-01' });
  // What the page around it does while it loads: it renders again.
  const [, again] = useState(0);
  if (!window.__again) { window.__again = true; queueMicrotask(() => again(1)); }
  window.__shown = (window.__shown ?? []).concat([records.map((record) => record.data.role)]);
  return <ul aria-label={slug}>{isLoading ? <li>Loading</li> : records.map((record) => <li key={record.id}>{record.data.role}</li>)}</ul>;
}
function Page() {
  const { user, sessionCacheScope } = useAuth();
  const [open, setOpen] = useState('list');
  window.__go = (to) => { window.__again = false; window.__shown = []; setOpen(to); };
  window.__refresh = () => refreshModuleCaches('contacts');
  if (!user || !sessionCacheScope) return null;
  return open === 'list' ? <><List slug="contacts" /><List slug="contacts-archive" /></> : <p>One record</p>;
}`, '<Page />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

async function lists() {
  const roles = new Map<string, string>([['r1', 'Buyer'], ['r2', 'Chef']]);
  const page = await openPage(browser, script, '/modules/contacts/people', ({ path }) => {
    const slug = /^\/api\/modules\/([^/]+)\/records\/query$/.exec(path)?.[1];
    if (!slug) return null;
    const shown = slug === 'contacts' ? [...roles] : [['z1', 'Kept']] as [string, string][];
    return { body: { records: shown.map(([id, role]) => ({ id, collection_key: 'people', revision: 1, data: { role } })), next_cursor: null } };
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
  await page.tab.getByText('Chef').waitFor();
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
