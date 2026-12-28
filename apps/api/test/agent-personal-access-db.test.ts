import { agentAccessAllowsSql, agentPolicyCteAllowsSql, agentPolicyCteSql } from '../src/lib/agent-channel-authority.js';
import { answersOnlyItsOwner } from '../src/lib/agent-personal-program.js';
import { canActorInvokeEmployee, readAgentAccessPolicy } from '../src/lib/agent-access-policy.js';
import { agentAccessNotice } from '../src/lib/agent-access-hint.js';
import { dispatchAgentEmployeeTask } from '../src/lib/dispatch-agent-task.js';
import { canUserReconcileWorkRecord, takeoverWorkRecord, upsertWorkRecord } from '../src/lib/agent-work-records.js';
import { resolveAgentEmployeeMessageTargets } from '../src/lib/dispatch-agent-message.js';
import { dispatchMentionedAgentsOnDocumentComment } from '../src/lib/agent-document-comment-dispatch.js';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string, member: string;
beforeEach(async () => {
  ws = await createAgentAccessWorkspace('Personal agents');
  owner = await ws.person('Maya', 'owner');
  admin = await ws.person('Abel', 'admin');
  member = await ws.person('Jo');
});
afterEach(() => ws.drop());

function agents(actor: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: ws.orgId, role: actor === owner ? 'owner' : 'admin' } as any);
    await next();
  });
  app.route('/agents', agentEmployeeRoutes);
  return app;
}

