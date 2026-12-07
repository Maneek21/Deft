import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatModuleRecordCount,
  moduleCollectionListHref,
  moduleListBackHref,
  moduleRecordReturnHrefFromTask,
  moduleRecordHrefWithListContext,
  moduleTaskHrefWithRecordReturn,
  parseModuleListContext,
} from './module-list-context';
import { MODULE_BUILT_IN_CALENDAR_VIEW_KEY } from './modules';

const context = {
  viewKey: 'by_stage',
  savedViewId: null,
  search: 'Taylor Demo',
  filters: [{ field: 'stage', operator: 'eq' as const, value: 'qualified' }],
  sort: { field: 'last_contacted_at', direction: 'desc' as const },
  filtersExplicit: true,
};

test('a record opened from a calendar returns to the same month and date field', () => {
  const calendar = { ...context, viewKey: 'calendar', calendarMonth: '2027-02', calendarField: 'release_at' };
  const listHref = moduleCollectionListHref('people-module', 'contacts', calendar);
  const listQuery = new URL(listHref, 'https://deft.invalid').searchParams;
  assert.equal(listQuery.get('month'), '2027-02');
  assert.equal(listQuery.get('date'), 'release_at');
  assert.deepEqual(parseModuleListContext(listQuery), calendar);

  const recordHref = moduleRecordHrefWithListContext('people-module', 'contacts', 'rec_1', calendar);
  const recordQuery = new URL(recordHref, 'https://deft.invalid').searchParams;
  assert.equal(recordQuery.get('from_month'), '2027-02');
  assert.equal(recordQuery.get('from_date'), 'release_at');
  assert.equal(moduleListBackHref('people-module', 'contacts', recordQuery), listHref);

  // The trip through a linked task keeps them too.
  const viaTask = moduleRecordReturnHrefFromTask(new URL(moduleTaskHrefWithRecordReturn('/tasks?task=t1', recordHref), 'https://deft.invalid').searchParams);
  assert.equal(viaTask, recordHref);

  // The built-in Calendar tab (an app file with no calendar view of its own)
  // comes back as the Calendar too, by both ways back.
  const builtIn = { ...calendar, viewKey: MODULE_BUILT_IN_CALENDAR_VIEW_KEY };
  const builtInList = moduleCollectionListHref('people-module', 'contacts', builtIn);
  assert.equal(new URL(builtInList, 'https://deft.invalid').searchParams.get('view'), 'auto-calendar');
  const builtInRecord = moduleRecordHrefWithListContext('people-module', 'contacts', 'rec_1', builtIn);
  const builtInRecordQuery = new URL(builtInRecord, 'https://deft.invalid').searchParams;
  assert.equal(builtInRecordQuery.get('from_view'), 'auto-calendar');
  assert.equal(moduleListBackHref('people-module', 'contacts', builtInRecordQuery), builtInList);
  assert.equal(
    moduleRecordReturnHrefFromTask(new URL(moduleTaskHrefWithRecordReturn('/tasks?task=t1', builtInRecord), 'https://deft.invalid').searchParams),
    builtInRecord,
  );
  // No other key with a hyphen gets through.
  assert.equal(parseModuleListContext(new URLSearchParams('view=auto-calendars')).viewKey, null);
  assert.equal(parseModuleListContext(new URLSearchParams('view=by-stage')).viewKey, null);

  // A list that is not a calendar carries neither, and bad values are dropped.
  assert.equal(new URL(moduleCollectionListHref('people-module', 'contacts', context), 'https://deft.invalid').searchParams.has('month'), false);
  const bad = parseModuleListContext(new URLSearchParams('month=2027-13&date=__proto__'));
  assert.equal(bad.calendarMonth, undefined);
  assert.equal(bad.calendarField, undefined);
  assert.equal(parseModuleListContext(new URLSearchParams('month=2027-2&date=Release')).calendarMonth, undefined);
});

test('round-trips generic list search, filter, sort, and view state', () => {
  const href = moduleCollectionListHref('people-module', 'contacts', context);
  const query = new URL(href, 'https://deft.invalid').searchParams;

  assert.deepEqual(parseModuleListContext(query), context);
  assert.equal(query.get('q'), 'Taylor Demo');
  assert.equal(query.get('view'), 'by_stage');
});

test('record links carry only an allowlisted collection return context', () => {
  const recordHref = moduleRecordHrefWithListContext('people-module', 'contacts', 'record-1', context);
  const recordUrl = new URL(recordHref, 'https://deft.invalid');

  assert.equal(recordUrl.pathname, '/modules/people-module/contacts/record-1');
  assert.equal(recordUrl.searchParams.get('from_q'), 'Taylor Demo');
  assert.equal(moduleListBackHref('people-module', 'contacts', recordUrl.searchParams), moduleCollectionListHref('people-module', 'contacts', context));
});

test('preserves a saved view whose filters were explicitly cleared', () => {
  const savedContext = {
    ...context,
    viewKey: null,
    savedViewId: 'saved-view-1',
    filters: [],
    sort: undefined,
  };
  const href = moduleCollectionListHref('people-module', 'contacts', savedContext);
  const query = new URL(href, 'https://deft.invalid').searchParams;

  assert.equal(query.get('saved'), 'saved-view-1');
  assert.equal(query.get('filters'), '[]');
  assert.deepEqual(parseModuleListContext(query), savedContext);
});

test('back links ignore arbitrary redirects and malformed return state', () => {
  const params = new URLSearchParams({
    return: 'https://attacker.invalid/steal',
    from_view: '../../settings',
    from_q: 'x'.repeat(501),
    from_filters: JSON.stringify([{ field: 'stage', operator: 'execute', value: 'x' }]),
    from_sort: 'constructor',
    from_direction: 'sideways',
  });

  assert.equal(moduleListBackHref('people-module', 'contacts', params), '/modules/people-module/contacts');
});

test('linked task navigation returns to the record with its collection context intact', () => {
  const recordHref = moduleRecordHrefWithListContext('people-module', 'contacts', 'record-1', context);
  const taskHref = moduleTaskHrefWithRecordReturn('/tasks?task=CRM-5', recordHref);
  const taskUrl = new URL(taskHref, 'https://deft.invalid');

  assert.equal(taskUrl.pathname, '/tasks');
  assert.equal(taskUrl.searchParams.get('task'), 'CRM-5');
  assert.equal(moduleRecordReturnHrefFromTask(taskUrl.searchParams), recordHref);
});

test('task return navigation rejects external, malformed, and over-broad record destinations', () => {
  for (const value of [
    'https://attacker.invalid/steal',
    '//attacker.invalid/steal',
    '/settings',
    '/modules/people-module/contacts/record-1?admin=true',
  ]) {
    assert.equal(moduleRecordReturnHrefFromTask(new URLSearchParams({ module_return: value })), null);
  }
});

test('formats singular and plural record counts', () => {
  assert.equal(formatModuleRecordCount(1, false, false), '1 record');
  assert.equal(formatModuleRecordCount(2, false, false), '2 records');
  assert.equal(formatModuleRecordCount(1, true, true), '1+ records · updating');
});
