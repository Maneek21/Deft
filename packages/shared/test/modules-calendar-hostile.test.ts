import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSupportedDeftModuleManifest } from '../src/modules.js';

function manifest(version: string, view: Record<string, unknown>) {
  return { schema_version: version, id: 'test.hostile.calendar', slug: 'hostile-calendar', name: 'Calendar test', version: '1.0.0', collections: [{
    key: 'items', name: 'Items', fields: [
      { key: 'name', label: 'Name', type: 'text', required: true }, { key: 'day', label: 'Day', type: 'date' }, { key: 'at', label: 'At', type: 'datetime' },
    ], search: { title_field: 'name', fields: ['name'] }, views: [{ key: 'month', name: 'Month', type: 'calendar', fields: ['name'], ...view }],
  }] };
}
for (const version of ['1', '2']) {
  test(`calendar references cannot escape date fields in schema ${version}`, () => {
    assert.doesNotThrow(() => parseSupportedDeftModuleManifest(manifest(version, { date_field: 'day' })));
    for (const view of [
      {}, { date_field: 'absent' }, { date_field: 'name' }, { date_field: 'day', date_fields: [] },
      { date_field: 'day', date_fields: ['at'] }, { date_field: 'day', date_fields: ['day', 'day'] },
      { date_field: 'day', date_fields: ['day', 'missing'] }, { date_field: 'day', date_fields: ['day', 'name'] },
    ]) assert.throws(() => parseSupportedDeftModuleManifest(manifest(version, view)), JSON.stringify(view));
    const old = manifest(version, {});
    old.collections[0]!.views = [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }];
    assert.doesNotThrow(() => parseSupportedDeftModuleManifest(old));
  });
}

