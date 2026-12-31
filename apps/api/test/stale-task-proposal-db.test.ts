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
type Answer = { status: number; body: { error?: string; code?: string; task_change_mark?: string; status?: string; result?: Record<string, unknown> } };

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

async function approve(actionId: string, mark?: string, user = f.adminId): Promise<Answer> {
  const response = await f.as(user, `/api/agent/actions/${actionId}/approve`, {
    method: 'POST', ...(mark ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_change_mark: mark }) } : {}),
  });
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
    'This task was edited after this was proposed: the title is now “My own title” and the priority is now Low. Nothing was changed. Approve again to go ahead anyway.');
  assert.deepEqual(await task(id), edited, 'the newer edit stays');
  assert.equal(await comments(id), 0, 'its comment is not posted either');
  assert.deepEqual(await action(proposal), WAITING, 'it still waits for a decision');

  assert.ok(refused.body.task_change_mark);
  const again = await approve(proposal, refused.body.task_change_mark);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(await task(id), { ...edited, title: 'Agent title', priority: 'p0' }, 'decided again, now knowing');
  assert.equal(await comments(id), 1);
});

test('a warning belongs to one reviewer, proposal and current edit, even when a response was lost', options, async () => {
  await f.client.query("UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2", [f.orgId, f.otherId]);
  try {
    const id = await newTask();
    const proposal = await propose(id, { title: 'Replacement' });
    const basis = async () => (await f.client.query('SELECT before_state FROM agent_actions WHERE id=$1', [proposal])).rows[0].before_state;
    const original = await basis();
    await edit(id, { title: 'Revised' });
    const first = await approve(proposal);
    assert.equal(first.status, 409);
    assert.equal((await approve(proposal, undefined, f.otherId)).status, 409, 'another reviewer has not seen a warning');
    assert.deepEqual(await basis(), original);
    const mark = first.body.task_change_mark;
    assert.ok(mark);
    assert.equal((await approve(proposal)).status, 409, 'an old page or lost answer has no mark');
    assert.equal((await approve(proposal, mark, f.otherId)).status, 409);
    const secondId = await newTask();
    const second = await propose(secondId, { title: 'Replacement' });
    await edit(secondId, { title: 'Revised' });
    assert.equal((await approve(second, mark)).status, 409);
    await edit(id, { title: 'A later edit' });
    const later = await approve(proposal, mark);
    assert.equal(later.status, 409);
    assert.match(later.body.error!, /A later edit/);
    assert.notEqual(later.body.task_change_mark, mark);
    assert.equal((await approve(proposal, later.body.task_change_mark)).status, 200);
    assert.equal((await task(id)).title, 'Replacement');
  } finally {
    await f.client.query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2", [f.orgId, f.otherId]);
  }
});

test('a second review names only conflicts that remain, even with a different reviewer’s mark', options, async () => {
  await f.client.query("UPDATE org_members SET role='admin' WHERE org_id=$1 AND user_id=$2", [f.orgId, f.otherId]);
  try {
    const id = await newTask();
    await edit(id, { priority: 'p2' });
    const proposal = await propose(id, { title: 'Agent', priority: 'p0' });
    await edit(id, { title: 'Human 1' });
    const first = await approve(proposal);
    const mark = first.body.task_change_mark;
    assert.ok(mark);
    const other = await approve(proposal, mark, f.otherId);
    assert.equal(other.status, 409);
    assert.match(other.body.error!, /Human 1/);
    assert.doesNotMatch(other.body.error!, /priority/);
    await edit(id, { title: 'Human 2' });
    const next = await approve(proposal, mark);
    assert.equal(next.status, 409);
    assert.match(next.body.error!, /Human 2/);
    assert.doesNotMatch(next.body.error!, /priority/);
    await edit(id, { title: 'Agent' });
    assert.equal((await approve(proposal, mark)).body.status, 'approved');
    assert.equal((await task(id)).priority, 'p0', 'the only remaining change was never in conflict');

    const original = await newTask();
    const change = await propose(original, { title: 'Agent' });
    await edit(original, { title: 'Human' });
    const warning = await approve(change);
    await edit(original, { title: 'Plan the launch' });
    assert.equal((await approve(change, warning.body.task_change_mark)).body.status, 'approved', 'the original value is back');
  } finally {
    await f.client.query("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [f.orgId, f.otherId]);
  }
});

test('an assignee named by name or email already assigned is not another edit', options, async () => {
  const person = (await f.client.query('SELECT name, email FROM users WHERE id = $1', [f.otherId])).rows[0];
  for (const value of [person.name, person.email]) {
    const id = await newTask();
    const proposal = await propose(id, { assignee_id: value });
    await edit(id, { assignee_id: f.otherId });
    const result = await approve(proposal);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.status, 'approved', JSON.stringify(result.body));
    assert.equal((await task(id)).assignee_id, f.otherId);
    assert.equal((await f.client.query('SELECT count(*)::int AS n FROM task_activity WHERE task_id=$1 AND field=$2', [id, 'assignee_id'])).rows[0].n, 0);
  }
});

