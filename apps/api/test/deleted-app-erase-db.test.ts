/**
 * An app deleted 30 days ago is erased with its records by the daily clean-up
 * (workers/handlers/deleted-app-erase.ts, lib/deleted-app-erase.ts). What is
 * left of it anywhere in the database, what other apps and workspaces keep,
 * and when the job may run. Real database; the apps are filled through the
 * real services and deleted with SQL.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/deleted-app-erase-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { notifications } from '@deft/db/schema';
import { RESOURCE_CONTRACT_VERSIONS } from '@deft/shared/resources';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { createPlanInputForStorage, executePlan } from '../src/lib/agent-plans.js';
import { createAppDateReminder, sendDueAppReminders } from '../src/lib/app-date-reminders.js';
import { syncNotificationsToAttention } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { linkModuleRecordToTask } from '../src/lib/module-task-links.js';
import {
  archiveModuleRecord, commitModuleImport, commitModuleMerge, createModuleRecord, createModuleSavedView, humanModuleActor,
  installModuleFromManifest, previewModuleImport, previewModuleMerge, updateModuleInstallation, updateModuleRecord,
} from '../src/lib/module-service.js';
import { dequeueJob, QUEUE_NAMES } from '../src/lib/queues.js';
import { replaceResourceRelation } from '../src/lib/resource-relation-service.js';
import { auditRoutes } from '../src/routes/audit.js';
import { _processDequeuedJobForTest, _runUpkeepForTest, stopWorkers } from '../src/workers/index.js';
import { dueDeletedApps, eraseDeletedApp } from '../src/lib/deleted-app-erase.js';
import { deletedAppEraseKey, handleDeletedAppErase, nextDeletedAppEraseRun } from '../src/workers/handlers/deleted-app-erase.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { insertBareRow } from './fixtures/bare-row.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

let fx: DrivesFixture;
/** A conversation of the owner with Defty. */
const talk = randomUUID();
/** Writes and removes rows without their parents. */
let bare: pg.Client;
const q = async (text: string, values: unknown[] = []) => (await fx.client.query(text, values)).rows;
const HOUR = 3_600_000;
/** A server that has run long enough. */
const run = (clocks: Parameters<typeof handleDeletedAppErase>[1] = {}, data = {}) => handleDeletedAppErase({ data }, { uptimeMs: 2 * HOUR, ...clocks });

const manifest = (slug: string, linksTo: string, name = `App ${slug}`) => ({
  schema_version: '2', id: `test.${slug}`, slug, name, version: '1.0.0',
  collections: [{
    key: 'vendors', name: 'Vendors', singular_name: 'Vendor',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'note', label: 'Note', type: 'text' },
      { key: 'renews_on', label: 'Renews on', type: 'date' },
      { key: 'owner', label: 'Owner', type: 'member' },
      { key: 'parent', label: 'Parent', type: 'relation', target_collection: 'vendors' },
      { key: 'linked', label: 'Linked', type: 'resource_ref', target: { module_id: `test.${linksTo}`, resource_type: 'vendors' }, multiple: true },
    ],
    search: { title_field: 'name', subtitle_fields: [], fields: ['name', 'note'] },
    views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }],
  }],
});
const ownerOf = (orgId: string) => orgId === fx.orgId ? fx.people.owner : fx.people.outsider;
const actorOf = (orgId: string) => humanModuleActor({ orgId, userId: ownerOf(orgId), role: 'owner', source: 'rest' });
const install = (slug: string, linksTo: string, orgId = fx.orgId) => installModuleFromManifest(actorOf(orgId), manifest(slug, linksTo), { source: 'sideloaded' });
type App = Awaited<ReturnType<typeof install>>;

async function add(app: App, orgId: string, data: Record<string, unknown>, relations: Record<string, string[]> = {}): Promise<string> {
  return (await createModuleRecord(actorOf(orgId), { module_id: app.module_id, collection_key: 'vendors', data, relations,
    expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() } as never)).record!.id;
}
const ref = (app: App, id: string) => ({ schema_version: RESOURCE_CONTRACT_VERSIONS.ref, provider: { kind: 'module', provider_instance_id: app.id }, resource_type: 'vendors', resource_id: id });
const links = (orgId: string, from: [App, string], to: Array<[App, string]>, revision = 0) => replaceResourceRelation(actorOf(orgId), {
  schema_version: RESOURCE_CONTRACT_VERSIONS.relation, source: ref(...from), relation_key: 'linked', refs: to.map((target) => ref(...target)),
  expected_revision: revision, idempotency_key: randomUUID() });

type PlanStep = { id: string; description: string; tool: string; params: Record<string, unknown>; status?: string; result?: any };
const step = (id: string, tool: string, params: Record<string, unknown>): PlanStep => ({ id, description: `Step ${id}`, tool, params });
/** A plan that Defty made in a conversation, with the message that holds its call; carried out when it has a `run`. */
async function plan(steps: PlanStep[], title = 'A plan', run = true): Promise<{ id: string; message: string }> {
  const made = await executeToolCall('create_plan', { title, steps }, fx.orgId, fx.people.owner, talk);
  const id = (made.result as { plan_id: string }).plan_id, message = randomUUID();
  const call = { title, steps };
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, updated_at) VALUES ($1, $2, $3, $4, 'Here is the plan', $5, '2026-01-02T03:04:05')`, [message, fx.orgId, talk, fx.people.agentUser,
    { agent_blocks: [{ type: 'text', text: 'Here is the plan' }, { type: 'tool_use', id: `toolu_${id}`, name: 'create_plan', input: call }], tool_calls: [{ tool: 'create_plan', params: call }], model: 'test' }]);
  if (run) {
    await q(`UPDATE agent_plans SET status = 'approved' WHERE id = $1`, [id]);
    await executePlan(id, fx.orgId, fx.people.owner);
  }
  return { id, message };
}
const planRow = async (id: string) => (await q('SELECT * FROM agent_plans WHERE id = $1', [id]))[0];
const messageRow = async (id: string) => (await q('SELECT * FROM messages WHERE id = $1', [id]))[0];

let taskNumber = 0;
async function task(orgId: string, title: string): Promise<string> {
  const id = randomUUID(), project = randomUUID();
  taskNumber += 1;
  await q('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [project, orgId, 'Work', `E${taskNumber}`]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status) VALUES ($1, $2, $3, 1, $4, $5, 'todo')`, [id, orgId, project, title, ownerOf(orgId)]);
  return id;
}

