/**
 * Who asked, for work that did not start as a chat message: the person who
 * assigned the task, or who commented on it or on a document, reviews what the
 * agent employee proposes for it, and so does the person behind a decision
 * card. Only the server's own record of the request counts. Guests, agents,
 * people who only changed a status and unknown askers leave it to the admins.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/agent-action-requester-work-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import {
  durabilityDatabaseUrl,
  setupDurabilityFixture,
  type DurabilityFixture,
} from './fixtures/agent-action-durability-fixture.js';

const canRun = Boolean(durabilityDatabaseUrl);
let f: DurabilityFixture;
let omar: string; // member who assigns
let petra: string; // member who comments or changes a status
let gina: string; // guest
let dana: string; // admin who made the agent
let kai: string; // another admin
let robin: string; // the agent's own user
let robinId: string;
let otherAgent: string;
let otherAgentId: string;

async function addUser(label: string, role: string, kind = 'human'): Promise<string> {
  const id = randomUUID();
  await f.client.query(
    'INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, $5, true)',
    [id, `ask-${label}-${id}@example.test`, `Ask ${label}`, kind, kind === 'agent'],
  );
  await f.client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
    [randomUUID(), f.orgId, id, role]);
  return id;
}

async function addEmployee(label: string, user: string): Promise<string> {
  const id = randomUUID();
  await f.client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
     VALUES ($1, $2, $3, $4, $5, 'custom', 'Fixture', 'conservative', true, true, $6)`,
    [id, f.orgId, user, `Ask ${label}`, `ask-${label}-${id.slice(0, 8)}`, dana],
  );
  await f.client.query('UPDATE users SET agent_employee_id = $2 WHERE id = $1', [user, id]);
  return id;
}

/** `by` assigns the task to the agent, through the real dispatch and worker. */
async function assign(taskId: string, by: string, to = robin, employeeId = robinId): Promise<string> {
  const { dispatchAgentEmployeeTask } = await import('../src/lib/dispatch-agent-task.js');
  const { handleAgentEmployeeTask } = await import('../src/workers/handlers/agent-employee-task.js');
  await f.client.query('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [taskId, to]);
  const assignmentRevisionId = randomUUID();
  const result = await dispatchAgentEmployeeTask({ taskId, orgId: f.orgId, assigneeUserId: to, assignedBy: by, assignmentRevisionId });
  assert.equal(result.queued, true, JSON.stringify(result));
  await handleAgentEmployeeTask({ id: randomUUID(), name: 'agent-employee-task',
    data: { taskId, orgId: f.orgId, employeeId, assignedBy: by, assignmentRevisionId } } as any);
  const event = (await f.client.query(
    `SELECT id FROM agent_channel_events WHERE org_id = $1 AND agent_employee_id = $2 AND kind = 'task.assigned' AND source_id = $3
     ORDER BY created_at DESC LIMIT 1`, [f.orgId, employeeId, taskId])).rows[0] as { id: string };
  assert.ok(event?.id, 'the server recorded the assignment');
  return event.id;
}

async function recorded(kind: string, sourceKind: string | null, sourceId: string | null, actor: string | null,
  key = `${kind}:${randomUUID()}`): Promise<string> {
  const { publishAgentChannelEvent } = await import('../src/lib/agent-channel.js');
  const { event } = await publishAgentChannelEvent({
    orgId: f.orgId, employeeId: robinId, kind, sourceKind, sourceId, actorUserId: actor, idempotencyKey: key, payload: {},
  });
  return event!.id;
}

type Proposal = { action?: string; params?: Record<string, unknown>; event?: string | null; message?: string | null; source?: string; user?: string };

/** A pending proposal of the agent, stored as its tools store one. */
async function propose(spec: Proposal): Promise<string> {
  const id = randomUUID();
  await f.client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, message_id, channel_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'full', 'pending', $8, $9)`,
    [id, f.orgId, spec.user ?? robin, robinId, spec.source ?? 'mcp', spec.action ?? 'task_update',
      JSON.stringify(spec.params ?? { title: 'x' }), spec.message ?? null, spec.event ?? null],
  );
  return id;
}

const change = (taskId: string) => ({ task_id: taskId, patch: { priority: 'p1' } });

async function loadAction(id: string) {
  const { db } = await import('../src/lib/db.js');
  const { agentActions } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(agentActions).where(eq(agentActions.id, id));
  return row!;
}

async function reviewersOf(id: string): Promise<string[]> {
  const { loadActionReviewers } = await import('../src/lib/agent-action-requester.js');
  return ((await loadActionReviewers([await loadAction(id)])).get(id) ?? []).sort();
}

async function assertAsker(id: string, person: string, label: string) {
  assert.deepEqual(await reviewersOf(id), [person], label);
}

async function assertAdmins(id: string, label: string) {
  assert.deepEqual(await reviewersOf(id), [dana, kai].sort(), label);
}

async function canDecide(id: string): Promise<Record<string, boolean>> {
  const { viewerReviewAuthority } = await import('../src/lib/agent-approval-resolver.js');
  const answer: Record<string, boolean> = {};
  for (const [name, user, role] of [['omar', omar, 'member'], ['petra', petra, 'member'], ['dana', dana, 'admin'], ['kai', kai, 'admin']] as const) {
    const flags = (await viewerReviewAuthority({ id: user, org_id: f.orgId, role }, [id])).get(id);
    answer[name] = Boolean(flags?.viewer_can_approve && flags.viewer_can_reject);
  }
  return answer;
}

before(async () => {
  if (!canRun) return;
  process.env.DEFT_EXTERNAL_DECISION_CARDS = 'true';
  f = await setupDurabilityFixture('ASK');
  omar = f.requesterId;
  petra = f.otherId;
  dana = f.adminId;
  kai = await addUser('kai', 'admin');
  gina = await addUser('gina', 'guest');
  robin = await addUser('robin', 'member', 'agent');
  otherAgent = await addUser('wren', 'member', 'agent');
  robinId = await addEmployee('robin', robin);
  otherAgentId = await addEmployee('wren', otherAgent);
  await f.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), f.spaceId, robin]);
});

after(async () => {
  if (!f) return;
  await f.client.query('DELETE FROM agent_channel_events WHERE org_id = $1', [f.orgId]).catch(() => undefined);
  await f.teardown();
});

test('the person who assigned the task decides what the agent proposes for it', { skip: !canRun, timeout: 300_000 }, async () => {
  const taskId = await f.insertTask({ title: 'Assigned by Omar' });
  const event = await assign(taskId, omar);

  // An agent that names the task it was given, with no delivery bound to the call.
  const plain = await propose({ params: change(taskId) });
  await assertAsker(plain, omar, 'task proposal');
  assert.deepEqual(await canDecide(plain), { omar: true, petra: false, dana: false, kai: false });

  const bound = await propose({ action: 'task_create', params: { title: 'Follow-up', project_id: f.projectId }, event });
  await assertAsker(bound, omar, 'proposal made while handling the assignment');
  assert.deepEqual(await canDecide(bound), { omar: true, petra: false, dana: false, kai: false });

  const { rejectAction } = await import('../src/lib/agent-approval-resolver.js');
  const refused = await rejectAction(plain, kai);
  assert.equal((refused as { code?: string }).code, 'FORBIDDEN');
  assert.equal((await rejectAction(plain, omar)).status, 'rejected');
});

test('a later assignment ends the previous request and never takes over its proposals', { skip: !canRun, timeout: 300_000 }, async () => {
  const taskId = await f.insertTask({ title: 'Assigned twice' });
  await assign(taskId, omar);
  const first = await propose({ params: change(taskId) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assign(taskId, petra);
  const second = await propose({ params: change(taskId) });
  await assertAdmins(first, 'the assignment changed after this proposal');
  await assertAsker(second, petra, 'made for Petra');
});

test('the next copy of a repeating task belongs to the person who last assigned it, not to whoever closed the one before', { skip: !canRun, timeout: 300_000 }, async () => {
  const { spawnNextRecurringTaskIfNeeded } = await import('../src/lib/task-recurrence-service.js');
  const close = async (taskId: string, by: string) => {
    const { rows: [task] } = await f.client.query(`UPDATE tasks SET status = 'done' WHERE id = $1 RETURNING *`, [taskId]);
    const { nextTaskId } = await spawnNextRecurringTaskIfNeeded({ task, nextStatus: 'done', actorUserId: by });
    assert.ok(nextTaskId);
    // Out of the way of the numbers the fixture gives its tasks.
    await f.client.query('UPDATE tasks SET number = number + 100000 WHERE id = $1', [nextTaskId]);
    return nextTaskId;
  };
  const first = await f.insertTask({ title: 'Weekly report' });
  await f.client.query(`UPDATE tasks SET recurrence = 'weekly', assignee_id = $2 WHERE id = $1`, [first, robin]);
  await assign(first, omar);
  const second = await close(first, petra);
  await assertAsker(await propose({ params: change(second) }), omar, 'Omar assigned it, Petra closed the one before');

  await f.client.query(`UPDATE tasks SET created_by = $2, metadata = '{"visibility":"restricted"}' WHERE id = $1`, [second, dana]);
  await f.client.query('UPDATE projects SET lead_id = $2 WHERE id = $1', [f.projectId, dana]);
  await assertAdmins(await propose({ params: change(second) }), 'Omar cannot see this copy');
  await f.client.query('UPDATE projects SET lead_id = $2 WHERE id = $1', [f.projectId, omar]);
  await f.client.query(`UPDATE tasks SET metadata = '{}' WHERE id = $1`, [second]);
  await assign(second, petra);
  const third = await close(second, dana);
  await assertAsker(await propose({ params: change(third) }), petra, 'Petra assigned it again since');
  await assertAdmins(await propose({ params: change(await f.insertTask({ title: 'Another task' })) }), 'a task outside the series');
});

test('an earlier assignment stops counting when a person or another agent takes over, or the task is deleted', { skip: !canRun }, async () => {
  const taskId = await f.insertTask({ title: 'Handoff' });
  await assign(taskId, petra);
  const id = await propose({ params: change(taskId) });
  await f.client.query('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [taskId, omar]);
  await assertAdmins(id, 'assigned to a person');
  await assign(taskId, omar, otherAgent, otherAgentId);
  await assertAdmins(await propose({ params: change(taskId) }), 'assigned to another agent');
  await f.client.query('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [taskId, robin]);
  await assertAdmins(await propose({ params: change(taskId) }), 'the latest delivery still belongs to the other agent');
  await assign(taskId, omar);
  await f.client.query('UPDATE tasks SET is_deleted = true WHERE id = $1', [taskId]);
  await assertAdmins(await propose({ params: change(taskId) }), 'deleted');
});

test('a decision naming a task needs an open assignment to the proposing agent', { skip: !canRun }, async () => {
  const taskId = await f.insertTask({ title: 'Finished request' });
  const event = await assign(taskId, omar);
  const card = () => propose({ source: 'external_decision', action: 'external_decision', params: { task_id: taskId } });
  await assertAsker(await card(), omar, 'open assignment');
  await f.client.query(`UPDATE agent_channel_events SET status = 'completed', completed_at = now() WHERE id = $1`, [event]);
  await assertAdmins(await card(), 'completed request');
});

test('a comment asks for itself; a status change asks for nothing', { skip: !canRun, timeout: 300_000 }, async () => {
  const taskId = await f.insertTask({ title: 'Commented' });
  await assign(taskId, omar);
  const comment = await recorded('task.commented', 'task', taskId, petra);
  await assertAsker(await propose({ params: change(taskId), event: comment }), petra, 'task comment');

  const status = await recorded('task.status_changed', 'task', taskId, petra);
  await assertAsker(await propose({ params: change(taskId), event: status }), omar, 'status change falls back to the assigner');
  await assertAsker(await propose({ action: 'task_create', params: { title: 'x' }, event: status }), omar, 'also for another action');

  const unassigned = await f.insertTask({ title: 'Never assigned' });
  const bare = await recorded('task.status_changed', 'task', unassigned, petra);
  await assertAdmins(await propose({ params: change(unassigned), event: bare }), 'status change with no assigner');

  const documentComment = await recorded('document.commented', 'document_comment', randomUUID(), petra);
  await assertAdmins(await propose({ action: 'message_post', params: { content: 'x' }, event: documentComment }), 'missing document comment');

  const heartbeat = await recorded('heartbeat.tick', null, null, null);
  await assertAsker(await propose({ params: change(taskId), event: heartbeat }), omar, 'heartbeat on an assigned task');
  await assertAdmins(await propose({ action: 'message_post', params: { content: 'x' }, event: heartbeat }), 'heartbeat with no asker');
});

test('guests, agents and people who left never decide; the admins do', { skip: !canRun, timeout: 300_000 }, async () => {
  for (const [label, by] of [['guest', gina], ['agent', otherAgent]] as const) {
    const taskId = await f.insertTask({ title: `Assigned by ${label}` });
    // New deliveries reject these actors at dispatch. Exercise a stored assignment.
    const event = await assign(taskId, omar);
    await f.client.query('UPDATE agent_channel_events SET actor_user_id = $2 WHERE id = $1', [event, by]);
    await assertAdmins(await propose({ params: change(taskId) }), `${label}, task named`);
    await assertAdmins(await propose({ params: change(taskId), event }), `${label}, delivery bound`);
  }
  const taskId = await f.insertTask({ title: 'Assigned by someone who left' });
  await assign(taskId, petra);
  const id = await propose({ params: change(taskId) });
  await assertAsker(id, petra, 'while a member');
  await f.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [f.orgId, petra]);
  await assertAdmins(id, 'after leaving');
  await f.client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [f.orgId, petra]);
});

test('an id the agent supplies counts for nothing on its own', { skip: !canRun, timeout: 300_000 }, async () => {
  const assigned = await f.insertTask({ title: 'Assigned to Robin' });
  await assign(assigned, omar);
  const never = await f.insertTask({ title: 'Omar made it, nobody gave it to Robin' });
  await assertAdmins(await propose({ params: change(never) }), 'a task never assigned to it');
  const theirs = await f.insertTask({ title: 'Assigned to another agent' });
  await assign(theirs, omar, otherAgent, otherAgentId);
  await assertAdmins(await propose({ params: change(theirs) }), 'a task assigned to another agent');
  await assertAdmins(await propose({ action: 'message_post', params: { content: 'x', task_id: assigned } }), 'a task id on an action that does not change the task');
  await assertAdmins(await propose({ params: { task_id: { id: assigned } } }), 'a task id that is not text');
  await assertAdmins(await propose({ params: change(assigned), source: 'trigger' }), 'another source');
});

test('a proposal made after an approval belongs to the person who asked first, not to whoever approved', { skip: !canRun, timeout: 300_000 }, async () => {
  const taskId = await f.insertTask({ title: 'Two steps' });
  await assign(taskId, omar);
  const step = async (previous: string) => {
    await f.client.query(`UPDATE agent_actions SET approval_status = 'approved', approved_by_user_id = $2 WHERE id = $1`, [previous, kai]);
    return recorded('approval.resolved', 'task', taskId, kai, `approval.resolved:${previous}:approved`);
  };
  const first = await propose({ params: change(taskId) });
  const second = await propose({ action: 'task_create', params: { title: 'next' }, event: await step(first) });
  await assertAsker(second, omar, 'second step');
  const third = await propose({ action: 'message_post', params: { content: 'done' }, event: await step(second) });
  await assertAsker(third, omar, 'third step');

  const orphan = await propose({ action: 'task_create', params: { title: 'nobody asked' } });
  await assertAdmins(await propose({ action: 'message_post', params: { content: 'x' }, event: await step(orphan) }), 'an approval nobody asked for');
});

test('a decision card goes to the person who asked, or to every admin', { skip: !canRun, timeout: 300_000 }, async () => {
  const { createExternalDecisionProposal } = await import('../src/lib/external-decisions.js');
  const { handleAgentEmployeeMessage } = await import('../src/workers/handlers/agent-employee-message.js');
  const card = async (extra: Record<string, unknown>, channelEventId: string | null = null) => {
    const made = await createExternalDecisionProposal({
      orgId: f.orgId, employeeId: robinId, employeeSlug: 'ask-robin', channelEventId,
      proposal: { external_system: 'mailchimp', external_operation: 'send', summary: 'Send the campaign', target_ref: `campaign/${randomUUID()}`,
        pin_target_ref_only: true, expires_at: new Date(Date.now() + 3_600_000).toISOString(), ...extra },
    });
    assert.equal(made.ok, true, JSON.stringify(made));
    return (made as { decision: { decision_id: string } }).decision.decision_id;
  };
  const messageId = await f.insertMessage('Please send the campaign', omar);
  await handleAgentEmployeeMessage({ id: randomUUID(), name: 'agent-employee-message',
    data: { messageId, spaceId: f.spaceId, orgId: f.orgId, employeeId: robinId, isDM: false } } as any);

  const asked = await card({ message_id: messageId });
  await assertAsker(asked, omar, 'asked in chat');
  assert.deepEqual(await canDecide(asked), { omar: true, petra: false, dana: false, kai: false });

  const taskId = await f.insertTask({ title: 'Send it' });
  const event = await assign(taskId, petra);
  await assertAsker(await card({ task_id: taskId }), petra, 'asked by assigning a task');
  await assertAsker(await card({}, event), petra, 'made while handling the assignment');

  const unknown = await card({});
  await assertAdmins(unknown, 'nobody asked');
  assert.deepEqual(await canDecide(unknown), { omar: false, petra: false, dana: true, kai: true });
  assert.equal((await loadAction(unknown)).user_id, robin, "stored under the agent's own user");

  const plain = await f.insertMessage('Not to the agent', omar);
  await assertAdmins(await card({ message_id: plain }), 'a message nobody sent to the agent');

  // Cards made before this rule are stored under whoever made the agent.
  await assertAdmins(await propose({ source: 'external_decision', action: 'external_decision', params: { summary: 'old' }, user: dana }), 'an older card');
  await assertAsker(await propose({ source: 'external_decision', action: 'external_decision', params: { summary: 'old' }, user: dana, message: messageId }),
    omar, 'an older card with its message');
});

test('the batch loader and the SQL rule agree', { skip: !canRun, timeout: 300_000 }, async () => {
  const { db } = await import('../src/lib/db.js');
  const { sql } = await import('drizzle-orm');
  const { actionRequesterIdSql, loadActionRequesterIds } = await import('../src/lib/agent-action-requester.js');
  const rows = (await f.client.query('SELECT id FROM agent_actions WHERE org_id = $1', [f.orgId])).rows as Array<{ id: string }>;
  const loaded = await loadActionRequesterIds(await Promise.all(rows.map((row) => loadAction(row.id))));
  const inSql = (await db.execute(sql`SELECT agent_actions.id, ${actionRequesterIdSql()} AS requester
    FROM agent_actions WHERE agent_actions.org_id = ${f.orgId}`)).rows as Array<{ id: string; requester: string }>;
  assert.ok(inSql.length > 10);
  for (const row of inSql) assert.equal(loaded.get(row.id), row.requester, row.id);
});
