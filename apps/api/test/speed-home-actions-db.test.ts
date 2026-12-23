/**
 * Home's recent agent activity tests a cheap condition before the visibility rules (moduleActionCandidateSql). It
 * must be wider than them: with it and without it, every reader sees the same actions, whatever their role. Random
 * actions of every kind the rules tell apart, for each person under each role a session can carry.
 *
 * Run: pnpm --filter @deft/api test test/speed-home-actions-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { agentActions } from '@deft/db/schema';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { visibleCaptureActionSql } from '../src/lib/agent-action-visibility.js';
import { moduleActionCandidateSql, visibleModuleActionSql } from '../src/lib/module-action-visibility.js';
import { closeDb, db } from '../src/lib/db.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `actions-${run}`, otherOrg = `actions-other-${run}`;
const id = (name: string) => `${name}-${run}`;
const members: Array<[string, string]> = [['owner', 'owner'], ['admin', 'admin'], ['ann', 'member'], ['bo', 'member'], ['cy', 'member'], ['gil', 'guest'], ['gus', 'guest']];
const ROLES = ['owner', 'admin', 'member', 'guest', undefined] as const;
const ACTIONS = 1500;
let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await q('SELECT setseed(0.77)');
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1),($2,$2,$2)', [org, otherOrg]);
  const users = [...members.map(([name]) => [name, 'human']), ['left', 'human'], ['bot', 'agent'], ['paused', 'agent'], ['deft', 'agent']];
  for (const [name, kind] of users) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1::text,$1::text||'@example.test',$1::text,$2::user_kind,$2::text='agent')", [id(name!), kind]);
  }
  for (const [name, role] of [...members, ['bot', 'member'], ['paused', 'member'], ['deft', 'member']]) {
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES(gen_random_uuid()::text,$1,$2,$3)', [org, id(name!), role]);
  }
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES(gen_random_uuid()::text,$1,$2,'member',false)", [org, id('left')]);
  // An ordinary agent, a paused one and the internal Defty envelope.
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,is_byoa,is_active,runtime_kind,created_by) VALUES
    ($1::text,$4,$1::text,'Bot',$1::text,'custom','x',true,true,'custom_mcp',$5), ($2::text,$4,$2::text,'Paused',$2::text,'custom','x',true,false,'custom_mcp',$5),
    ($3::text,$4,$3::text,'Defty','defty-system','custom','x',false,true,'defty_system',$5)`, [id('bot'), id('paused'), id('deft'), org, id('owner')]);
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
  await q(`INSERT INTO agent_actions(id,org_id,user_id,source,params,agent_employee_id,conversation_id,message_id,plan_id,action,approval_tier,approval_status,created_at)
    SELECT id,org_id,user_id,source,params,agent_employee_id,conversation_id,message_id,plan_id,action,'quick',approval_status::approval_status,created_at
    FROM jsonb_to_recordset($1::jsonb) AS r(id text,org_id text,user_id text,source text,params jsonb,agent_employee_id text,
      conversation_id text,message_id text,plan_id text,action text,approval_status text,created_at timestamp)`, [JSON.stringify(rows)]);
  await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) SELECT gen_random_uuid()::text,
      CASE WHEN random()<0.1 THEN $2 ELSE $1 END, a.id, u.id
    FROM agent_actions a CROSS JOIN unnest($3::text[]) u(id) WHERE a.org_id=$1 AND random()<0.15`, [org, otherOrg, people]);
});

after(async () => {
  if (skip) return;
  try {
    const orgs = [[org, otherOrg]];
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

const candidates = (role: string | undefined, userId: string) => db.select({ id: agentActions.id }).from(agentActions).where(and(
  eq(agentActions.org_id, org), moduleActionCandidateSql(role, { userId, orgId: org }),
));

test('every action the rules show passes the condition, for every reader and role', { skip }, async () => {
  const ways = { requester: 0, capture: 0, approver: 0, employee: 0 };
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
        if (row.agent_employee_id) ways.employee += 1;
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
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user' as never, { id: id(name), org_id: org, role, email: `${id(name)}@example.test` } as never);
      await next();
    });
    app.route('/api/dashboard', dashboardRoutes);
    const response = await app.request('/api/dashboard?tz=UTC');
    assert.equal(response.status, 200);
    const body = await response.json() as { agent_activity: Array<{ id: string }> };
    const expected = (await ruled(role, id(name))).slice(0, 12);
    assert.ok(expected.length > 0, name);
    assert.deepEqual(body.agent_activity.map((row) => row.id), expected.map((row) => row.id), name);
  }
});