/** Everything a workspace can put into an app without agents. Every text it holds has `mark` in it. */
async function fill(app: App, orgId: string, mark: string): Promise<{ first: string; second: string }> {
  const actor = actorOf(orgId), owner = ownerOf(orgId), digest = app.manifest_digest;
  const first = await add(app, orgId, { name: `${mark} first`, note: `${mark} note`, renews_on: '2031-03-17', owner });
  const second = await add(app, orgId, { name: `${mark} second` }, { parent: [first] });
  await updateModuleRecord(actor, { record_id: second, expected_revision: 1, expected_manifest_digest: digest, patch: { note: `${mark} changed` }, relations: {} } as never);
  const old = await add(app, orgId, { name: `${mark} archived` });
  await archiveModuleRecord(actor, { record_id: old, expected_revision: 1, expected_manifest_digest: digest, idempotency_key: randomUUID() });
  await createModuleSavedView(actor, app.slug, { collection_key: 'vendors', name: `${mark} view`,
    config: { type: 'table', fields: ['name'], filters: [{ field: 'name', operator: 'eq', value: `${mark} filter` }] } } as never);

  // A merge of two records.
  const [source, target] = [await add(app, orgId, { name: `${mark} twin`, note: `${mark} twin note` }), await add(app, orgId, { name: `${mark} twin` })];
  const pair = { source_record_id: source, target_record_id: target, expected_manifest_digest: digest, field_choices: {}, relation_choices: {} };
  const merge = await previewModuleMerge(actor, app.id, pair);
  await commitModuleMerge(actor, app.id, { ...pair, expected_preview_digest: merge.preview_digest, idempotency_key: randomUUID() });
  // An import.
  const rows = { module_id: app.module_id, collection_key: 'vendors', match_field: 'name', expected_manifest_digest: digest, rows: [{ name: `${mark} imported` }] };
  const plan = await previewModuleImport(actor, rows);
  await commitModuleImport(actor, { ...rows, expected_preview_digest: plan.preview_digest, idempotency_key: randomUUID() });

  await linkModuleRecordToTask(actor, await task(orgId, 'A task of its own words'), `module_record:${first}`);
  await createAppDateReminder(actor, { slug: app.slug }, { collection_key: 'vendors', date_field: 'renews_on', days_before: 7, recipient_field: 'owner', recipient_user_id: null,
    stand_in_user_id: owner, skip_field: null, skip_value: null });
  await sendDueAppReminders(new Date('2031-03-10T09:00:00Z'));
  const told = (await db.select().from(notifications).where(eq(notifications.org_id, orgId))).filter((row) => (row.metadata as { named_app_id?: string } | null)?.named_app_id === app.id);
  assert.equal(told.length, 1, 'the reminder told somebody');
  await syncNotificationsToAttention(told, { deliver: false });
  return { first, second };
}

const deleteApp = (app: App, hours = 721) => q(`UPDATE module_installations SET is_deleted = true, deleted_at = now() - $2 * interval '1 hour', deleted_by_actor_type = 'human',
  deleted_by_actor_id = 'x', is_enabled = false, disabled_at = now() WHERE id = $1`, [app.id, hours]);
const bringBack = `UPDATE module_installations SET is_deleted = false, deleted_at = NULL, deleted_by_actor_type = NULL, deleted_by_actor_id = NULL, is_enabled = true, disabled_at = NULL WHERE id = $1`;
const there = async (app: App) => (await q('SELECT 1 FROM module_installations WHERE id = $1', [app.id])).length === 1;
const queued = () => q(`SELECT dedupe_key AS key, data, extract(epoch FROM run_at - now()::timestamp)::float8 AS seconds FROM job_queue WHERE name = 'deleted-app-erase' ORDER BY dedupe_key`);
const extraRuns = async () => (await queued()).filter(({ key }) => /after-start|more/.test(key));

