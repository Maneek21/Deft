/**
 * Deleting an app and bringing it back: who may, what refuses it, two people
 * at once, the cards that wait, the reminders, installing again, and the log.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, mock } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { buildDeftAppPackage, prepareModuleArtifact } from '@deft/app-kit/core';
import { formatModuleRecordResourceId, type DeftModuleManifest } from '@deft/shared/modules';
import { appDateReminders } from '@deft/db/app-date-reminders';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { reconcileAgentChannelRuntimeAttempt } from '../src/lib/agent-channel-reconciliation.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { sendDueAppReminders } from '../src/lib/app-date-reminders.js';
import { stageAppPackage } from '../src/lib/app-service.js';
import { closeDb, db } from '../src/lib/db.js';
import {
  backfillDefaultModuleRecordSearch, createModuleRecord, getModuleInstallation, getModuleRecord, humanModuleActor, installModuleFromManifest,
  updateModuleInstallation, upgradeModuleInstallationToManifest, type ModuleInstallationView,
} from '../src/lib/module-service.js';
import { linkModuleRecordToTask } from '../src/lib/module-task-links.js';
import { raiseApprovalAttention } from '../src/lib/speed-inbox-refresh.js';
import { appRoutes } from '../src/routes/apps.js';
import { agentRoutes } from '../src/routes/agent.js';
import { auditRoutes } from '../src/routes/audit.js';
import { moduleInstallationRoutes } from '../src/routes/module-installations.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { setupSocket } from '../src/socket.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { damageAppFile } from './fixtures/damaged-app-file.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };

type Role = 'owner' | 'admin' | 'member' | 'guest';
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let ws: Workspace;
let elsewhere: Workspace;
let agent: Awaited<ReturnType<Workspace['agent']>>;
const people = {} as Record<Role, string>;
let outsider: string;

const q = async (query: ReturnType<typeof sql>) => (await db.execute(query)).rows as Array<Record<string, any>>;
const actor = () => humanModuleActor({ orgId: ws.orgId, userId: people.owner, role: 'owner', source: 'rest' });
const file = (slug: string, version = '1.0.0', name = `The ${slug}`) => ({ schema_version: '1', id: `workspace.${slug}`, slug, version, name,
  collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'due', label: 'Due', type: 'date' }],
    search: { title_field: 'name', subtitle_fields: [], fields: ['name'] } }] }) as unknown as DeftModuleManifest;
const install = (slug: string) => installModuleFromManifest(actor(), file(slug), { source: 'sideloaded' });
const addRecord = async (app: ModuleInstallationView, name: string, data: Record<string, unknown> = {}) => (await createModuleRecord(actor(), {
  module_id: app.module_id, collection_key: 'rows', data: { name, ...data }, relations: {}, expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() } as never)).record!.id;
const row = async (id: string) => (await q(sql`SELECT *, disabled_at = deleted_at AS same_instant, deleted_at::text AS deleted_text FROM module_installations WHERE id = ${id}`))[0]!;

/** A request on the web as this person, with the role the request carries. */
async function ask(userId: string, role: Role, method: string, path: string, body?: unknown, orgId = ws.orgId) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user' as never, { id: userId, org_id: orgId, role, email: 'x@test.invalid', name: 'x' } as never); await next(); });
  app.route('/api/module-installations', moduleInstallationRoutes);
  app.route('/api/modules', moduleRoutes);
  app.route('/api/audit', auditRoutes);
  app.route('/api/apps', appRoutes);
  app.route('/api/agent', agentRoutes);
  const response = await app.request(`/api${path}`, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const own = (method: string, path: string, body?: unknown) => ask(people.owner, 'owner', method, path, body);
const remove = (app: ModuleInstallationView, over: Record<string, unknown> = {}, who: [string, Role] = [people.owner, 'owner']) =>
  ask(...who, 'POST', `/module-installations/${app.id}/delete`, { typed_name: app.manifest.name, active_version_id: app.active_version_id, ...over });
const bringBack = (app: { id: string }) => own('POST', `/module-installations/${app.id}/restore`);

/** Runs `first`, then `second` once `first` waits, while a row is held; then lets them go. */
async function inOrder<A, B>(held: string, id: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const blocker = new pg.Client({ connectionString: url });
  await blocker.connect();
  const waiting = async (count: number) => {
    for (let tries = 0; tries < 500; tries += 1) {
      const { rows } = await blocker.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
      if (rows[0].n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`${count} sessions never waited`);
  };
  try {
    await blocker.query('BEGIN');
    await blocker.query(held, [id]);
    const one = first();
    await waiting(1);
    const two = second();
    await waiting(2);
    await blocker.query('COMMIT');
    return [await one, await two];
  } finally { await blocker.end(); }
}
const HELD_APP = 'SELECT 1 FROM module_installations WHERE id = $1 FOR UPDATE';
const HELD_PERSON = 'SELECT 1 FROM org_members WHERE user_id = $1 FOR UPDATE';

before(async () => {
  if (!url) return;
  [ws, elsewhere] = [await createAgentAccessWorkspace('Deletion'), await createAgentAccessWorkspace('Elsewhere')];
  for (const role of ['owner', 'admin', 'member', 'guest'] as const) people[role] = await ws.person(`${role[0]!.toUpperCase()}${role.slice(1)}`, role);
  outsider = await elsewhere.person('Outsider', 'owner');
  agent = await ws.agent('Clerk', people.owner);
  await agentMayChangeRecords(ws.orgId, agent.id);
});
after(async () => {
  if (ws) await dropWorkspace(ws.orgId, [...Object.values(people), agent.userId]);
  if (elsewhere) await dropWorkspace(elsewhere.orgId, [outsider]);
  await closeDb();
});

test('an owner is told what goes, types the name, and the app is gone at once and in the list of deleted apps', opts, async () => {
  const app = await install('boats'), other = await install('harbours');
  const [first, archived] = [await addRecord(app, 'Swan'), await addRecord(app, 'Heron')];
  await db.execute(sql`UPDATE module_records SET is_deleted = true, deleted_at = now(), deleted_by_actor_type = 'human', deleted_by_actor_id = 'x' WHERE id = ${archived}`);
  const task = await ws.task(people.owner);
  await linkModuleRecordToTask(actor(), task, formatModuleRecordResourceId(first));
  await updateModuleInstallation(actor(), 'boats', { agent_access: 'write' });

  const asked = await ask(people.admin, 'admin', 'GET', `/module-installations/${app.id}/deletion`);
  assert.deepEqual([asked.status, asked.body], [200, {
    app: { id: app.id, name: 'The boats', slug: 'boats', active_version_id: app.active_version_id, enabled: true },
    counts: { records: 1, archived_records: 1, linked_tasks: 1, links_from_other_apps: 0, reminders: 0, waiting_requests: 0 }, blocked: null,
  }]);

  const wrong = await remove(app, { typed_name: 'the boats' });
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'MODULE_DELETE_NAME_MISMATCH']);
  const stale = await remove(app, { active_version_id: randomUUID() });
  assert.deepEqual([stale.status, stale.body.code], [409, 'MODULE_CHANGED']);
  assert.equal((await remove(app, { typed_name: 5 })).status, 400);
  assert.equal((await row(app.id)).is_deleted, false);

  const answer = await remove(app, { typed_name: '  The boats ' }, [people.admin, 'admin']);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { deleted_app } = answer.body;
  assert.deepEqual({ ...deleted_app, deleted_at: null, erase_on: null },
    { id: app.id, name: 'The boats', slug: 'boats', deleted_at: null, deleted_by: { id: people.admin, name: 'Admin' }, erase_on: null });
  assert.equal(Date.parse(deleted_app.erase_on) - Date.parse(deleted_app.deleted_at), 720 * 3_600_000);
  assert.ok(Math.abs(Date.parse(deleted_app.deleted_at) - Date.now()) < 60_000);
  const stored = await row(app.id);
  assert.deepEqual([stored.is_deleted, stored.is_enabled, stored.same_instant, stored.agent_access, stored.deleted_by_actor_type, stored.updated_by_actor_id],
    [true, false, true, 'none', 'human', people.admin]);
  assert.ok(!(await own('GET', '/modules')).body.modules.some((one: { id: string }) => one.id === app.id));

  // Gone already, unknown, or of another workspace: the same answer.
  assert.deepEqual([(await remove(app)).status, (await own('GET', `/module-installations/${app.id}/deletion`)).body.code], [404, 'MODULE_NOT_FOUND']);
  for (const path of [`/module-installations/${randomUUID()}/restore`, `/module-installations/${other.id}/restore`, '/module-installations/a%00b/restore']) {
    const missing = await own('POST', path);
    assert.deepEqual([missing.status, missing.body.code], [404, 'MODULE_NOT_FOUND'], path);
  }
  for (const [method, path, body] of [['GET', `${other.id}/deletion`], ['POST', `${other.id}/delete`, { typed_name: 'The harbours', active_version_id: other.active_version_id }], ['POST', `${app.id}/restore`]] as const) {
    assert.equal((await ask(outsider, 'owner', method, `/module-installations/${path}`, body, elsewhere.orgId)).status, 404, path);
  }
  assert.deepEqual((await ask(outsider, 'owner', 'GET', '/module-installations/deleted', undefined, elsewhere.orgId)).body, { deleted_apps: [] });

  // Newest first.
  assert.equal((await remove(other)).status, 200);
  assert.deepEqual((await own('GET', '/module-installations/deleted')).body.deleted_apps.map((one: { slug: string }) => one.slug), ['harbours', 'boats']);

  // It comes back with its records and links, also after the 30 days, while its row is there.
  await db.execute(sql`UPDATE module_installations SET deleted_at = deleted_at - interval '40 days', disabled_at = disabled_at - interval '40 days' WHERE id = ${app.id}`);
  assert.deepEqual([(await bringBack(app)).body, (await bringBack(other)).status], [{ installation: { id: app.id, slug: 'boats', enabled: true } }, 200]);
  assert.equal((await bringBack(app)).status, 404);
  const back = await row(app.id);
  assert.deepEqual([back.is_deleted, back.deleted_at, back.deleted_by_actor_type, back.deleted_by_actor_id, back.is_enabled, back.disabled_at, back.agent_access],
    [false, null, null, null, true, null, 'none']);
  assert.equal((await getModuleRecord(actor(), first)).data.name, 'Swan');
  assert.deepEqual((await own('GET', `/module-installations/${app.id}/deletion`)).body.counts,
    { records: 1, archived_records: 1, linked_tasks: 1, links_from_other_apps: 0, reminders: 0, waiting_requests: 0 });
});

