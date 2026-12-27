import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import pg from 'pg';

import { APPROVAL_BY_NOBODY_COPY } from '../src/lib/agent-approval-copy.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { closeDb } from '../src/lib/db.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { taskCreate } from '../src/lib/mcp-tools/writes.js';
import type { ToolResult, TrustLevel } from '../src/lib/mcp-tools/types.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Edges of "a task proposed in a workspace with no project", written from its
// specification. The tests run in order: first no project at all, then one
// that the owner sees and the guest does not.

const url = safeTestDatabaseUrl();
const skip = { skip: !url };
const s = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const ownerId = randomUUID();
const guestId = randomUUID();
const agentUserId = randomUUID();
const employeeId = randomUUID();
const archivedId = randomUUID();
const guestKey = randomUUID() + randomUUID();
const NO_PROJECT = 'There is no project to put this task in yet. Ask an owner or admin to create one.';
const NO_PROJECT_GUEST = 'There is no project you can add this task to. Ask a member of the workspace to share one with you.';
const REQUEST = 'Create a task to order the new badges';
const TASK = { action: 'create_task', params: { title: 'Order the new badges' } };

let client: pg.Client;

async function count(table: 'agent_actions' | 'tasks'): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
  return rows[0].n;
}
async function addProject(org: string, id: string, name: string, archived = false) {
  await client.query(
    'INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted) VALUES ($1,$2,$3,$4,$5,$6,false)',
    [id, org, name, `B${randomUUID().slice(0, 6).toUpperCase()}`, ownerId, archived],
  );
}
const textOf = (result: ToolResult) => result.content[0]?.text ?? '';
const create = (trust: TrustLevel, projectId?: string) => taskCreate(
  { caller_employee_slug: `edges-${s}`, title: 'Order the new badges', ...(projectId ? { project_id: projectId } : {}) },
  { org_id: orgId, employee_id: employeeId, employee_slug: `edges-${s}`, trust_level: trust },
);

/** What Defty posts in a direct chat (a new one unless given), with its AI answering as given. */
async function deftyAnswer(content: string, ai: { text?: string; draft?: unknown; userId?: string; executedActions?: unknown[]; dmId?: string; compiled?: unknown[] } = {}): Promise<{ content: string; metadata: any; dmId: string }> {
  const userId = ai.userId ?? ownerId;
  const dmId = ai.dmId ?? randomUUID();
  const messageId = randomUUID();
  const text = ai.text ?? 'Which project should I put it in?';
  if (!ai.dmId) {
    await client.query(`INSERT INTO spaces (id,org_id,name,type,created_by) VALUES ($1,$2,'Defty','dm',$3)`, [dmId, orgId, userId]);
    for (const member of [userId, await ensureDeftyMembership(orgId)]) {
      await client.query('INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)', [randomUUID(), dmId, member]);
    }
  }
  await client.query('INSERT INTO messages (id,org_id,space_id,user_id,content) VALUES ($1,$2,$3,$4,$5)', [messageId, orgId, dmId, userId, content]);
  await handleAgentReply(
    { id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId, spaceId: dmId, messageId, userId, content } },
    {
      io: null,
      compileDraft: async (input: unknown) => { ai.compiled?.push(input); return (ai.draft ?? null) as any; },
      runQuery: async () => ({
        text, pendingActions: [], executedActions: ai.executedActions ?? [], assistantBlocks: [{ type: 'text', text }],
        citations: [], model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false,
        metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
      }) as any,
    },
  );
  const { rows } = await client.query(`SELECT content, metadata FROM messages WHERE space_id = $1 AND metadata->>'reply_to_message_id' = $2`, [dmId, messageId]);
  assert.equal(rows.length, 1, 'Defty answered once');
  return { ...rows[0], dmId };
}

type Drafted = { action: string; params: unknown };
/** A compiled draft in the shape the real compiler returns: a question leaves `actions` empty. */
const draft = (parts: { actions?: Drafted[]; pendingActions?: Drafted[]; clarification?: string; warnings?: string[] }) => ({
  actions: [], ...parts,
  graph: { summary: '', actions: (parts.actions ?? []).map(({ action, params }) => ({ tool: action, params })) },
  metrics: { duration_ms: 0, tokens_in: 0, tokens_out: 0, model: 'test-model' },
});

