/**
 * An agent's proposed task change never overwrites a newer edit: it remembers
 * the values it was based on, and when one of the fields it changes was edited
 * since, approving it changes nothing, says what is different, and leaves it
 * for the person to decide again.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/stale-task-proposal-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';

import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import {
  durabilityDatabaseUrl,
  setupDurabilityFixture,
  type DurabilityFixture,
} from './fixtures/agent-action-durability-fixture.js';

const options = { skip: !durabilityDatabaseUrl, timeout: 300_000 };
let f: DurabilityFixture;
let robin: string; // the agent's own user
let ctx: ToolContext;

type Patch = Record<string, string | null>;
type Answer = { status: number; body: { error?: string; code?: string; status?: string; result?: Record<string, unknown> } };

before(async () => {
  if (options.skip) return;
  f = await setupDurabilityFixture('STALE');
  robin = randomUUID();
  const employeeId = randomUUID();
  const slug = `stale-robin-${employeeId.slice(0, 8)}`;
  await f.client.query(`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Robin', 'agent', true, true)`,
    [robin, `stale-${robin}@example.test`]);
  await f.client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [randomUUID(), f.orgId, robin]);
  await f.client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
     VALUES ($1, $2, $3, 'Robin', $4, 'custom', 'Fixture', 'conservative', true, true, $5)`,
    [employeeId, f.orgId, robin, slug, f.adminId]);
  await f.client.query('UPDATE users SET agent_employee_id = $2 WHERE id = $1', [robin, employeeId]);
  ctx = { org_id: f.orgId, employee_id: employeeId, employee_slug: slug, trust_level: 'conservative' };
});

after(async () => {
  if (f) await f.teardown();
});

async function newTask(): Promise<string> {
  const id = await f.insertTask({ title: 'Plan the launch' });
  await f.client.query(`UPDATE tasks SET description = 'First draft', due_date = '2026-12-24T00:00:00Z' WHERE id = $1`, [id]);
  return id;
}

async function propose(taskId: string, patch: Patch): Promise<string> {
  const { taskUpdate } = await import('../src/lib/mcp-tools/writes.js');
  const result = await taskUpdate({ caller_employee_slug: ctx.employee_slug, task_id: taskId, patch }, ctx);
  const { rows } = await f.client.query(
    `SELECT id, approval_status FROM agent_actions WHERE org_id = $1 AND params->>'task_id' = $2 ORDER BY created_at DESC LIMIT 1`, [f.orgId, taskId]);
  assert.equal(rows[0]?.approval_status, 'pending', JSON.stringify(result));
  return rows[0].id as string;
}

/** Somebody edits the task by hand. */
async function edit(taskId: string, values: Patch) {
  const entries = Object.entries(values);
  await f.client.query(`UPDATE tasks SET ${entries.map(([field], i) => `${field} = $${i + 2}`).join(', ')} WHERE id = $1`, [taskId, ...entries.map(([, value]) => value)]);
}

async function approve(actionId: string): Promise<Answer> {
  const response = await f.as(f.adminId, `/api/agent/actions/${actionId}/approve`, { method: 'POST' });
  return { status: response.status, body: await response.json() as Answer['body'] };
}

