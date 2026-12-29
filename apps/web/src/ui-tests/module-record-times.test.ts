import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModuleRecordExplorer } from '@/components/modules/module-record-explorer';
import { AuthContext } from '@/lib/auth-context';
import { formatModuleRecordFieldValue, initialModuleRecordValues, moduleRecordPayload, normalizeModuleManifest } from '@/lib/modules';
import { resolveSampleDate } from '@/lib/sample-dates';
import { getUserTimezone, setUserTimezone } from '@/lib/time';

const APP = { schema_version: '1', id: 'test.slots', slug: 'slots', version: '1.0.0', name: 'Slots' };

test('a time is shown, edited, saved and put on a timeline in the zone the person chose, not in that of the browser', () => {
  const before = getUserTimezone();
  try {
    // One of the two is not the zone of whoever runs this.
    for (const [zone, clock, shown, day] of [['Asia/Tokyo', '2027-03-01T08:00', /8:00/, /Mar 1, 2027/], ['America/Los_Angeles', '2027-02-28T15:00', /3:00/, /Feb 28, 2027/]] as const) {
      setUserTimezone(zone);
      const collection = normalizeModuleManifest({ ...APP, collections: [{ key: 'slots', name: 'Slots', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'at', label: 'At', type: 'datetime' }], search: { title_field: 'name', fields: ['name'] }, views: [{ key: 'order', name: 'In order', type: 'timeline', fields: ['name'], start_field: 'at' }] }] }).collections[0]!;
      const at = '2027-02-28T23:00:00.000Z';
      const record = { id: 'r', resourceId: 'r', collectionKey: 'slots', data: { name: 'Doors open', at }, relations: [], members: [], revision: 1, createdAt: null, updatedAt: null };
      assert.match(formatModuleRecordFieldValue(record, collection.fields[1]!), shown, zone);
      const values = initialModuleRecordValues(collection, record);
      assert.equal(values.at, clock, zone);
      assert.equal(moduleRecordPayload(collection, values).at, at, zone);
      // A saved time that is sent again names its zone: it stays that moment, to the second.
      assert.equal(moduleRecordPayload(collection, { at: '2027-02-28T23:00:45Z' }).at, '2027-02-28T23:00:45.000Z', zone);
      const nothing = () => {};
      const html = renderToStaticMarkup(createElement(AuthContext.Provider, { value: { user: null, org: null, sessionCacheScope: null } as never }, createElement(ModuleRecordExplorer, {
        slug: 'slots', collection, view: collection.views[0]!, records: [record], providerInstanceId: 'i', search: '', sort: null, filter: null,
        recordHref: () => '#', onViewChange: nothing, onSearchChange: nothing, onSortChange: nothing, onFilterChange: nothing, onControlsClear: nothing,
      })));
      assert.match(html, day, zone);
      // The samples of a starter are made in the same zone, so 09:00 there is 9:00 here.
      const doors = resolveSampleDate('today+12T09:00', '2027-02-16');
      assert.match(formatModuleRecordFieldValue({ ...record, data: { at: doors } }, collection.fields[1]!), /9:00/, zone);
    }
    // 02:30 is skipped on this day in Berlin: the form saves the hour after it, and does not fail.
    setUserTimezone('Europe/Berlin');
    const collection = normalizeModuleManifest({ ...APP, collections: [{ key: 'slots', name: 'Slots', fields: [{ key: 'at', label: 'At', type: 'datetime' }] }] }).collections[0]!;
    assert.equal(moduleRecordPayload(collection, { at: '2027-03-28T02:30' }).at, '2027-03-28T01:30:00.000Z');
  } finally {
    setUserTimezone(before);
  }
});