/** Every base table, with its columns that hold text. */
async function textColumns(): Promise<Map<string, string[]>> {
  const tables = new Map<string, string[]>();
  for (const { table, column } of await q(`SELECT c.table_name AS table, c.column_name AS column FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name) WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
      AND c.data_type IN ('text', 'character varying', 'jsonb', 'json', 'ARRAY') ORDER BY 1, 2`)) tables.set(table, [...tables.get(table) ?? [], column]);
  return tables;
}
/** Where any of the words stands: `table.column`. */
async function placesWith(words: string[]): Promise<string[]> {
  const places: string[] = [];
  for (const [table, columns] of await textColumns()) {
    const [row] = await q(`SELECT ${columns.map((column, n) => `bool_or("${column}"::text LIKE ANY($1)) AS c${n}`).join(', ')} FROM "${table}"`, [words.map((word) => `%${word}%`)]);
    columns.forEach((column, n) => { if (row[`c${n}`]) places.push(`${table}.${column}`); });
  }
  return places;
}
/** Every row of every table, as text. */
async function everyRow(): Promise<Map<string, string[]>> {
  const rows = new Map<string, string[]>();
  for (const table of (await textColumns()).keys()) {
    if (table !== 'job_queue') rows.set(table, (await q(`SELECT row_to_json(t)::text AS row FROM "${table}" t`)).map(({ row }) => row).sort());
  }
  return rows;
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('app-erase', { routes: [{ path: '/api/audit', app: auditRoutes }] });
  await q(`UPDATE org_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2`, [fx.otherOrgId, fx.people.outsider]);
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = ANY($1::text[])`, [Object.values(fx.people)]);
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Defty', 'agent_conversation', $3)`, [talk, fx.orgId, fx.people.owner]);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), talk, fx.people.owner]);
  bare = new pg.Client({ connectionString: url });
  await bare.connect();
  await bare.query('SET session_replication_role = replica');
});
const clean = async () => {
  const orgs = [[fx.orgId, fx.otherOrgId]];
  for (const table of ['app_module_bindings', 'app_public_endpoints', 'app_canonical_claims', 'app_date_reminder_marks', 'app_date_reminders', 'cross_references', 'resource_relation_receipts', 'resource_relation_edges',
    'resource_relation_sets', 'module_record_relations', 'module_saved_views', 'module_record_merges', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'attention_events',
    'attention_items', 'notifications', 'audit_log', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'work_intents', 'agent_plans', 'task_activity', 'tasks', 'projects', 'messages']) {
    await bare.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
  }
  await bare.query(`DELETE FROM job_queue WHERE name = 'deleted-app-erase' OR org_id = ANY($1::text[])`, orgs);
};
beforeEach(async () => { if (fx) await clean(); });
after(async () => {
  await stopWorkers({ timeoutMs: 2_000 });
  if (fx) { await clean(); await bare.end(); await fx.teardown(); }
  await closeDb();
});