test('only somebody who is an owner or admin now', opts, async () => {
  const kept = await install('kept'), gone = await install('gone-already');
  assert.equal((await remove(gone)).status, 200);
  const demoted = await ws.person('Demoted', 'member'), left = await ws.person('Left', 'admin');
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE user_id = ${left}`);
  const refused: Array<[string, Role]> = [[people.member, 'member'], [people.guest, 'guest'], [agent.userId, 'member'],
    // The request still carries the role from before.
    [demoted, 'owner'], [left, 'admin'], [agent.userId, 'admin']];
  for (const [userId, role] of refused) {
    for (const [method, path, body] of [['GET', 'deleted'], ['GET', `${kept.id}/deletion`], ['POST', `${kept.id}/delete`, { typed_name: 'The kept', active_version_id: kept.active_version_id }],
      ['POST', `${kept.id}/delete`, {}], ['POST', `${gone.id}/restore`]] as const) {
      // A body that is no request is told so only to somebody who could send one.
      if (body && Object.keys(body).length === 0 && role !== 'member' && role !== 'guest') continue;
      const answer = await ask(userId, role, method, `/module-installations/${path}`, body);
      assert.deepEqual([answer.status, answer.body.code], [403, 'MODULE_ACCESS_DENIED'], `${role} ${method} ${path}`);
    }
  }
  assert.deepEqual([(await row(kept.id)).is_deleted, (await row(gone.id)).is_deleted], [false, true]);
  assert.equal((await bringBack(gone)).status, 200);
  await dropPeople([demoted, left]);
});
const dropPeople = async (ids: string[]) => { for (const id of ids) { await db.execute(sql`DELETE FROM org_members WHERE user_id = ${id}`); await db.execute(sql`DELETE FROM users WHERE id = ${id}`); } };

test('an app of a package, and one with a public form or answers from one, is not deleted and says why', opts, async () => {
  const app = await install('bound');
  const digest = `sha256:${'a'.repeat(64)}`, id = randomUUID();
  const add = { package: sql`INSERT INTO app_module_bindings (id, org_id, app_installation_id, app_version_id, module_installation_id, module_version_id, module_id)
      VALUES (${id}, ${ws.orgId}, 'x', 'x', ${app.id}, ${app.active_version_id}, ${app.module_id})`,
    form: sql`INSERT INTO app_public_endpoints (id, org_id, slug_digest, app_installation_id, app_version_id, grant_snapshot_id, installation_lifecycle_epoch, installation_grant_epoch,
      module_installation_id, collection_key, review_digest, reviewed_by_user_id, reviewed_at, public_label)
      VALUES (${id}, ${ws.orgId}, ${digest}, 'x', 'x', 'x', 1, 1, ${app.id}, 'rows', ${digest}, 'x', now(), 'Form')`,
    answer: sql`INSERT INTO app_canonical_claims (id, org_id, endpoint_id, ingress_id, provider_kind, provider_instance_id, resource_type, resource_id, claim_kind)
      VALUES (${id}, ${ws.orgId}, 'x', 'x', 'module', ${app.id}, 'rows', 'x', 'exclusive')` };
  const without = async (query: ReturnType<typeof sql>) => db.transaction(async (tx) => { await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`); await tx.execute(query); });
  for (const [what, table, code] of [['package', 'app_module_bindings', 'MODULE_OWNED_BY_PACKAGE'], ['form', 'app_public_endpoints', 'MODULE_HAS_PUBLIC_FORM'], ['answer', 'app_canonical_claims', 'MODULE_HAS_PUBLIC_FORM']] as const) {
    await without(add[what]);
    try {
      const { blocked } = (await own('GET', `/module-installations/${app.id}/deletion`)).body;
      assert.equal(blocked.code, code);
      const refused = await remove(app);
      assert.deepEqual([refused.status, refused.body], [409, { error: blocked.message, code }]);
      assert.equal((await row(app.id)).is_deleted, false);
    } finally { await without(sql`DELETE FROM ${sql.identifier(table)} WHERE id = ${id}`); }
  }
  assert.equal((await remove(app)).status, 200);
});