function change(actor: string, id: string, setting: string, body?: object) {
  return agents(actor).request(`/agents/${id}/${setting}`, {
    method: body ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
}

for (const route of ['regenerate-token', 'regenerate-channel-token']) {
  test(`${route} checks who may manage a removed agent first`, async () => {
    const { id, userId } = await ws.agent('Scout', owner);
    await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${userId}`);
    await ws.run(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${id}`);
    const response = await change(admin, id, route);
    assert.deepEqual([response.status, (await response.json() as { code: string }).code], [403, 'FORBIDDEN']);
  });

  test(`${route} sees removal committed while waiting for the account lock`, async () => {
    const { id, userId } = await ws.agent('Robin', owner);
    let request!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
      request = Promise.resolve(change(owner, id, route));
      // Wait until management has read the employee and reached this same lock.
      for (let i = 0; i < 200; i++) {
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const waiting = await tx.execute(sql`SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
        if (waiting.rows.length) {
          await tx.execute(sql`UPDATE agent_employees SET is_deleted = true, is_active = false WHERE id = ${id}`);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Rotation never reached the account lock');
    });
    const response = await request;
    const active = await ws.run(sql`SELECT 1 FROM agent_channel_tokens WHERE agent_employee_id = ${id} AND is_active
      UNION ALL SELECT 1 FROM mcp_tokens WHERE agent_employee_id = ${id} AND revoked_at IS NULL`);
    assert.deepEqual([response.status, (await response.json() as { code: string }).code, active.rows.length], [404, 'AGENT_REMOVED', 0]);
  });
}

async function personal(id: string, status: 'connected' | 'disconnected' = 'connected', kind = 'claude_code') {
  await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, protocol_version, status, last_seen_at, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${id}, ${kind}, 'test', ${status}, now(),
      '{"worker_id":"window","runtime_capabilities":["personal_program_v1"],"program_state":"signed_out"}'::jsonb)`);
}

test('other people cannot assign a task to a personal program', async () => {
  const { id, userId } = await ws.agent('Robin', owner, { preset: 'workspace' });
  await personal(id);
  const taskId = await ws.task(member, { assigneeId: userId });
  assert.deepEqual(await dispatchAgentEmployeeTask({ orgId: ws.orgId, assigneeUserId: userId, assignedBy: member, taskId }),
    { queued: false, reason: 'invoke_not_allowed' });
});

for (const kind of ['custom_mcp', 'claude_code', 'codex'] as const) {
  test(`${kind} checks a teammate's task and document mention against the runtime before first connection`, async () => {
    // Older rows can carry a workspace grant even for an owner's personal runtime.
    const { id, userId } = await ws.agent(`Dispatch ${kind}`, owner, { preset: 'workspace' });
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE org_id = ${ws.orgId} AND id = ${id}`);
    const taskId = await ws.task(member, { assigneeId: userId });
    const task = await dispatchAgentEmployeeTask({ orgId: ws.orgId, assigneeUserId: userId, assignedBy: member, taskId });
    const { documentId, commentId } = await ws.commentedDocument(member, [member, userId]);
    const comment = await dispatchMentionedAgentsOnDocumentComment({
      orgId: ws.orgId, actorUserId: member, documentId, commentId, text: 'shorter please', mentionedUserIds: [userId],
    });

    const shared = kind === 'custom_mcp';
    assert.deepEqual(task, shared ? { queued: true, employeeId: id } : { queued: false, reason: 'invoke_not_allowed' });
    assert.deepEqual(comment.dispatched.map(row => row.employeeId), shared ? [id] : []);
    assert.deepEqual(comment.skipped, shared ? [] : [{ employeeId: id, userId, reason: 'invoke_not_allowed' }]);
    const jobs = await ws.run(sql`SELECT data->>'employeeId' AS employee FROM job_queue
      WHERE org_id = ${ws.orgId} AND name = 'agent-employee-task' AND data->>'taskId' = ${taskId}`);
    const events = await ws.run(sql`SELECT agent_employee_id AS employee FROM agent_channel_events
      WHERE org_id = ${ws.orgId} AND kind = 'document.commented' AND source_id = ${commentId}`);
    assert.deepEqual(jobs.rows, shared ? [{ employee: id }] : []);
    assert.deepEqual(events.rows, shared ? [{ employee: id }] : []);
  });
}

test('a personal program also restricts work held by the agent', async () => {
  const { id } = await ws.agent('Robin', owner, { preset: 'workspace' });
  await personal(id);
  const held = { owner_kind: 'employee' as const, owner_id: id };
  assert.equal((await canUserReconcileWorkRecord(ws.orgId, { id: member, role: 'member' }, held)).allowed, false);
  assert.equal((await canUserReconcileWorkRecord(ws.orgId, { id: owner, role: 'member' }, held)).allowed, true);
});

test('the program belongs to one agent, even if a sibling shares its account', async () => {
  const original = await ws.agent('Robin', owner, { preset: 'workspace' });
  const clone = randomUUID();
  await ws.run(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by)
    VALUES (${clone}, ${ws.orgId}, ${original.userId}, 'Scout', ${clone}, 'custom', 'test', true, true, ${owner})`);
  await personal(clone);
  const agent = { user_id: original.userId, created_by: owner, heartbeat_overrides: { access_policy: { preset: 'workspace' } } };
  const allowed = (id: string) => canActorInvokeEmployee(ws.orgId, { ...agent, id }, member);
  assert.deepEqual([await allowed(original.id), await allowed(clone)], [true, false]);
  assert.equal(await agentAccessNotice(ws.orgId, member, [original.userId]), 'Scout answers only Maya.');
  await ws.run(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${clone}`);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${original.id}`);
  assert.equal(await agentAccessNotice(ws.orgId, member, [original.userId]), 'Robin won’t respond. Ask Maya for access.');
});

test('a teammate cannot hand a work record to the personal program', async () => {
  const { id, userId } = await ws.agent('Robin', owner, { preset: 'workspace' });
  const room = await ws.room('public', [member, userId]);
  const { record } = await upsertWorkRecord({
    org_id: ws.orgId, anchor_kind: 'space', anchor_id: room, goal: 'Help with a question',
    owner_kind: 'human', owner_id: member, log_employee_id: id,
  });
  await personal(id);
  await assert.rejects(takeoverWorkRecord({
    org_id: ws.orgId, work_record_id: record.work_record_id, initiated_by_user_id: member,
    next_owner_kind: 'employee', next_owner_id: id,
  }), { code: 'invoke_not_allowed' });
});

test('messages and document comments use the live clone’s own connection', async () => {
  const { id, userId } = await ws.agent('Robin', owner, { preset: 'workspace' });
  const clone = randomUUID();
  await ws.run(sql`UPDATE agent_employees SET is_active = false, is_deleted = true WHERE id = ${id}`);
  await ws.run(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by)
    VALUES (${clone}, ${ws.orgId}, ${userId}, 'Scout', ${clone}, 'custom', 'test', true, true, ${owner})`);
  await ws.run(sql`UPDATE users SET agent_employee_id = ${clone} WHERE id = ${userId}`);
  await personal(clone);
  for (const type of ['public', 'dm'] as const) {
    const spaceId = await ws.room(type, [member, userId]);
    const result = await resolveAgentEmployeeMessageTargets({
      orgId: ws.orgId, actorUserId: member, spaceId, content: 'hello', mentionedUserIds: type === 'dm' ? [] : [userId],
    });
    assert.deepEqual(result.employeeIds, []);
  }
  const doc = await ws.commentedDocument(member, [member, userId]);
  const result = await dispatchMentionedAgentsOnDocumentComment({
    orgId: ws.orgId, actorUserId: member, documentId: doc.documentId, commentId: doc.commentId,
    text: 'hello', mentionedUserIds: [userId],
  });
  assert.ok(result.skipped.some(row => row.employeeId === clone && row.reason === 'invoke_not_allowed'));
  assert.deepEqual(result.dispatched, []);
});

for (const [kind, plan] of [['claude_code', 'Claude'], ['codex', 'ChatGPT']] as const) {
  test(`${kind} refuses shared creation, including named people and teams`, async () => {
    const team = await ws.team([member]);
    for (const access of [
      { access_preset: 'workspace' },
      { access_policy: { preset: 'private', allowed_user_ids: [member] } },
      { access_policy: { preset: 'team', allowed_team_ids: [team] } },
    ]) {
      const response = await agents(owner).request('/agents', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Personal', role: 'custom', runtime_kind: kind, system_prompt: 'Help', ...access }),
      });
      assert.equal(response.status, 409);
      assert.equal((await response.json() as { error: string }).error, `Only you can use it, because it runs on your own ${plan} plan.`);
    }
    const { rows } = await ws.run(sql`SELECT id FROM agent_employees WHERE org_id = ${ws.orgId} AND name = 'Personal'`);
    assert.deepEqual(rows, []);
  });

  test(`${kind} cannot be put on a shared agent or switched away to share an offline program`, async () => {
    const shared = await ws.agent('Team', owner, { preset: 'workspace' });
    const own = await ws.agent('Own', owner, { preset: 'private' });
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE org_id = ${ws.orgId} AND id = ${own.id}`);
    await personal(own.id, 'disconnected', kind);
    const update = (id: string, runtime_kind: string) => agents(owner).request(`/agents/${id}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runtime_kind }),
    });
    const results = [
      (await update(shared.id, kind)).status,
      (await update(own.id, 'custom_mcp')).status,
      (await change(owner, own.id, 'access-preset', { preset: 'workspace' })).status,
    ];
    assert.deepEqual(results, [409, 409, 409]);
    assert.equal((await update(own.id, kind)).status, 200);
    assert.equal(await answersOnlyItsOwner(ws.orgId, own.id), true);
  });

  test(`${kind} overrides a legacy workspace grant before connection and after rotation`, async () => {
    const { id, userId } = await ws.agent('Legacy', owner, { preset: 'workspace' });
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE org_id = ${ws.orgId} AND id = ${id}`);
    const partial = { id, created_by: owner, heartbeat_overrides: { access_policy: { preset: 'workspace' } } };
    assert.equal(await canActorInvokeEmployee(ws.orgId, partial, member), false);
    assert.equal(await canActorInvokeEmployee(ws.orgId, partial, owner), true);
    const employee = { ...partial, runtime_kind: kind };
    assert.equal(readAgentAccessPolicy(employee).preset, 'private');
    assert.equal(await agentAccessNotice(ws.orgId, member, [userId]), 'Legacy answers only Maya.');
    for (const type of ['public', 'dm'] as const) {
      const spaceId = await ws.room(type, [member, userId]);
      const targets = await resolveAgentEmployeeMessageTargets({
        orgId: ws.orgId, actorUserId: member, spaceId, content: 'hello', mentionedUserIds: type === 'dm' ? [] : [userId],
      });
      assert.deepEqual(targets.employeeIds, []);
    }
    await personal(id, 'disconnected', kind);
    assert.equal((await change(owner, id, 'regenerate-channel-token')).status, 200);
    assert.equal(await answersOnlyItsOwner(ws.orgId, id), true);
    assert.equal(await canActorInvokeEmployee(ws.orgId, partial, admin), false);
    const response = await agents(admin).request('/agents');
    assert.equal(response.status, 200);
    const list = await response.json() as { id: string; viewer_can_use: boolean }[];
    assert.equal(list.find(row => row.id === id)?.viewer_can_use, false);
  });

  test(`${kind} restricts both the approval and the channel/MCP policy without a connection or stored policy`, async () => {
    const { id } = await ws.agent('Personal policy', owner);
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE org_id = ${ws.orgId} AND id = ${id}`);
    for (const actor of [member, admin, owner]) {
      const { rows } = await ws.run(sql`WITH ctx AS (${agentPolicyCteSql(sql`${ws.orgId}`, sql`${id}`)})
        SELECT ${agentAccessAllowsSql({
          orgId: sql`e.org_id`, ownerId: sql`e.created_by`, employeeId: sql`e.id`, runtimeKind: sql`e.runtime_kind`,
          overrides: sql`e.heartbeat_overrides`,
        }, sql`${actor}`)} AS direct, ${agentPolicyCteAllowsSql('ctx', sql`${actor}`)} AS cached
        FROM agent_employees e JOIN ctx ON ctx.id = e.id WHERE e.org_id = ${ws.orgId}`);
      assert.deepEqual(rows, [{ direct: actor === owner, cached: actor === owner }]);
    }
  });

  test(`${kind} cannot be shared after disconnect, while running or before the first connection`, async () => {
    const { id } = await ws.agent('Robin', owner, { preset: 'private' });
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE org_id = ${ws.orgId} AND id = ${id}`);
    const team = await ws.team([member]);
    for (const status of ['disconnected', 'connected', 'never'] as const) {
      if (status !== 'never') await personal(id, status, kind);
      for (const policy of [
        { preset: 'workspace' },
        { preset: 'team', allowed_team_ids: [team] },
        { preset: 'private', allowed_user_ids: [member] },
        { preset: 'workspace', dry_run: true },
      ]) {
        const response = await change(owner, id, 'access-preset', policy);
        assert.equal(response.status, 409, `${status} ${policy.preset}`);
        assert.equal((await response.json() as { error: string }).error, `Only you can use it, because it runs on your own ${plan} plan.`);
      }
      const { rows } = await ws.run(sql`SELECT heartbeat_overrides->'access_policy'->>'preset' AS preset FROM agent_employees WHERE id = ${id}`);
      assert.equal(rows[0]?.preset, 'private');
      await ws.run(sql`DELETE FROM agent_channel_connections WHERE org_id = ${ws.orgId} AND agent_employee_id = ${id}`);
    }
    const fromAdmin = await change(admin, id, 'access-preset', { preset: 'workspace' });
    assert.equal(fromAdmin.status, 403);
    assert.equal((await fromAdmin.json() as { error: string }).error, 'Only the owner of this personal agent can change it. An owner or admin of the workspace can pause it.');
    assert.equal((await change(owner, id, 'access-preset', { preset: 'private' })).status, 200);
  });
}

test('sharing while the personal program runs is refused and does not change access', async () => {
  const { id } = await ws.agent('Robin', owner, { preset: 'private' });
  await personal(id);
  const response = await change(owner, id, 'access-preset', { preset: 'workspace' });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: string }).error, 'Close the program running this agent before sharing it.');
  const { rows } = await ws.run(sql`SELECT heartbeat_overrides->'access_policy'->>'preset' AS preset FROM agent_employees WHERE id = ${id}`);
  assert.equal(rows[0]?.preset, 'private');
});

