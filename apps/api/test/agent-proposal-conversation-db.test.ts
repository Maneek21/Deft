import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { requestHumanApproval } from '../src/lib/mcp-tools/cooperative.js';
import { executeTaskUpdate, taskUpdate } from '../src/lib/mcp-tools/writes.js';
import { wikiCreate } from '../src/lib/mcp-tools/wiki-create.js';
import { employeeDocumentCreate } from '../src/lib/mcp-tools/documents.js';
import { agentRoutes } from '../src/routes/agent.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let fx: DrivesFixture;
let ctx: ToolContext;
const project = randomUUID();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const get = async (user: string, path: string) => {
  const response = await fx.request(user, 'GET', path);
  assert.equal(response.status, 200, path);
  return response.json() as Promise<any>;
};

before(async () => {
  if (options.skip) return;
  fx = await setupDrivesFixture('proposal-conversation', { routes: [
    { path: '/api/tasks', app: taskRoutes }, { path: '/api/agent', app: agentRoutes },
  ] });
  const [agent] = (await q('SELECT id, slug FROM agent_employees WHERE user_id = $1 AND org_id = $2', [fx.people.agentUser, fx.orgId])).rows;
  ctx = { org_id: fx.orgId, employee_id: agent.id, employee_slug: agent.slug, trust_level: 'conservative' };
  await q("INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Launch', 'LCH', $3)", [project, fx.orgId, fx.people.member]);
});

after(async () => {
  if (!fx) return;
  for (const table of ['action_receipts', 'agent_actions', 'agent_channel_events', 'attention_events', 'attention_items',
    'notifications', 'job_queue', 'task_activity', 'task_comments', 'tasks', 'projects']) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  }
  await q('DELETE FROM messages WHERE org_id = $1 AND parent_id IS NOT NULL', [fx.orgId]);
  await q('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
  await fx.teardown();
  await closeDb();
});

async function assignment(number: number) {
  const taskId = randomUUID();
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by)
    VALUES ($1, $2, $3, $4, 'Two ideas', $5, $6)`, [taskId, fx.orgId, project, number, fx.people.agentUser, fx.people.member]);
  const { event } = await publishAgentChannelEvent({
    orgId: fx.orgId, employeeId: ctx.employee_id, kind: 'task.assigned', sourceKind: 'task', sourceId: taskId,
    actorUserId: fx.people.member, idempotencyKey: randomUUID(), payload: { task_id: taskId },
  });
  assert.ok(event);
  return { taskId, context: { ...ctx, channel_event_id: event.id } };
}

test('the assignment reply is the only comment, even if the agent tries a separate write first', options, async () => {
  const { taskId, context } = await assignment(1);
  const args = { caller_employee_slug: ctx.employee_slug, task_id: taskId, patch: { comment: 'Two names' } };
  for (const trust_level of ['conservative', 'autonomous'] as const) {
    const result = await taskUpdate(args, { ...context, trust_level });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /final reply/);
  }
  const separateApproval = await requestHumanApproval({
    action: 'add_task_comment', summary: 'Post the answer', params: { task_id: taskId, comment: args.patch.comment },
  }, context);
  assert.equal(separateApproval.isError, true);
  assert.match(separateApproval.content[0]!.text, /final reply/);
  const posted = await executeTaskUpdate(args, context);
  assert.ok(!posted.isError, posted.content[0]?.text);
  assert.deepEqual((await q('SELECT content FROM task_comments WHERE task_id = $1', [taskId])).rows, [{ content: 'Two names' }]);
  assert.equal((await q("SELECT id FROM agent_actions WHERE channel_event_id = $1 AND approval_status = 'pending'", [context.channel_event_id])).rowCount, 0);
  const other = await assignment(2);
  const separate = await taskUpdate({ ...args, task_id: other.taskId }, context);
  assert.ok(!separate.isError, separate.content[0]?.text);
  assert.equal((await q("SELECT id FROM agent_actions WHERE channel_event_id = $1 AND approval_status = 'pending'", [context.channel_event_id])).rowCount, 1);
});

test('a finished reply with another change awaiting approval still needs attention', options, async () => {
  const { taskId, context } = await assignment(3);
  const proposed = await taskUpdate({ caller_employee_slug: ctx.employee_slug, task_id: taskId, patch: { priority: 'p1' } }, context);
  assert.ok(!proposed.isError, proposed.content[0]?.text);
  await q("UPDATE agent_channel_events SET status = 'completed', work_outcome = 'completed' WHERE id = $1", [context.channel_event_id]);
  const read = () => get(fx.people.member, `/api/tasks/${taskId}`);
  const pending = await read();
  assert.equal(pending.agent_progress.status, 'approval_pending');
  assert.equal(pending.agent_progress.step_description, 'Waiting for approval.');
  assert.equal(pending.agent_outcome, null);
  await q("UPDATE agent_actions SET approval_status = 'rejected' WHERE channel_event_id = $1", [context.channel_event_id]);
  assert.equal((await read()).agent_outcome.business_outcome, 'completed', 'a different task still has a proposal');
});

test('Knowledge and document approvals follow the chat request without making it a citation', options, async () => {
  const root = randomUUID(), question = randomUUID();
  const { member, member2 } = fx.people;
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES
    ($1, $3, $4, $5, 'Launch', NULL), ($2, $3, $4, $5, 'Write it up', $1)`, [root, question, fx.orgId, fx.spaces.team, member]);
  const { event } = await publishAgentChannelEvent({
    orgId: fx.orgId, employeeId: ctx.employee_id, kind: 'message.created', sourceKind: 'message', sourceId: question,
    actorUserId: member, spaceId: fx.spaces.team, threadId: root, payload: { author_role: 'member' },
    idempotencyKey: `message:${question}:employee:${ctx.employee_id}`,
  });
  assert.ok(event);
  const handling = { ...ctx, channel_event_id: event.id, token_id: randomUUID(), scopes: ['write:workspace'] };
  const page = await wikiCreate({ caller_employee_slug: ctx.employee_slug, title: 'Short plan', content: 'Three points' }, handling);
  assert.ok(!page.isError, page.content[0]?.text);
  const document = await employeeDocumentCreate({ title: 'Long plan', markdown: 'All the details' }, handling);
  assert.ok(!document.isError, document.content[0]?.text);
  const uncited = await wikiCreate({ caller_employee_slug: ctx.employee_slug, title: 'Unrelated page', content: 'Other work' }, ctx);
  assert.ok(!uncited.isError, uncited.content[0]?.text);
  const cards = (as: string, space = fx.spaces.team) => get(as, `/api/agent/actions/pending-by-space?space_id=${space}`);
  const mine = await cards(member);
  assert.deepEqual(mine.map((card: { action: string }) => card.action).sort(), ['create_document', 'wiki_create']);
  assert.ok(mine.every((card: { message_id: string }) => card.message_id === question));
  assert.deepEqual(await cards(member2), [], 'another room member is not the reviewer');
  assert.deepEqual(await cards(member, fx.spaces.other), []);
  assert.equal((await q('SELECT id FROM agent_actions WHERE channel_event_id = $1 AND message_id IS NOT NULL', [event.id])).rowCount, 0);
  await q('UPDATE messages SET is_deleted = true WHERE id = $1', [question]);
  assert.deepEqual(await cards(member), [], 'the source is no longer readable');
});