test('two people at once: one deletion, one return, and never a change to an app that is deleted', opts, async () => {
  const app = await install('busy');
  const codes = (answers: Array<{ status: number }>) => answers.map(({ status }) => status);
  const refusal = (work: Promise<unknown>) => work.then(() => 'saved', (error: { code?: string }) => error.code);

  assert.deepEqual(codes(await inOrder(HELD_APP, app.id, () => remove(app), () => remove(app, {}, [people.admin, 'admin']))), [200, 404]);
  assert.deepEqual(codes(await inOrder(HELD_APP, app.id, () => bringBack(app), () => ask(people.admin, 'admin', 'POST', `/module-installations/${app.id}/restore`))), [200, 404]);

  // An update that comes first is seen by the deletion; one that comes second finds no app.
  const next = (version: string) => getModuleInstallation(actor(), { slug: 'busy' }).then((now) =>
    () => refusal(upgradeModuleInstallationToManifest(actor(), 'busy', file('busy', version), { source: 'sideloaded', expected_active_manifest_digest: now.manifest_digest })));
  const update = await next('1.1.0');
  const [updated, late] = await inOrder(HELD_PERSON, people.owner, update, () => remove(app));
  assert.deepEqual([updated, late.status, late.body.code], ['saved', 409, 'MODULE_CHANGED']);
  const now = await getModuleInstallation(actor(), { slug: 'busy' });
  const tooLate = await next('1.2.0');
  const [deleted, refused] = await inOrder(HELD_PERSON, people.owner, () => remove(now), tooLate);
  assert.deepEqual([deleted.status, refused], [200, 'MODULE_NOT_FOUND']);
  assert.equal((await bringBack(app)).status, 200);

  // The same with a record that is saved.
  const count = async () => (await q(sql`SELECT count(*)::int AS n FROM module_records WHERE installation_id = ${app.id}`))[0]!.n;
  const [saved, after] = await inOrder(HELD_APP, app.id, () => refusal(addRecord(now, 'In time')), () => remove(now));
  assert.deepEqual([saved, after.status, await count()], ['saved', 200, 1]);
  const [{ records }] = await q(sql`SELECT after_state ->> 'records' AS records FROM audit_log WHERE entity_id = ${app.id} AND action = 'app.delete' ORDER BY created_at DESC LIMIT 1`) as [{ records: string }];
  assert.equal(records, '1', 'the deletion waited for the record and counts it');
  assert.equal((await bringBack(app)).status, 200);
  const [before, lost] = await inOrder(HELD_APP, app.id, () => remove(now), () => refusal(addRecord(now, 'Too late')));
  assert.deepEqual([before.status, lost, await count()], [200, 'MODULE_NOT_FOUND', 1]);

  // The same app installed again at that moment waits for the deletion, and is told of it.
  assert.equal((await bringBack(app)).status, 200);
  const [, again] = await inOrder(HELD_PERSON, people.owner, () => remove(now), () => own('POST', '/modules/sideload', file('busy')));
  assert.deepEqual([again.status, again.body.code], [409, 'MODULE_RECENTLY_DELETED']);
});

