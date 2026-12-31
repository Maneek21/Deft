import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { projects, tasks, wikiPages } from '@deft/db/schema';
import { _setReviewerRecheckHookForTest } from '../src/lib/agent-approval-resolver.js';
import { wikiUpdateProposalTarget } from '../src/lib/mcp-tools/wiki-create.js';
import { visibleWikiPageCondition } from '../src/lib/wiki-visibility.js';
import { visibleTaskCondition } from '../src/lib/task-visibility.js';
import { ONE_SNAPSHOT } from '../src/lib/agent-action-rule-scope.js';
import { closeDb, db } from '../src/lib/db.js';
import { REDACTED_ACTION_ERROR } from '../src/lib/module-action-visibility.js';
import { WIKI_PAGE_CHANGED_ERROR, wikiProposalRefusal } from '../src/lib/wiki-proposal-target.js';
import { humanApprovalApprove, humanApprovalGet } from '../src/lib/mcp-tools/human.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let employee: string;
const project = randomUUID();
let number = 0;
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('approval-answer', { routes: [{ path: '/api/agent', app: agentRoutes }] });
  employee = (await q('SELECT id FROM agent_employees WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.agentUser])).rows[0].id;
  await q("INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Harbour', 'HRB', $3)", [project, fx.orgId, fx.people.member2]);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, fx.people.owner]);
});

after(async () => {
  if (fx) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [fx.orgId]);
    for (const table of ['api_keys', 'action_receipts', 'agent_action_approvers', 'agent_channel_events', 'agent_actions', 'task_activity', 'task_comments', 'tasks', 'projects', 'wiki_citations', 'wiki_ops_log', 'wiki_pages', 'messages']) {
      await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.teardown();
  }
  await closeDb();
});

async function proposal(user: string, action: string, params: Record<string, unknown>, beforeState: unknown = null) {
  const id = randomUUID();
  const message = randomUUID();
  await q("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please make this change')",
    [message, fx.orgId, fx.spaces.team, user]);
  await q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, message_id, before_state)
    VALUES ($1, $2, $3, $4, 'mcp', $5, $6, 'full', 'pending', $7, $8)`,
  [id, fx.orgId, user, employee, action, params, message, beforeState]);
  return { id, message };
}

async function propose(user: string, patch: Record<string, unknown>, open = false) {
  const task = randomUUID();
  const title = `Prepare ${task}`;
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, metadata)
    VALUES ($1, $2, $3, $4, $5, $6, 'todo', $7)`,
  [task, fx.orgId, project, ++number, title, fx.people.member2, { visibility: 'restricted', visible_user_ids: [fx.people.agentUser, ...(open ? [user] : [])] }]);
  const readable = await db.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(tasks.project_id, projects.id)).where(and(
    eq(tasks.id, task), eq(tasks.org_id, fx.orgId), visibleTaskCondition(user),
  ));
  assert.equal(readable.length > 0, open || user === fx.people.agentUser);
  return { ...await proposal(user, 'task_update', { task_id: task, patch }), task, title };
}

async function web(user: string, id: string, approve = false) {
  const response = await fx.request(user, approve ? 'POST' : 'GET', `/api/agent/actions/${id}${approve ? '/approve' : ''}`);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function mcp(user: string, id: string, read = false) {
  const result = await (read ? humanApprovalGet : humanApprovalApprove)({ action_id: id }, {
    org_id: fx.orgId, user_id: user, role: user === fx.people.owner ? 'owner' : 'member',
    token_id: user, scopes: ['read:workspace', 'write:workspace', 'write:tasks', 'write:wiki'],
  });
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text);
}

async function checkAnswers(user: string, request: { id: string; message: string; title: string }, channel = 'web') {
  const approve = () => channel === 'web' ? web(user, request.id, true) : mcp(user, request.id);
  const first = await approve();
  const second = await approve();
  const card = await web(user, request.id);
  const response = await fx.request(user, 'GET', `/api/agent/actions/settled-by-space?space_id=${fx.spaces.team}&message_ids=${request.message}`);
  assert.equal(response.status, 200);
  const [room] = await response.json();
  const personal = await mcp(user, request.id, true);
  assert.equal(first.status, 'approved', JSON.stringify(first));
  assert.equal(second.status, 'approved');
  assert.equal(card.approval_status, 'approved');
  assert.equal(room?.id, request.id);
  assert.equal(personal.id, request.id);
  const views = { first, second, card, room, personal };
  assert.deepEqual(Object.entries(views).filter(([, view]) => JSON.stringify(view).includes(request.title)).map(([key]) => key), []);
  for (const view of Object.values(views)) assert.deepEqual(view.result, card.result);
  return card.result;
}

