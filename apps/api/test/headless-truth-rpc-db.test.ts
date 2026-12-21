import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { agentChannelEvents, agentEmployees, jobQueue, mcpTokens, messages, nativeReferenceStates, projects, taskActivity, tasks, users } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { db, closeDb } from '../src/lib/db.js';
import { readTaskAssignmentRevisionId } from '../src/lib/task-assignment-revision.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

test('personal tool guidance matches saved work and assignment jobs', { skip: !safeTestDatabaseUrl() }, async t => {
  const fixture = await setupDrivesFixture('personal-tools');
  const { orgId, people, spaces } = fixture;
  t.after(async () => {
    try {
      await db.delete(agentChannelEvents).where(eq(agentChannelEvents.org_id, orgId));
      await db.delete(nativeReferenceStates).where(eq(nativeReferenceStates.org_id, orgId));
      await db.delete(messages).where(eq(messages.org_id, orgId));
      await db.delete(taskActivity).where(eq(taskActivity.org_id, orgId));
      await db.delete(tasks).where(eq(tasks.org_id, orgId));
      await db.delete(projects).where(eq(projects.org_id, orgId));
      await db.delete(mcpTokens).where(eq(mcpTokens.org_id, orgId));
    } finally {
      try { await fixture.teardown(); } finally { await closeDb(); }
    }
  });
  const project_id = randomUUID();
  await db.insert(projects).values({ id: project_id, org_id: orgId, name: 'Orchard', prefix: 'ORC' });
  await db.update(users).set({ name: 'Lea' }).where(eq(users.id, people.member2));
  const [employee] = await db.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.user_id, people.agentUser)));
  const issued = await issuePersonalMcpToken({
    orgId, userId: people.member, createdBy: people.member, name: 'Personal tools',
    scopes: ['read:workspace', 'write:workspace', 'read:messages', 'write:messages', 'read:tasks', 'write:tasks'],
  });
  const app = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
  let id = 0;
  async function rpc(method: 'tools/list' | 'tools/call', params: { name?: string; arguments?: Record<string, unknown> },
    credential = issued, expectError = false) {
    const request = { jsonrpc: '2.0', id: ++id, method, params };
    const start = performance.now();
    const response = await app.request('/api/mcp/v1', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential.raw },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 200, params.name ?? method);
    const text = await response.text();
    const elapsedMs = Math.round(performance.now() - start);
    const body = JSON.parse(text);
    assert.equal(body.id, request.id);
    assert.ok(body.result, params.name ?? method);
    assert.equal(Boolean(body.result.isError), expectError, params.name ?? method);
    // Record only names and measurements from this fictional fixture.
    t.diagnostic(JSON.stringify({ method, name: params.name, id, elapsedMs, bytes: Buffer.byteLength(text), success: !expectError }));
    return body.result;
  }
  async function call(name: string, args: Record<string, unknown>) {
    const result = await rpc('tools/call', { name, arguments: args });
    return JSON.parse(result.content[0].text);
  }
  for (const [scope, name] of [['write:tasks', 'task_create'], ['write:messages', 'send_message']] as const) {
    const minimal = await issuePersonalMcpToken({
      orgId, userId: people.member, createdBy: people.member, name: scope, scopes: [scope],
    });
    const { tools } = await rpc('tools/list', {}, minimal);
    assert.ok(!tools.some((tool: { name: string }) => tool.name.startsWith('resolve_')));
    const write = tools.find((tool: { name: string }) => tool.name === name);
    assert.match(write.description, /exact IDs.*never guess/i);
    assert.doesNotMatch(JSON.stringify(write.inputSchema), /resolve_(targets|project|space|member)/);
  }
  const list = await rpc('tools/list', {});
  const published = new Set(list.tools.map((tool: { name: string }) => tool.name));
  for (const name of ['task_bulk_update', 'comment_on_task', 'document_search', 'document_get', 'send_message']) {
    assert.ok(published.has(name), name);
  }
  assert.equal((await call('workspace_capabilities', {})).operationally_headless, false);

  const first = await call('task_create', { title: 'Pick fruit', project_id, assignee_id: people.agentUser });
  const second = await call('task_create', { title: 'Sort fruit', project_id, assignee_id: people.member });
  const assignment = { task_id: second.id, patch: { assignee_id: people.agentUser } };
  await call('task_update', { ...assignment, idempotency_key: 'assign' });
  await call('task_update', { ...assignment, idempotency_key: 'keep' });
  const jobs = await db.select({ data: jobQueue.data }).from(jobQueue)
    .where(and(eq(jobQueue.org_id, orgId), eq(jobQueue.name, 'agent-employee-task')));
  assert.equal(jobs.length, 2);
  const assigned = await db.select({ id: tasks.id, metadata: tasks.metadata }).from(tasks).where(eq(tasks.org_id, orgId));
  const revisions = new Map(assigned.map(task => [task.id, readTaskAssignmentRevisionId(task.metadata)]));
  for (const task of [first, second]) assert.ok(revisions.get(task.id));
  assert.deepEqual(new Set(jobs.map(job => job.data)), new Set([first, second].map(task => ({
    assignmentRevisionId: revisions.get(task.id), occurrenceId: task.id,
    taskId: task.id, orgId, employeeId: employee!.id, assignedBy: people.member,
  }))), 'only new assignments dispatch');
  const due_date = '2031-05-07T12:00:00.000Z';
  const unsupported = { due_date, comment: 'Draft' };
  const refusal = await rpc('tools/call', { name: 'task_update', arguments: {
    task_id: second.id, patch: unsupported, idempotency_key: 'unsupported',
  } }, issued, true);
  assert.match(refusal.content[0].text, /supported patch field/i);
  const mixed = await call('task_update', {
    task_id: second.id, patch: { title: 'Sort pears', ...unsupported }, idempotency_key: 'mixed',
  });
  assert.equal(mixed.title, 'Sort pears');
  assert.equal(mixed.due_date, null);
  await call('task_bulk_update', { task_ids: [second.id], updates: { due_date } });
  const dueState = () => db.select({ due: tasks.due_date }).from(tasks)
    .where(and(eq(tasks.org_id, orgId), eq(tasks.id, second.id)));
  const [saved] = await dueState();
  assert.equal(saved?.due?.toISOString(), due_date);
  await call('task_bulk_update', { task_ids: [second.id], updates: { due_date: null } });
  assert.deepEqual(await dueState(), [{ due: null }]);

  const matches = await call('native_mentions_search', { query: 'Lea' });
  const lea = matches.items.find((item: { ref: { resource_id: string } }) => item.ref.resource_id === people.member2);
  assert.ok(lea?.token);
  const content = 'Thanks ' + lea.token;
  const post = await call('message_post', { space_id: spaces.team, content });
  const [message] = await db.select({ author: messages.user_id, content: messages.content }).from(messages)
    .where(and(eq(messages.org_id, orgId), eq(messages.id, post.id)));
  assert.deepEqual(message, { author: people.member, content });

  const { note } = await call('note_create', { title: 'Pick list', visibility: 'private' });
  const readState = () => db.select({ title: documents.title, trashed: documents.is_deleted }).from(documents)
    .where(and(eq(documents.org_id, orgId), eq(documents.id, note.id)));
  await call('note_update', { note_id: note.id, title: 'Harvest' });
  assert.deepEqual(await readState(), [{ title: 'Harvest', trashed: false }]);
  await call('note_archive', { note_id: note.id });
  assert.deepEqual(await readState(), [{ title: 'Harvest', trashed: true }]);
});