test('nothing of an erased app is left but what other places say about it; other apps and workspaces lose nothing', { skip }, async () => {
  const mark = `mark${randomUUID().slice(0, 8)}`;
  const [app, other, elsewhere] = [await install('vendors', 'keeper'), await install('keeper', 'vendors'), await install('vendors', 'keeper', fx.otherOrgId)];
  assert.equal(app.slug, elsewhere.slug);
  const { first, second } = await fill(app, fx.orgId, mark);
  const kept = await fill(other, fx.orgId, 'keptwords');
  const far = await fill(elsewhere, fx.otherOrgId, 'farwords');
  assert.ok(far.first);
  // Links from the app and to it. One to it was taken off again.
  await links(fx.orgId, [app, first], [[other, kept.first]]);
  await links(fx.orgId, [other, kept.first], [[app, first], [app, second]]);
  await links(fx.orgId, [other, kept.first], [[app, first]], 1);

  // Agents: one change carried out, some that wait, one import that stopped halfway, one refused.
  for (const slug of ['vendors', 'keeper']) await updateModuleInstallation(actorOf(fx.orgId), slug, { agent_access: 'write' });
  const base = { expected_manifest_digest: app.manifest_digest };
  const act = async (action: string, params: Record<string, unknown>, forceApproval: boolean) => {
    const result = await executeActionDirect(action, { idempotency_key: `${mark}-${randomUUID()}`, ...params }, fx.orgId, fx.people.owner, null, 'full', { forceApproval });
    assert.equal(result.requiresApproval ?? false, forceApproval, action);
    return result.actionId!;
  };
  const propose = (action: string, params: Record<string, unknown>) => act(action, params, true);
  const inApp = { ...base, module_id: app.module_id, collection_key: 'vendors' };
  const done = await act('module_record_create', { ...inApp, data: { name: `${mark} by agent` } }, false);
  assert.equal((await q('SELECT 1 FROM module_mutation_receipts WHERE agent_action_id = $1', [done])).length, 1);
  const waiting = [
    await propose('module_record_create', { ...inApp, data: { name: `${mark} proposed` } }),
    await propose('module_record_update', { ...base, record_id: first, expected_revision: 1, patch: { note: `${mark} proposed change` } }),
    await propose('module_record_archive', { ...base, record_id: first, expected_revision: 1 }),
    await propose('module_record_bulk_create', { ...inApp, rows: [{ data: { name: `${mark} row` } }] }),
    await propose('module_record_task_link', { resource_id: `module_record:${first}`, task_identifier: 'E1-1' }),
  ];
  const [halfway, refused] = [await propose('module_record_bulk_create', { ...inApp, rows: [{ data: { name: `${mark} half` } }] }),
    await propose('module_record_create', { ...inApp, data: { name: `${mark} refused` } })];
  await q(`UPDATE agent_actions SET approval_status = 'approved', approved_at = now() WHERE id = $1`, [halfway]);
  await q(`UPDATE agent_actions SET approval_status = 'rejected', executed_at = now() WHERE id = $1`, [refused]);
  // What people wrote elsewhere, and a task an agent wants to make for a record.
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), fx.orgId, fx.spaces.team, fx.people.member, `Look at ${mark} first`]);
  await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `About ${mark} first` });
  await task(fx.orgId, `Call ${mark} first`);
  const wish = await propose('create_task', { title: 'Call them', idempotency_key: randomUUID(), link_record: `module_record:${first}` });
  const [{ id: project }] = await q('SELECT id FROM projects WHERE org_id = $1 LIMIT 1', [fx.orgId]);
  const made = await act('create_task', { title: 'Call them', idempotency_key: randomUUID(), project_id: project, link_record: `module_record:${first}` }, false);
  const wishElsewhere = await propose('create_task', { title: 'Call them', idempotency_key: randomUUID(), link_record: `module_record:${kept.first}` });
  const history = async (id: string) => (await q('SELECT * FROM agent_actions WHERE id = $1', [id]))[0];
  const untouched = { done: await history(done), wishElsewhere: await history(wishElsewhere) };
  assert.equal(untouched.wishElsewhere.params.link_record_title, 'keptwords first');
  // A task made or asked for with a link to a record loses the record's title, and nothing else.
  const untitled = { wish: await history(wish), made: await history(made) };
  assert.deepEqual([untitled.wish.params.link_record_title, untitled.made.params.link_record_title, untitled.made.result.linked_record.title], [`${mark} first`, `${mark} first`, `${mark} first`]);
  for (const row of [untitled.wish, untitled.made]) delete row.params.link_record_title;
  delete untitled.made.result.linked_record.title;

  // A plan of Defty with steps in the app, in another app and in Tasks.
  await updateModuleInstallation(actorOf(fx.orgId), 'keeper', { agent_access: 'write' });
  const [{ id: project }] = await q('SELECT id FROM projects WHERE org_id = $1 LIMIT 1', [fx.orgId]);
  const planned = await plan([
    step('make', 'module_record_create', { ...inApp, data: { name: `${mark} planned` }, idempotency_key: `${mark}-planned` }),
    step('find', 'module_record_search', { module_id: app.module_id, query: mark }),
    step('change', 'module_record_update', { ...base, record_id: '$step.make.result.record_id', expected_revision: 1, patch: { note: `${mark} planned change` }, idempotency_key: `${mark}-change` }),
    step('other', 'module_record_search', { module_id: other.module_id, query: 'keptwords' }),
    step('everywhere', 'module_record_search', { query: 'first' }),
    step('task', 'create_task', { title: `Call ${mark} planned`, project_id: project }),
  ]);
  const planBefore = await planRow(planned.id), messageBefore = await messageRow(planned.message);
  assert.equal(planBefore.status, 'completed', JSON.stringify(planBefore));
  assert.match(JSON.stringify(planBefore.context.find), new RegExp(mark));
  assert.match(JSON.stringify(planBefore.context.other), /keptwords/);
  assert.match(JSON.stringify(planBefore.context.everywhere), new RegExp(`(?=.*keptwords first)(?=.*${mark} first)`));

  const ids = (await q('SELECT id FROM module_records WHERE installation_id = $1', [app.id])).map(({ id }) => id as string);
  assert.equal(ids.length, 8);
  const hang = (await q(`SELECT id FROM attention_items WHERE metadata->>'named_app_id' = $1 UNION ALL SELECT id FROM app_date_reminders WHERE installation_id = $1
    UNION ALL SELECT id FROM resource_relation_sets WHERE source_provider_instance_id = $1`, [app.id])).map(({ id }) => id as string);
  assert.equal(hang.length, 3, 'the notice in the Inbox, the reminder and the links of a record');
  const its = [mark, app.id, ...ids, ...hang];
  await deleteApp(app);
  const before = await everyRow();
  const setsOfOthers = () => q('SELECT * FROM resource_relation_sets WHERE source_provider_instance_id = $1', [other.id]);
  const othersBefore = await setsOfOthers();
  assert.equal(othersBefore[0].revision, 2);

  await run();
  assert.equal(await there(app), false);

  assert.deepEqual(await placesWith(its), [
    'action_receipts.action_params_json', // an agent's history: the id of the record in a task it made, and the title of a task
    'action_receipts.result_json', // an agent's history: the ids of what it changed
    'agent_actions.after_state', // an agent's history: the ids of what it changed
    'agent_actions.params', // an agent's history: the ids of records
    'agent_actions.result', // an agent's history: the ids of what it changed
    'agent_plans.context', // a plan's history: the ids of what a step changed, and the title of a task it made
    'agent_plans.steps', // the same, and the title it gave the task
    'audit_log.after_state', // who did what: the ids of the app and its records
    'audit_log.entity_id', // the same
    'audit_log.metadata', // the same
    'documents.title', // a quote in a document
    'messages.content', // a quote in chat
    'messages.metadata', // the title of the task in the call that made the plan
    'resource_relation_receipts.result_refs', // another app's receipt for its own link: the ids of records
    'tasks.title', // the record's title in a task
  ]);
  // Its words, not only its ids, are left where somebody quoted them.
  assert.deepEqual(await placesWith([mark]), ['action_receipts.action_params_json', 'action_receipts.result_json', 'agent_actions.after_state', 'agent_actions.params', 'agent_plans.context', 'agent_plans.steps',
    'audit_log.after_state', 'documents.title', 'messages.content', 'messages.metadata', 'tasks.title']);

  // Of an agent's work that is the title of the task it made, and no value of a record.
  for (const table of ['action_receipts', 'agent_actions', 'agent_plans', 'audit_log']) {
    for (const row of (await everyRow()).get(table)!) assert.ok(!row.replaceAll(`Call ${mark} planned`, '').includes(mark), row);
  }

  // Of every other row not a word changed: whatever went or changed named the app or a record of it.
  const later = await everyRow();
  const appeared: string[] = [];
  for (const [table, rows] of before) {
    const now = new Set(later.get(table)), then = new Set(rows);
    for (const row of rows) if (!now.has(row)) assert.ok(its.some((word) => row.includes(word)), `${table} lost ${row}`);
    for (const row of now) if (!then.has(row)) appeared.push(table);
  }
  assert.deepEqual([...new Set(appeared)], ['agent_actions', 'agent_plans', 'audit_log', 'messages']);
  assert.equal(appeared.filter((table) => table === 'audit_log').length, 1);
  // The plan: its steps in the app say what was done, not with which words. All else is word for word as it was.
  const planAfter = await planRow(planned.id), messageAfter = await messageRow(planned.message);
  const itsOwn = ['make', 'find', 'change'];
  const made = planBefore.context.make.result.record_id;
  assert.deepEqual(planAfter.steps.filter(({ id }: PlanStep) => itsOwn.includes(id)).map(({ params }: PlanStep) => params), [
    { ...inApp, changed_fields: ['name'] }, { module_id: app.module_id }, { ...base, record_id: '$step.make.result.record_id', expected_revision: 1, changed_fields: ['note'] }]);
  assert.equal(planAfter.steps[0].result.record_id, made);
  assert.equal(planAfter.steps[1].result.status, 'module_result_redacted');
  for (const id of itsOwn) assert.deepEqual(planAfter.context[id].result, planAfter.steps.find((one: PlanStep) => one.id === id).result);
  const { steps: _steps, context: _context, ...planRest } = planAfter;
  const { steps: stepsBefore, context: contextBefore, ...planRestBefore } = planBefore;
  assert.deepEqual(planRest, planRestBefore);
  // A search in all apps keeps what it found in the others.
  const everywhere = { ...stepsBefore[4], result: { ...stepsBefore[4].result, items: stepsBefore[4].result.items.filter((hit: any) => hit.installation_id !== app.id) } };
  assert.ok(everywhere.result.items.length > 0);
  assert.deepEqual(planAfter.steps.slice(3), [stepsBefore[3], everywhere, stepsBefore[5]]);
  assert.deepEqual(planAfter.context.everywhere.result, everywhere.result);
  assert.deepEqual([planAfter.context.other, planAfter.context.task], [contextBefore.other, contextBefore.task]);
  const input = messageAfter.metadata.agent_blocks[1].input;
  assert.deepEqual(input.steps.map(({ params }: PlanStep) => params), planAfter.steps.map(({ params }: PlanStep) => params));
  assert.deepEqual(messageAfter.metadata.tool_calls[0].params, input);
  const words = (row: any) => ({ ...row, metadata: { ...row.metadata, agent_blocks: row.metadata.agent_blocks.slice(0, 1), tool_calls: null } });
  assert.deepEqual(words(messageAfter), words(messageBefore), 'also the time of its last change');
  for (const [name, org] of [[other.id, fx.orgId], [elsewhere.id, fx.otherOrgId]]) {
    for (const [table, count] of Object.entries({ module_installations: 1, module_versions: 1, module_records: 6, module_record_relations: 1, module_saved_views: 1, module_record_merges: 1,
      app_date_reminders: 1, app_date_reminder_marks: 1 })) {
      const [{ n }] = await q(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1 AND ${table === 'module_installations' ? 'id' : 'installation_id'} = $2`, [org, name]);
      assert.equal(n, count, table);
    }
  }
  assert.deepEqual(await setsOfOthers(), othersBefore);
  assert.equal((await q('SELECT 1 FROM resource_relation_edges WHERE org_id = $1', [fx.orgId])).length, 0, 'also the link that was taken off');

  // The agent's cards: ended, without values. Those that hold none stay as they are.
  for (const id of [...waiting, halfway]) {
    const row = await history(id);
    assert.equal(row.approval_status, 'expired', row.action);
    assert.ok(row.executed_at);
    assert.doesNotMatch(JSON.stringify(row), new RegExp(mark));
  }
  assert.equal((await history(refused)).approval_status, 'rejected');
  assert.doesNotMatch(JSON.stringify(await history(refused)), new RegExp(mark));
  assert.deepEqual({ done: await history(done), wishElsewhere: await history(wishElsewhere) }, untouched);
  assert.deepEqual({ wish: await history(wish), made: await history(made) }, untitled);

  // One line in the general list of the log, for owners and admins.
  const log = async (who: string) => fx.request(who, 'GET', '/api/audit?limit=200');
  assert.equal((await log(fx.people.member)).status, 403);
  for (const who of [fx.people.owner, fx.people.admin]) {
    const lines = ((await (await log(who)).json()) as Array<Record<string, any>>).filter(({ action }) => action === 'app.erased');
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.actor_type, 'system');
    assert.deepEqual([lines[0]!.metadata.name, lines[0]!.metadata.slug, lines[0]!.metadata.counts.module_records], ['App vendors', 'vendors', 8]);
    assert.doesNotMatch(JSON.stringify(lines), new RegExp(mark));
  }
  // The id and the slug are free again.
  assert.equal((await install('vendors', 'keeper')).slug, 'vendors');
});

test('plans that did not run, that make plans and that belong to others: only the steps of the app lose their values', { skip }, async () => {
  const mark = `mark${randomUUID().slice(0, 8)}`;
  const [app, other] = [await install('vendors', 'keeper'), await install('keeper', 'vendors')];
  const [record, kept] = [await add(app, fx.orgId, { name: 'One' }), await add(other, fx.orgId, { name: 'Two' })];
  const create = (of: App, id: string) => step(id, 'module_record_create', { module_id: of.module_id, collection_key: 'vendors', expected_manifest_digest: of.manifest_digest, data: { name: `${mark} ${id}` }, idempotency_key: `${mark}-${id}` });
  const patch = (id: string, target: string) => step(id, 'module_record_update', { record_id: target, expected_revision: 1, expected_manifest_digest: 'x', patch: { note: `${mark} ${id}` } });
  const cleared = ['direct', 'made', 'chained', 'inner'];
  const waiting = await plan([patch('direct', record), create(app, 'made'), patch('chained', '$step.made.result.record_id'), patch('elsewhere', kept), create(other, 'theirs'), patch('follows', '$step.theirs.result.record_id'),
    step('link', 'module_record_task_link', { resource_id: `module_record:${record}`, task_identifier: 'E1-1', idempotency_key: `${mark}-link` }),
    step('nested', 'create_plan', { title: 'Later', steps: [create(app, 'inner'), create(other, 'apart')] })], 'Not yet', false);
  // Another workspace has an app and a plan with the same names.
  const far = randomUUID();
  await q(`INSERT INTO agent_plans (id, org_id, user_id, title, steps, context) VALUES ($1, $2, $3, 'Far', $4, '{}')`, [far, fx.otherOrgId, fx.people.outsider, JSON.stringify([create(app, 'far')])]);
  const before = await planRow(waiting.id), farBefore = await planRow(far);
  await deleteApp(app);
  await run();
  const after = await planRow(waiting.id), call = (await messageRow(waiting.message)).metadata.agent_blocks[1].input;
  assert.deepEqual(await planRow(far), farBefore);
  assert.deepEqual([after.status, after.updated_at], ['draft', before.updated_at]);
  for (const steps of [after.steps, call.steps] as PlanStep[][]) {
    const text = JSON.stringify(steps);
    for (const id of cleared) assert.ok(!text.includes(`${mark} ${id}`), id);
    for (const id of ['elsewhere', 'theirs', 'follows', 'apart']) assert.ok(text.includes(`${mark} ${id}`), id);
    assert.deepEqual(steps[6]!.params, { resource_id: `module_record:${record}`, task_identifier: 'E1-1' });
  }
  // Nothing is lost a second time when the same app is added, deleted and erased again.
  const again = await install('vendors', 'keeper');
  await deleteApp(again);
  await run();
  assert.deepEqual(await planRow(waiting.id), after);
});

test('a plan keeps no title of a record that it linked a task to, once the app of the record is erased', { skip }, async () => {
  const [app, other] = [await install('vendors', 'keeper'), await install('keeper', 'vendors')];
  for (const slug of ['vendors', 'keeper']) await updateModuleInstallation(actorOf(fx.orgId), slug, { agent_access: 'write' });
  const [record, kept] = [await add(app, fx.orgId, { name: 'Quillfeather' }), await add(other, fx.orgId, { name: 'Quillfeather' })];
  await task(fx.orgId, 'Another task');
  const [{ id: project }] = await q('SELECT id FROM projects WHERE org_id = $1 LIMIT 1', [fx.orgId]);
  const made = await plan([step('its', 'create_task', { title: 'Call them', project_id: project, link_record: `module_record:${record}` }),
    step('theirs', 'create_task', { title: 'Write to them', project_id: project, link_record: `module_record:${kept}` })]);
  const before = await planRow(made.id);
  assert.equal(before.status, 'completed', JSON.stringify(before));
  for (const id of ['its', 'theirs']) assert.equal(before.context[id].result.linked_record.title, 'Quillfeather');
  await deleteApp(app);
  await run();
  const { title: _title, ...linked } = before.context.its.result.linked_record;
  const result = { ...before.context.its.result, linked_record: linked };
  assert.deepEqual(await planRow(made.id), { ...before, steps: [{ ...before.steps[0], result }, before.steps[1]], context: { ...before.context, its: { ...before.context.its, result } } });
});

test('the sources of an answer lose the titles of the app\'s records, and a call that made no plan its values', { skip }, async () => {
  const mark = `mark${randomUUID().slice(0, 8)}`;
  const [app, other] = [await install('vendors', 'keeper'), await install('keeper', 'vendors')];
  for (const slug of ['vendors', 'keeper']) await updateModuleInstallation(actorOf(fx.orgId), slug, { agent_access: 'read' });
  await add(app, fx.orgId, { name: `${mark} one` });
  await add(other, fx.orgId, { name: `${mark} two` });
  const { citations } = await executeToolCall('module_record_search', { query: mark }, fx.orgId, fx.people.owner, talk);
  assert.equal(citations.length, 2);
  const make = (of: App) => step('make', 'module_record_create', { module_id: of.module_id, collection_key: 'vendors', data: { name: `${mark} refused` } });
  const old = citations.map(({ ref: _ref, ...source }: any) => source);
  const answer = async (metadata: Record<string, unknown>) => {
    const id = randomUUID();
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content, metadata) VALUES ($1, $2, $3, $4, $5, $6)', [id, fx.orgId, fx.spaces.team, fx.people.agentUser, 'Found', { is_agent_reply: true, ...metadata }]);
    return id;
  };
  const [sources, older, call] = [await answer({ citations }), await answer({ citations: old }), await answer({ agent_blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'create_plan', input: { title: 'Plan', steps: [make(app), make(other)] } }] })];
  await deleteApp(app);
  await run();
  const theirs = citations.find(({ title }) => title === `${mark} two`)!, its = citations.find(({ title }) => title === `${mark} one`)!;
  const now = (await messageRow(sources)).metadata.citations;
  assert.equal(now.length, 2);
  assert.deepEqual(now.find(({ id }: any) => id === theirs.id), theirs);
  assert.deepEqual(now.find(({ id }: any) => id === its.id), { ...its, title: 'vendors' });
  assert.deepEqual((await messageRow(older)).metadata.citations.map(({ title }: any) => title).sort(), [`${mark} two`, 'record'].sort());
  const { steps } = (await messageRow(call)).metadata.agent_blocks[0].input;
  assert.deepEqual(steps, [{ ...make(app), params: { module_id: app.module_id, collection_key: 'vendors', changed_fields: ['name'] } }, make(other)]);
});

test('the call of a plan that is refused in chat is stored without values of records', () => {
  const steps = [step('make', 'module_record_create', { module_id: 'test.vendors', collection_key: 'vendors', data: { name: 'Some words' }, idempotency_key: 'k' }), step('task', 'create_task', { title: 'Call them' })];
  const nested = step('later', 'create_plan', { title: 'Later', steps });
  const stored = createPlanInputForStorage({ title: 'A plan', steps: [...steps, nested] }) as { steps: PlanStep[] };
  const kept = [{ module_id: 'test.vendors', collection_key: 'vendors', changed_fields: ['name'] }, { title: 'Call them' }];
  assert.deepEqual(stored.steps.slice(0, 2).map(({ params }) => params), kept);
  assert.deepEqual((stored.steps[2]!.params.steps as PlanStep[]).map(({ params }) => params), kept);
});

test('the ended card of an import loses the name of its file, also when it ended before', { skip }, async () => {
  const [app, other] = [await install('vendors', 'keeper'), await install('keeper', 'vendors')];
  const rows: Record<string, [App, string]> = { waiting: [app, 'pending'], ended: [app, 'expired'], done: [app, 'approved'], theirs: [other, 'expired'] };
  const ids: Record<string, string> = {};
  for (const [name, [of, status]] of Object.entries(rows)) {
    ids[name] = randomUUID();
    await q(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, executed_at) VALUES ($1, $2, $3, 'module_record_bulk_create', $4, 'full', $5, $6)`,
      [ids[name], fx.orgId, fx.people.owner, { module_id: of.module_id, collection_key: 'vendors', row_count: 3, changed_fields: ['name'], source_file_name: 'people.csv' }, status, status === 'pending' ? null : new Date()]);
  }
  await deleteApp(app);
  await run();
  for (const [name, id] of Object.entries(ids)) {
    const [row] = await q('SELECT params, approval_status FROM agent_actions WHERE id = $1', [id]);
    assert.equal(row.params.source_file_name, name === 'theirs' ? 'people.csv' : undefined, name);
    assert.deepEqual([row.params.row_count, row.params.changed_fields], [3, ['name']]);
    assert.equal(row.approval_status, name === 'done' ? 'approved' : 'expired');
  }
});