for (const channel of ['web', 'MCP']) {
  for (const field of ['status', 'due_date', 'assignee_id', 'comment'] as const) {
    test(`${channel} approval of a task ${field} change follows the action card`, { skip }, async () => {
      const user = fx.people.member;
      const value = { status: 'in_progress', due_date: '2030-04-05T12:00:00.000Z', assignee_id: fx.people.member2, comment: 'Ready' }[field];
      const request = await propose(user, { [field]: value });
      const result = await checkAnswers(user, request, channel);
      if (field === 'comment') assert.ok(result.comment_id);
      else assert.equal(result[field], value);
      assert.equal('allowed_next_statuses' in result, field === 'status');
      const changed = (await q(`SELECT status, due_date, assignee_id,
        (SELECT content FROM task_comments WHERE task_id = tasks.id) AS comment FROM tasks WHERE id = $1`, [request.task])).rows[0];
      assert.equal(field === 'due_date' ? changed.due_date?.toISOString() : changed[field], value);
    });
  }
}

for (const role of ['member', 'owner'] as const) {
  test(`the ${role} who can open the task receives the status without the title`, { skip }, async () => {
    const user = fx.people[role];
    const request = await propose(user, { status: 'in_progress' }, true);
    const result = await checkAnswers(user, request);
    assert.equal(result.status, 'in_progress');
  });
}

for (const action of ['task_update', 'update_task_status']) {
  test(`a settled ${action} result follows the card for an owner in the room`, { skip }, async () => {
    const user = fx.people.owner;
    const request = await propose(fx.people.agentUser, { status: 'in_progress' });
    await q(`UPDATE agent_actions SET approval_status = 'approved', approval_tier = 'auto', executed_at = now(),
      action = $2, result = $3 WHERE id = $1`, [request.id, action, { task_id: request.task, title: request.title }]);
    const card = await web(user, request.id);
    assert.equal(card.content_redacted, true);
    assert.deepEqual(card.result, { redacted: true });
    for (const answer of [await web(user, request.id, true), await mcp(user, request.id)]) {
      assert.equal(answer.status, 'approved');
      assert.equal('result' in answer, false);
      assert.equal('content_redacted' in answer, false);
    }
  });
}

test('an unavailable content check leaves the completed status change on the card', { skip }, async (t) => {
  const user = fx.people.member;
  const request = await propose(user, { status: 'in_progress' }, true);
  await q(`UPDATE agent_actions SET action = 'update_task_status', params = $2 WHERE id = $1`,
    [request.id, { resolved_task_id: request.task, new_status: 'in_progress' }]);
  const transaction = db.transaction.bind(db);
  let unavailable = true;
  const check = t.mock.method(db, 'transaction', async (...args: Parameters<typeof db.transaction>) => {
    if (unavailable && args[1] === ONE_SNAPSHOT) {
      unavailable = false;
      throw new Error('Read unavailable');
    }
    return transaction(...args);
  });
  const answer = await web(user, request.id, true);
  check.mock.restore();
  const card = await web(user, request.id);
  assert.equal(card.approval_status, 'approved');
  assert.equal(card.result.new_status, 'in_progress');
  assert.equal(answer.success, true);
  assert.ok(answer.executed_at);
  assert.equal('result' in answer, false);
  assert.equal('content_redacted' in answer, false);
});


test('status polling keeps the requested status for a person and the full result for the employee', { skip }, async () => {
  const user = fx.people.member;
  const request = await propose(user, { status: 'in_progress' });
  const answer = await web(user, request.id, true);
  assert.equal(answer.result.status, 'in_progress');
  for (const employeeId of [null, employee]) {
    const key = `dft_${randomUUID().replaceAll('-', '')}`;
    await q(`INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, permissions, created_by, agent_employee_id)
      VALUES ($1, $2, 'Status', $3, $4, ARRAY['read'], $5, $6)`,
    [randomUUID(), fx.orgId, await bcrypt.hash(key, 4), key.slice(0, 12), user, employeeId]);
    const response = await mcpServerRoutes.request(`/actions/${request.id}/status`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(response.status, 200);
    const card = await response.json();
    assert.equal('params' in card, false);
    if (employeeId) assert.equal(card.result.title, request.title);
    else assert.deepEqual(card.result, answer.result);
  }
});

test('a new title for a task is shown before and after the approval as it was asked', { skip }, async () => {
  const user = fx.people.member;
  const request = await propose(user, { title: 'Launch day' });
  await q('UPDATE agent_actions SET before_state = $2 WHERE id = $1', [request.id, { task_basis: { title: request.title } }]);
  const waiting = await mcp(user, request.id, true);
  assert.equal(waiting.approval_status, 'pending');
  assert.equal(waiting.params.patch.title, 'Launch day');
  assert.equal(JSON.stringify(waiting).includes(request.title), false);
  assert.equal((await checkAnswers(user, request)).title, 'Launch day');
});

test('a page edit in another room returns the page id and version', { skip }, async () => {
  const user = fx.people.member;
  const page = randomUUID();
  const title = `plan-${page}`;
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.other, fx.people.agentUser]);
  await q(`INSERT INTO wiki_pages (id, org_id, scope, space_id, type, title, slug, content, created_via)
    VALUES ($1, $2, 'space', $3, 'fact', $4, $5, 'Initial.', 'human')`, [page, fx.orgId, fx.spaces.other, title, title]);
  const params = { page_id: page, patch: { content: 'Revised.' } };
  const target = await wikiUpdateProposalTarget(params, fx.orgId, employee);
  assert.ok(target);
  const request = await proposal(user, 'wiki_update', params, target.values.before_state);
  const readable = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(
    eq(wikiPages.id, page), eq(wikiPages.org_id, fx.orgId), visibleWikiPageCondition(user, fx.orgId),
  ));
  assert.equal(readable.length, 0);
  const result = await checkAnswers(user, { ...request, title });
  assert.equal(result.page_id, page);
  assert.ok(result.version);
  assert.equal('slug' in result, false);
  assert.deepEqual(result.changed_fields, ['content']);
});