async function approvedPlan(userId: string): Promise<string> {
  const planId = randomUUID();
  // One step that nothing depends on: it would run at once, without a card.
  // Its conversation is not part of this test, so it is marked as made through the API.
  const steps = [{ id: 'order', tool: 'create_task', description: 'Order the new badges', status: 'pending', params: { title: 'Order the new badges', project_name: 'Operations' } }];
  await client.query(
    `INSERT INTO agent_plans (id, org_id, user_id, title, steps, status, context) VALUES ($1,$2,$3,'Badges',$4::jsonb,'approved','{"created_via":"api"}'::jsonb)`,
    [planId, orgId, userId, JSON.stringify(steps)],
  );
  return planId;
}
const planRow = async (planId: string) => (await client.query('SELECT status, error, steps FROM agent_plans WHERE id = $1', [planId])).rows[0];

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3), ($4,$5,$6)',
    [orgId, 'Made-up workshop', `made-up-workshop-${s}`, otherOrgId, 'Made-up neighbour', `made-up-neighbour-${s}`]);
  await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up owner',$2,'human',false), ($3,'Made-up guest',$4,'human',false), ($5,'Made-up helper',$6,'agent',true)`,
    [ownerId, `edges-owner-${s}@example.test`, guestId, `edges-guest-${s}@example.test`, agentUserId, `edges-helper-${s}@example.test`]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true), ($4,$2,$5,'guest',true), ($6,$2,$7,'member',true)`,
    [randomUUID(), orgId, ownerId, randomUUID(), guestId, randomUUID(), agentUserId]);
  // An empty list is the older way to say "every project".
  await client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, project_ids, trust_level, max_daily_actions, created_by, is_active, is_byoa)
     VALUES ($1,$2,$3,'Made-up helper',$4,'project_manager','test',ARRAY[]::text[],'conservative',50,$5,true,true)`,
    [employeeId, orgId, agentUserId, `edges-${s}`, ownerId],
  );
  await client.query("INSERT INTO api_keys (id,org_id,name,key_hash,key_prefix,permissions,created_by,rate_limit_per_minute) VALUES ($1,$2,'made-up guest key',$3,$4,ARRAY['read','write'],$5,1000)",
    [randomUUID(), orgId, await bcrypt.hash(guestKey, 4), guestKey.slice(0, 12), guestId]);
  await addProject(otherOrgId, randomUUID(), 'Neighbour work');
  await addProject(orgId, archivedId, 'Old archive', true);
});

