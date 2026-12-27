import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { normalizeModuleManifest } from './modules';
import {
  MODULE_RELATIVE_DATE_CHOICES,
  buildModuleSavedViewConfig,
  resolveModuleViewLayoutKey,
  moduleFieldFilterToQuery,
  modulePersonalViewHref,
  moduleQueryFilterToFieldFilter,
  moduleSavedViewToView,
  normalizeModuleSavedViewsResponse,
} from './module-saved-views';
import type { ModuleCollection } from './modules';
import { MODULE_RELATIVE_DATE_PERIODS } from '@deft/shared/modules';
import { parseModuleListContext, moduleListParams } from './module-list-context';
import { moduleTaskCalendarDay } from './module-task-links';
import { getUserTimezone, setUserTimezone } from './time';

test('saving and reopening the CRM pipeline preserves its currency summary', () => {
  const manifest = normalizeModuleManifest(JSON.parse(readFileSync(new URL('../../../../modules/bundled/contacts/deft.module.json', import.meta.url), 'utf8')));
  const deals = manifest.collections.find((candidate) => candidate.key === 'deals')!;
  const pipeline = deals.views.find((candidate) => candidate.key === 'pipeline')!;
  const config = buildModuleSavedViewConfig({ collection: deals, view: pipeline, filters: [{ field: 'stage', operator: 'eq', value: 'lead' }] });
  const saved = normalizeModuleSavedViewsResponse({ views: [{ id: 'saved', installation_id: 'install', module_id: 'com.deft.contacts', collection_key: 'deals', owner_user_id: 'owner', name: 'My leads', config }] })[0]!;
  assert.deepEqual(moduleSavedViewToView(saved).summary, pipeline.summary);
  assert.equal(resolveModuleViewLayoutKey(moduleSavedViewToView(saved), deals.views), 'pipeline');
  assert.equal(resolveModuleViewLayoutKey(moduleSavedViewToView(saved), [
    { ...pipeline, key: 'alternate-pipeline', fields: ['name', 'stage'] },
    pipeline,
  ]), 'pipeline');
});

const collection: ModuleCollection = {
  key: 'entries',
  name: 'Entries',
  singularName: 'Entry',
  description: null,
  titleField: 'name',
  subtitleFields: [],
  fields: [
    { key: 'name', label: 'Name', type: 'text', required: true, description: null, options: [], multiple: false, targetCollection: null, targetModuleId: null, targetResourceType: null },
    { key: 'active', label: 'Active', type: 'boolean', required: false, description: null, options: [], multiple: false, targetCollection: null, targetModuleId: null, targetResourceType: null },
    {
      key: 'status', label: 'Status', type: 'single_select', required: false, description: null, multiple: false, targetCollection: null, targetModuleId: null, targetResourceType: null,
      options: [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }],
    },
    { key: 'owner', label: 'Owner', type: 'member', required: false, description: null, options: [], multiple: false, targetCollection: null, targetModuleId: null, targetResourceType: null },
    { key: 'starts_at', label: 'Starts at', type: 'datetime', required: false, description: null, options: [], multiple: false, targetCollection: null, targetModuleId: null, targetResourceType: null },
  ],
  views: [],
};

test('normalizes only complete personal saved-view envelopes', () => {
  const views = normalizeModuleSavedViewsResponse({ views: [{
    id: 'view-1',
    installation_id: 'installation-1',
    module_id: 'community.example',
    collection_key: 'entries',
    owner_user_id: 'user-1',
    name: 'Open entries',
    config: {
      type: 'board',
      fields: ['name', 'status'],
      filters: [{ field: 'status', operator: 'eq', value: 'open' }],
      group_by: 'status',
    },
    created_at: '2026-08-18T00:00:00.000Z',
    updated_at: '2026-08-18T00:00:00.000Z',
  }, { id: 'broken' }] });
  assert.equal(views.length, 1);
  assert.equal(views[0]?.ownerUserId, 'user-1');
  assert.deepEqual(moduleSavedViewToView(views[0]!), {
    key: 'personal:view-1',
    name: 'Open entries',
    type: 'board',
    fields: ['name', 'status'],
    groupBy: 'status',
    startField: null,
    endField: null,
  });
});

test('converts supported field controls to typed server filters', () => {
  assert.deepEqual(moduleFieldFilterToQuery(collection, { fieldKey: 'owner', value: '__empty__' }), [{ field: 'owner', operator: 'is_empty', value: true }]);
  assert.deepEqual(moduleQueryFilterToFieldFilter(collection, [{ field: 'owner', operator: 'is_empty', value: false }]), { fieldKey: 'owner', value: '__present__' });
  assert.deepEqual(moduleFieldFilterToQuery(collection, { fieldKey: 'active', value: 'false' }), [
    { field: 'active', operator: 'eq', value: false },
  ]);
  assert.deepEqual(moduleFieldFilterToQuery(collection, { fieldKey: 'status', value: 'open' }), [
    { field: 'status', operator: 'eq', value: 'open' },
  ]);
  assert.deepEqual(moduleFieldFilterToQuery(collection, { fieldKey: 'status', value: 'unknown' }), []);
  assert.deepEqual(
    moduleQueryFilterToFieldFilter(collection, [{ field: 'active', operator: 'eq', value: true }]),
    { fieldKey: 'active', value: 'true' },
  );
});

