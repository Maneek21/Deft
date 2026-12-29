/**
 * The whole way of an app through the real routes and the real daily job:
 * install, fill, delete, bring back, delete again, and 720 hours later it is
 * erased. Then bringing back and the clean-up at the same moment.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/app-delete-whole-way-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { executeToolCall } from '../src/lib/agent-context.js';
import { closeDb, db } from '../src/lib/db.js';
import { dueDeletedApps, eraseDeletedApp } from '../src/lib/deleted-app-erase.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { moduleInstallationRoutes } from '../src/routes/module-installations.js';
import { moduleTaskLinkRoutes } from '../src/routes/module-task-links.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { searchRoutes } from '../src/routes/search.js';
import { handleDeletedAppErase } from '../src/workers/handlers/deleted-app-erase.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };

type Role = 'owner' | 'member' | 'guest';
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let agent: Awaited<ReturnType<(typeof ws)['agent']>>;
let bearer: string;
const people = {} as Record<Role, string>;
const q = async (query: ReturnType<typeof sql>) => (await db.execute(query)).rows as Array<Record<string, any>>;

async function ask(role: Role, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user' as never, { id: people[role], org_id: ws.orgId, role, email: null, name: role } as never); await next(); });
  app.route('/api', moduleTaskLinkRoutes);
  app.route('/api/modules', moduleRoutes);
  app.route('/api/module-installations', moduleInstallationRoutes);
  app.route('/api/search', searchRoutes);
  const response = await app.request(`/api${path}`, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(role: Role, method: string, path: string, body?: unknown) {
  const answer = await ask(role, method, path, body);
  assert.ok(answer.status < 300, `${method} ${path}: ${JSON.stringify(answer)}`);
  return answer.body;
}
const deletedApps = async () => (await ok('owner', 'GET', '/module-installations/deleted')).deleted_apps;

/** An agent with a key of its own, and Defty for a member: what each reads of a record. */
async function agentsRead(recordId: string): Promise<boolean[]> {
  const app = new Hono();
  app.route('/api/mcp/v1', mcpServerV1Routes);
  const keyed = await (await app.request('/api/mcp/v1', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'module_record_get', arguments: { record_id: recordId } } }) })).text();
  const defty = await executeToolCall('module_record_get', { record_id: recordId }, ws.orgId, people.member).then((answer) => JSON.stringify(answer), String);
  return [keyed.includes('Ada Example'), defty.includes('Ada Example')];
}

type Filled = { id: string; first: string; second: string; task: string };
/** The Contacts starter with two people, a task linked to the first, and a saved view. */
async function installAndFill(): Promise<Filled> {
  await ok('owner', 'POST', '/modules/bundled/contacts/install');
  const { module } = await ok('owner', 'PATCH', '/modules/contacts', { agent_access: 'read' });
  const add = async (name: string) => (await ok('member', 'POST', '/modules/contacts/records', { collection_key: 'contacts', data: { name }, relations: {},
    expected_manifest_digest: module.manifest_digest, idempotency_key: randomUUID() })).record.id as string;
  const [first, second] = [await add('Ada Example'), await add('Ben Example')];
  const task = await ws.task(people.member);
  await ok('member', 'POST', `/tasks/${task}/module-records`, { resource_id: `module_record:${first}` });
  await ok('member', 'POST', '/modules/contacts/saved-views', { collection_key: 'contacts', name: 'My people', config: { type: 'table', fields: ['name'], filters: [] } });
  return { id: module.id, first, second, task };
}
const remove = async (id: string) => {
  const { app } = await ok('owner', 'GET', `/module-installations/${id}/deletion`);
  return ok('owner', 'POST', `/module-installations/${id}/delete`, { typed_name: app.name, active_version_id: app.active_version_id });
};
const restore = (id: string) => ask('owner', 'POST', `/module-installations/${id}/restore`);
/** As if it had been deleted that much earlier. */
const earlier = (id: string, hours: number) => q(sql`UPDATE module_installations SET deleted_at = deleted_at - ${`${hours} hours`}::interval, disabled_at = disabled_at - ${`${hours} hours`}::interval WHERE id = ${id}`);
const cleanUp = () => handleDeletedAppErase({ data: {} }, { uptimeMs: 7_200_000 });

/** What each person reads of the app: the app, its list, its record, the task's records, the search. */
async function seen(app: Filled) {
  const read = async (role: Role) => {
    const answers = await Promise.all([ask(role, 'GET', '/modules/contacts'), ask(role, 'GET', '/modules/contacts/records?collection_key=contacts'),
      ask(role, 'GET', `/modules/contacts/records/${app.first}?collection_key=contacts`), ask(role, 'GET', `/tasks/${app.task}/module-records`), ask(role, 'GET', '/search?q=Ada')]);
    return answers.map(({ status, body }) => status === 200 && /Ada Example|"slug":"contacts"/.test(JSON.stringify(body)));
  };
  return { owner: await read('owner'), member: await read('member'), guest: await read('guest'), agents: await agentsRead(app.first) };
}
const all = [true, true, true, true, true], none = [false, false, false, false, false];
/** What is stored of the app. */
const stored = async ({ id, first }: Filled) => (await q(sql`SELECT
  (SELECT count(*)::int FROM module_installations WHERE id = ${id}) AS apps, (SELECT count(*)::int FROM module_versions WHERE installation_id = ${id}) AS versions,
  (SELECT count(*)::int FROM module_records WHERE installation_id = ${id}) AS records, (SELECT count(*)::int FROM module_saved_views WHERE installation_id = ${id}) AS views,
  (SELECT count(*)::int FROM cross_references WHERE source_id = ${`module_record:${first}`} OR target_id = ${`module_record:${first}`}) AS links`))[0]!;
