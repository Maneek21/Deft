import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import pg from 'pg';

import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { closeDb } from '../src/lib/db.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { executeTaskCreate, taskCreate } from '../src/lib/mcp-tools/writes.js';
import type { ToolContext, ToolResult, TrustLevel } from '../src/lib/mcp-tools/types.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { handleAgentReply, resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A task needs a project. When the workspace has none, the agent is told at
// once and nothing waits for approval: a person is never asked to approve a
// task that cannot be created.

const url = safeTestDatabaseUrl();
const skip = { skip: !url };
const s = randomUUID().slice(0, 8);
const orgId = randomUUID();
const ownerId = randomUUID();
const agentUserId = randomUUID();
const guestId = randomUUID();
const openEmployeeId = randomUUID();
const limitedEmployeeId = randomUUID();
const limitedProjectId = randomUUID();
const projectId = randomUUID();
const spaceId = randomUUID();
const apiKey = randomUUID() + randomUUID();
const autonomousKey = randomUUID() + randomUUID();
const NO_PROJECT = 'There is no project to put this task in yet. Ask an owner or admin to create one.';

let client: pg.Client;

function ctx(employeeId: string, trust: TrustLevel): ToolContext {
  return { org_id: orgId, employee_id: employeeId, employee_slug: `helper-${s}`, trust_level: trust };
}
const textOf = (result: ToolResult) => result.content[0]?.text ?? '';
const create = (employeeId: string, trust: TrustLevel, title = 'Order the new badges') =>
  taskCreate({ caller_employee_slug: `helper-${s}`, title }, ctx(employeeId, trust));