test('a guest warning omits an assignee outside their rooms', options, async () => {
  const { taskEditedRefusal } = await import('../src/lib/task-proposal-basis.js');
  const person = (await f.client.query('SELECT name FROM users WHERE id=$1', [f.otherId])).rows[0];
  await f.client.query("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2", [f.orgId, f.requesterId]);
  try {
    const warning = await taskEditedRefusal(f.orgId, ['assignee_id'], {
      title: '', description: null, status: 'todo', priority: 'p2', due_date: null, assignee_id: f.otherId,
    }, { assignee_id: f.adminId }, { actionId: randomUUID(), reviewerId: f.requesterId });
    assert.ok(!warning.message.includes(person.name));
    assert.match(warning.message, /someone else/);
  } finally {
    await f.client.query("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [f.orgId, f.requesterId]);
  }
});

test('every field a proposal may change is guarded, whichever way it was proposed', options, async () => {
  const person = (await f.client.query('SELECT name FROM users WHERE id = $1', [f.otherId])).rows[0].name as string;
  const cases: Array<[field: string, proposed: string, newer: string | null, words: string]> = [
    ['title', 'Agent title', 'Mine', 'the title is now “Mine”'],
    ['description', 'Agent text', 'Second draft', 'the description is different'],
    ['status', 'done', 'in_progress', 'the status is now in progress'],
    ['priority', 'p0', 'p1', 'the priority is now High'],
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

test('without access to the task the warning says that it was edited, and a second yes still works', options, async () => {
  const id = await newTask();
  const openTo = (...people: string[]) => f.client.query('UPDATE tasks SET metadata = $2 WHERE id = $1',
    [id, { visibility: 'restricted', visible_user_ids: [robin, ...people] }]);
  await openTo();
  const proposal = await propose(id, { title: 'Agent title', description: 'Agent text', status: 'done', priority: 'p0', assignee_id: robin, due_date: '2027-01-08' });
  await edit(id, { title: 'Mine', description: 'Second draft', status: 'in_progress', priority: 'p3', assignee_id: f.otherId, due_date: '2027-01-15T00:00:00Z' });
  const edited = await task(id);

  const refused = await approve(proposal);
  const mark = refused.body.task_change_mark;
  assert.ok(mark);
  assert.deepEqual(refused, { status: 409, body: {
    error: 'This task was edited after this was proposed. Nothing was changed. Approve again to go ahead anyway.', code: 'TASK_CHANGED', task_change_mark: mark,
  } });
  assert.deepEqual(await task(id), edited);
  assert.deepEqual(await action(proposal), WAITING);

  await openTo(f.adminId);
  assert.match((await approve(proposal)).body.error!, /: the title is now “Mine”, .* and the due date is now 15 Jan 2027\. Nothing was changed\./);
  await openTo();
  await edit(id, { priority: 'p2' });
  const later = await approve(proposal, mark);
  assert.deepEqual([later.status, later.body.error], [409, refused.body.error], 'a newer edit asks again');
  const again = await approve(proposal, later.body.task_change_mark);
  assert.equal(again.body.status, 'approved', JSON.stringify(again.body));
  assert.equal((await task(id)).title, 'Agent title');
});

test('an approval of a status the task cannot go to says so, and leaves its status to the task', options, async () => {
  const never = 'The status that was asked for does not exist. Nothing was changed.';
  const move = (words: string) => `This task can’t go to “${words}” from the status it has now. Nothing was changed. Open the task to see its status.`;
  for (const [proposed, text, tool] of [
    ['in_review', move('in review')], ['finished', never], [null, never],
    ['in_review', move('in review'), 'update_task_status'], ['done', move('done'), 'close_task'],
  ] as const) {
    const id = await newTask();
    await edit(id, { status: 'cancelled' });
    const before = await task(id);
    const proposal = tool
      ? await f.insertAction({ userId: f.adminId, action: tool, params: { task_identifier: id, new_status: proposed }, status: 'pending', executed: false })
      : await propose(id, { status: proposed, comment: 'Ready' });
    const refused = await approve(proposal);
    assert.equal((await action(proposal)).error, text);
    assert.ok(JSON.stringify(refused.body).includes(text), JSON.stringify(refused.body));
    const card = await (await f.as(f.adminId, `/api/agent/actions/${proposal}`)).json();
    const { rows: receipts } = await f.client.query('SELECT * FROM action_receipts WHERE action_id = $1', [proposal]);
    assert.doesNotMatch(JSON.stringify([refused.body, card.error, card.result, receipts]), /cancelled|allowed/i);
    assert.deepEqual(await task(id), before);
    assert.equal(await comments(id), 0);
  }
});

test('an approved proposal can resume a cancelled task directly to in progress', options, async () => {
  for (const how of ['mcp', 'native'] as const) {
    const id = await newTask();
    await edit(id, { status: 'cancelled' });
    const proposal = how === 'native'
      ? await f.insertAction({ userId: f.adminId, action: 'update_task_status', params: { task_identifier: id, new_status: 'in_progress' }, status: 'pending', executed: false })
      : await propose(id, { status: 'in_progress' });
    const approved = await approve(proposal);
    assert.equal(approved.status, 200, `${how}: ${JSON.stringify(approved.body)}`);
    if (how === 'mcp') assert.equal(approved.body.status, 'approved', JSON.stringify(approved.body));
    else assert.equal((approved.body as { success?: boolean }).success, true, JSON.stringify(approved.body));
    assert.equal((await task(id)).status, 'in_progress', how);
    const settled = await action(proposal);
    assert.equal(settled.approval_status, 'approved', how);
    assert.equal(settled.error, null, how);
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

test('a proposal already applied by a person succeeds without writing the task, activity or notices', options, async () => {
  const patches: Patch[] = [
    { priority: 'p0' }, { status: 'done' }, { due_date: '2027-01-08' }, { due_date: null },
    { title: 'Ready', description: 'Reviewed', priority: 'p0', status: 'done', due_date: '2027-01-08' },
  ];
  for (const patch of patches) {
    const id = await newTask();
    const proposal = await propose(id, patch);
    await edit(id, patch);
    const state = async () => (await f.client.query(`SELECT xmin::text AS revision,
      (SELECT count(*) FROM task_activity WHERE org_id=$1 AND task_id=$2) AS activity,
      (SELECT count(*) FROM notifications WHERE org_id=$1 AND metadata->>'task_id'=$2) AS notices
      FROM tasks WHERE org_id=$1 AND id=$2`, [f.orgId, id])).rows[0];
    const before = await state();
    const approved = await approve(proposal);
    assert.equal(approved.body.status, 'approved', JSON.stringify({ patch, answer: approved.body }));
    assert.deepEqual(await state(), before, JSON.stringify(patch));
  }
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
