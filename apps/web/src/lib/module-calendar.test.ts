import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODULE_QUERY_FILTER_LIMIT,
  MODULE_QUERY_REQUEST_FILTER_LIMIT,
  ModuleRecordQueryRequestSchema,
} from '@deft/shared/modules';
import {
  getModuleCalendarFields,
  getModuleCollectionViews,
  MODULE_BUILT_IN_CALENDAR_VIEW_KEY,
  normalizeModuleManifest,
  resolveModuleView,
  type ModuleField,
} from './modules';
import { buildModuleSavedViewConfig } from './module-saved-views';
import {
  bucketModuleCalendarRecords,
  formatModuleCalendarMonth,
  isModuleCalendarMonth,
  moduleCalendarCurrentMonth,
  moduleCalendarGridDays,
  moduleCalendarMonthOf,
  moduleCalendarRangeFilters,
  moduleCalendarRecordDay,
  moduleCalendarReschedulePayload,
  moduleCalendarUndatedQuery,
  shiftModuleCalendarDay,
  shiftModuleCalendarMonth,
  type ModuleCalendarZone,
} from './module-calendar';

// A fixed UTC+05:30 viewer: late-evening UTC instants fall on the next local day.
const OFFSET_MINUTES = 330;
const zone: ModuleCalendarZone = {
  dayOf: (iso) => new Date(Date.parse(iso) + OFFSET_MINUTES * 60_000).toISOString().slice(0, 10),
  timeOf: (iso) => new Date(Date.parse(iso) + OFFSET_MINUTES * 60_000).toISOString().slice(11, 16),
  instantOf: (dayKey, time) => new Date(Date.parse(`${dayKey}T${time}:00Z`) - OFFSET_MINUTES * 60_000).toISOString(),
};

const recordOn = { key: 'record_on', label: 'Recording date', type: 'date' } as ModuleField;
const releaseAt = { key: 'release_at', label: 'Release', type: 'datetime' } as ModuleField;

function episodes(views: unknown[]) {
  return normalizeModuleManifest({
    schema_version: '1',
    id: 'ing.deft.example.show',
    slug: 'example-show',
    version: '1.0.0',
    name: 'Show planner',
    collections: [{
      key: 'episodes',
      name: 'Episodes',
      singular_name: 'Episode',
      search: { title_field: 'title', subtitle_fields: [], fields: ['title'] },
      fields: [
        { key: 'title', label: 'Title', type: 'text', required: true },
        { key: 'status', label: 'Status', type: 'single_select', options: [{ value: 'idea', label: 'Idea' }, { value: 'out', label: 'Out' }] },
        { key: 'record_on', label: 'Recording date', type: 'date' },
        { key: 'release_at', label: 'Release', type: 'datetime' },
        { key: 'edit_by', label: 'Edit by', type: 'date' },
      ],
      views,
    }],
  }).collections[0]!;
}

test('a month grid is six Sunday-first weeks that cover the month', () => {
  const days = moduleCalendarGridDays('2026-12');
  assert.equal(days.length, 42);
  assert.equal(days[0], '2026-11-29');
  assert.equal(days[2], '2026-12-01');
  assert.equal(days[41], '2027-01-09');
  // February of a leap year, starting on a Sunday-less week.
  assert.equal(moduleCalendarGridDays('2028-02')[0], '2028-01-30');
  assert.ok(moduleCalendarGridDays('2028-02').includes('2028-02-29'));
  assert.deepEqual(moduleCalendarGridDays('2026-13'), []);
  assert.deepEqual(moduleCalendarGridDays('not-a-month'), []);
});