test('an app whose stored file cannot be read is deleted and brought back; without a usable name it is called by its slug', opts, async () => {
  const app = await install('damaged');
  for (const [how, name] of [['unreadable', 'DamagedFileMarkerqz'], ['digest', 'DamagedFileMarkerqz']] as const) {
    const repair = await damageAppFile(app.id, how);
    try {
      assert.equal((await own('GET', `/module-installations/${app.id}/deletion`)).body.app.name, name);
      assert.equal((await remove(app, { typed_name: name })).status, 200, how);
      assert.equal((await bringBack(app)).status, 200, how);
    } finally { await repair(); }
  }
  const [{ manifest }] = await q(sql`SELECT manifest FROM module_versions WHERE installation_id = ${app.id}`) as [{ manifest: object }];
  const write = (value: unknown) => db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
    await tx.execute(sql`UPDATE module_versions SET manifest = ${JSON.stringify(value)}::jsonb WHERE installation_id = ${app.id}`);
  });
  for (const name of [undefined, 7, '   ', 'two\nlines', 'x'.repeat(201)]) {
    await write({ name });
    assert.equal((await own('GET', `/module-installations/${app.id}/deletion`)).body.app.name, 'damaged');
  }
  assert.equal((await remove(app, { typed_name: 'damaged' })).body.deleted_app.name, 'damaged');
  assert.equal((await own('POST', '/modules/sideload', file('damaged'))).body.details.name, 'damaged');
  assert.equal((await bringBack(app)).status, 200);
  await write(manifest);
  assert.equal((await getModuleInstallation(actor(), { slug: 'damaged' })).id, app.id);
});