test('captures current board and timeline state as valid personal configs', () => {
  const board = buildModuleSavedViewConfig({
    collection,
    view: { key: 'board', name: 'Board', type: 'board', fields: ['name', 'status'], groupBy: 'status', startField: null, endField: null },
    filter: { fieldKey: 'status', value: 'open' },
    sort: { fieldKey: 'name', direction: 'asc' },
  });
  assert.deepEqual(board, {
    type: 'board',
    fields: ['name', 'status'],
    filters: [{ field: 'status', operator: 'eq', value: 'open' }],
    sort: { field: 'name', direction: 'asc' },
    group_by: 'status',
  });

  const timeline = buildModuleSavedViewConfig({
    collection,
    view: { key: 'timeline', name: 'Timeline', type: 'timeline', fields: ['name', 'starts_at'], groupBy: null, startField: 'starts_at', endField: null },
    filter: null,
    sort: null,
  });
  assert.deepEqual(timeline, {
    type: 'timeline',
    fields: ['name', 'starts_at'],
    filters: [],
    start_field: 'starts_at',
  });
});

test('builds canonical encoded personal-view URLs', () => {
  assert.equal(
    modulePersonalViewHref('example module', 'open/items', 'mine & active'),
    '/modules/example%20module/open%2Fitems?saved=mine%20%26%20active',
  );
});

test('saved closing-date presets preserve relative intent rather than a fixed calendar day', () => {
  const manifest = normalizeModuleManifest(JSON.parse(readFileSync(new URL('../../../../modules/bundled/contacts/deft.module.json', import.meta.url), 'utf8')));
  const deals = manifest.collections.find((candidate) => candidate.key === 'deals')!;
  const pipeline = deals.views.find((candidate) => candidate.key === 'pipeline')!;
  const preset = pipeline.quickFilters!.find((candidate) => candidate.key === 'closing_week')!;
  const config = buildModuleSavedViewConfig({ collection: deals, view: pipeline, filters: preset.filters });
  const saved = normalizeModuleSavedViewsResponse({ views: [{ id: 'relative', installation_id: 'install', module_id: 'com.deft.contacts', collection_key: 'deals', owner_user_id: 'owner', name: 'Closing soon', config }] })[0]!;
  assert.deepEqual(saved.config.filters, preset.filters);
  assert.equal(saved.config.filters[1]!.value, 'next_7_days');
});

test('a date field is narrowed by each relative period, and the choice survives the address and a saved view', () => {
  const dated: ModuleCollection = { ...collection, fields: [...collection.fields,
    { ...collection.fields[0]!, key: 'due_on', label: 'Due on', type: 'date' }, { ...collection.fields[0]!, key: 'seen_at', label: 'Seen at', type: 'datetime' }] };
  assert.deepEqual([...MODULE_RELATIVE_DATE_PERIODS], ['past', 'today', 'next_7_days', 'next_30_days']);
  assert.deepEqual(MODULE_RELATIVE_DATE_CHOICES.map((choice) => choice.value), [...MODULE_RELATIVE_DATE_PERIODS], 'the page offers what the server knows');
  for (const value of MODULE_RELATIVE_DATE_PERIODS) {
    const filters = moduleFieldFilterToQuery(dated, { fieldKey: 'due_on', value });
    assert.deepEqual(filters, [{ field: 'due_on', operator: 'date_relative', value }]);
    assert.deepEqual(moduleQueryFilterToFieldFilter(dated, filters), { fieldKey: 'due_on', value });
    const params = moduleListParams({ viewKey: 'all', savedViewId: null, search: '', filters, sort: undefined, filtersExplicit: true });
    assert.deepEqual(parseModuleListContext(params).filters, filters);
  }
  assert.deepEqual(moduleFieldFilterToQuery(dated, { fieldKey: 'due_on', value: 'next_90_days' }), []);
  assert.deepEqual(moduleFieldFilterToQuery(dated, { fieldKey: 'seen_at', value: 'next_30_days' }), [], 'only a date without a time');
});

test('the calendar day a relative period starts on is the day where the person is, also at the end of a month', () => {
  const instant = new Date('2026-01-31T20:00:00Z');
  const before = getUserTimezone();
  try {
    setUserTimezone('America/Los_Angeles');
    assert.equal(moduleTaskCalendarDay(instant), '2026-01-31');
    setUserTimezone('Pacific/Auckland');
    assert.equal(moduleTaskCalendarDay(instant), '2026-02-01');
  } finally {
    setUserTimezone(before);
  }
});