test('719 hours is too early, 720 is not; an app that is in use or was only turned off stays', { skip }, async () => {
  const [early, due, used] = [await install('early', 'x'), await install('due', 'x'), await install('used', 'x')];
  await deleteApp(early, 719);
  await deleteApp(due, 720);
  await updateModuleInstallation(actorOf(fx.orgId), 'used', { enabled: false });
  await run();
  assert.deepEqual([await there(early), await there(due), await there(used)], [true, false, true]);
  assert.equal(await eraseDeletedApp({ id: early.id, org_id: fx.orgId }), false, 'also when it is asked for by name');
  assert.equal(await eraseDeletedApp({ id: used.id, org_id: fx.orgId }), false);
  await deleteApp(used);
  assert.equal(await eraseDeletedApp({ id: used.id, org_id: fx.otherOrgId }), false, 'never under another workspace');
});

test('an app of an App package is left alone, and so is what it holds', { skip }, async () => {
  for (const [table, column, more] of [['app_module_bindings', 'module_installation_id', {}], ['app_public_endpoints', 'module_installation_id', {}],
    ['app_canonical_claims', 'provider_instance_id', { provider_kind: 'module', claim_kind: 'exclusive' }]] as const) {
    const app = await install(`held-${table.replaceAll('_', '-')}`, 'x');
    const record = await add(app, fx.orgId, { name: 'Held' });
    await insertBareRow(bare, table, { id: randomUUID(), org_id: fx.orgId, [column]: app.id, ...more });
    await deleteApp(app);
    await run();
    assert.equal(await there(app), true, table);
    assert.equal((await q('SELECT 1 FROM module_records WHERE id = $1', [record])).length, 1);
  }
});