const whole = { apps: 1, versions: 1, records: 2, views: 1, links: 1 }, nothing = { apps: 0, versions: 0, records: 0, views: 0, links: 0 };

/** Runs `first`; once it waits with the app in its hands, runs `second`, which waits for the app; then lets both go. */
async function atOnce<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const blocker = new pg.Client({ connectionString: url });
  await blocker.connect();
  const waiting = async (count: number) => {
    for (let tries = 0; tries < 400; tries += 1) {
      const { rows } = await blocker.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0');
      if (rows[0].n >= count) return;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    throw new Error(`${count} sessions never waited`);
  };
  try {
    // Both write their line in the log last, with all the rest done and the app still held.
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE audit_log IN SHARE MODE');
    const one = first();
    await waiting(1);
    const two = second();
    await waiting(2);
    await blocker.query('COMMIT');
    return [await one, await two];
  } finally { await blocker.end(); }
}

before(async () => {
  if (!url) return;
  ws = await createAgentAccessWorkspace('Whole way');
  for (const role of ['owner', 'member', 'guest'] as const) people[role] = await ws.person(role, role);
  agent = await ws.agent('Clerk', people.owner);
  bearer = (await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: agent.id, bcryptRounds: 4 })).raw;
});
after(async () => {
  if (ws) await dropWorkspace(ws.orgId, [...Object.values(people), agent.userId]);
  if (url) await q(sql`DELETE FROM job_queue WHERE name = 'deleted-app-erase'`);
  await closeDb();
});

test('installed, filled, deleted, brought back, deleted again, and erased 720 hours later', opts, async () => {
  const app = await installAndFill();
  assert.deepEqual(await seen(app), { owner: all, member: all, guest: none, agents: [true, true] });
  assert.deepEqual(await stored(app), whole);

  const { app: question } = await ok('owner', 'GET', `/module-installations/${app.id}/deletion`);
  const wrong = await ask('owner', 'POST', `/module-installations/${app.id}/delete`, { typed_name: 'Another name', active_version_id: question.active_version_id });
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'MODULE_DELETE_NAME_MISMATCH']);
  assert.equal((await remove(app.id)).deleted_app.id, app.id);
  assert.deepEqual(await seen(app), { owner: none, member: none, guest: none, agents: [false, false] });
  assert.deepEqual((await deletedApps()).map((one: { id: string }) => one.id), [app.id]);

  assert.equal((await restore(app.id)).status, 200);
  assert.deepEqual(await seen(app), { owner: all, member: all, guest: none, agents: [false, false] });
  assert.equal((await ok('member', 'GET', '/modules/contacts/saved-views?collection_key=contacts')).views?.length, 1);
  await ok('owner', 'PATCH', '/modules/contacts', { agent_access: 'read' });
  assert.deepEqual(await agentsRead(app.first), [true, true]);

  await remove(app.id);
  await earlier(app.id, 719);
  await cleanUp();
  assert.deepEqual(await stored(app), whole);
  await earlier(app.id, 1);
  await cleanUp();
  assert.deepEqual(await stored(app), nothing);
  assert.deepEqual(await deletedApps(), []);
  const late = await restore(app.id);
  assert.deepEqual([late.status, late.body.code], [404, 'MODULE_NOT_FOUND']);
  const { module } = await ok('owner', 'POST', '/modules/bundled/contacts/install');
  assert.notEqual(module.id, app.id);
  assert.deepEqual((await ok('member', 'GET', '/modules/contacts/records?collection_key=contacts')).records, []);
  await remove(module.id);
  await earlier(module.id, 720);
  await cleanUp();
});

test('bringing back and the clean-up at the same moment: the one that came first is done whole', opts, async () => {
  const app = await installAndFill();
  await remove(app.id);
  await earlier(app.id, 720);
  const [back, erased] = await atOnce(() => restore(app.id), () => eraseDeletedApp({ id: app.id, org_id: ws.orgId }));
  assert.deepEqual([back.status, erased], [200, false]);
  assert.deepEqual(await stored(app), whole);
  assert.deepEqual((await seen(app)).member, all);

  await remove(app.id);
  await earlier(app.id, 720);
  const [gone, late] = await atOnce(() => eraseDeletedApp({ id: app.id, org_id: ws.orgId }), () => restore(app.id));
  assert.deepEqual([gone, late.status, late.body.code], [true, 404, 'MODULE_NOT_FOUND']);
  assert.deepEqual(await stored(app), nothing);
  assert.deepEqual((await seen(app)).member, none);
});

test('an app that was brought back after its 30 days is not erased by a run that had read its list before, nor when it was deleted again since', opts, async () => {
  const app = await installAndFill();
  await remove(app.id);
  await earlier(app.id, 800);
  const [listed] = (await dueDeletedApps()).filter(({ id }) => id === app.id);
  assert.ok(listed);
  assert.equal((await restore(app.id)).status, 200);
  assert.equal(await eraseDeletedApp(listed), false);
  assert.deepEqual(await stored(app), whole);
  await remove(app.id);
  assert.equal(await eraseDeletedApp(listed), false);
  assert.deepEqual(await stored(app), whole);
  assert.equal((await restore(app.id)).status, 200);
  assert.deepEqual((await seen(app)).member, all);
});
