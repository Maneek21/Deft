import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModuleRecordExplorer } from '@/components/modules/module-record-explorer';
import { AuthContext } from '@/lib/auth-context';
import { moduleSortLabels, moduleViewOwnSort, usableModuleSort } from '@/lib/module-saved-views';
import { normalizeModuleManifest, type ModuleField, type ModuleView } from '@/lib/modules';

// What the list of an app's records can be sorted by, with the app Contacts.
const manifest = normalizeModuleManifest(JSON.parse(readFileSync(new URL('../../../../modules/bundled/contacts/deft.module.json', import.meta.url), 'utf8')));
const collection = (key: string) => manifest.collections.find((candidate) => candidate.key === key)!;
const field = (type: ModuleField['type'], multiple = false) => ({ key: 'f', label: 'F', type, multiple }) as ModuleField;

function renderList(key: string, error?: string) {
  const shown = collection(key);
  const nothing = () => {};
  const page = createElement(ModuleRecordExplorer, {
    slug: 'contacts', collection: shown, view: shown.views[0]!, records: [], error, providerInstanceId: 'i', search: '', sort: null, filter: null,
    recordHref: () => '#', onViewChange: nothing, onSearchChange: nothing, onSortChange: nothing, onFilterChange: nothing, onControlsClear: nothing,
  });
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: { user: null, org: null, sessionCacheScope: null } as never }, page));
}

test('an empty list shows its count only when it loaded', () => {
  assert.match(renderList('contacts'), /0 records/);
  const failed = renderList('contacts', 'Could not load records');
  assert.match(failed, /Could not load records/);
  assert.doesNotMatch(failed, /0 records/);
});

function offered(key: string): string[] {
  const html = renderList(key);
  return [...html.matchAll(/<option value="[^"]*:(?:asc|desc)">([^<]*)<\/option>/g)].map((option) => option[1]!);
}

test('each field is sorted in words that fit it, and tags are not offered', () => {
  const people = offered('contacts');
  assert.ok(people.includes('Last contacted (manual) · newest first') && people.includes('Last contacted (manual) · oldest first'), people.join('\n'));
  assert.ok(people.includes('Name · A–Z') && people.includes('Name · Z–A'), people.join('\n'));
  assert.deepEqual(people.filter((choice) => /^Tags/.test(choice)), []);
  const deals = offered('deals');
  assert.ok(deals.includes('Close date · newest first') && deals.some((choice) => / · highest first$/.test(choice)), deals.join('\n'));
  assert.deepEqual(deals.filter((choice) => /undefined|null/.test(choice)), []);
});

test('what the server refuses to sort by is never offered, and is left out of an address', () => {
  const refused = [field('tags'), field('multi_select'), field('relation'), field('resource_ref'), field('member', true)];
  for (const one of refused) {
    assert.equal(moduleSortLabels(one), null, one.type);
    assert.equal(usableModuleSort({ ...collection('contacts'), fields: [one] }, { field: 'f', direction: 'asc' }), undefined, one.type);
  }
  for (const type of ['text', 'number', 'boolean', 'date', 'datetime', 'email', 'url', 'single_select', 'member'] as const) {
    const sort = { field: 'f', direction: 'desc' as const };
    assert.ok(moduleSortLabels(field(type)), type);
    assert.equal(usableModuleSort({ ...collection('contacts'), fields: [field(type)] }, sort), sort, type);
  }
  // A field that a newer version of the app no longer has.
  const gone = { field: 'old_field', direction: 'asc' as const };
  assert.equal(usableModuleSort(collection('contacts'), gone), undefined);
  assert.equal(usableModuleSort(null, gone), gone, 'not known yet');
  assert.ok(usableModuleSort(collection('contacts'), { field: 'created_at', direction: 'asc' }));
  const own = { field: 'updated_at', direction: 'desc' as const };
  assert.equal(usableModuleSort(collection('contacts'), own), own);
  assert.equal(usableModuleSort(null, undefined), undefined);
});

test('only a timeline has an order of its own: by its start field, if a list can be sorted by that', () => {
  const view = { key: 'v', name: 'V', type: 'timeline', fields: [], groupBy: null, startField: 'f', endField: null } as ModuleView;
  const holding = (one: ModuleField) => ({ ...collection('contacts'), fields: [one] });
  assert.deepEqual(moduleViewOwnSort(holding(field('date')), view), { field: 'f', direction: 'asc' });
  assert.deepEqual(moduleViewOwnSort(holding(field('datetime')), view), { field: 'f', direction: 'asc' });
  for (const one of [field('tags'), field('text')]) assert.equal(moduleViewOwnSort(holding(one), { ...view, startField: null }), undefined, 'no date to stand by');
  assert.equal(moduleViewOwnSort(holding(field('tags')), view), undefined, 'what the server refuses to sort by');
  assert.equal(moduleViewOwnSort(holding(field('date')), { ...view, type: 'table' }), undefined);
  assert.equal(moduleViewOwnSort(null, view), undefined);
});
