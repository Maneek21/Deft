/** The list of an app's records: the relative date filter (its export is in module-csv-export-db.test.ts). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DeftModuleManifest } from '@deft/shared/modules';
import { closeDb } from '../src/lib/db.js';
import { MODULE_OPERATION_DESCRIPTIONS } from '../src/lib/module-tool-descriptions.js';
import { createModuleRecord, humanModuleActor, installModuleFromManifest } from '../src/lib/module-service.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropAppRecords } from './fixtures/app-records.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const MANIFEST: DeftModuleManifest = {
  schema_version: '1', id: 'workspace.visits', slug: 'visits', version: '1.0.0', name: 'Visits',
  collections: [{
    key: 'visits', name: 'Visits',
    fields: [{ key: 'title', label: 'Title', type: 'text', required: true }, { key: 'due_on', label: 'Due on', type: 'date', required: false }],
    search: { title_field: 'title', subtitle_fields: [], fields: ['title'] },
  }],
} as DeftModuleManifest;
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let app: Hono;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Visits');
  const owner = await ws.person('Olive Owner', 'owner');
  const actor = humanModuleActor({ orgId: ws.orgId, userId: owner, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(actor, MANIFEST, { source: 'sideloaded' });
  for (const due of ['2026-01-30', '2026-01-31', '2026-02-01', '2026-02-28', '2026-03-01', '2026-03-02', '2026-03-03', null]) {
    await createModuleRecord(actor, {
      module_id: installed.module_id, collection_key: 'visits', data: { title: due ?? 'No date', ...(due ? { due_on: due } : {}) }, relations: {},
      expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID(),
    });
  }
  app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: owner, org_id: ws.orgId, role: 'owner', email: 'o@test.invalid', name: 'Olive' }); await next(); });
  app.route('/api/modules', moduleRoutes);
});

after(async () => {
  if (ws) { await dropAppRecords(ws); await ws.drop(); }
  await closeDb();
});

const post = (path: string, body: unknown) => app.request(`/api/modules/visits/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const NEXT_30 = [{ field: 'due_on', operator: 'date_relative', value: 'next_30_days' }];

test('next 30 days is today and the 29 days after, at the end of a month and for people a day apart', options, async () => {
  // The same moment: still 31 January in Los Angeles, already 1 February in Auckland. The person's own day is sent.
  for (const [today, expected] of [
    ['2026-01-31', ['2026-01-31', '2026-02-01', '2026-02-28', '2026-03-01']],
    ['2026-02-01', ['2026-02-01', '2026-02-28', '2026-03-01', '2026-03-02']],
  ] as const) {
    for (const zone of ['America/Los_Angeles', 'Pacific/Auckland']) {
      await ws.run(sql`UPDATE orgs SET timezone = ${zone} WHERE id = ${ws.orgId}`);
      const response = await post('records/query', { collection_key: 'visits', filters: NEXT_30, today, sort: { field: 'due_on', direction: 'asc' } });
      assert.equal(response.status, 200);
      const { records } = await response.json() as { records: Array<{ data: { title: string } }> };
      assert.deepEqual(records.map((record) => record.data.title), expected, `${today} in ${zone}`);
    }
  }
  assert.equal((await post('records/query', { collection_key: 'visits', filters: NEXT_30 })).status, 400, 'the day is needed');
  assert.equal((await post('records/query', { collection_key: 'visits', filters: [{ ...NEXT_30[0], value: 'next_31_days' }], today: '2026-01-31' })).status, 400);
});

test('a saved view keeps next 30 days, not the days it stood for', options, async () => {
  const response = await post('saved-views', { collection_key: 'visits', name: 'Coming up', config: { type: 'table', fields: ['title'], filters: NEXT_30 } });
  assert.equal(response.status, 201);
  const listed = await (await app.request('/api/modules/visits/saved-views?collection_key=visits')).json() as { views: Array<{ config: { filters: unknown } }> };
  assert.deepEqual(listed.views[0]!.config.filters, NEXT_30);
});

test('agents are told every relative period, and that they send the day', () => {
  const told = MODULE_OPERATION_DESCRIPTIONS.module_record_query;
  for (const word of ['date_relative', 'past', 'today', 'next_7_days', 'next_30_days']) assert.ok(told.includes(word), word);
});