test('every open list is told to look again, by a message that names no app', opts, async () => {
  const app = await install('signalled');
  const io = setupSocket(createServer());
  const heard: unknown[] = [];
  const to = mock.method(io, 'to', (room: string) => ({ emit: (event: string, payload: unknown) => { if (event === 'module:changed') heard.push([room, payload]); return true; } }) as never);
  try {
    assert.equal((await remove(app, { typed_name: 'wrong' })).status, 400);
    assert.deepEqual(heard, []);
    assert.equal((await remove(app)).status, 200);
    assert.equal((await bringBack(app)).status, 200);
  } finally { to.mock.restore(); }
  assert.deepEqual(heard, ['deleted', 'restored'].map((change) => [`org-members:${ws.orgId}`, { change, installation_id: app.id }]));
});

test('an app that was off stays off', opts, async () => {
  const app = await install('sleeping');
  await updateModuleInstallation(actor(), 'sleeping', { enabled: false });
  const { disabled_at } = await row(app.id);
  assert.equal((await remove(app)).status, 200);
  assert.deepEqual([(await row(app.id)).disabled_at, (await row(app.id)).same_instant], [disabled_at, false]);
  assert.deepEqual((await bringBack(app)).body, { installation: { id: app.id, slug: 'sleeping', enabled: false } });
  assert.deepEqual([(await row(app.id)).disabled_at, (await row(app.id)).is_enabled], [disabled_at, false]);
});

test('a deleted app reminds nobody, and once it is back no date that passed is told', opts, async () => {
  const app = await install('renewals');
  const today = new Date().toISOString().slice(0, 10);
  await addRecord(app, 'Lapsed', { due: today });
  await db.insert(appDateReminders).values({ org_id: ws.orgId, installation_id: app.id, collection_key: 'rows', date_field: 'due', days_before: 0,
    recipient_user_id: people.member, stand_in_user_id: people.owner, starts_at: new Date('2001-01-01T00:00:00Z') });
  const told = async () => (await q(sql`SELECT count(*)::int AS n FROM notifications WHERE org_id = ${ws.orgId} AND type = 'reminder'`))[0]!.n;
  const starts = async () => (await q(sql`SELECT starts_at::text AS at FROM app_date_reminders WHERE installation_id = ${app.id}`))[0]!.at as string;
  const evening = new Date(`${today}T23:30:00Z`);
  assert.equal((await own('GET', `/module-installations/${app.id}/deletion`)).body.counts.reminders, 1);
  assert.equal((await remove(app)).status, 200);
  await sendDueAppReminders(evening);
  assert.equal(await told(), 0);
  assert.equal(await starts(), '2001-01-01 00:00:00');
  assert.equal((await bringBack(app)).status, 200);
  assert.ok(Date.now() - Date.parse(`${await starts()}Z`) < 60_000, 'they begin anew when it is back');
  // A day on, the date lies before the start.
  await db.execute(sql`UPDATE app_date_reminders SET starts_at = starts_at + interval '1 day' WHERE installation_id = ${app.id}`);
  await sendDueAppReminders(new Date(evening.getTime() + 86_400_000));
  assert.equal(await told(), 0);
});

