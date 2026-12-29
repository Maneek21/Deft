/**
 * A request to make a task with a link to a record keeps the record's title on
 * its card. What becomes of that title when the record's app is deleted, and
 * what a receipt keeps. Real database.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/deleted-app-record-titles-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { closeDb, db } from '../src/lib/db.js';
import { eraseDeletedApp } from '../src/lib/deleted-app-erase.js';
import { deleteApp } from '../src/lib/module-deletion.js';
import { createModuleRecord, humanModuleActor, installModuleFromManifest, updateModuleInstallation, type ModuleInstallationView } from '../src/lib/module-service.js';
import { sanitizeActionParamsForReceipt, sanitizeActionResultForReceipt } from '../src/lib/receipt-params.js';
import { agentRoutes } from '../src/routes/agent.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const opts = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;
const q = async (query: ReturnType<typeof sql>) => (await db.execute(query)).rows as Array<Record<string, any>>;
const actor = () => humanModuleActor({ orgId: ws.orgId, userId: owner, role: 'owner', source: 'rest' });

async function install(slug: string, name = `The ${slug}`): Promise<ModuleInstallationView> {
  await installModuleFromManifest(actor(), { schema_version: '1', id: `test.${slug}`, slug, version: '1.0.0', name,
    collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: { title_field: 'name', fields: ['name'] } }] }, { source: 'sideloaded' });
  return updateModuleInstallation(actor(), slug, { agent_access: 'write' });
}
const addRecord = async (app: ModuleInstallationView, name: string) => (await createModuleRecord(actor(), { module_id: app.module_id, collection_key: 'rows', data: { name }, relations: {},
  expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() } as never)).record!.id;
/** An agent's request to make a task linked to this record: waiting, or carried out. */
async function wish(record: string, waits = true): Promise<string> {
  const { actionId, error } = await executeActionDirect('create_task', { title: 'Call them', project_id: ws.projectId, link_record: `module_record:${record}` }, ws.orgId, owner, null, 'full', { forceApproval: waits });
  assert.ok(actionId, error);
  return actionId;
}
const stored = async (id: string) => (await q(sql`SELECT * FROM agent_actions WHERE id = ${id}`))[0]!;
const remove = (app: ModuleInstallationView) => deleteApp(actor(), app.id, { typed_name: app.manifest.name, active_version_id: app.active_version_id });

before(async () => {
  if (opts.skip) return;
  ws = await createAgentAccessWorkspace('Titles');
  owner = await ws.person('Owner', 'owner');
  await ws.task(owner);
});
after(async () => {
  if (ws) await dropWorkspace(ws.orgId, [owner]);
  await closeDb();
});

test('the erase takes the titles of its records out of the tasks asked for, in any state, and nothing else', opts, async () => {
  const app = await install('boats'), other = await install('harbours');
  const [record, elsewhere] = [await addRecord(app, 'Quillfeather'), await addRecord(other, 'Quillfeather')];
  const its = { done: await wish(record, false), waiting: await wish(record), rejected: await wish(record), expired: await wish(record) };
  for (const state of ['rejected', 'expired'] as const) await q(sql`UPDATE agent_actions SET approval_status = ${state}, executed_at = now() WHERE id = ${its[state]}`);
  const others = { done: await wish(elsewhere, false), waiting: await wish(elsewhere) };
  const before = Object.fromEntries(await Promise.all(Object.entries({ ...its }).map(async ([state, id]) => [state, await stored(id)])));
  const othersBefore = await Promise.all(Object.values(others).map(stored));
  assert.deepEqual([before.done.params.link_record_title, before.done.result.linked_record.title, othersBefore[0]!.result.linked_record.title], ['Quillfeather', 'Quillfeather', 'Quillfeather']);

  // Deleted with SQL, so that the waiting one still has the title.
  await q(sql`UPDATE module_installations SET is_deleted = true, deleted_at = now() - interval '40 days', deleted_by_actor_type = 'human', deleted_by_actor_id = ${owner},
    is_enabled = false, disabled_at = now() WHERE id = ${app.id}`);
  assert.equal(await eraseDeletedApp({ id: app.id, org_id: ws.orgId }), true);

  for (const [state, id] of Object.entries(its)) {
    const { params: { link_record_title: _title, ...params }, ...expected } = before[state];
    if (state === 'done') delete expected.result.linked_record.title;
    assert.deepEqual(await stored(id), { ...expected, params }, state);
  }
  assert.deepEqual(await Promise.all(Object.values(others).map(stored)), othersBefore);
});

test('a task that waits for approval no longer names the record once its app is deleted, and can still be made', opts, async () => {
  const app = await install('ropes'), other = await install('sails');
  const [record, elsewhere] = [await addRecord(app, 'Quillfeather'), await addRecord(other, 'Quillfeather')];
  const waiting = await wish(record), another = await wish(elsewhere);
  const [before, anotherBefore] = [await stored(waiting), await stored(another)];
  await remove(app);
  const neutral = `App record ${record.slice(0, 8)}`;
  assert.deepEqual(await stored(waiting), { ...before, params: { ...before.params, link_record_title: neutral } });
  assert.deepEqual(await stored(another), anotherBefore);

  const web = new Hono();
  web.use('*', async (c, next) => { c.set('user' as never, { id: owner, org_id: ws.orgId, role: 'owner', email: 'x@test.invalid', name: 'x' } as never); await next(); });
  web.route('/agent', agentRoutes);
  const answer = await web.request(`/agent/actions/${waiting}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(answer.status, 200, await answer.text());
  const { result } = await stored(waiting);
  assert.equal((await q(sql`SELECT 1 FROM tasks WHERE id = ${result.task_id}`)).length, 1);
  assert.equal(result.linked_record.title, neutral);
});

test('a record without a title is called the same on the card', opts, async () => {
  const app = await install('masts');
  const record = await addRecord(app, 'Quillfeather');
  await q(sql`UPDATE module_records SET search_title = '' WHERE id = ${record}`);
  assert.equal((await stored(await wish(record))).params.link_record_title, `App record ${record.slice(0, 8)}`);
});

test('a new receipt names the linked record by its id only', opts, async () => {
  const app = await install('anchors');
  const record = await addRecord(app, 'Quillfeather');
  const done = await wish(record, false);
  const [receipt] = await q(sql`SELECT * FROM action_receipts WHERE action_id = ${done}`);
  assert.equal(receipt!.action_params_json.link_record, `module_record:${record}`);
  assert.equal(receipt!.result_json.linked_record.resource_id, `module_record:${record}`);
  assert.ok(receipt!.result_json.linked_record.edge_id);
  assert.doesNotMatch(JSON.stringify(receipt), /Quillfeather/);
});

test('only the title of a linked record is left out of a receipt', () => {
  const [params, result] = [{ title: 'Call', link_record: 'module_record:a', link_record_title: 'Name' }, { task_id: 't', title: 'Call', linked_record: { resource_id: 'module_record:a', title: 'Name', edge_id: 'e' } }];
  assert.deepEqual(sanitizeActionParamsForReceipt('create_task', params), { title: 'Call', link_record: 'module_record:a' });
  assert.deepEqual(sanitizeActionResultForReceipt('create_task', result), { task_id: 't', title: 'Call', linked_record: { resource_id: 'module_record:a', edge_id: 'e' } });
  assert.deepEqual(params.link_record_title, 'Name');
  for (const plain of [null, undefined, 'text', { task_id: 't', title: 'Call' }]) assert.equal(sanitizeActionResultForReceipt('create_task', plain), plain);
  assert.equal(sanitizeActionResultForReceipt('create_reminder', result), result);
});