test('an app that is brought back while the job waits for it stays', { skip }, async () => {
  const app = await install('returning', 'x');
  const record = await add(app, fx.orgId, { name: 'Still here' });
  await deleteApp(app);
  await fx.client.query('BEGIN');
  await q(bringBack, [app.id]);
  const erasing = eraseDeletedApp({ id: app.id, org_id: fx.orgId });
  const waits = () => bare.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`);
  for (let n = 0; n < 200 && (await waits()).rowCount === 0; n += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal((await waits()).rowCount, 1);
  await fx.client.query('COMMIT');
  assert.equal(await erasing, false);
  assert.equal(await there(app), true);
  assert.equal((await q('SELECT 1 FROM module_records WHERE id = $1', [record])).length, 1);
});

test('an app that fails stays whole and deleted, is logged once without its name, and waits for the next day; the others go', { skip }, async (t: TestContext) => {
  const [bad, good] = [await install('badapp', 'x'), await install('goodapp', 'x')];
  await add(bad, fx.orgId, { name: 'Bad record' });
  await deleteApp(bad);
  await deleteApp(good);
  const name = `erase_fails_${randomUUID().slice(0, 8)}`;
  await q(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id = '${bad.id}' THEN RAISE EXCEPTION 'secret value'; END IF; RETURN OLD; END $$`);
  await q(`CREATE TRIGGER ${name} BEFORE DELETE ON module_installations FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  const said: string[] = [];
  for (const kind of ['warn', 'log', 'error'] as const) t.mock.method(console, kind, (...words: unknown[]) => { said.push(words.join(' ')); });
  try { await run(); } finally {
    await q(`DROP TRIGGER ${name} ON module_installations`);
    await q(`DROP FUNCTION ${name}()`);
  }
  assert.deepEqual([await there(bad), await there(good)], [true, false]);
  assert.equal((await q('SELECT 1 FROM module_records WHERE installation_id = $1', [bad.id])).length, 1, 'all or nothing');
  assert.equal((await q('SELECT 1 FROM module_versions WHERE installation_id = $1', [bad.id])).length, 1);
  assert.equal(said.filter((line) => line.includes('could not be erased')).length, 1);
  assert.doesNotMatch(said.join('\n'), /badapp|secret value/i);
  assert.equal((await extraRuns()).length, 0);
  await run();
  assert.equal(await there(bad), false, 'the next day');
});

test('no new app is begun after 60 seconds; one more run ten minutes later takes the rest, but not one that failed', { skip }, async () => {
  const apps = [await install('one', 'x'), await install('two', 'x'), await install('three', 'x')];
  for (const app of apps) await deleteApp(app);
  const now = new Date();
  let looks = 0;
  await run({ now, beganMs: () => { looks += 1; return looks > 1 ? 60_000 : 59_999; } }, { failed: [apps[0]!.id] });
  assert.equal((await dueDeletedApps()).length, 2);
  const extra = await extraRuns();
  assert.equal(extra.length, 1);
  assert.ok(Math.abs(extra[0].seconds - 600) < 30);
  assert.deepEqual(extra[0].data.failed, [apps[0]!.id]);
  await run({}, extra[0].data);
  assert.deepEqual((await dueDeletedApps()).map(({ id }) => id), [apps[0]!.id]);
  assert.equal((await extraRuns()).length, 1, 'one that failed asks for no further run today');
});

test('nothing is erased in the first hour after the start: the run comes again an hour later, once', { skip }, async () => {
  const app = await install('restored', 'x');
  await deleteApp(app, 5_000);
  const now = new Date();
  await run({ now, uptimeMs: HOUR - 1 });
  await run({ now, uptimeMs: 10 });
  assert.equal(await there(app), true);
  const [again, ...more] = await extraRuns();
  assert.equal(more.length, 0);
  assert.ok(Math.abs(again.seconds - 3_600) < 30);
  // The server started again meanwhile: the later run waits once more, under a key of its own.
  await run({ now: new Date(now.getTime() + HOUR), uptimeMs: 5 * 60_000 });
  assert.equal((await extraRuns()).length, 2);
  assert.equal(await there(app), true);
  await run({ uptimeMs: HOUR });
  assert.equal(await there(app), false);
});

test('two runs at once erase each app once', { skip }, async () => {
  const apps = await Promise.all(['a1', 'a2', 'a3'].map((slug) => install(slug, 'x')));
  for (const app of apps) { await add(app, fx.orgId, { name: 'Record' }); await deleteApp(app); }
  await Promise.all([run(), run()]);
  for (const app of apps) assert.equal(await there(app), false);
  assert.equal((await q(`SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'app.erased'`, [fx.orgId])).length, 3);
});

test('the name in the log is the slug when the stored file has no usable one, as in the list of deleted apps', { skip }, async () => {
  for (const [at, name] of [{ not: 'text' }, 'Two\nlines', 'x'.repeat(201)].entries()) {
    const app = await install(`nameless-${at}`, 'x');
    await deleteApp(app);
    await bare.query(`UPDATE module_versions SET manifest = jsonb_set(manifest, '{name}', $2) WHERE installation_id = $1`, [app.id, JSON.stringify(name)]);
    await run();
    assert.equal((await q(`SELECT metadata FROM audit_log WHERE org_id = $1 AND action = 'app.erased' AND metadata->>'slug' = $2`, [fx.orgId, app.slug]))[0].metadata.name, app.slug);
  }
});

test('it runs once a day at its own hour, and the worker keeps the next day queued', { skip }, async () => {
  assert.equal(deletedAppEraseKey(nextDeletedAppEraseRun(new Date('2026-12-31T05:59:00Z'))), 'deleted-app-erase:2026-12-31');
  assert.equal(deletedAppEraseKey(nextDeletedAppEraseRun(new Date('2026-12-31T06:00:00Z'))), 'deleted-app-erase:2027-01-01');
  await _runUpkeepForTest();
  await run();
  const [first, ...more] = await queued();
  assert.equal(first.key, deletedAppEraseKey(nextDeletedAppEraseRun(new Date())));
  assert.equal(more.length, 0);
  await q(`UPDATE job_queue SET run_at = now() - interval '1 minute' WHERE dedupe_key = $1`, [first.key]);
  const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { jobName: 'deleted-app-erase' } as never);
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job!);
  assert.equal((await q('SELECT status FROM job_queue WHERE id = $1', [job!.id]))[0].status, 'completed');
});