/** Puts up one card of the agent's, waiting, or carried out already. */
async function card(action: string, params: Record<string, unknown>): Promise<string> {
  const { actionId, error } = await executeActionDirect(action, params, ws.orgId, people.owner, null, 'full', { source: 'agent_chat', agentEmployeeId: agent.id }) as { actionId?: string; error?: string };
  assert.ok(actionId, `${action}: ${error}`);
  return actionId;
}
const cardRow = async (id: string) => (await q(sql`SELECT * FROM agent_actions WHERE id = ${id}`))[0]!;

for (const [how, reason, end] of [
  ['deleted', 'The app was deleted before this action was reviewed', async (app: ModuleInstallationView) => { assert.equal((await remove(app)).status, 200); }],
  ['turned off', 'The app was turned off before this action was reviewed', async (app: ModuleInstallationView) => { await updateModuleInstallation(actor(), app.slug, { enabled: false }); }],
] as const) test(`the cards that wait for an app that is ${how} are closed, and no other`, opts, async () => {
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${agent.id}`);
  const name = how.replace(' ', '-');
  const app = await install(`cards-${name}`), other = await install(`others-${name}`);
  for (const { slug } of [app, other]) await updateModuleInstallation(actor(), slug, { agent_access: 'write' });
  const [record, elsewhereRecord] = [await addRecord(app, 'Quillfeather'), await addRecord(other, 'Other')];
  const [task, linkedTask] = [await ws.task(people.owner), await ws.task(people.owner)];
  await linkModuleRecordToTask(actor(), linkedTask, formatModuleRecordResourceId(record));
  const change = { expected_revision: 1, expected_manifest_digest: app.manifest_digest };
  const key = () => randomUUID();
  const link = (id: string, to: string) => ({ resource_id: formatModuleRecordResourceId(id), task_identifier: to, idempotency_key: key() });
  const closing = {
    create: await card('module_record_create', { module_id: app.module_id, collection_key: 'rows', data: { name: 'New' }, relations: {}, expected_manifest_digest: app.manifest_digest, idempotency_key: key() }),
    update: await card('module_record_update', { record_id: record, patch: { name: 'Changed' }, unset_fields: [], relations: {}, ...change, idempotency_key: key() }),
    archive: await card('module_record_archive', { record_id: record, ...change, idempotency_key: key() }),
    link: await card('module_record_task_link', link(record, task)),
    unlink: await card('module_record_task_unlink', link(record, linkedTask)),
  };
  const staying = {
    link: await card('module_record_task_link', link(elsewhereRecord, task)),
    update: await card('module_record_update', { record_id: elsewhereRecord, patch: { name: 'Changed' }, unset_fields: [], relations: {}, expected_revision: 1, expected_manifest_digest: other.manifest_digest, idempotency_key: key() }),
    task: await card('create_task', { title: 'Follow up', project_id: ws.projectId, link_record: formatModuleRecordResourceId(record) }),
  };
  for (const id of [...Object.values(closing), ...Object.values(staying)]) assert.equal((await cardRow(id)).approval_status, 'pending');
  // An approved link is ended by whoever carries it out.
  const carried = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_status, approval_tier, source)
    SELECT ${carried}, org_id, user_id, action, params - 'idempotency_key', 'approved', approval_tier, source FROM agent_actions WHERE id = ${closing.link}`);
  for (const id of Object.values(closing)) await raiseApprovalAttention(ws.orgId, id);
  assert.ok((await q(sql`SELECT 1 FROM attention_items WHERE source_id = ${closing.link} AND state <> 'resolved'`)).length > 0);
  assert.equal((await own('GET', `/module-installations/${app.id}/deletion`)).body.counts.waiting_requests, 5);

  await end(app);
  for (const [what, id] of Object.entries(closing)) {
    const closed = await cardRow(id);
    assert.deepEqual([closed.approval_status, closed.error], ['expired', reason], what);
    assert.equal('idempotency_key' in closed.params, false, what);
    assert.match(closed.params.idempotency_digest, /^sha256:/, what);
    assert.match(closed.params.input_digest, /^sha256:/, what);
    assert.equal((await q(sql`SELECT 1 FROM action_receipts WHERE action_id = ${id}`)).length, 1, what);
    assert.equal((await q(sql`SELECT 1 FROM attention_items WHERE source_id = ${id} AND state <> 'resolved'`)).length, 0, what);
  }
  assert.equal((await cardRow(closing.link)).params.resource_id, formatModuleRecordResourceId(record));
  for (const [what, id] of Object.entries(staying)) assert.equal((await cardRow(id)).approval_status, 'pending', what);
  assert.deepEqual([(await cardRow(carried)).approval_status, (await cardRow(carried)).executed_at], ['approved', null]);

  // The task that waits is made, and says that the link could not be.
  const approved = await own('POST', `/agent/actions/${staying.task}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const { result } = await cardRow(staying.task);
  assert.ok(result.task_id);
  assert.equal(result.linked_record.edge_id, undefined);
  assert.match(result.linked_record.error, how === 'deleted' ? /not found/ : /turned off/);
  assert.equal((await q(sql`SELECT 1 FROM cross_references WHERE target_id = ${result.task_id} AND source_type = 'module_record'`)).length, 0);
});

test('an app that agents may only read again keeps the cards that link to tasks', opts, async () => {
  const app = await install('read-only');
  await updateModuleInstallation(actor(), 'read-only', { agent_access: 'write' });
  const id = await card('module_record_task_link', { resource_id: formatModuleRecordResourceId(await addRecord(app, 'One')), task_identifier: await ws.task(people.owner), idempotency_key: randomUUID() });
  await updateModuleInstallation(actor(), 'read-only', { agent_access: 'read' });
  assert.equal((await cardRow(id)).approval_status, 'pending');
});

test('installing the same id or slug while the old one can be brought back says where to find it', opts, async () => {
  const app = await install('vendors');
  const contacts = await own('POST', '/modules/bundled/contacts/install');
  assert.equal(contacts.status, 201, JSON.stringify(contacts.body));
  const starter = async (userId = people.owner, role: Role = 'owner') => (await ask(userId, role, 'GET', '/modules/bundled')).body.modules.find((one: { slug: string }) => one.slug === 'contacts');
  assert.equal('recently_deleted' in await starter(), false);
  for (const one of [app, contacts.body.module]) assert.equal((await remove(one)).status, 200);

  const refused = async (answer: { status: number; body: any }, id: string, name: string, what: string) => {
    assert.deepEqual([answer.status, answer.body.code, answer.body.details], [409, 'MODULE_RECENTLY_DELETED', { id, name }], `${what} ${JSON.stringify(answer.body)}`);
    assert.match(answer.body.error, /Settings > Apps > Recently deleted/);
  };
  await refused(await own('POST', '/modules/sideload', file('vendors', '2.0.0', 'Another name')), app.id, 'The vendors', 'both');
  await refused(await own('POST', '/modules/sideload', { ...file('vendors'), slug: 'vendors-two' }), app.id, 'The vendors', 'id');
  await refused(await own('POST', '/modules/sideload', { ...file('vendors'), id: 'workspace.vendors-two' }), app.id, 'The vendors', 'slug');
  await refused(await own('POST', '/modules/bundled/contacts/install'), contacts.body.module.id, contacts.body.module.manifest.name, 'bundled');

  const part = { ...file('vendors'), collections: [{ ...file('vendors').collections[0]!, views: [{ key: 'all', name: 'All', type: 'table' as const, fields: ['name'] }] }], navigation: { default_collection: 'rows', default_view: 'all' } };
  const artifact = await prepareModuleArtifact({ path: 'modules/vendors/deft.module.json', manifest: part as never });
  const pkg = await buildDeftAppPackage({ manifest: { schema_version: '0', id: 'workspace.vendor-package', version: '1.0.0', name: 'Package', license: 'AGPL-3.0-only', compatibility: { app_protocol: '0' },
    modules: [{ module_id: part.id, version: part.version, manifest_path: artifact.path, manifest_digest: artifact.digest }], navigation: [] }, artifacts: [artifact] });
  const staged = await stageAppPackage(actor(), pkg.json);
  await refused(await own('POST', `/apps/${staged.id}/activate`, { expected_package_digest: staged.package_digest }), app.id, 'The vendors', 'package');

  // Only owners and admins are told, and a member may not install at all.
  assert.deepEqual([(await starter()).installed, (await starter()).recently_deleted], [false, { id: contacts.body.module.id }]);
  assert.equal('recently_deleted' in await starter(people.member, 'member'), false);
  assert.equal((await ask(people.member, 'member', 'POST', '/modules/bundled/contacts/install')).status, 403);
  // Another workspace may install it.
  assert.equal((await ask(outsider, 'owner', 'POST', '/modules/sideload', file('vendors'), elsewhere.orgId)).status, 201);

  assert.equal((await bringBack(contacts.body.module)).status, 200);
  assert.deepEqual([(await starter()).installed, 'recently_deleted' in await starter()], [true, false]);
  assert.equal((await bringBack(app)).status, 200);
  assert.equal((await own('POST', '/modules/sideload', file('vendors'))).body.code, 'MODULE_ALREADY_INSTALLED');
});

test('the log tells owners and admins once of each, with numbers and no value of a record', opts, async () => {
  const app = await install('logged');
  await addRecord(app, 'Quillfeather');
  assert.equal((await remove(app)).status, 200);
  assert.equal((await bringBack(app)).status, 200);
  for (const role of ['owner', 'admin'] as const) {
    const entries = (await ask(people[role], role, 'GET', '/audit?limit=200')).body.filter((entry: { entity_id: string }) => entry.entity_id === app.id);
    assert.deepEqual(entries.map((entry: any) => [entry.action, entry.actor_id, entry.after_state]), [
      ['app.restore', people.owner, { name: 'The logged', slug: 'logged', enabled: true, records: 1, archived_records: 0, linked_tasks: 0, links_from_other_apps: 0, reminders: 0 }],
      ['app.delete', people.owner, { name: 'The logged', slug: 'logged', records: 1, archived_records: 0, linked_tasks: 0, links_from_other_apps: 0, reminders: 0, waiting_requests: 0 }],
    ]);
    assert.doesNotMatch(JSON.stringify(entries), /Quillfeather/);
  }
  assert.equal((await ask(people.member, 'member', 'GET', '/audit')).status, 403);
});

test('a deleted app is left out of a card’s name, of an agent’s run report and of the titles that are filled in later', opts, async () => {
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${agent.id}`);
  const app = await install('readers');
  await updateModuleInstallation(actor(), 'readers', { agent_access: 'write' });
  const create = await card('module_record_create', { module_id: app.module_id, collection_key: 'rows', data: { name: 'New' }, relations: {}, expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() });
  const approved = await own('POST', `/agent/actions/${create}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const batch = randomUUID(), eventId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_status, approval_tier, source)
    VALUES (${batch}, ${ws.orgId}, ${people.owner}, 'module_record_bulk_create', ${JSON.stringify({ module_id: app.module_id })}::jsonb, 'expired', 'full', 'agent_chat')`);
  await db.transaction(async (tx) => { await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`); 
    await tx.execute(sql`UPDATE agent_actions SET channel_event_id = ${eventId}, runtime_request_key = 'run-1' WHERE id = ${create}`);
    await tx.execute(sql`INSERT INTO agent_channel_delivery_attempts (id, org_id, agent_employee_id, event_id, direction, status, idempotency_key, created_at)
      VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, ${eventId}, 'outbound_runtime', 'accepted', 'run-1', now() - interval '1 hour')`);
  });
  const run = async () => (await reconcileAgentChannelRuntimeAttempt({ orgId: ws.orgId, employeeId: agent.id, runtimeRequestKey: 'run-1',
    event: { id: eventId, source_kind: 'message', source_id: null, space_id: null } as never }))!.effects.module_mutations.artifacts.map((one) => one.module_slug);
  const named = async () => JSON.stringify([...(await approvalReviewFacts({ id: people.owner, org_id: ws.orgId, role: 'owner' }, [batch])).values()]);
  const record = await addRecord(app, 'Untitled yet');
  const title = async () => (await q(sql`SELECT search_title FROM module_records WHERE id = ${record}`))[0]!.search_title;
  await db.execute(sql`UPDATE module_records SET search_title = '' WHERE id = ${record}`);
  assert.deepEqual([await run(), /The readers/.test(await named())], [['readers'], true]);

  assert.equal((await remove(app)).status, 200);
  await backfillDefaultModuleRecordSearch();
  assert.deepEqual([await run(), /The readers/.test(await named()), await title()], [[], false, '']);
  assert.equal((await bringBack(app)).status, 200);
  await backfillDefaultModuleRecordSearch();
  assert.deepEqual([await run(), /The readers/.test(await named()), await title()], [['readers'], true, 'Untitled yet']);
});
