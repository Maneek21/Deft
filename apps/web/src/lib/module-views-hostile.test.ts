import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModuleManifest, getModuleCollectionViews, resolveModuleView, MODULE_BUILT_IN_CALENDAR_VIEW_KEY } from './modules';

for (const kind of ['undeclared', 'table', 'calendar', 'undated'] as const) {
  test(`view reachability and unknown-key fallback: ${kind}`, () => {
    const manifest = normalizeModuleManifest({
      schema_version: '1', id: 'test.hostile.views', slug: 'hostile-views', name: 'Views', version: '1.0.0',
      collections: [{ key: 'items', name: 'Items', fields: [
        { key: 'name', label: 'Name', type: 'text' },
        ...(kind === 'undated' ? [] : [{ key: 'day', label: 'Day', type: 'date' }]),
      ], ...(kind === 'table' ? { views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }] }
        : kind === 'calendar' ? { views: [{ key: 'dates', name: 'Dates', type: 'calendar', date_field: 'day', fields: ['name'] }] } : {}) }],
    });
    const collection = manifest.collections[0]!;
    const views = getModuleCollectionViews(collection);
    const calendars = views.filter(v => v.type === 'calendar');
    assert.equal(calendars.length, kind === 'undated' ? 0 : 1);
    assert.equal(views.some(v => v.key === MODULE_BUILT_IN_CALENDAR_VIEW_KEY), kind === 'undeclared' || kind === 'table');
    assert.equal(resolveModuleView(manifest, collection, 'missing').key, views[0]!.key);
    for (const view of views) assert.equal(resolveModuleView(manifest, collection, view.key).key, view.key);
    if (kind === 'undeclared' || kind === 'undated') {
      assert.equal(views[0]!.type, 'table');
      assert.equal(resolveModuleView(manifest, collection).type, 'table');
    }
    if (kind === 'calendar') assert.equal(calendars[0]!.key, 'dates');
  });
}
