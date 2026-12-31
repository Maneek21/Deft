import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { tryWithApprovalLease } from '../src/lib/agent-action-execution-lease.js';
import { humanApprovalApprove, humanApprovalReject } from '../src/lib/mcp-tools/human.js';
import {
  durabilityDatabaseUrl,
  setupDurabilityFixture,
  type DurabilityFixture,
} from './fixtures/agent-action-durability-fixture.js';

const skip = !durabilityDatabaseUrl;
let f: DurabilityFixture;
const admin2 = randomUUID();
const agentUser = randomUUID();

function mcpCtx(userId: string, role: 'admin' | 'member' = 'admin') {
  return {
    org_id: f.orgId,
    user_id: userId,
    role,
    token_id: userId,
    scopes: ['read:workspace', 'write:workspace', 'write:tasks', 'write:messages'],
  };
}

async function post(userId: string, actionId: string, kind: 'approve' | 'reject', body: Record<string, unknown> = {}) {
  const res = await f.as(userId, `/api/agent/actions/${actionId}/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

before(async () => {
  if (skip) return;
  f = await setupDurabilityFixture('DT');
  for (const [id, kind, isAgent, role] of [
    [admin2, 'human', false, 'admin'],
    [agentUser, 'agent', true, 'member'],
  ] as const) {
    await f.client.query(
      `INSERT INTO users (id, email, name, kind, is_agent, email_verified)
       VALUES ($1, $2, $3, $4, $5, true)`,
      [id, `dt-${id}@example.test`, `DT ${role}`, kind, isAgent],
    );
    await f.client.query(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), f.orgId, id, role],
    );
    await f.client.query(
      'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)',
      [randomUUID(), f.spaceId, id],
    );
  }
});

after(async () => {
  if (!f) return;
  await f.client.query('DELETE FROM space_members WHERE user_id = ANY($1::text[])', [[admin2, agentUser]]).catch(() => undefined);
  await f.client.query('DELETE FROM org_members WHERE user_id = ANY($1::text[])', [[admin2, agentUser]]).catch(() => undefined);
  await f.client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[admin2, agentUser]]).catch(() => undefined);
  await f.teardown();
});

async function seedAction(
  action: string,
  params: Record<string, unknown>,
  opts: { status: 'pending' | 'approved' | 'rejected' | 'expired'; approvedBy?: string | null; executed?: boolean },
) {
  const id = await f.insertAction({
    userId: agentUser,
    action,
    params,
    status: opts.status === 'expired' ? 'pending' : opts.status,
    executed: opts.executed ?? (opts.status === 'approved'),
  });
  if (opts.status === 'expired') {
    await f.client.query(`UPDATE agent_actions SET approval_status = 'expired' WHERE id = $1`, [id]);
  }
  if (opts.approvedBy) {
    await f.client.query(`UPDATE agent_actions SET approved_by_user_id = $2 WHERE id = $1`, [id, opts.approvedBy]);
  }
  for (const reviewer of [f.adminId, admin2]) {
    await f.client.query(
      `INSERT INTO agent_action_approvers (id, org_id, action_id, user_id, decision)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), f.orgId, id, reviewer, reviewer === opts.approvedBy ? 'approved' : 'pending'],
    );
  }
  return id;
}

function assertPlainSentence(text: unknown, label: string) {
  assert.equal(typeof text, 'string', `${label}: expected a string message, got ${JSON.stringify(text)}`);
  assert.match(text as string, /^[A-Z].*\.$/, `${label}: expected a plain sentence, got ${JSON.stringify(text)}`);
  assert.doesNotMatch(text as string, /lost race|cannot reject after approval|settled by another request|terminalized|being claimed/i,
    `${label}: message must not contain internal terms (${JSON.stringify(text)})`);
}

