import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript, type Sent } from './real-page';

// A record that links to a record of another app: choosing one, and what is said of one that cannot be opened.
// The real component in Chromium; the API answers as routes/modules.ts does.
let browser: any;
let picker = '';
let company = '';
before(async () => {
  browser = await launch();
  picker = await pageScript(`import { ModuleResourceRelations } from '@/components/modules/module-resource-relations';
import { normalizeModuleManifest } from '@/lib/modules';
const target = { module_id: 'com.deft.contacts', resource_type: 'companies' };
const manifest = normalizeModuleManifest({ schema_version: '2', id: 'org.example.invoices', slug: 'invoices', version: '1.0.0', name: 'Invoice desk',
  collections: [{ key: 'invoices', name: 'Invoices', singular_name: 'Invoice', fields: [
    { key: 'number', label: 'Number', type: 'text', required: true },
    { key: 'company', label: 'Billed to', type: 'resource_ref', target, multiple: location.search.includes('many') }] }] });`,
  '<ModuleResourceRelations slug="invoices" collection={manifest.collections[0]} recordId="inv-1" canWrite />');
  company = await pageScript(`import { ModuleIncomingRecords } from '@/components/modules/module-incoming-records';
import { normalizeModuleManifest, normalizeModuleRecordResponse } from '@/lib/modules';
const manifest = normalizeModuleManifest({ schema_version: '1', id: 'com.deft.contacts', slug: 'contacts', version: '1.0.0', name: 'Contacts',
  collections: [{ key: 'companies', name: 'Companies', singular_name: 'Company', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }] }] });
const record = normalizeModuleRecordResponse({ record: { id: 'c1', collection_key: 'companies', revision: 1, data: { name: 'Acme' } } });`,
  '<main><p>Acme</p><ModuleIncomingRecords installedModule={{ slug: "contacts", manifest }} collection={manifest.collections[0]} record={record} canWrite /></main>');
});
after(async () => { await browser?.close(); });

const ref = (id: string) => ({ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: 'contacts-1' }, resource_type: 'companies', resource_id: id });
const resource = (n: number) => ({ schema_version: 'deft.resource_safe_projection.v1', ref: ref(`c${n}`), label: `Company ${String(n).padStart(3, '0')}`, href: `/modules/contacts/companies/c${n}` });
const linked = (n: number) => ({ state: 'available', ref: ref(`c${n}`), resource: resource(n) });
const closed = (n: number) => ({ state: 'unavailable', ref: ref(`c${n}`) });
const PATH = '/api/modules/invoices/records/inv-1/resource-relations/company';

/** 150 companies behind the API, which gives 25 at a time and searches in all of them. */
async function open(items: unknown[], many = false) {
  const saved: Sent[] = [];
  let query = '';
  const page = await openPage(browser, picker, `/modules/invoices/invoices/inv-1${many ? '?many' : ''}`, (sent) => {
    if (sent.path === `${PATH}/options`) {
      const found = Array.from({ length: 150 }, (_, n) => resource(n + 1)).filter((one) => one.label.toLowerCase().includes(query.toLowerCase()));
      return { body: { options: found.slice(0, 25), has_more: found.length > 25 } };
    }
    if (sent.path !== PATH) return null;
    if (sent.method === 'PUT') saved.push(sent);
    return { body: { relation: { revision: 1, items } } };
  });
  const type = async (text: string) => { query = text; await page.tab.getByRole('textbox', { name: 'Search Billed to' }).fill(text); };
  return { ...page, saved, type };
}