after(async () => {
  if (client) {
    const spaces = 'SELECT id FROM spaces WHERE org_id = ANY($1)';
    const statements = [
      ...['attention_events', 'attention_items', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_plans', 'notifications',
        'task_activity', 'tasks', 'projects', 'messages', 'api_keys', 'agent_employees'].map((table) => `DELETE FROM ${table} WHERE org_id = ANY($1)`),
      `DELETE FROM space_members WHERE space_id IN (${spaces})`,
      'DELETE FROM spaces WHERE org_id = ANY($1)',
      'DELETE FROM org_members WHERE org_id = ANY($1)',
      'DELETE FROM orgs WHERE id = ANY($1)',
    ];
    // Twice, because some rows only go once another table is empty. What is
    // left in a disposable database never decides a result.
    for (const statement of [...statements, ...statements]) await client.query(statement, [[orgId, otherOrgId]]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id = ANY($1)', [[ownerId, guestId, agentUserId]]).catch(() => undefined);
    await client.end();
  }
  await closeDb();
});

// ─── No project at all ───

test('a project of another workspace is no place for the task, also for an agent with an empty project list', skip, async () => {
  for (const trust of ['conservative', 'standard', 'autonomous'] as TrustLevel[]) {
    const result = await create(trust);
    assert.deepEqual([result.isError, textOf(result)], [true, NO_PROJECT], trust);
  }
  assert.deepEqual([await count('agent_actions'), await count('tasks')], [0, 0]);
});

test('an agent that names an archived project queues nothing and creates nothing', skip, async () => {
  for (const trust of ['conservative', 'autonomous'] as TrustLevel[]) {
    const result = await create(trust, archivedId);
    assert.equal(result.isError, true, textOf(result));
    assert.doesNotMatch(textOf(result), /Old archive/);
  }
  assert.deepEqual([await count('agent_actions'), await count('tasks')], [0, 0]);
});

test('Defty never asks about a project there is none of, however its AI words it', skip, async () => {
  const wordings = [
    'Which project does this belong in?',
    'Which of your projects should this go in?',
    'There are no active projects in this workspace. Should I create one for this task?',
    'I need a project for this task. Where should it go?',
  ];
  const answers: string[] = [];
  for (const clarification of wordings) answers.push((await deftyAnswer(REQUEST, { draft: draft({ pendingActions: [TASK], clarification }) })).content);
  assert.deepEqual(answers, wordings.map(() => NO_PROJECT));
});

test('Defty says it at once, not after first asking for another detail of the same task', skip, async () => {
  const questions = [
    'What title should the task have?',
    'Who should I assign the task to?',
    'When is this task due?',
    'What should I call the task to send estimates?',
    'Which project in this space should hold the task to share the designs?',
  ];
  const answers: string[] = [];
  for (const clarification of questions) answers.push((await deftyAnswer(REQUEST, { draft: draft({ pendingActions: [TASK], clarification }) })).content);
  assert.deepEqual(answers, questions.map(() => NO_PROJECT));
});

test('"a task for this" gets the same answer as any other request for a task', skip, async () => {
  // "this" makes it a task from the discussion, which takes another way through the reply.
  const reply = await deftyAnswer('Create a task for this: order the new badges');
  assert.equal(reply.content, NO_PROJECT);
});

test('"for this task" keeps what Defty did or answered, when it did not ask for a project', skip, async () => {
  const checklist = 'Checklist for the task: write the text, pick a picture, send it.';
  assert.equal((await deftyAnswer('Make a checklist for this task: launch the newsletter', { text: checklist })).content, checklist);
  const offer = `${checklist} Want me to add anything?`;
  assert.equal((await deftyAnswer('Make a checklist for this task: launch the newsletter', { text: offer })).content, offer);
  const planned = 'I drafted a plan for this task. Shall I start?';
  assert.equal((await deftyAnswer('Create a plan for this task: launch the newsletter', {
    text: planned, executedActions: [{ actionId: null, action: 'create_plan', params: {}, success: true, result: {}, readOnly: true }],
  })).content, planned);
});

test('a file import says what is wrong with the file', skip, async () => {
  const problem = "Project 'Launch' has conflicting prefixes";
  const imported = draft({ clarification: problem });
  const reply = await deftyAnswer('Create the projects from the task spreadsheet', {
    draft: { ...imported, metrics: { ...imported.metrics, model: 'deterministic:workspace-plan-import' } },
  });
  assert.equal(reply.content, problem);
});

test('a note from drafting does not turn the answer into a request for more detail', skip, async () => {
  const reply = await deftyAnswer(REQUEST, {
    draft: draft({ actions: [TASK], warnings: ['wiki_read read 0: whole fact omitted by compiler context budget; do not infer missing fields'] }),
  });
  assert.equal(reply.content, NO_PROJECT);
  assert.equal(reply.metadata.defty_pending, undefined, 'no question is left open');
});

test('a question about something that is not a task is asked, also when the request says "ticket"', skip, async () => {
  const question = 'Which project should the page describe?';
  const reply = await deftyAnswer('Create a wiki page about our ticket process', { draft: draft({ clarification: question }) });
  assert.equal(reply.content, question);
});

const MESSAGE = { action: 'post_message', params: { content: 'The badges are ordered' } };
const TASK_AND_MESSAGE = 'Create a task to order the new badges and post a message about it';

test('in a request for a task and a message, a question about the message is asked and its answer continues the request', skip, async () => {
  const question = 'Which channel should I post the project task update in?';
  const asked = await deftyAnswer(TASK_AND_MESSAGE, { draft: draft({ pendingActions: [TASK, MESSAGE], clarification: question }) });
  assert.equal(asked.content, question);
  assert.equal(asked.metadata.defty_pending?.request_text, TASK_AND_MESSAGE, 'the question stays open');
  const compiled: any[] = [];
  await deftyAnswer('In #general', { dmId: asked.dmId, compiled });
  assert.equal(compiled[0]?.pendingDraft?.request_text, TASK_AND_MESSAGE, 'the answer goes on with the same request');

  const destination = await deftyAnswer(TASK_AND_MESSAGE, { draft: draft({ pendingActions: [TASK, MESSAGE], clarification: 'Which project should the task go in?' }) });
  assert.equal(destination.content, NO_PROJECT);
});

test('in a request for a task and a message, a question about the task\'s project gets the answer, also when it mentions the message', skip, async () => {
  for (const question of [
    'Which project should I put the task in before I post the message?',
    'Which project should the task go in, and which channel should I post the message to?',
    'Which project should the task go in and which channel should I post in?',
    "Which project should the task go in? I'll post the message once that's set.",
    'Which project should the task go in before I post in the channel?',
  ]) {
    const reply = await deftyAnswer(TASK_AND_MESSAGE, { draft: draft({ pendingActions: [TASK, MESSAGE], clarification: question }) });
    assert.deepEqual([reply.content, reply.metadata.defty_pending], [NO_PROJECT, undefined], question);
  }
  for (const question of ['Where should I post the project task update?', 'In which channel should I post the message about the project task?']) {
    const reply = await deftyAnswer(TASK_AND_MESSAGE, { draft: draft({ pendingActions: [TASK, MESSAGE], clarification: question }) });
    assert.deepEqual([reply.content, reply.metadata.defty_pending?.request_text], [question, TASK_AND_MESSAGE], question);
  }
});

test('a posting destination stays open even when the project task is named first or the draft is incomplete', skip, async () => {
  for (const clarification of [
    'Which project channel should I post the task update in?',
    "Which project's task channel should I post the announcement in?",
    'Which project should I post the task update to?',
    'Which project should receive the task announcement?',
    'Where should the project task announcement go?',
    'For the project task, where should I post the message?',
    'For the project task, where should I send the update?',
    'Which channel should I post the project task update in?',
  ]) {
    for (const pendingActions of [[TASK, MESSAGE], [TASK], []]) {
      const reply = await deftyAnswer(TASK_AND_MESSAGE, { draft: draft({ pendingActions, clarification }) });
      const pending = reply.metadata.defty_pending;
      assert.deepEqual([reply.content, pending?.question, pending?.request_text], [clarification, clarification, TASK_AND_MESSAGE]);
      assert.deepEqual(pending.draft.actions.map((action: Drafted) => action.action), pendingActions.map(action => action.action));
    }
  }
});

test('a task destination gets project guidance even with a message draft and drafting notes', skip, async () => {
  for (const clarification of [
    'Which project should I use before I post the message?',
    'Where should the task go before I post the message?',
    'Which project should hold the task before I post the message?',
    'Which project should hold the task from the message?',
    'Which project should the task “Share designs” go in?',
    'Can you name the project for the task before I post?',
  ]) {
    const reply = await deftyAnswer(TASK_AND_MESSAGE, {
      draft: draft({ pendingActions: [TASK, MESSAGE], clarification, warnings: ['I could not infer the due date.'] }),
    });
    assert.deepEqual([reply.content, reply.metadata.defty_pending, reply.metadata.pending_actions], [NO_PROJECT, undefined, undefined], clarification);
  }
});

test('after a channel answer, a project question about a task from the message closes the draft', skip, async () => {
  const asked = await deftyAnswer(TASK_AND_MESSAGE, {
    draft: draft({ pendingActions: [TASK, MESSAGE], clarification: 'Which channel should I use?' }),
  });
  const reply = await deftyAnswer('Use #general', {
    dmId: asked.dmId,
    draft: draft({ pendingActions: [TASK, MESSAGE], clarification: 'Which project should this task from the message go in?' }),
  });
  assert.deepEqual([reply.content, reply.metadata.defty_pending, reply.metadata.pending_actions], [NO_PROJECT, undefined, undefined]);
});

test('tasks from a discussion with nothing found or drafted get the same answer, one task or several', skip, async () => {
  for (const request of ['Create tasks from this discussion', 'Create a task from this discussion']) {
    const reply = await deftyAnswer(request, { text: 'Which project should these tasks go in?' });
    assert.deepEqual([reply.content, reply.metadata.defty_pending], [NO_PROJECT, undefined], request);
  }
  const summary = 'The discussion settled on new badges and a launch date. Want me to draft them?';
  assert.equal((await deftyAnswer('Create tasks from this discussion', { text: summary })).content, summary);
});

test('a summary of tasks from a discussion that mentions a project is kept, and only a question about the project is answered', skip, async () => {
  for (const summary of [
    'The project team agreed on new badges and a launch date. Want me to draft them?',
    'The project team agreed on new badges and a launch date. Want me to draft the tasks?',
  ]) {
    assert.equal((await deftyAnswer('Create tasks from this discussion', { text: summary })).content, summary);
  }
  const asked = await deftyAnswer('Create tasks from this discussion', { text: 'The team agreed on new badges and a launch date. Which project should the tasks go in?' });
  assert.deepEqual([asked.content, asked.metadata.defty_pending], [NO_PROJECT, undefined]);
  const destination = await deftyAnswer('Create a task from this discussion', { text: 'I need a project for this task. Where should it go?' });
  assert.deepEqual([destination.content, destination.metadata.defty_pending], [NO_PROJECT, undefined]);
});

test('after listing projects, a discussion gets guidance for a task destination but keeps a recap question', skip, async () => {
  const request = 'Create tasks from this discussion';
  // ask_in_direct_message changes nothing either, so it does not stand in the way.
  const executedActions = ['list_projects', 'ask_in_direct_message'].map((action) => (
    { action, actionId: null, params: {}, success: action === 'list_projects', result: [], readOnly: true }));
  for (const text of [
    'Can you confirm the target project for these tasks?',
    'I could not find a project. Can you specify a project for these tasks?',
  ]) {
    const reply = await deftyAnswer(request, { text, executedActions });
    assert.deepEqual([reply.content, reply.metadata.defty_pending, reply.metadata.pending_actions], [NO_PROJECT, undefined, undefined], text);
  }
  const recap = 'The team agreed on new badges. Should I include the project timeline in the recap?';
  assert.equal((await deftyAnswer(request, { text: recap, executedActions })).content, recap);
});

test('a discussion gets project guidance for an offer to create a missing project but keeps offers to draft tasks', skip, async () => {
  for (const request of ['Create a task from this discussion', 'Create tasks from this discussion']) {
    for (const text of [
      'There are no active projects in this workspace. Should I create one for this task?',
      'There are no available projects. Would you like me to set one up?',
      "I couldn't find any projects. Should I create one?",
      'I could not find any active projects. Shall I make one?',
      'There is no active project yet. Shall I make one?',
      'No project is available. Would you like me to create one?',
      'You have no accessible projects. Should I start one?',
    ]) {
      const offer = await deftyAnswer(request, { text });
      assert.deepEqual([offer.content, offer.metadata.defty_pending, offer.metadata.pending_actions], [NO_PROJECT, undefined, undefined], text);
    }

    for (const summary of [
      'The project team agreed on new badges and a launch date. Want me to draft one for each?',
      'The project team agreed on new badges and a launch date. Should I create one for each?',
      "I couldn't find any project tasks. Should I create one?",
      'No project owner was chosen. Should I create one?',
      'The team reported no project delays. Shall I create one?',
      'The badges are ready. Does the project still need a reviewer?',
    ]) {
      assert.equal((await deftyAnswer(request, { text: summary })).content, summary);
    }
  }
});

test('a note from drafting does not replace the answer when only a question was drafted', skip, async () => {
  const warning = 'wiki_read read 0: whole fact omitted by compiler context budget; do not infer missing fields';
  const clarification = 'Which project should this task belong to?';
  for (const pendingActions of [[TASK], []]) {
    const reply = await deftyAnswer(REQUEST, { draft: draft({ pendingActions, clarification, warnings: [warning] }) });
    assert.deepEqual([reply.content, reply.metadata.defty_pending, reply.metadata.pending_actions], [NO_PROJECT, undefined, undefined]);
  }
  const page = await deftyAnswer('Create a wiki page about our ticket process', {
    draft: draft({ clarification: 'Which project should the page describe?', warnings: [warning] }),
  });
  assert.match(page.content, /whole fact omitted/, 'a note on a request that is not a task stays');
});

test('a plan step that needs no approval stops too, and runs once there is a project', skip, async () => {
  const actionsBefore = await count('agent_actions');
  const planId = await approvedPlan(ownerId);
  await executePlan(planId, orgId, ownerId);
  const stopped = await planRow(planId);
  assert.deepEqual([stopped.status, stopped.error, stopped.steps[0].error], ['paused', NO_PROJECT, NO_PROJECT]);
  assert.deepEqual([await count('agent_actions'), await count('tasks')], [actionsBefore, 0]);

  await addProject(orgId, randomUUID(), 'Operations');
  await client.query(`UPDATE agent_plans SET status = 'approved', steps = jsonb_set(steps, '{0,status}', '"pending"') WHERE id = $1`, [planId]);
  await executePlan(planId, orgId, ownerId);
  const done = await planRow(planId);
  assert.deepEqual([done.status, done.steps[0].status, done.steps[0].error ?? null], ['completed', 'completed', null], JSON.stringify(done));
  assert.equal(await count('tasks'), 1);
});

// ─── A project the guest does not see ───

test('a guest who sees no project hears the guest answer in chat, in a plan and through the older tool', skip, async () => {
  const before = [await count('agent_actions'), await count('tasks')];

  // In their own chat with Defty nobody could approve the task, project or not. Where the owner reads along, the project is what is missing.
  const own = await deftyAnswer(REQUEST, { userId: guestId });
  assert.equal(own.content, APPROVAL_BY_NOBODY_COPY);
  const sharedId = randomUUID();
  await client.query(`INSERT INTO spaces (id,org_id,name,type,created_by) VALUES ($1,$2,'Badges','private',$3)`, [sharedId, orgId, ownerId]);
  for (const member of [ownerId, guestId, await ensureDeftyMembership(orgId)]) {
    await client.query('INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)', [randomUUID(), sharedId, member]);
  }
  const reply = await deftyAnswer(REQUEST, { userId: guestId, dmId: sharedId });
  assert.equal(reply.content, NO_PROJECT_GUEST);
  for (const { metadata } of [own, reply]) assert.equal(JSON.stringify(metadata).includes('Operations'), false, 'the project is not named anywhere in the stored reply');

  const planId = await approvedPlan(guestId);
  await executePlan(planId, orgId, guestId);
  const plan = await planRow(planId);
  assert.deepEqual([plan.status, plan.error], ['paused', NO_PROJECT_GUEST]);

  const app = new Hono();
  app.route('/mcp', mcpServerRoutes);
  const res = await app.request('/mcp/call', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${guestKey}` },
    body: JSON.stringify({ tool: 'deft_create_task', params: { title: 'Order the new badges', project_name: 'Operations' } }),
  });
  const body = await res.json() as { error?: { message?: string } };
  assert.deepEqual([res.status, body.error?.message], [400, NO_PROJECT_GUEST]);

  assert.deepEqual([await count('agent_actions'), await count('tasks')], before);
});

test('with a project again, the agent\'s request waits for a person and the owner is not told there is none', skip, async () => {
  const before = await count('agent_actions');
  const result = await create('conservative');
  assert.equal(result.isError ?? false, false, textOf(result));
  assert.equal(await count('agent_actions'), before + 1);
  const question = 'Which project should this task belong to?';
  assert.equal((await deftyAnswer(REQUEST, { draft: draft({ pendingActions: [TASK], clarification: question }) })).content, question);
});
