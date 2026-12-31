/**
 * Home's recent agent activity tests a cheap condition before the visibility rules (moduleActionCandidateSql). It
 * must be wider than them: with it and without it, every reader sees the same actions, whatever their role. Random
 * actions of every kind the rules tell apart, for each person under each role a session can carry, and captures as
 * lib/defty-capture.ts writes them: made by Defty, under the workspace's own Defty employee row.
 *
 * Run: pnpm --filter @deft/api test test/speed-home-actions-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { agentActions } from '@deft/db/schema';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { visibleCaptureActionSql } from '../src/lib/agent-action-visibility.js';
import { moduleActionCandidateSql, visibleModuleActionSql } from '../src/lib/module-action-visibility.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { closeDb, db } from '../src/lib/db.js';
import { agentRoutes } from '../src/routes/agent.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `actions-${run}`, otherOrg = `actions-other-${run}`, emptyOrg = `actions-empty-${run}`;
const id = (name: string) => `${name}-${run}`;
const members: Array<[string, string]> = [['owner', 'owner'], ['admin', 'admin'], ['ann', 'member'], ['bo', 'member'], ['cy', 'member'], ['gil', 'guest'], ['gus', 'guest']];
const ROLES = ['owner', 'admin', 'member', 'guest', undefined] as const;
const ACTIONS = 1500;
let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

type ActionRow = {
  id: string; org_id: string; user_id: string; source: string | null; params: unknown; agent_employee_id: string | null;
  conversation_id: string | null; message_id: string | null; plan_id: string | null; action: string; approval_status: string; created_at: string;
};
const insertActions = (rows: ActionRow[]) => q(`INSERT INTO agent_actions(id,org_id,user_id,source,params,agent_employee_id,conversation_id,message_id,plan_id,action,approval_tier,approval_status,created_at)
  SELECT id,org_id,user_id,source,params,agent_employee_id,conversation_id,message_id,plan_id,action,'quick',approval_status::approval_status,created_at
  FROM jsonb_to_recordset($1::jsonb) AS r(id text,org_id text,user_id text,source text,params jsonb,agent_employee_id text,
    conversation_id text,message_id text,plan_id text,action text,approval_status text,created_at timestamp)`, [JSON.stringify(rows)]);

/** A capture of `author`'s message, with the columns and the params lib/defty-capture.ts gives it. */
function capture(name: string, author: string, message: string, room: string, extra: Partial<ActionRow> = {}): ActionRow {
  return {
    id: `${org}-${name}`, org_id: org, user_id: id('deft'), agent_employee_id: id('deft'), source: 'defty_capture',
    conversation_id: room, message_id: message, plan_id: null, action: 'task_create', approval_status: 'pending', created_at: '2026-05-01 10:00:00',
    params: {
      caller_employee_slug: DEFTY_SYSTEM_EMPLOYEE_SLUG, title: name, description: name, priority: 'p2', space_id: room,
      source_message_id: message, source_space_id: room, source_user_id: author,
      origin_message_id: message, origin_space_id: room, origin_user_id: author,
      capture_kind: 'task_candidate', dedupe_key: `defty_capture:${name}`, work_intent_status: 'proposed', extraction: 'llm', proposed_by: 'defty', approval_mode: 'approval',
    },
    ...extra,
  };
}
const setDefty = (active: boolean) => q('UPDATE agent_employees SET is_active=$2 WHERE id=$1', [id('deft'), active]);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await q('SELECT setseed(0.77)');
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1),($2,$2,$2),($3,$3,$3)', [org, otherOrg, emptyOrg]);
  const users = [...members.map(([name]) => [name, 'human']), ['left', 'human'], ['empty', 'human'], ['bot', 'agent'], ['paused', 'agent'], ['deft', 'agent']];
  for (const [name, kind] of users) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1::text,$1::text||'@example.test',$1::text,$2::user_kind,$2::text='agent')", [id(name!), kind]);
  }
  for (const [name, role] of [...members, ['bot', 'member'], ['paused', 'member'], ['deft', 'member']]) {
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES(gen_random_uuid()::text,$1,$2,$3)', [org, id(name!), role]);
  }
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES(gen_random_uuid()::text,$1,$2,'member')", [emptyOrg, id('empty')]);
  await q("INSERT INTO spaces(id,org_id,name,type,is_archived) VALUES($1,$2,'empty room','public',false)", [`${emptyOrg}-room-1`, emptyOrg]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES(gen_random_uuid()::text,$1,$2)', [`${emptyOrg}-room-1`, id('empty')]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES(gen_random_uuid()::text,$1,$2,'member',false)", [org, id('left')]);
  // An ordinary agent, a paused one and the internal Defty envelope, which is hidden from lists (is_deleted) as
  // ensureDeftyEmployee makes it.
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,is_byoa,is_active,is_deleted,runtime_kind,created_by) VALUES
    ($1::text,$4,$1::text,'Bot',$1::text,'custom','x',true,true,false,'custom_mcp',$5), ($2::text,$4,$2::text,'Paused',$2::text,'custom','x',true,false,false,'custom_mcp',$5),
    ($3::text,$4,$3::text,'Defty',$6,'superintendent','x',false,true,true,$7,$3::text)`,
  [id('bot'), id('paused'), id('deft'), org, id('owner'), DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND]);
  await q(`INSERT INTO spaces(id,org_id,name,type,is_archived) SELECT $1::text||'-room-'||n, $1, 'room '||n,
    (CASE WHEN n%2=0 THEN 'private' ELSE 'public' END)::space_type, n=6 FROM generate_series(1,6) n`, [org]);
  await q(`INSERT INTO space_members(id,space_id,user_id) SELECT gen_random_uuid()::text, s.id, u.id FROM spaces s
    CROSS JOIN unnest($2::text[]) u(id) WHERE s.org_id=$1 AND random()<0.6`, [org, users.map(([name]) => id(name!))]);
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) SELECT $1::text||'-message-'||n, $1, $1::text||'-room-'||(1+n%6),
    ($2::text[])[1+n%7], 'hello' FROM generate_series(1,30) n`, [org, members.map(([name]) => id(name))]);
  await q(`INSERT INTO agent_plans(id,org_id,user_id,title,steps,conversation_id) SELECT $1::text||'-plan-'||n, $1, ($2::text[])[n], 'plan', '[]',
    $1::text||'-room-'||n FROM generate_series(1,5) n`, [org, members.map(([name]) => id(name))]);
  const people = [...members.map(([name]) => id(name)), id('left')];
  const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
  let state = 12345;
  function random() { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; }
  const maybe = <T>(chance: number, value: () => T) => random() < chance ? value() : null;
  const claim = () => pick([...people, ...people, '', '  \t', 7, null, { id: people[0] }, 'nobody']);
  const rows = Array.from({ length: ACTIONS }, (_, n) => {
    const source = pick([null, 'native', 'mcp', 'external_decision', 'defty_capture', 'defty_capture', 'defty_capture']);
    const params: Record<string, unknown> = { title: `action ${n}` };
    if (random() < 0.5) params.source_user_id = claim();
    if (random() < 0.4) params.origin_user_id = claim();
    if (random() < 0.3) params.source_message_id = `${org}-message-${1 + Math.floor(random() * 30)}`;
    if (random() < 0.3) params.source_space_id = `${org}-room-${1 + Math.floor(random() * 6)}`;
    return {
      id: `${org}-action-${String(n).padStart(4, '0')}`, org_id: random() < 0.03 ? otherOrg : org, user_id: pick(people),
      source, params: random() < 0.03 ? [id('ann')] : params,
      agent_employee_id: pick([null, null, null, id('bot'), id('paused'), id('deft'), 'missing-employee']),
      conversation_id: maybe(0.4, () => `${org}-room-${1 + Math.floor(random() * 6)}`),
      message_id: maybe(0.3, () => `${org}-message-${1 + Math.floor(random() * 30)}`),
      plan_id: maybe(0.1, () => `${org}-plan-${1 + Math.floor(random() * 5)}`),
      action: pick(['create_task', 'post_message', 'edit_document', 'module_record_create', 'module_record_task_link']),
      approval_status: pick(['pending', 'approved', 'rejected']),
      // Ten moments, so that many rows share one.
      created_at: `2026-04-01 10:00:0${n % 10}`,
    };
  });
  await insertActions(rows);
  await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) SELECT gen_random_uuid()::text,
      CASE WHEN random()<0.1 THEN $2 ELSE $1 END, a.id, u.id
    FROM agent_actions a CROSS JOIN unnest($3::text[]) u(id) WHERE a.org_id=$1 AND random()<0.15`, [org, otherOrg, people]);
});

after(async () => {
  if (skip) return;
  try {
    const orgs = [[org, otherOrg, emptyOrg]];
    for (const table of ['agent_action_approvers', 'agent_actions', 'agent_plans', 'messages']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))', orgs);
    for (const table of ['spaces', 'agent_employees', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    await q("DELETE FROM users WHERE id LIKE '%-' || $1", [run]);
    await q('DELETE FROM orgs WHERE id = ANY($1::text[])', orgs);
  } finally {
    await client.end();
    await closeDb();
  }
});

const readers = [...members.map(([name]) => id(name)), id('left')];

/** The rows the rules alone show, newest first. */
const ruled = (role: string | undefined, userId: string) => db.select({ id: agentActions.id }).from(agentActions).where(and(
  eq(agentActions.org_id, org),
  visibleCaptureActionSql({ id: userId, org_id: org }),
  visibleModuleActionSql(role, { userId, orgId: org }),
)).orderBy(desc(agentActions.created_at), desc(agentActions.id));

/** The rows the rules alone show for agent-activity (approved and pending), newest first. */
const ruledActivity = (role: string | undefined, userId: string) => db.select({ id: agentActions.id }).from(agentActions).where(and(
  eq(agentActions.org_id, org),
  inArray(agentActions.approval_status, ['approved', 'pending']),
  visibleCaptureActionSql({ id: userId, org_id: org }),
  visibleModuleActionSql(role, { userId, orgId: org }),
)).orderBy(desc(agentActions.created_at), desc(agentActions.id));

function mountApp(user: { id: string; org_id: string; role?: string }) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { ...user, email: `${user.id}@example.test` } as never);
    await next();
  });
  app.route('/api/dashboard', dashboardRoutes);
  app.route('/api/agent', agentRoutes);
  return app;
}

/** The rows Home's statement shows: the rules, with the condition before them. */
const narrowed = (role: string | undefined, userId: string) => db.select({ id: agentActions.id }).from(agentActions).where(and(
  eq(agentActions.org_id, org),
  moduleActionCandidateSql(role, { userId, orgId: org }),
  visibleCaptureActionSql({ id: userId, org_id: org }),
  visibleModuleActionSql(role, { userId, orgId: org }),
)).orderBy(desc(agentActions.created_at), desc(agentActions.id));

const candidates = (role: string | undefined, userId: string) => db.select({ id: agentActions.id }).from(agentActions).where(and(
  eq(agentActions.org_id, org), moduleActionCandidateSql(role, { userId, orgId: org }),
));

test('every action the rules show passes the condition, for every reader and role', { skip }, async () => {
  const ways = { requester: 0, capture: 0, approver: 0, employee: 0, 'capture of Defty': 0 };
  const facts = new Map((await q(`SELECT a.id, a.user_id, a.source, a.agent_employee_id, a.params, ARRAY(SELECT p.user_id FROM agent_action_approvers p
    WHERE p.action_id=a.id AND p.org_id=a.org_id) AS approvers FROM agent_actions a WHERE a.org_id=$1`, [org])).rows.map((row) => [row.id, row]));
  for (const role of ROLES) {
    for (const userId of readers) {
      const [shown, wide] = [await ruled(role, userId), new Set((await candidates(role, userId)).map((row) => row.id))];
      assert.deepEqual(shown.filter((row) => !wide.has(row.id)), [], `${role} ${userId}`);
      if (role === 'owner' || role === 'admin') continue;
      assert.ok(wide.size < facts.size, `${role} ${userId}: the condition leaves some rows out`);
      for (const { id: actionId } of shown) {
        const row = facts.get(actionId);
        const claimed = row.source === 'defty_capture' && [row.params.source_user_id, row.params.origin_user_id].includes(userId);
        const defty = row.agent_employee_id === id('deft');
        if (defty && row.user_id !== userId && claimed) ways['capture of Defty'] += 1;
        if (row.agent_employee_id && !defty) ways.employee += 1;
        else if (row.user_id === userId) ways.requester += 1;
        else if (claimed) ways.capture += 1;
        else if (row.approvers.includes(userId)) ways.approver += 1;
        else assert.fail(`${actionId} is shown to ${userId} for a reason the condition does not name`);
      }
    }
  }
  for (const [way, times] of Object.entries(ways)) assert.ok(times > 0, `no action was shown by way of: ${way}`);
});

test('Home shows the newest twelve the rules show', { skip }, async () => {
  for (const [name, role] of members) {
    const app = mountApp({ id: id(name), org_id: org, role });
    const response = await app.request('/api/dashboard?tz=UTC');
    assert.equal(response.status, 200);
    const body = await response.json() as { agent_activity: Array<{ id: string }> };
    const expected = (await ruled(role, id(name))).slice(0, 12);
    assert.ok(expected.length > 0, name);
    assert.deepEqual(body.agent_activity.map((row) => row.id), expected.map((row) => row.id), name);
  }
});

test('Home and agent-activity match the rules for every person and role, using both narrowed and full paths', { skip }, async (t) => {
  const query = pg.Client.prototype.query;
  let captured: string[] = [];
  let capturing = false;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (capturing && this !== client && typeof text === 'string') captured.push(text);
    return Reflect.apply(query, this, args);
  });

  const isDashboardList = (text: string) => /from\s+"agent_actions"\s+left\s+join\s+"agent_employees"/i.test(text) && /source_space_id/i.test(text);
  const isActivityList = (text: string) => /select\s+"id",\s*"user_id",\s*"action",\s*"source",\s*"params",\s*"result",\s*"approval_status",\s*"approval_tier"/i.test(text);
  const isCandidateRead = (text: string) => /^\s*select\s+"id"\s+from\s+"agent_actions"\s+where/i.test(text) && /\blimit\s+\$/i.test(text);

  const paths = {
    dashboard: { narrowedOnly: 0, fullFallback: 0 },
    activity: { narrowedOnly: 0, fullFallback: 0 },
  };

  for (const role of ROLES) {
    for (const userId of readers) {
      const app = mountApp({ id: userId, org_id: org, role });

      captured = [];
      capturing = true;
      const dashRes = await app.request('/api/dashboard?tz=UTC');
      capturing = false;
      assert.equal(dashRes.status, 200);
      const dashBody = await dashRes.json() as { agent_activity: Array<{ id: string }> };
      const dashStmts = captured;
      const dashExpected = (await ruled(role, userId)).slice(0, 12);
      assert.deepEqual(dashBody.agent_activity.map((row) => row.id), dashExpected.map((row) => row.id), `dashboard ${role} ${userId}`);
      assert.equal(dashStmts.filter(isCandidateRead).length, 1, `dashboard candidate read ${role} ${userId}`);
      const dashListCount = dashStmts.filter(isDashboardList).length;
      if (dashListCount === 1) paths.dashboard.narrowedOnly += 1;
      else if (dashListCount === 2) paths.dashboard.fullFallback += 1;
      else assert.fail(`unexpected dashboard list query count ${dashListCount} for ${role} ${userId}`);

      captured = [];
      capturing = true;
      const actRes = await app.request('/api/dashboard/agent-activity');
      capturing = false;
      assert.equal(actRes.status, 200);
      const actBody = await actRes.json() as Array<{ id: string }>;
      const actStmts = captured;
      const actExpected = (await ruledActivity(role, userId)).slice(0, 20);
      assert.deepEqual(actBody.map((row) => row.id), actExpected.map((row) => row.id), `agent-activity ${role} ${userId}`);
      assert.equal(actStmts.filter(isCandidateRead).length, 1, `agent-activity candidate read ${role} ${userId}`);
      const actListCount = actStmts.filter(isActivityList).length;
      if (actListCount === 1) paths.activity.narrowedOnly += 1;
      else if (actListCount === 2) paths.activity.fullFallback += 1;
      else assert.fail(`unexpected agent-activity list query count ${actListCount} for ${role} ${userId}`);
    }
  }

  assert.ok(paths.dashboard.narrowedOnly > 0, `dashboard narrowed-only count: ${paths.dashboard.narrowedOnly}`);
  assert.ok(paths.dashboard.fullFallback > 0, `dashboard full-fallback count: ${paths.dashboard.fullFallback}`);
  assert.ok(paths.activity.narrowedOnly > 0, `agent-activity narrowed-only count: ${paths.activity.narrowedOnly}`);
  assert.ok(paths.activity.fullFallback > 0, `agent-activity full-fallback count: ${paths.activity.fullFallback}`);
});

test('empty workspace sends no long statement for Home, agent-activity, or pending-by-space', { skip }, async (t) => {
  const query = pg.Client.prototype.query;
  let captured: string[] = [];
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (this !== client && typeof text === 'string') captured.push(text);
    return Reflect.apply(query, this, args);
  });

  const app = mountApp({ id: id('empty'), org_id: emptyOrg, role: 'member' });

  captured = [];
  const dashRes = await app.request('/api/dashboard?tz=UTC');
  assert.equal(dashRes.status, 200);
  const dashBody = await dashRes.json() as { agent_activity: unknown[] };
  assert.deepEqual(dashBody.agent_activity, []);
  const dashMax = Math.max(0, ...captured.map((s) => s.length));
  assert.ok(dashMax < 10_000, `dashboard max statement length was ${dashMax}`);

  captured = [];
  const actRes = await app.request('/api/dashboard/agent-activity');
  assert.equal(actRes.status, 200);
  assert.deepEqual(await actRes.json(), []);
  const actMax = Math.max(0, ...captured.map((s) => s.length));
  assert.ok(actMax < 10_000, `agent-activity max statement length was ${actMax}`);

  captured = [];
  const pendingRes = await app.request(`/api/agent/actions/pending-by-space?space_id=${emptyOrg}-room-1`);
  assert.equal(pendingRes.status, 200);
  assert.deepEqual(await pendingRes.json(), []);
  const pendingMax = Math.max(0, ...captured.map((s) => s.length));
  assert.ok(pendingMax < 10_000, `pending-by-space max statement length was ${pendingMax}`);
  assert.equal(captured.filter((s) => /SELECT\s+a\.\*/i.test(s)).length, 0, 'pending-by-space skips the full list statement when empty');
});

test('an action that changes between the reads is listed as it was at the first one', { skip }, async (t) => {
  const [action] = await db.select({ id: agentActions.id, status: agentActions.approval_status }).from(agentActions)
    .where(eq(agentActions.id, (await ruledActivity('owner', id('owner')))[0]!.id));
  const changed = action!.status === 'approved' ? 'rejected' : 'approved';
  const setStatus = (status: string) => q('UPDATE agent_actions SET approval_status = $2 WHERE id = $1', [action!.id, status]);
  const query = pg.Client.prototype.query;
  let changes = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    const result = Reflect.apply(query, this, args);
    if (this === client || typeof text !== 'string' || !/^\s*select\s+"id"\s+from\s+"agent_actions"\s+where/i.test(text) || !result?.then) return result;
    return result.then(async (answer: unknown) => { changes += 1; await setStatus(changed); return answer; });
  });

  const app = mountApp({ id: id('owner'), org_id: org, role: 'owner' });
  for (const path of ['/api/dashboard?tz=UTC', '/api/dashboard/agent-activity']) {
    changes = 0;
    try {
      const body = await (await app.request(path)).json() as any;
      assert.equal(changes, 1, path);
      const listed = (body.agent_activity ?? body).find((row: { id: string }) => row.id === action!.id);
      assert.equal(listed?.approval_status, action!.status, path);
    } finally {
      await setStatus(action!.status);
    }
  }
});

test('a capture of Defty passes for its author and its approvers only, while Defty is active', { skip }, async () => {
  const [mine, assigned, theirs, bots] = ['of-ann', 'for-ann', 'of-bo', 'of-bot'].map((name) => `${org}-${name}`) as [string, string, string, string];
  const message = `${org}-message-1`, room = `${org}-room-2`;
  await insertActions([
    capture('of-ann', id('ann'), message, room), capture('for-ann', id('bo'), message, room), capture('of-bo', id('bo'), message, room),
    capture('of-bot', id('bo'), message, room, { source: 'mcp', user_id: id('bot'), agent_employee_id: id('bot') }),
  ]);
  await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES(gen_random_uuid()::text,$1,$2,$3)', [org, assigned, id('ann')]);
  const passing = async (role: string) => {
    const wide = new Set((await candidates(role, id('ann'))).map((row) => row.id));
    return [mine, assigned, theirs, bots].filter((action) => wide.has(action));
  };
  try {
    assert.deepEqual(await passing('member'), [mine, assigned, bots]);
    assert.deepEqual(await passing('guest'), [mine, bots]);
    // The rule treats a Defty that was turned off as any employee, so every row under it must pass.
    await setDefty(false);
    assert.deepEqual(await passing('member'), [mine, assigned, theirs, bots]);
    assert.deepEqual(await passing('guest'), [mine, assigned, theirs, bots]);
  } finally {
    await setDefty(true);
    await q('DELETE FROM agent_action_approvers WHERE action_id=$1', [assigned]);
    await q('DELETE FROM agent_actions WHERE id = ANY($1::text[])', [[mine, assigned, theirs, bots]]);
  }
});

test('with and without the condition every reader sees the same captures, on 200 random sets', { skip }, async () => {
  const SEEDS = 200, EACH = 40;
  // The people as they are, and an admin whose session says member: they review what a person who left had captured.
  const sessions: Array<[string, string, string]> = [
    ['owner', 'owner', 'owner'], ['admin', 'admin', 'admin'], ['member', 'member', 'ann'], ['reviewer', 'member', 'admin'], ['guest', 'guest', 'gil'],
  ];
  const shown: Record<string, number> = {};
  const facts = (await q('SELECT id, space_id FROM messages WHERE org_id=$1 ORDER BY id', [org])).rows as Array<{ id: string; space_id: string }>;
  const rows: ActionRow[] = [], approvers: Array<{ action: string; user: string; org: string }> = [];
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    let state = seed * 7919;
    const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
    const authors = [id('ann'), id('ann'), id('bo'), id('gil'), id('gil'), id('left'), id('left'), id('owner')];
    for (let n = 0; n < EACH; n += 1) {
      const message = pick(facts), row = capture(`set-${seed}-${n}`, pick(authors), message.id, message.space_id, {
        action: pick(['task_create', 'task_update', 'wiki_create', 'wiki_update']), approval_status: pick(['pending', 'approved', 'rejected']),
        created_at: `2026-05-01 10:00:0${n % 10}`,
      });
      const params = row.params as Record<string, unknown>;
      // Some older or odd rows: one author field only, or none that names a person, and other makers.
      if (random() < 0.15) delete params.source_user_id;
      if (random() < 0.05) params.source_user_id = pick(['', '  ', 7, null]);
      if (random() < 0.05) params.origin_user_id = pick(authors);
      if (random() < 0.1) row.source = pick(['native', 'mcp', null]);
      if (random() < 0.1) row.user_id = pick(authors);
      if (random() < 0.25) row.agent_employee_id = pick([null, id('bot'), id('paused'), 'missing-employee']);
      rows.push(row);
      for (const user of [id('ann'), id('admin'), id('gil')]) {
        if (random() < 0.25) approvers.push({ action: row.id, user, org: random() < 0.1 ? otherOrg : org });
      }
    }
  }
  const seedOf = (action: string) => Number(action.slice(`${org}-set-`.length).split('-')[0]);
  const bySeed = (found: Array<{ id: string }>) => {
    const sets = new Map<number, string[]>();
    for (const { id: action } of found) if (action.startsWith(`${org}-set-`)) sets.set(seedOf(action), [...sets.get(seedOf(action)) ?? [], action]);
    return sets;
  };
  try {
    await insertActions(rows);
    await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) SELECT gen_random_uuid()::text, r.org, r.action, r."user"
      FROM jsonb_to_recordset($1::jsonb) AS r(action text, "user" text, org text)`, [JSON.stringify(approvers)]);
    for (const active of [true, false]) {
      await setDefty(active);
      for (const [name, role, user] of sessions) {
        const [before, now] = (await Promise.all([ruled(role, id(user)), narrowed(role, id(user))])).map(bySeed) as [Map<number, string[]>, Map<number, string[]>];
        for (let seed = 1; seed <= SEEDS; seed += 1) {
          assert.deepEqual(now.get(seed), before.get(seed), `seed ${seed}: ${name}, Defty ${active ? 'on' : 'off'}`);
          shown[name] = (shown[name] ?? 0) + (now.get(seed)?.length ?? 0);
        }
      }
    }
  } finally {
    await setDefty(true);
    await q("DELETE FROM agent_action_approvers WHERE action_id LIKE $1::text||'-set-%'", [org]);
    await q("DELETE FROM agent_actions WHERE id LIKE $1::text||'-set-%'", [org]);
  }
  for (const [name] of sessions) assert.ok(shown[name]! > SEEDS, `${name} saw ${shown[name]} actions`);
});
