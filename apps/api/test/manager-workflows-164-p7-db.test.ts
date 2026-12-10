/**
 * Release 164, package P7: findings 006 and 017.
 * - 006: generating a 1:1 prep is for managers (active owners and admins)
 *   only, with Defty's refusal text, read from org_members, never the session.
 * - 017: a guest gets an empty workflow rule list (members keep reading
 *   rules), and a run's details follow the source task's audience for every
 *   role: an owner or admin not named on a restricted task gets the envelope
 *   only.
 *
 * Superseded in part by #713 (lane SECFIX): a rule acts on every task in the
 * workspace, so only an owner or admin creates, changes or deletes one. 164 P7
 * let a member keep writing rules; a member is now refused, as a guest is. The
 * guest assertions are unchanged, and the validation tests run as an admin.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/manager-workflows-164-p7-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// The prep falls back to a data-only summary when no model is configured; never call one from a test.
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY']) process.env[key] = '';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const ids = { owner: randomUUID(), admin: randomUUID(), member: randomUUID(), report: randomUUID(), guest: randomUUID(), lead: randomUUID() };
const roles: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = {
  [ids.owner]: 'owner', [ids.admin]: 'admin', [ids.member]: 'member', [ids.report]: 'member', [ids.guest]: 'guest', [ids.lead]: 'member',
};
const projectId = randomUUID();
const restrictedTask = randomUUID();
const openTask = randomUUID();
const ruleId = randomUUID();
const DEFTY_REFUSAL = 'Manager role required. Only org owners and admins can generate 1:1 preps.';
let client: pg.Client | undefined;
let seeded = false;
let managerRoutes: Hono;
let workflowRoutes: Hono;

const q = (sql: string, values: unknown[] = []) => client!.query(sql, values);

async function call(routes: Hono, base: string, viewer: string, method: string, path: string, body?: unknown, sessionRole?: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: orgId, email: `${viewer}@example.test`, role: sessionRole ?? roles[viewer] } as any);
    await next();
  });
  app.route(base, routes);
  const response = await app.request(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, json };
}

const prep = (viewer: string, sessionRole?: string) =>
  call(managerRoutes, '/api/manager', viewer, 'POST', '/oneone-prep', { report_id: ids.report }, sessionRole);
const prepCount = async (manager: string) =>
  Number((await q('SELECT count(*)::int AS n FROM oneone_preps WHERE org_id=$1 AND manager_id=$2', [orgId, manager])).rows[0].n);

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'P7 manager workflows', `p7-${orgId}`]);
  for (const [name, id] of Object.entries(ids)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, `P7 ${name}`]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, roles[id]]);
  }
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'P7 project',$3,$4)", [projectId, orgId, `P7${orgId.slice(0, 6)}`, ids.lead]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,priority,created_by,metadata)
    VALUES($1,$2,$3,1,'P7 restricted','todo','p2',$4,'{"visibility":"restricted"}')`, [restrictedTask, orgId, projectId, ids.lead]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,priority,created_by)
    VALUES($1,$2,$3,2,'P7 open','todo','p2',$4)`, [openTask, orgId, projectId, ids.member]);
  await q(`INSERT INTO workflow_rules(id,org_id,name,trigger_type,trigger_config,action_type,action_config,created_by)
    VALUES($1,$2,'P7 rule','task.status_changed','{"to_status":"done"}','add_comment','{"template":"P7-RULE-TEMPLATE"}',$3)`, [ruleId, orgId, ids.member]);
  managerRoutes = (await import('../src/routes/manager.js')).managerRoutes;
  workflowRoutes = (await import('../src/routes/workflows.js')).workflowRoutes;
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await q('DELETE FROM oneone_preps WHERE org_id=$1', [orgId]);
    await q('DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM workflow_rules WHERE org_id=$1', [orgId]);
    await q('DELETE FROM tasks WHERE org_id=$1', [orgId]);
    await q('DELETE FROM projects WHERE org_id=$1', [orgId]);
    await q('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

// ── 006: 1:1 prep is for managers ─────────────────────────────────────────

test('006: a member or a guest asking for a 1:1 prep gets Defty\'s refusal and nothing is stored', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const viewer of [ids.member, ids.guest]) {
    const response = await prep(viewer);
    assert.equal(response.status, 403, response.text);
    assert.deepEqual(response.json, { error: DEFTY_REFUSAL, code: 'FORBIDDEN' });
    assert.equal(await prepCount(viewer), 0);
  }
});

test('006: the manager role is read from org_members, not the session', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const forged = await prep(ids.member, 'admin');
  assert.equal(forged.status, 403, forged.text);
  assert.equal(await prepCount(ids.member), 0);
  // An admin who was removed from the workspace is no longer a manager.
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ids.admin]);
  try {
    const removed = await prep(ids.admin);
    assert.equal(removed.status, 403, removed.text);
  } finally {
    await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, ids.admin]);
  }
});

test('006: an owner and an admin still get a 1:1 prep', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const viewer of [ids.owner, ids.admin]) {
    const before = await prepCount(viewer);
    const response = await prep(viewer);
    assert.equal(response.status, 200, response.text);
    assert.ok(response.json?.prep, response.text);
    assert.equal(await prepCount(viewer), before + 1);
  }
  // An unknown report is still not found, for a manager.
  const unknown = await call(managerRoutes, '/api/manager', ids.owner, 'POST', '/oneone-prep', { report_id: randomUUID() });
  assert.equal(unknown.status, 404, unknown.text);
});

// ── 017: workflow rules and runs ──────────────────────────────────────────

test('017: a guest gets an empty rule list; members, admins and owners see the rules', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const guest = await call(workflowRoutes, '/api/workflows', ids.guest, 'GET', '');
  assert.equal(guest.status, 200, guest.text);
  assert.deepEqual(guest.json, []);
  assert.equal(guest.text.includes('P7'), false);
  for (const viewer of [ids.member, ids.admin, ids.owner]) {
    const response = await call(workflowRoutes, '/api/workflows', viewer, 'GET', '');
    assert.equal(response.status, 200, response.text);
    assert.ok(response.json.some((rule: { id: string }) => rule.id === ruleId), `rule listed for ${roles[viewer]}`);
  }
});

// #713: was "a member can still create, change and delete a rule; a guest cannot".
test('017: a member is refused creating, changing and deleting a rule; a guest cannot either', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const body = { name: 'P7 member rule', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'add_comment', action_config: { template: 'hi' } };
  const guest = await call(workflowRoutes, '/api/workflows', ids.guest, 'POST', '', body);
  assert.equal(guest.status, 403, guest.text);
  const refusal = { error: 'Owner or admin role required', code: 'FORBIDDEN' };
  const created = await call(workflowRoutes, '/api/workflows', ids.member, 'POST', '', body);
  assert.equal(created.status, 403, created.text);
  assert.deepEqual(created.json, refusal);
  const patched = await call(workflowRoutes, '/api/workflows', ids.member, 'PATCH', `/${ruleId}`, { is_active: false });
  assert.equal(patched.status, 403, patched.text);
  assert.deepEqual(patched.json, refusal);
  const deleted = await call(workflowRoutes, '/api/workflows', ids.member, 'DELETE', `/${ruleId}`);
  assert.equal(deleted.status, 403, deleted.text);
  assert.deepEqual(deleted.json, refusal);
  // Nothing was added, and the rule that was there is as it was.
  const { rows } = await q('SELECT id, name, is_active FROM workflow_rules WHERE org_id=$1', [orgId]);
  assert.deepEqual(rows, [{ id: ruleId, name: 'P7 rule', is_active: true }]);
});

test('017: unblock_dependents stays unavailable through every shape the executor reads', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const base = { name: 'P7 deferred', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' } };
  const deferred = { actions: [{ kind: 'unblock_dependents' }] };
  for (const body of [
    { ...base, action_type: 'add_comment', action_config: { template: 'x', ...deferred } },
    { ...base, action_type: 'add_comment', action_config: { kind: 'unblock_dependents', template: 'x' } },
    { ...base, action_type: 'composite', action_config: deferred },
    { ...base, action_type: 'unblock_dependents', action_config: {} },
  ]) {
    const response = await call(workflowRoutes, '/api/workflows', ids.admin, 'POST', '', body);
    assert.equal(response.status, 400, `POST ${JSON.stringify(body)}: ${response.text}`);
  }
  for (const patch of [
    { action_config: deferred },
    { action_config: { kind: 'unblock_dependents' } },
    { action_type: 'unblock_dependents' },
    { action_type: 'composite' },
  ]) {
    const response = await call(workflowRoutes, '/api/workflows', ids.admin, 'PATCH', `/${ruleId}`, patch);
    assert.equal(response.status, 400, `PATCH ${JSON.stringify(patch)}: ${response.text}`);
  }
  const { rows: [stored] } = await q(`SELECT action_type, action_config FROM workflow_rules WHERE id=$1`, [ruleId]);
  assert.equal(stored.action_type, 'add_comment');
  assert.deepEqual(stored.action_config, { template: 'P7-RULE-TEMPLATE' });
  const fine = await call(workflowRoutes, '/api/workflows', ids.admin, 'PATCH', `/${ruleId}`, { action_config: { template: 'P7-RULE-TEMPLATE' } });
  assert.equal(fine.status, 200, fine.text);
});

async function insertRun(taskId: string | null) {
  const id = randomUUID();
  await q(`INSERT INTO workflow_runs(id,rule_id,triggered_by_user_id,status,result) VALUES($1,$2,$3,'failed',$4)`, [id, ruleId, ids.lead, JSON.stringify({
    task_id: taskId, detail: 'P7-CANARY-DETAIL',
    actions: [{ kind: 'add_comment', ok: false, error: 'P7-CANARY-ERROR' }],
  })]);
  return id;
}

async function runFor(viewer: string, runId: string) {
  const response = await call(workflowRoutes, '/api/workflows', viewer, 'GET', `/${ruleId}/runs`);
  assert.equal(response.status, 200, response.text);
  return (response.json as Array<{ id: string; result: unknown }>).find((run) => run.id === runId);
}

test('017: an owner or admin not named on a restricted task gets only the run envelope', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const runId = await insertRun(restrictedTask);
  for (const viewer of [ids.owner, ids.admin, ids.member]) {
    const run = await runFor(viewer, runId);
    assert.ok(run, `run listed for ${roles[viewer]}`);
    assert.deepEqual(run.result, { actions: [{ kind: 'add_comment', ok: false }] }, roles[viewer]);
    assert.equal(JSON.stringify(run).includes('P7-CANARY'), false, roles[viewer]);
  }
  // The project lead, and an owner once named on the task, read the details.
  assert.ok(JSON.stringify(await runFor(ids.lead, runId)).includes('P7-CANARY-ERROR'));
  await q(`UPDATE tasks SET metadata=jsonb_build_object('visibility','restricted','visible_user_ids',jsonb_build_array($2::text)) WHERE id=$1`, [restrictedTask, ids.owner]);
  try {
    assert.ok(JSON.stringify(await runFor(ids.owner, runId)).includes('P7-CANARY-ERROR'));
    assert.equal(JSON.stringify(await runFor(ids.admin, runId)).includes('P7-CANARY'), false);
  } finally {
    await q(`UPDATE tasks SET metadata='{"visibility":"restricted"}' WHERE id=$1`, [restrictedTask]);
  }
});

test('017: everyone who can see an open task reads its run details, owners and admins included', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const runId = await insertRun(openTask);
  for (const viewer of [ids.owner, ids.admin, ids.member, ids.lead]) {
    assert.ok(JSON.stringify(await runFor(viewer, runId)).includes('P7-CANARY-ERROR'), roles[viewer]);
  }
});