async function count(table: 'agent_actions' | 'tasks'): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
  return rows[0].n;
}
async function addProject(id: string, name: string, flags: { archived?: boolean; deleted?: boolean } = {}) {
  await client.query(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, orgId, name, `P${randomUUID().slice(0, 6).toUpperCase()}`, ownerId, flags.archived ?? false, flags.deleted ?? false],
  );
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Made-up studio', `made-up-studio-${s}`]);
  await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up owner',$2,'human',false), ($3,'Made-up helper',$4,'agent',true), ($5,'Made-up guest',$6,'human',false)`,
    [ownerId, `owner-${s}@example.test`, agentUserId, `helper-${s}@example.test`, guestId, `guest-${s}@example.test`]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true), ($4,$2,$5,'member',true), ($6,$2,$7,'guest',true)`,
    [randomUUID(), orgId, ownerId, randomUUID(), agentUserId, randomUUID(), guestId]);
  await client.query(`INSERT INTO spaces (id,org_id,name,type,created_by) VALUES ($1,$2,'general','public',$3)`, [spaceId, orgId, ownerId]);
  await client.query(`INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)`, [randomUUID(), spaceId, ownerId]);
  await client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, project_ids, trust_level, max_daily_actions, created_by, is_active, is_byoa)
     VALUES ($1,$3,$4,'Open helper',$5,'project_manager','test',NULL,'conservative',50,$6,true,true),
            ($2,$3,$4,'Limited helper',$7,'project_manager','test',ARRAY[$8]::text[],'conservative',50,$6,true,true)`,
    [openEmployeeId, limitedEmployeeId, orgId, agentUserId, `open-${s}`, ownerId, `limited-${s}`, limitedProjectId],
  );
  await client.query("INSERT INTO api_keys (id,org_id,name,key_hash,key_prefix,permissions,created_by,rate_limit_per_minute) VALUES ($1,$2,'made-up key',$3,$4,ARRAY['read','write'],$5,1000)",
    [randomUUID(), orgId, await bcrypt.hash(apiKey, 4), apiKey.slice(0, 12), ownerId]);
  const autonomousId = randomUUID();
  await client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, max_daily_actions, created_by, is_active, is_byoa)
     VALUES ($1,$2,$3,'Autonomous helper',$4,'project_manager','test','autonomous',50,$5,true,true)`,
    [autonomousId, orgId, agentUserId, `autonomous-${s}`, ownerId],
  );
  await client.query("INSERT INTO api_keys (id,org_id,name,key_hash,key_prefix,permissions,created_by,rate_limit_per_minute,agent_employee_id) VALUES ($1,$2,'made-up agent key',$3,$4,ARRAY['read','write'],$5,1000,$6)",
    [randomUUID(), orgId, await bcrypt.hash(autonomousKey, 4), autonomousKey.slice(0, 12), ownerId, autonomousId]);
});

after(async () => {
  await client?.end();
  await closeDb();
});

const legacyCreate = (key = apiKey) => {
  const app = new Hono();
  app.route('/mcp', mcpServerRoutes);
  return app.request('/mcp/call', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ tool: 'deft_create_task', params: { title: 'Order the new badges', project_name: 'Operations' } }),
  });
};

test('a workspace without projects: the agent is told at once and nothing waits for approval', skip, async () => {
  for (const trust of ['conservative', 'standard', 'autonomous'] as TrustLevel[]) {
    const result = await create(openEmployeeId, trust);
    assert.equal(result.isError, true, `${trust}: ${textOf(result)}`);
    assert.equal(textOf(result), NO_PROJECT, trust);
  }
  assert.equal(await count('agent_actions'), 0);
  assert.equal(await count('tasks'), 0);
});

test('archived and deleted projects do not count as a place for the task', skip, async () => {
  await addProject(randomUUID(), 'Old archive', { archived: true });
  await addProject(randomUUID(), 'Old bin', { deleted: true });
  const result = await create(openEmployeeId, 'conservative');
  assert.equal(result.isError, true, textOf(result));
  assert.equal(textOf(result), NO_PROJECT);
  assert.equal(await count('agent_actions'), 0);
});

test('the older REST tool gives the same answer and queues nothing', skip, async () => {
  for (const key of [apiKey, autonomousKey]) {
    const res = await legacyCreate(key);
    assert.equal(res.status, 400, await res.clone().text());
    assert.equal((await res.json()).error.message, NO_PROJECT);
  }
  assert.equal(await count('agent_actions'), 0);
});

test('Defty prepares no card and says the same thing', skip, async () => {
  for (const params of [{ title: 'Order the new badges' }, { title: 'Order the new badges', project_name: 'Operations' }]) {
    const resolved = await resolvePendingActionTargets(orgId, ownerId, spaceId, [{ action: 'create_task', params, approval_tier: 'quick' }], 'Create a task to order the new badges');
    assert.deepEqual(resolved.actions, []);
    assert.deepEqual(resolved.warnings, [NO_PROJECT]);
  }
});

async function deftyChat(): Promise<string> {
  const dmId = randomUUID();
  await client.query(`INSERT INTO spaces (id,org_id,name,type,created_by) VALUES ($1,$2,'Defty','dm',$3)`, [dmId, orgId, ownerId]);
  for (const userId of [ownerId, await ensureDeftyMembership(orgId)]) {
    await client.query(`INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)`, [randomUUID(), dmId, userId]);
  }
  return dmId;
}

let lastReply: any;

/** What Defty posts in a direct chat with the owner, with its AI answering as given. */
async function deftyAnswer(content: string, ai: { text?: string; pendingActions?: unknown[]; draft?: unknown }, dmId?: string): Promise<string> {
  dmId ??= await deftyChat();
  const messageId = randomUUID();
  const text = ai.text ?? 'Which project should I put it in?';
  await client.query(`INSERT INTO messages (id,org_id,space_id,user_id,content) VALUES ($1,$2,$3,$4,$5)`, [messageId, orgId, dmId, ownerId, content]);
  await handleAgentReply(
    { id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId, spaceId: dmId, messageId, userId: ownerId, content } },
    {
      io: null,
      compileDraft: async () => (ai.draft ?? null) as any,
      runQuery: async () => ({
        text, pendingActions: ai.pendingActions ?? [], executedActions: [], assistantBlocks: [{ type: 'text', text }],
        citations: [], model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false,
        metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
      }) as any,
    },
  );
  const { rows } = await client.query(`SELECT content, metadata FROM messages WHERE space_id = $1 AND metadata->>'reply_to_message_id' = $2`, [dmId, messageId]);
  assert.equal(rows.length, 1);
  lastReply = rows[0].metadata;
  return String(rows[0].content);
}

/** As the real one drafts: a question leaves `actions` and the graph empty, and keeps what it has so far in `pendingActions`. */
const draft = (parts: { actions?: Array<{ action: string; params: unknown }>; pendingActions?: Array<{ action: string; params: unknown }>; clarification?: string }) => ({
  actions: [], ...parts,
  graph: { summary: '', actions: (parts.actions ?? []).map(({ action, params }) => ({ tool: action, params })) }, metrics: { duration_ms: 0, tokens_in: 0, tokens_out: 0, model: 'test-model' },
});

test('asked for a task, Defty answers with that message and does not ask which project', skip, async () => {
  const request = 'Create a task to order the new badges';
  const task = { action: 'create_task', params: { title: 'Order the new badges' } };
  assert.equal(await deftyAnswer(request, { pendingActions: [task], text: 'I drafted the task for approval.' }), NO_PROJECT, 'a drafted task');
  assert.deepEqual(lastReply.agent_blocks.map((block: any) => block.text), [NO_PROJECT], 'the stored reply says the same throughout');
  assert.equal(await deftyAnswer(request, { draft: draft({ actions: [task] }) }), NO_PROJECT, 'a task its AI drafted in full');
  assert.equal(await deftyAnswer(request, {}), NO_PROJECT, 'no draft at all');
  assert.equal(await deftyAnswer(request, {
    draft: draft({ pendingActions: [task], clarification: 'Which project should this task belong to?' }),
  }), NO_PROJECT, 'a question about the project');
  assert.equal(await deftyAnswer('Create a task', { draft: draft({ clarification: 'What should this task accomplish? Give me a title or a concrete outcome.' }) }),
    NO_PROJECT, 'a question about what the task is');
  assert.equal(await count('agent_actions'), 0);
});

test('after that answer no question is open: the next message is answered on its own', skip, async () => {
  const dmId = await deftyChat();
  const task = { action: 'create_task', params: { title: 'Order the new badges' } };
  assert.equal(await deftyAnswer('Create a task to order the new badges', { pendingActions: [task] }, dmId), NO_PROJECT);
  assert.equal(lastReply.defty_pending, undefined);
  const people = 'Two people and one agent.';
  assert.equal(await deftyAnswer('Who is in this workspace?', { text: people, draft: draft({ actions: [task] }) }, dmId), people);
});

test('a request for more than the task still gets its other question, and can be dropped', skip, async () => {
  const dmId = await deftyChat();
  const task = { action: 'create_task', params: { title: 'Order the new badges' } };
  const post = { action: 'post_message', params: { content: 'New badges are coming' } };
  const request = 'Create a task to order the new badges and post the project update to the team channel';
  // A message without a channel yet is not among the drafted actions.
  const where = 'Which channel should I post it in?';
  assert.equal(await deftyAnswer(request, { draft: draft({ pendingActions: [task], clarification: where }) }), where);
  assert.equal(lastReply.defty_pending.question, where);
  const which = 'Which channel should the project update go to, #team-ops or #team-web?';
  assert.equal(await deftyAnswer(request, { draft: draft({ pendingActions: [task, post], clarification: which }) }, dmId), which);
  const understood = 'Understood. I will not queue or execute that change.';
  assert.equal(await deftyAnswer('Never mind, do not create any tasks', { draft: draft({ pendingActions: [task, post], clarification: understood }) }, dmId), understood);
});

test('a question that is not about the task is asked as it is', skip, async () => {
  const when = 'When should I remind you?';
  assert.equal(await deftyAnswer('Create a reminder to close the supplier ticket', { draft: draft({ clarification: when }) }), when);
});

test('an approved plan of Defty stops at the task with that message, and nothing waits for approval', skip, async () => {
  const planId = randomUUID();
  const step = (id: string, title: string, depends_on?: string[]) => ({ id, tool: 'create_task', description: title, status: 'pending', params: { title, project_name: 'Operations' }, ...(depends_on ? { depends_on } : {}) });
  await client.query(
    `INSERT INTO agent_plans (id, org_id, user_id, title, steps, status, context) VALUES ($1,$2,$3,'Badges',$4::jsonb,'approved','{}'::jsonb)`,
    [planId, orgId, ownerId, JSON.stringify([step('order', 'Order the new badges'), step('hand-out', 'Hand out the new badges', ['order'])])],
  );
  try {
    await executePlan(planId, orgId, ownerId);
    const { rows } = await client.query('SELECT status, error, steps FROM agent_plans WHERE id = $1', [planId]);
    assert.deepEqual([rows[0].status, rows[0].error, rows[0].steps[0].error], ['paused', NO_PROJECT, NO_PROJECT]);
    assert.equal(await count('agent_actions'), 0);
  } finally {
    await client.query('DELETE FROM agent_actions WHERE org_id = $1', [orgId]);
  }
});

test('with a project the task waits for approval, and approving it creates the task', skip, async () => {
  await addProject(projectId, 'Operations');
  const queued = await create(openEmployeeId, 'conservative');
  assert.equal(queued.isError ?? false, false, textOf(queued));
  const { rows } = await client.query(`SELECT id, approval_status FROM agent_actions WHERE org_id = $1`, [orgId]);
  assert.deepEqual(rows.map((row) => row.approval_status), ['pending']);
  await approveAction(rows[0].id, ownerId);
  assert.equal(await count('tasks'), 1);

  const legacy = await legacyCreate();
  assert.equal((await legacy.json()).status, 'pending_approval');
});

test('a plan step that was approved and created its task stays done when the project is gone', skip, async () => {
  const planId = randomUUID();
  const step = (id: string, title: string, depends_on?: string[]) => ({ id, tool: 'create_task', description: title, status: 'pending', params: { title, project_name: 'Operations' }, ...(depends_on ? { depends_on } : {}) });
  await client.query(
    `INSERT INTO agent_plans (id, org_id, user_id, title, steps, status, context) VALUES ($1,$2,$3,'Desks',$4::jsonb,'approved','{}'::jsonb)`,
    [planId, orgId, ownerId, JSON.stringify([step('order', 'Order the new desks'), step('place', 'Place the new desks', ['order'])])],
  );
  await executePlan(planId, orgId, ownerId);
  const { rows: [waiting] } = await client.query('SELECT id, approval_status FROM agent_actions WHERE plan_id = $1', [planId]);
  assert.equal(waiting?.approval_status, 'pending');
  await approveAction(waiting.id, ownerId);
  await client.query('UPDATE projects SET is_archived = true WHERE id = $1', [projectId]);
  try {
    const { rows: [paused] } = await client.query('SELECT steps FROM agent_plans WHERE id = $1', [planId]);
    const steps = paused.steps.map((entry: { status: string }) => entry.status === 'completed' ? entry : { ...entry, status: 'pending' });
    await client.query(`UPDATE agent_plans SET status = 'approved', steps = $2::jsonb WHERE id = $1`, [planId, JSON.stringify(steps)]);
    await executePlan(planId, orgId, ownerId);
    const { rows: [resumed] } = await client.query('SELECT status, error, steps FROM agent_plans WHERE id = $1', [planId]);
    assert.equal(resumed.steps[0].status, 'completed', JSON.stringify(resumed.steps[0]));
    assert.deepEqual([resumed.status, resumed.error, resumed.steps[1].error], ['paused', NO_PROJECT, NO_PROJECT], 'the next task has no project to go to');
  } finally {
    await client.query('UPDATE projects SET is_archived = false WHERE id = $1', [projectId]);
  }
});

test('a guest who sees no project is told to ask for one, not that there is none', skip, async () => {
  for (const params of [{ title: 'Order the new badges' }, { title: 'Order the new badges', project_name: 'Operations' }]) {
    const resolved = await resolvePendingActionTargets(orgId, guestId, spaceId, [{ action: 'create_task', params, approval_tier: 'quick' }], 'Create a task to order the new badges');
    assert.deepEqual(resolved.actions, []);
    assert.deepEqual(resolved.warnings, ['There is no project you can add this task to. Ask a member of the workspace to share one with you.']);
  }
});

test('an agent limited to projects that are gone is told to ask for one it can use', skip, async () => {
  await addProject(limitedProjectId, 'Retired work', { archived: true });
  const before = await count('agent_actions');
  const result = await create(limitedEmployeeId, 'conservative');
  assert.equal(result.isError, true, textOf(result));
  assert.match(textOf(result), /no project this agent can add tasks to/i);
  assert.doesNotMatch(textOf(result), /Operations|Retired/);
  assert.equal(await count('agent_actions'), before);
});

test('the check at approval time stays: a project removed while the task waited is still refused', skip, async () => {
  await client.query(`UPDATE projects SET is_archived = true WHERE org_id = $1`, [orgId]);
  const tasksBefore = await count('tasks');
  const result = await executeTaskCreate({ caller_employee_slug: `helper-${s}`, title: 'Order the new badges' }, ctx(openEmployeeId, 'conservative'));
  assert.equal(result.isError, true);
  assert.match(textOf(result), /There is no project to put this task in yet/);
  assert.equal(await count('tasks'), tasksBefore);
});

test('after the no-project reply, a new request in the same DM creates the approved task in the named project', skip, async () => {
  const dmId = await deftyChat();
  const actionsBefore = await count('agent_actions');
  const tasksBefore = await count('tasks');
  const first = { action: 'create_task', params: { title: 'Order the new badges' } };
  assert.equal(await deftyAnswer('Create a task to order the new badges', { pendingActions: [first] }, dmId), NO_PROJECT);
  assert.equal(lastReply.defty_pending, undefined);
  assert.equal(await count('agent_actions'), actionsBefore);
  assert.equal(await count('tasks'), tasksBefore);

  const selected = randomUUID();
  await addProject(randomUUID(), 'Design');
  await addProject(selected, 'Facilities');
  const title = 'Schedule the badge pickup';
  await deftyAnswer('Create a task in Facilities to schedule the badge pickup', {
    text: 'I drafted the task for approval.',
    pendingActions: [{ action: 'create_task', params: { title, project_name: 'Facilities' } }],
  }, dmId);
  const { rows } = await client.query(
    "SELECT id, approval_status, params FROM agent_actions WHERE org_id = $1 AND conversation_id = $2 AND action = 'create_task'",
    [orgId, dmId],
  );
  assert.equal(rows.length, 1);
  const [proposal] = rows;
  assert.equal(proposal.approval_status, 'pending');
  assert.equal(proposal.params.resolved_project_id, selected);
  assert.equal(await count('tasks'), tasksBefore);

  await approveAction(proposal.id, ownerId);
  const { rows: saved } = await client.query(
    `SELECT t.title, t.project_id FROM agent_actions a
     JOIN tasks t ON t.org_id = a.org_id AND t.id = (a.result->>'task_id')
     WHERE a.id = $1 AND a.org_id = $2 AND a.approval_status = 'approved'`,
    [proposal.id, orgId],
  );
  assert.deepEqual(saved, [{ title, project_id: selected }]);
  assert.equal(await count('tasks'), tasksBefore + 1);
});