test('the first page is short and says so; a later company is found by name, stays chosen and is saved', async () => {
  const { tab, saved, type } = await open([linked(120)]);
  await tab.getByRole('button', { name: 'Edit' }).click();
  await tab.getByText('Showing the first 25. Search to find others.').waitFor();
  assert.equal(await tab.getByRole('button', { name: /^Company/ }).count(), 25);
  const chosen = tab.getByRole('list', { name: 'Billed to: chosen' });
  assert.match(await chosen.innerText(), /Company 120/, 'the one already linked is named, though it is not on the first page');
  await type('company 101');
  const found = tab.getByRole('button', { name: 'Company 101', exact: true });
  await found.waitFor();
  assert.equal(await tab.getByText('Showing the first').count(), 0);
  await found.focus();
  await tab.keyboard.press('Space');
  assert.equal(await found.getAttribute('aria-pressed'), 'true');
  await type('company 003');
  await tab.getByRole('button', { name: 'Company 003', exact: true }).waitFor();
  assert.match(await chosen.innerText(), /Company 101/);
  await tab.getByRole('button', { name: 'Save' }).click();
  await tab.getByRole('button', { name: 'Edit' }).waitFor();
  assert.deepEqual(saved[0]!.body.refs, [ref('c101')]);
});

test('what cannot be opened is one "Not available", with no name and no number, and can be taken away', async () => {
  const { tab, saved } = await open([linked(1), closed(2), closed(3)], true);
  await tab.getByText('Not available').waitFor();
  assert.equal(await tab.getByText('Not available').count(), 1);
  await tab.getByRole('button', { name: 'Edit' }).click();
  const remove = tab.getByRole('button', { name: 'Remove Not available' });
  await remove.waitFor();
  assert.equal(await remove.count(), 1);
  await remove.focus();
  await tab.keyboard.press('Enter');
  assert.equal(await tab.getByRole('textbox', { name: 'Search Billed to' }).evaluate((box: Element) => box === document.activeElement), true, 'focus is not lost with the button');
  await tab.getByRole('button', { name: 'Save' }).click();
  await tab.getByRole('button', { name: 'Edit' }).waitFor();
  assert.deepEqual(saved[0]!.body.refs, [ref('c1')]);
});

const incoming = (n: number) => ({ id: `e${n}`, title: `INV-${n}`, app_name: 'Invoice desk', record_type: 'Invoice', field_label: 'Billed to', href: `/modules/invoices/invoices/i${n}` });
const LINKS = '/api/modules/contacts/records/c1/incoming-links';

test('the page of a company lists what links to it from other apps, as links, a page at a time', async () => {
  let pages = 0;
  const { tab } = await openPage(browser, company, '/modules/contacts/companies/c1', ({ path }) => path !== LINKS ? null
    : { body: (pages += 1) === 1 ? { links: [incoming(1), incoming(2)], next_cursor: 'more' } : { links: [incoming(1), incoming(2), incoming(3)].slice(pages > 2 ? 2 : 0), next_cursor: pages > 2 ? null : 'more' } });
  const section = tab.getByRole('region', { name: 'Linked from other apps' });
  const first = section.getByRole('link', { name: /INV-1/ });
  await first.waitFor();
  assert.equal(await first.getAttribute('href'), '/modules/invoices/invoices/i1');
  assert.match(await first.innerText(), /Invoice desk · Invoice · Billed to/);
  await section.getByRole('button', { name: 'Load more links' }).click();
  await section.getByRole('link', { name: /INV-3/ }).waitFor();
});

test('with nothing to show the page says nothing; a failure can be tried again', async () => {
  const { tab, sent } = await openPage(browser, company, '/modules/contacts/companies/c1', ({ path }) => path === LINKS ? { body: { links: [], next_cursor: null } } : null);
  await tab.getByText('Acme').waitFor();
  while (!sent.some((one) => one.path === LINKS)) await tab.waitForTimeout(20);
  await tab.waitForTimeout(100);
  assert.equal(await tab.getByText('Linked from').count(), 0);

  let broken = true;
  const second = await openPage(browser, company, '/modules/contacts/companies/c1', ({ path }) => path !== LINKS ? null
    : broken ? { status: 500, body: { error: 'App request failed', code: 'INTERNAL_ERROR' } } : { body: { links: [incoming(1)], next_cursor: null } });
  await second.tab.getByRole('alert').getByText('Links from other apps could not be loaded.').waitFor();
  broken = false;
  await second.tab.getByRole('button', { name: 'Try again' }).click();
  await second.tab.getByRole('link', { name: /INV-1/ }).waitFor();
});