test('ordinary actions return plain sentences to the second person via HTTP and personal MCP', { skip }, async () => {
  // 1. approve -> approve (already approved by someone else)
  const approvedId = await seedAction('create_task', { title: 'Task A', resolved_project_id: f.projectId }, { status: 'approved', approvedBy: admin2, executed: true });
  const httpAA = await post(f.adminId, approvedId, 'approve');
  assert.equal(httpAA.status, 200, JSON.stringify(httpAA.body));
  assert.equal(httpAA.body.status, 'approved');
  assertPlainSentence(httpAA.body.message, 'HTTP ordinary approve/approve');
  assert.match(httpAA.body.message, /Someone else has already approved/i);

  const mcpAA = JSON.parse((await humanApprovalApprove({ action_id: approvedId }, mcpCtx(f.adminId) as any)).content[0]!.text);
  assert.equal(mcpAA.status, 'approved');
  assertPlainSentence(mcpAA.message, 'MCP ordinary approve/approve');

  // 2. approve -> dismiss
  const httpAD = await post(f.adminId, approvedId, 'reject');
  assert.equal(httpAD.status, 200, JSON.stringify(httpAD.body));
  assert.equal(httpAD.body.status, 'approved');
  assertPlainSentence(httpAD.body.message, 'HTTP ordinary approve/dismiss');
  assert.match(httpAD.body.message, /Someone else has already approved/i);

  const mcpAD = JSON.parse((await humanApprovalReject({ action_id: approvedId }, mcpCtx(f.adminId) as any)).content[0]!.text);
  assert.equal(mcpAD.status, 'approved');
  assertPlainSentence(mcpAD.message, 'MCP ordinary approve/dismiss');

  // 3. dismiss -> approve
  const rejectedId = await seedAction('create_task', { title: 'Task B', resolved_project_id: f.projectId }, { status: 'rejected', executed: false });
  const httpDA = await post(f.adminId, rejectedId, 'approve');
  assert.equal(httpDA.status, 200, JSON.stringify(httpDA.body));
  assert.equal(httpDA.body.status, 'rejected');
  assertPlainSentence(httpDA.body.message, 'HTTP ordinary dismiss/approve');

  const mcpDA = JSON.parse((await humanApprovalApprove({ action_id: rejectedId }, mcpCtx(f.adminId) as any)).content[0]!.text);
  assert.equal(mcpDA.status, 'rejected');
  assertPlainSentence(mcpDA.message, 'MCP ordinary dismiss/approve');

  // 4. dismiss -> dismiss
  const httpDD = await post(f.adminId, rejectedId, 'reject');
  assert.equal(httpDD.status, 200, JSON.stringify(httpDD.body));
  assert.equal(httpDD.body.status, 'rejected');
  assertPlainSentence(httpDD.body.message, 'HTTP ordinary dismiss/dismiss');

  // 5. same person approves again
  const ownApprovedId = await seedAction('create_task', { title: 'Task Self', resolved_project_id: f.projectId }, { status: 'approved', approvedBy: f.adminId, executed: true });
  const httpSelf = await post(f.adminId, ownApprovedId, 'approve');
  assert.equal(httpSelf.status, 200, JSON.stringify(httpSelf.body));
  assert.equal(httpSelf.body.status, 'approved');
  assertPlainSentence(httpSelf.body.message, 'HTTP ordinary self approve/approve');
  assert.match(httpSelf.body.message, /already approved/i);

  // 6. expired action (status 404 and code NOT_FOUND preserved)
  const expiredId = await seedAction('create_task', { title: 'Task C', resolved_project_id: f.projectId }, { status: 'expired', executed: false });
  const httpExpired = await post(f.adminId, expiredId, 'approve');
  assert.equal(httpExpired.status, 404, JSON.stringify(httpExpired.body));
  assert.equal(httpExpired.body.code, 'NOT_FOUND');
  assertPlainSentence(httpExpired.body.error, 'HTTP ordinary expired approve');

  // 7. running action (status 202 and status=executing preserved)
  const runningId = await seedAction('create_task', { title: 'Task D', resolved_project_id: f.projectId }, { status: 'pending', executed: false });
  const leased = await tryWithApprovalLease(runningId, {}, async () => post(f.adminId, runningId, 'approve'));
  assert.equal(leased.acquired, true);
  if (leased.acquired) {
    assert.equal(leased.value.status, 202, JSON.stringify(leased.value.body));
    assert.equal(leased.value.body.status, 'executing');
    assertPlainSentence(leased.value.body.message, 'HTTP ordinary executing');
  }
});

test('resolver actions return plain sentences to the second person via HTTP and personal MCP', { skip }, async () => {
  const approvedId = await seedAction('task_create', { title: 'Resolver A', project_id: f.projectId }, { status: 'approved', approvedBy: admin2, executed: true });
  const httpAA = await post(f.adminId, approvedId, 'approve');
  assert.equal(httpAA.status, 200, JSON.stringify(httpAA.body));
  assert.equal(httpAA.body.status, 'approved');
  assertPlainSentence(httpAA.body.message, 'HTTP resolver approve/approve');
  assert.match(httpAA.body.message, /Someone else has already approved/i);

  const httpAD = await post(f.adminId, approvedId, 'reject');
  assert.equal(httpAD.status, 200, JSON.stringify(httpAD.body));
  assert.equal(httpAD.body.status, 'approved');
  assertPlainSentence(httpAD.body.message, 'HTTP resolver approve/dismiss');
  assert.match(httpAD.body.message, /Someone else has already approved/i);

  const mcpAD = JSON.parse((await humanApprovalReject({ action_id: approvedId }, mcpCtx(f.adminId) as any)).content[0]!.text);
  assert.equal(mcpAD.status, 'approved');
  assertPlainSentence(mcpAD.message, 'MCP resolver approve/dismiss');

  const rejectedId = await seedAction('task_create', { title: 'Resolver B', project_id: f.projectId }, { status: 'rejected', executed: false });
  const httpDA = await post(f.adminId, rejectedId, 'approve');
  assert.equal(httpDA.status, 200, JSON.stringify(httpDA.body));
  assert.equal(httpDA.body.status, 'rejected');
  assertPlainSentence(httpDA.body.message, 'HTTP resolver dismiss/approve');

  const mcpDA = JSON.parse((await humanApprovalApprove({ action_id: rejectedId }, mcpCtx(f.adminId) as any)).content[0]!.text);
  assert.equal(mcpDA.status, 'rejected');
  assertPlainSentence(mcpDA.message, 'MCP resolver dismiss/approve');

  const httpDD = await post(f.adminId, rejectedId, 'reject');
  assert.equal(httpDD.status, 200, JSON.stringify(httpDD.body));
  assert.equal(httpDD.body.status, 'rejected');
  assertPlainSentence(httpDD.body.message, 'HTTP resolver dismiss/dismiss');

  // The first dismissal says nothing about an earlier decision, whatever reason the person gave.
  const firstId = await seedAction('task_create', { title: 'Resolver D', project_id: f.projectId }, { status: 'pending', executed: false });
  const first = await post(f.adminId, firstId, 'reject', { reason: 'Already done by phone' });
  assert.deepEqual([first.status, first.body], [200, { status: 'rejected' }]);

  const expiredId = await seedAction('task_create', { title: 'Resolver C', project_id: f.projectId }, { status: 'expired', executed: false });
  const httpExpired = await post(f.adminId, expiredId, 'approve');
  assert.equal(httpExpired.status, 404, JSON.stringify(httpExpired.body));
  assert.equal(httpExpired.body.code, 'NOT_FOUND');
  assertPlainSentence(httpExpired.body.error, 'HTTP resolver expired approve');
});