test('sharing clears a missing program reported before the first connection', async () => {
  const { id } = await ws.agent('Robin', owner, { preset: 'private' });
  await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, status, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${id}, 'disconnected', '{"program_state":"not_installed"}'::jsonb)`);
  const changed = await change(owner, id, 'access-preset', { preset: 'workspace' });
  assert.equal(changed.status, 200);
  const { rows } = await ws.run(sql`SELECT metadata->>'program_state' AS state FROM agent_channel_connections WHERE agent_employee_id = ${id}`);
  assert.deepEqual(rows, [{ state: null }]);
});

for (const setting of ['access-preset', 'regenerate-channel-token']) {
  test(`${setting} lets a shared agent work for its team again`, async () => {
    const { id, userId } = await ws.agent('Robin', owner, { preset: 'workspace' });
    await personal(id, setting === 'access-preset' ? 'disconnected' : 'connected');
    assert.equal(await agentAccessNotice(ws.orgId, member, [userId]), 'Robin answers only Maya.');
    const response = await change(owner, id, setting, setting === 'access-preset' ? { preset: 'workspace' } : undefined);
    assert.equal(response.status, 200);
    assert.equal(await agentAccessNotice(ws.orgId, member, [userId]), null);
    const { rows } = await ws.run(sql`SELECT status, metadata->>'program_state' AS state FROM agent_channel_connections WHERE agent_employee_id = ${id}`);
    assert.deepEqual(rows, [{ status: 'disconnected', state: null }]);
  });
}