const task = async (id: string) => (await f.client.query(
  'SELECT title, description, status, priority, assignee_id, due_date FROM tasks WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
const action = async (id: string) => (await f.client.query(
  'SELECT approval_status, approved_by_user_id, executed_at, result, error FROM agent_actions WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
const comments = async (id: string) => Number((await f.client.query('SELECT count(*) FROM task_comments WHERE task_id = $1', [id])).rows[0].count);
const WAITING = { approval_status: 'pending', approved_by_user_id: null, executed_at: null, result: null, error: null };

test('a newer edit stays, the person is told what is different, and may still decide', options, async () => {
  const id = await newTask();
  const proposal = await propose(id, { title: 'Agent title', priority: 'p0', comment: 'Raised the priority.' });
  await edit(id, { title: 'My own title', priority: 'p3' });
  const edited = await task(id);

  const refused = await approve(proposal);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'TASK_CHANGED');
  assert.equal(refused.body.error,
    'This task was edited after this was proposed: the title is now “My own title” and the priority is now P3. Nothing was changed. Approve again to go ahead anyway.');
  assert.deepEqual(await task(id), edited, 'the newer edit stays');
  assert.equal(await comments(id), 0, 'its comment is not posted either');
  assert.deepEqual(await action(proposal), WAITING, 'it still waits for a decision');

  const again = await approve(proposal);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(await task(id), { ...edited, title: 'Agent title', priority: 'p0' }, 'decided again, now knowing');
  assert.equal(await comments(id), 1);
});

test('every field a proposal may change is guarded, whichever way it was proposed', options, async () => {
  const person = (await f.client.query('SELECT name FROM users WHERE id = $1', [f.otherId])).rows[0].name as string;
  const cases: Array<[field: string, proposed: string, newer: string | null, words: string]> = [
    ['title', 'Agent title', 'Mine', 'the title is now “Mine”'],
    ['description', 'Agent text', 'Second draft', 'the description is different'],
    ['status', 'done', 'in_progress', 'the status is now in progress'],
    ['priority', 'p0', 'p1', 'the priority is now P1'],
    ['assignee_id', f.requesterId, f.otherId, `it is now assigned to ${person}`],
    ['due_date', '2027-01-08', '2027-01-15T00:00:00Z', 'the due date is now 15 Jan 2027'],
    ['due_date', '2027-01-08', null, 'there is no due date now'],
  ];
  const { requestHumanApproval } = await import('../src/lib/mcp-tools/cooperative.js');
  for (const [field, proposed, newer, words] of cases) {
    for (const how of ['tool', 'request'] as const) {
      const id = await newTask();
      let proposal: string;
      if (how === 'tool') proposal = await propose(id, { [field]: proposed });
      else {
        const asked = await requestHumanApproval({ action: 'task_update', summary: 'Change it', params: { task_id: id, patch: { [field]: proposed } } }, ctx);
        proposal = (JSON.parse(asked.content[0]!.text) as { action_id: string }).action_id;
      }
      await edit(id, { [field]: newer });
      const edited = await task(id);
      const refused = await approve(proposal);
      assert.equal(refused.status, 409, `${field}, ${how}: ${JSON.stringify(refused.body)}`);
      assert.ok(refused.body.error!.includes(`after this was proposed: ${words}. Nothing was changed.`), `${field}: ${refused.body.error}`);
      assert.deepEqual(await task(id), edited, `${field}, ${how}: the newer edit stays`);
      assert.deepEqual(await action(proposal), WAITING);
    }
  }
});

test('an edit to another field, or to the same value, does not stand in the way', options, async () => {
  const other = await newTask();
  const priority = await propose(other, { priority: 'p0' });
  await edit(other, { title: 'Renamed meanwhile', status: 'in_progress' });
  assert.equal((await approve(priority)).status, 200);
  assert.deepEqual(await task(other), { ...await task(other), title: 'Renamed meanwhile', status: 'in_progress', priority: 'p0' });

  const same = await newTask();
  const both = await propose(same, { status: 'in_progress', priority: 'p0' });
  await edit(same, { priority: 'p0' });
  assert.equal((await approve(both)).status, 200);
  assert.deepEqual([(await task(same)).status, (await task(same)).priority], ['in_progress', 'p0']);

  const comment = await newTask();
  const words = await propose(comment, { comment: 'Looks good.' });
  await edit(comment, { title: 'Renamed' });
  assert.equal((await approve(words)).status, 200);
  assert.equal(await comments(comment), 1);
});

test('a proposal from before this rule is applied as before', options, async () => {
  const id = await newTask();
  const proposal = await propose(id, { priority: 'p0' });
  await f.client.query('UPDATE agent_actions SET before_state = NULL WHERE id = $1', [proposal]);
  await edit(id, { priority: 'p3' });
  assert.equal((await approve(proposal)).status, 200);
  assert.equal((await task(id)).priority, 'p0');
});

test('an edit that is being saved while the proposal is approved is not lost', options, async () => {
  const id = await newTask();
  const proposal = await propose(id, { title: 'Agent title', priority: 'p0' });
  const editor = new pg.Client({ connectionString: durabilityDatabaseUrl! });
  await editor.connect();
  try {
    await editor.query('BEGIN');
    await editor.query(`UPDATE tasks SET priority = 'p3' WHERE id = $1`, [id]);
    const pid = (await editor.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const pending = approve(proposal);
    for (let i = 0; i < 200; i++) {
      if ((await f.client.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await editor.query('COMMIT');
    const refused = await pending;
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
  } finally {
    await editor.end();
  }
  assert.deepEqual([(await task(id)).title, (await task(id)).priority], ['Plan the launch', 'p3']);
  const dismissed = await f.as(f.adminId, `/api/agent/actions/${proposal}/reject`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(dismissed.status, 200, 'it can be dismissed as well');
});
