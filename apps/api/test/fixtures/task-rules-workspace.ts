import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { dequeueJob, QUEUE_NAMES, type QueueName } from '../../src/lib/queues.js';
import { _processDequeuedJobForTest } from '../../src/workers/index.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

/** A made-up workspace for the task rule tests, and another one beside it. */
export async function taskRulesWorkspace() {
  const url = safeTestDatabaseUrl();
  if (!url) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const q = async <T = any>(text: string, values: unknown[] = []) => (await c.query(text, values)).rows as T[];
  const org = randomUUID(), otherOrg = randomUUID(), tag = org.slice(0, 6);
  const P = Object.fromEntries(['owner', 'admin', 'member', 'second', 'guest', 'left', 'agent', 'outsider'].map((name) => [name, randomUUID()])) as
    Record<'owner' | 'admin' | 'member' | 'second' | 'guest' | 'left' | 'agent' | 'outsider', string>;
  const project = randomUUID(), secondProject = randomUUID(), otherProject = randomUUID(), employee = randomUUID();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Rules', $2), ($3, 'Elsewhere', $4)`, [org, `rules-${tag}`, otherOrg, `rules-x-${tag}`]);
  const people: Array<[string, string, string, string]> = [
    [P.owner, 'Olive Owner', 'owner', org], [P.admin, 'Ada Admin', 'admin', org], [P.member, 'Mo Member', 'member', org], [P.second, 'Sam Second', 'member', org],
    [P.guest, 'Gus Guest', 'guest', org], [P.left, 'Lee Left', 'admin', org], [P.agent, 'Rob Agent', 'member', org], [P.outsider, 'Otto Outsider', 'owner', otherOrg],
  ];
  for (const [id, name, role, where] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $1 || '@rules.test', $2, $3::user_kind, $4)`, [id, name, id === P.agent ? 'agent' : 'human', id === P.agent]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [where, id, role, id !== P.left]);
  }
  await q(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $3, 'Launch', 'RUL'), ($2, $3, 'Website', 'RUW'), ($4, $5, 'Other', 'RUX')`, [project, secondProject, org, otherProject, otherOrg]);
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, project_ids, trust_level)
    VALUES ($1, $2, $3, 'Rob Agent', $4, 'custom', 'x', true, true, $5, $6, 'autonomous')`, [employee, org, P.agent, `rob-${tag}`, P.owner, [project]]);
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [employee, P.agent]);

  const task = async (fields: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const row: Record<string, unknown> = { id, org_id: org, project_id: project, title: 'Ship it', status: 'todo', created_by: P.owner, ...fields };
    const [{ number }] = await q('UPDATE projects SET task_counter = task_counter + 1 WHERE id = $1 RETURNING task_counter AS number', [row.project_id]) as [{ number: number }];
    row.number = number;
    const names = Object.keys(row);
    await q(`INSERT INTO tasks (${names.join(', ')}) VALUES (${names.map((_, at) => `$${at + 1}`).join(', ')})`, Object.values(row));
    return id;
  };
  const rule = async (trigger: string, fields: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const row: Record<string, unknown> = {
      id, org_id: org, name: 'Rule', trigger_type: trigger, trigger_config: {}, action_type: 'add_comment',
      action_config: { template: 'The rule ran.' }, is_active: true, created_by: P.owner, ...fields,
    };
    const names = Object.keys(row);
    await q(`INSERT INTO workflow_rules (${names.join(', ')}) VALUES (${names.map((_, at) => `$${at + 1}`).join(', ')})`, Object.values(row));
    return id;
  };
  const clearRules = async () => {
    await q(`DELETE FROM job_queue WHERE org_id = ANY($1)`, [[org, otherOrg]]);
    await q(`DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = ANY($1))`, [[org, otherOrg]]);
    await q(`DELETE FROM workflow_rules WHERE org_id = ANY($1)`, [[org, otherOrg]]);
  };
  /** The runs waiting for a task: which rule, by whom and from what. */
  const started = (taskId: string) => q<{ id: string; workflow_id: string; actor_user_id: string; event: any; due: boolean; data: any }>(`
    SELECT id, data->>'workflow_id' AS workflow_id, data->>'actor_user_id' AS actor_user_id, data->'event' AS event, run_at <= now() AS due, data
    FROM job_queue WHERE name = 'workflow-execute' AND org_id = $1 AND data->>'task_id' = $2 ORDER BY created_at, id`, [org, taskId]);
  /** Runs the due jobs of one kind as the worker does, until none is left. */
  const drain = async (jobName: string, queue: QueueName = QUEUE_NAMES.AGENT_JOBS) => {
    let done = 0;
    for (;;) {
      const job = await dequeueJob(queue, { orgId: org, jobName });
      if (!job) return done;
      await _processDequeuedJobForTest(queue, job);
      done += 1;
    }
  };
  /** A request as somebody. The role comes from the live membership, as the session check reads it. */
  const as = async (userId: string, mount: Record<string, Hono>, orgId = org) => {
    const [seat] = await q(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2 AND is_active`, [orgId, userId]);
    const app = new Hono();
    app.use('*', async (ctx, next) => { ctx.set('user' as never, { id: userId, org_id: orgId, email: 'x@rules.test', sid: 's', role: seat?.role ?? 'none' } as never); await next(); });
    for (const [path, routes] of Object.entries(mount)) app.route(path, routes);
    return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, body: json, text };
    };
  };
  return { c, q, org, otherOrg, tag, P, project, secondProject, otherProject, employee, task, rule, clearRules, started, drain, as, end: () => c.end() };
}