test('months and days shift across year ends without leaving the calendar', () => {
  assert.equal(shiftModuleCalendarMonth('2026-12', 1), '2027-01');
  assert.equal(shiftModuleCalendarMonth('2026-01', -1), '2025-12');
  assert.equal(shiftModuleCalendarMonth('2026-05', 0), '2026-05');
  assert.equal(shiftModuleCalendarMonth('0001-01', -1), '0001-01');
  assert.equal(shiftModuleCalendarDay('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftModuleCalendarDay('2028-03-01', -1), '2028-02-29');
  assert.equal(isModuleCalendarMonth('2026-12'), true);
  assert.equal(isModuleCalendarMonth('2026-00'), false);
  assert.equal(isModuleCalendarMonth('2026-12-01'), false);
  assert.equal(isModuleCalendarMonth(202612), false);
  assert.equal(moduleCalendarMonthOf('2026-12-07'), '2026-12');
  assert.equal(moduleCalendarMonthOf('2026-02-30'), null);
  assert.equal(formatModuleCalendarMonth('2026-12', 'en-US'), 'December 2026');
});

test('a date field loads the grid by calendar day; a datetime field by the viewer’s day boundaries', () => {
  assert.deepEqual(moduleCalendarRangeFilters(recordOn, '2026-12', zone), [
    { field: 'record_on', operator: 'gte', value: '2026-11-29' },
    { field: 'record_on', operator: 'lte', value: '2027-01-09' },
  ]);
  assert.deepEqual(moduleCalendarRangeFilters(releaseAt, '2026-12', zone), [
    { field: 'release_at', operator: 'gte', value: '2026-11-28T18:30:00.000Z' },
    { field: 'release_at', operator: 'lt', value: '2027-01-09T18:30:00.000Z' },
  ]);
  assert.deepEqual(moduleCalendarRangeFilters({ key: 'title', type: 'text' }, '2026-12', zone), []);
  assert.deepEqual(moduleCalendarRangeFilters(recordOn, 'nope', zone), []);
});

test('saving a calendar keeps the date it is showing by', () => {
  const collection = episodes([
    { key: 'dates', name: 'Dates', type: 'calendar', fields: ['title'], date_field: 'record_on', date_fields: ['record_on', 'release_at', 'edit_by'] },
  ]);
  const view = collection.views.find((candidate) => candidate.key === 'dates')!;
  const startField = (calendarField?: string | null) => {
    const config = buildModuleSavedViewConfig({ collection, view, filters: [], ...(calendarField === undefined ? {} : { calendarField }) });
    return config.type === 'timeline' ? config.start_field : config.type;
  };
  // A personal view cannot be a calendar, so it is saved as a timeline from that date.
  assert.equal(startField('edit_by'), 'edit_by');
  assert.equal(startField('release_at'), 'release_at');
  // Nothing chosen: the view's own date field, as before.
  assert.equal(startField(), 'record_on');
  assert.equal(startField(null), 'record_on');
  // A choice that is not a date field of this record type is ignored.
  assert.equal(startField('status'), 'record_on');
  assert.equal(startField('nope'), 'record_on');
});

test('a calendar opens on the viewer\u2019s month, not the browser\u2019s', () => {
  // 02:00 UTC on 1 January: already January in Kolkata, still 31 December in Los Angeles.
  const now = new Date('2027-01-01T02:00:00.000Z');
  const offsetZone = (minutes: number) => ({
    dayOf: (iso: string) => new Date(Date.parse(iso) + minutes * 60_000).toISOString().slice(0, 10),
  });
  assert.equal(moduleCalendarCurrentMonth(offsetZone(330), now), '2027-01');
  assert.equal(moduleCalendarCurrentMonth(offsetZone(-480), now), '2026-12');
  // The month it opens on is the month of the day it highlights.
  assert.equal(moduleCalendarCurrentMonth(zone, now), moduleCalendarMonthOf(zone.dayOf(now.toISOString())));
  assert.equal(isModuleCalendarMonth(moduleCalendarCurrentMonth(zone)), true);
});

test('the list of records with no date runs the list\u2019s filters against the list\u2019s calendar day', () => {
  // A relative-date filter ("next 7 days") is refused by the server without a calendar day.
  const list = {
    search: 'harbour',
    filters: [{ field: 'due_on', operator: 'date_relative' as const, value: 'next_7_days' }],
    today: '2026-12-07',
  };
  const query = moduleCalendarUndatedQuery(recordOn, list);
  assert.deepEqual(query, {
    search: 'harbour',
    filters: [
      { field: 'due_on', operator: 'date_relative', value: 'next_7_days' },
      { field: 'record_on', operator: 'is_empty', value: true },
    ],
    today: '2026-12-07',
  });
  assert.equal(ModuleRecordQueryRequestSchema.safeParse({
    module_id: 'community.deft.contacts',
    collection_key: 'contacts',
    ...query,
  }).success, true);
  // The month range is not part of it, and the list's own filters are left as they were.
  assert.equal(list.filters.length, 1);
});

test('a calendar with a full quick filter still fits in one query', () => {
  // A quick filter may hold 16 predicates; the calendar adds its date range to them.
  const quickFilter = Array.from({ length: MODULE_QUERY_FILTER_LIMIT }, () => (
    { field: 'record_on', operator: 'is_empty' as const, value: false }
  ));
  for (const field of [recordOn, releaseAt]) {
    const filters = [...quickFilter, ...moduleCalendarRangeFilters(field, '2026-12', zone)];
    assert.equal(filters.length, MODULE_QUERY_REQUEST_FILTER_LIMIT);
    assert.equal(ModuleRecordQueryRequestSchema.safeParse({
      module_id: 'community.deft.contacts',
      collection_key: 'contacts',
      filters,
      sort: { field: field.key, direction: 'asc' },
    }).success, true);
  }
});

test('records land on the day of the chosen date field, in the viewer’s timezone', () => {
  const records = [
    { id: 'a', data: { title: 'Pilot', record_on: '2026-12-03', release_at: '2026-12-10T20:00:00Z' } },
    { id: 'b', data: { title: 'Two', record_on: '2026-12-03' } },
    { id: 'c', data: { title: 'No dates' } },
    { id: 'd', data: { title: 'Bad', record_on: '2026-02-30', release_at: 'soon' } },
    { id: 'e', data: { title: 'Far', record_on: '2027-06-01' } },
  ];
  const days = moduleCalendarGridDays('2026-12');
  const byRecording = bucketModuleCalendarRecords(records, recordOn, days, zone);
  assert.deepEqual(byRecording.byDay.get('2026-12-03')?.map((record) => record.id), ['a', 'b']);
  assert.deepEqual(byRecording.outside.map((record) => record.id), ['c', 'd', 'e']);

  // 20:00 UTC on the 10th is 01:30 on the 11th for this viewer.
  const byRelease = bucketModuleCalendarRecords(records, releaseAt, days, zone);
  assert.deepEqual(byRelease.byDay.get('2026-12-11')?.map((record) => record.id), ['a']);
  assert.equal(byRelease.byDay.get('2026-12-10')?.length, 0);
  assert.deepEqual(byRelease.outside.map((record) => record.id), ['b', 'c', 'd', 'e']);

  assert.equal(moduleCalendarRecordDay({ data: { record_on: 20261203 } }, recordOn, zone), null);
  assert.equal(moduleCalendarRecordDay({ data: { release_at: '2026-12-10T20:00:00Z' } }, { key: 'release_at', type: 'text' }, zone), null);
});

test('rescheduling changes the day only: a datetime keeps its time of day', () => {
  const record = { revision: 4, data: { record_on: '2026-12-03', release_at: '2026-12-10T20:00:00Z' } };
  assert.deepEqual(moduleCalendarReschedulePayload(record, recordOn, '2026-12-08', 'digest', 'key-1', zone), {
    patch: { record_on: '2026-12-08' },
    unset_fields: [],
    expected_revision: 4,
    expected_manifest_digest: 'digest',
    idempotency_key: 'key-1',
  });
  // Local 01:30 on the 11th moves to local 01:30 on the 15th.
  assert.deepEqual(
    moduleCalendarReschedulePayload(record, releaseAt, '2026-12-15', 'digest', 'key-2', zone)?.patch,
    { release_at: '2026-12-14T20:00:00.000Z' },
  );
  // Seconds and milliseconds travel with the record.
  assert.deepEqual(
    moduleCalendarReschedulePayload({ revision: 2, data: { release_at: '2026-12-10T20:07:45.123Z' } }, releaseAt, '2026-12-15', 'digest', 'key-3', zone)?.patch,
    { release_at: '2026-12-14T20:07:45.123Z' },
  );
  // Same day, no date, an impossible day, or a field that is not a date: nothing to send.
  assert.equal(moduleCalendarReschedulePayload(record, recordOn, '2026-12-03', 'digest', 'key', zone), null);
  assert.equal(moduleCalendarReschedulePayload(record, releaseAt, '2026-12-11', 'digest', 'key', zone), null);
  assert.equal(moduleCalendarReschedulePayload({ revision: 1, data: {} }, recordOn, '2026-12-08', 'digest', 'key', zone), null);
  assert.equal(moduleCalendarReschedulePayload(record, recordOn, '2026-02-30', 'digest', 'key', zone), null);
  assert.equal(moduleCalendarReschedulePayload(record, { key: 'record_on', type: 'text' }, '2026-12-08', 'digest', 'key', zone), null);
});

test('a declared calendar view names its dates; the built-in one offers every date field', () => {
  const declared = episodes([
    { key: 'all', name: 'All', type: 'table', fields: ['title', 'status'] },
    { key: 'schedule', name: 'Schedule', type: 'calendar', fields: ['title', 'status'], date_field: 'release_at', date_fields: ['record_on', 'release_at'] },
  ]);
  assert.deepEqual(getModuleCollectionViews(declared).map((view) => view.key), ['all', 'schedule']);
  const schedule = getModuleCollectionViews(declared)[1]!;
  assert.deepEqual(getModuleCalendarFields(declared, schedule).options.map((field) => field.key), ['record_on', 'release_at']);
  assert.equal(getModuleCalendarFields(declared, schedule).initial?.key, 'release_at');

  const builtIn = episodes([{ key: 'all', name: 'All', type: 'table', fields: ['title', 'status'] }]);
  const views = getModuleCollectionViews(builtIn);
  assert.deepEqual(views.map((view) => view.key), ['all', MODULE_BUILT_IN_CALENDAR_VIEW_KEY]);
  assert.deepEqual(getModuleCalendarFields(builtIn, views[1]!).options.map((field) => field.key), ['record_on', 'release_at', 'edit_by']);
  assert.equal(getModuleCalendarFields(builtIn, views[1]!).initial?.key, 'record_on');
  assert.deepEqual(views[1]!.fields, ['title', 'status']);
});

test('the built-in calendar never becomes the default view, and a record type without dates gets none', () => {
  const onlyForm = episodes([{ key: 'add', name: 'Add', type: 'form', fields: ['title'] }]);
  assert.deepEqual(getModuleCollectionViews(onlyForm).map((view) => view.type), ['table', 'calendar']);
  const manifest = normalizeModuleManifest({
    schema_version: '1', id: 'ing.deft.example.plain', slug: 'example-plain', version: '1.0.0', name: 'Plain',
    collections: [{
      key: 'notes', name: 'Notes', singular_name: 'Note',
      search: { title_field: 'title', subtitle_fields: [], fields: ['title'] },
      fields: [{ key: 'title', label: 'Title', type: 'text', required: true }],
      views: [{ key: 'all', name: 'All', type: 'table', fields: ['title'] }],
    }],
  });
  assert.deepEqual(getModuleCollectionViews(manifest.collections[0]!).map((view) => view.type), ['table']);
  assert.equal(resolveModuleView(manifest, manifest.collections[0]!, MODULE_BUILT_IN_CALENDAR_VIEW_KEY).key, 'all');
});