test('a task created just before its project closes returns the task without the project name', { skip }, async () => {
  const user = fx.people.member;
  const projectId = randomUUID();
  const title = `Port ${projectId}`;
  await q("INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, 'PRT', $4)", [projectId, fx.orgId, title, fx.people.member2]);
  const request = await proposal(user, 'task_create', { project_id: projectId, title: 'Prepare launch' });
  _setReviewerRecheckHookForTest(async (point, id) => {
    if (point === 'before_return' && id === request.id) {
      await q('UPDATE projects SET is_deleted = true, deleted_at = now() WHERE id = $1', [projectId]);
    }
  });
  try {
    const result = await checkAnswers(user, { ...request, title });
    assert.equal(result.title, 'Prepare launch');
    const stored = (await q('SELECT result FROM agent_actions WHERE id = $1', [request.id])).rows[0].result;
    assert.equal(stored.project_name, title);
    assert.equal((await q('SELECT is_deleted FROM projects WHERE id = $1', [projectId])).rows[0].is_deleted, true);
  } finally {
    _setReviewerRecheckHookForTest(null);
  }
});

for (const action of ['wiki_update', 'wiki_write'] as const) {
  test(`a second approval of a failed ${action} answers as its card does`, { skip }, async () => {
    const refusal = wikiProposalRefusal('WIKI_PAGE_CHANGED');
    const own = await propose(fx.people.member, { status: 'in_progress' });
    await q(`UPDATE agent_actions SET action = $2, approval_status = 'approved', executed_at = now(),
      error = $3, result = $4 WHERE id = $1`, [own.id, action, WIKI_PAGE_CHANGED_ERROR, refusal]);
    const ownAnswer = await web(fx.people.member, own.id, true);
    assert.equal(ownAnswer.status, 'failed');
    assert.equal(ownAnswer.error, WIKI_PAGE_CHANGED_ERROR);
    assert.equal(ownAnswer.code, 'WIKI_PAGE_CHANGED');

    const hidden = await propose(fx.people.agentUser, { status: 'in_progress' });
    await q(`UPDATE agent_actions SET action = $2, approval_status = 'approved', executed_at = now(),
      error = $3, result = $4 WHERE id = $1`, [hidden.id, action, WIKI_PAGE_CHANGED_ERROR, refusal]);
    const ownerAnswer = await web(fx.people.owner, hidden.id, true);
    assert.equal(ownerAnswer.status, 'failed');
    assert.equal(ownerAnswer.message, 'approved, but it did not complete');
    assert.equal(ownerAnswer.error, REDACTED_ACTION_ERROR);
    assert.equal('code' in ownerAnswer, false);

    const mcpResult = await humanApprovalApprove({ action_id: hidden.id }, {
      org_id: fx.orgId, user_id: fx.people.owner, role: 'owner',
      token_id: fx.people.owner, scopes: ['read:workspace', 'write:workspace', 'write:tasks', 'write:wiki'],
    });
    assert.equal(mcpResult.isError, true);
    const mcpAnswer = JSON.parse(mcpResult.content[0]!.text);
    assert.equal(mcpAnswer.status, 'failed');
    assert.equal(mcpAnswer.error, REDACTED_ACTION_ERROR);
    assert.equal('code' in mcpAnswer, false);
  });
}

test('an approval that can be tried again answers as its card does', { skip }, async () => {
  const own = await propose(fx.people.member, { status: 'in_progress' }, true);
  await q(`UPDATE agent_actions SET action = 'assign_task', params = $2 WHERE id = $1`,
    [own.id, { task_id: own.task, resolved_task_id: own.task, assignee_name: 'Nobody Listed' }]);
  const ownAnswer = await web(fx.people.member, own.id, true);
  assert.equal(ownAnswer.status, 'pending');
  assert.equal(ownAnswer.retryable, true);
  assert.match(String(ownAnswer.error), /Nobody Listed/);

  const hidden = await propose(fx.people.agentUser, { status: 'in_progress' });
  await q(`UPDATE agent_actions SET action = 'assign_task', params = $2 WHERE id = $1`,
    [hidden.id, { task_id: hidden.task, resolved_task_id: hidden.task, assignee_name: 'Nobody Listed' }]);
  const ownerAnswer = await web(fx.people.owner, hidden.id, true);
  assert.equal(ownerAnswer.status, 'pending');
  assert.equal(ownerAnswer.retryable, true);
  assert.equal(ownerAnswer.error, REDACTED_ACTION_ERROR);
  assert.equal('code' in ownerAnswer, false);
});
