/**
 * Lane SECFIX: the two access gaps listed on the security page.
 *
 * 1. Workspace task rules act on every task, so only an owner or admin
 *    creates, changes or deletes one. A member still reads the rules and
 *    their runs. A rule a member made before this change keeps running.
 * 2. note_to_wiki copies a document into a Knowledge page the whole
 *    workspace reads (guests and agents included), so:
 *    - it always waits for its requester: from chat, as any step of an
 *      approved plan at every trust level, and from any direct caller;
 *    - it takes only a document the requester made, or one in an open
 *      drive. A document someone shared with a chat is not the chat
 *      members' to publish;
 *    - a card queued before this change follows the same document rule when
 *      it is approved;
 *    - the document's title kept for the card is shown to its requester only.
 *
 * Run: pnpm --filter @deft/api test test/security-rank0-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// The model is a stub: each test says which tool calls it makes.
let nextResponses: Array<{ content: any[]; stop_reason: string }> = [];
const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  createAgentMessage: async () => ({
    ...(nextResponses.shift() ?? { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }),
    usage: { input_tokens: 5, output_tokens: 5 },
  }),
} });
const actualRouter = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, { namedExports: {
  ...actualRouter,
  llm: async () => { throw new Error('no provider in this test'); },
} });
const actualDiscovery = await import('../src/lib/app-installed-tool-discovery.js');
mock.module(new URL('../src/lib/app-installed-tool-discovery.ts', import.meta.url).href, { namedExports: {
  ...actualDiscovery,
  installedToolSchemas: async () => [],
} });
const actualMcp = await import('../src/lib/mcp-tools.js');
mock.module(new URL('../src/lib/mcp-tools.ts', import.meta.url).href, { namedExports: {
  ...actualMcp,
  getMCPToolsForAgent: async () => [],
} });
const actualRetrieve = await import('../src/lib/retrieve-context.js');
mock.module(new URL('../src/lib/retrieve-context.ts', import.meta.url).href, { namedExports: {
  ...actualRetrieve,
  retrieveContext: async () => [],
} });
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
  getOrgAIConfig: async () => ({ api_keys: {} }),
} });

const { closeDb } = await import('../src/lib/db.js');
const { workflowRoutes } = await import('../src/routes/workflows.js');
const { agentRoutes } = await import('../src/routes/agent.js');
const { agentPlanRoutes } = await import('../src/routes/agent-plans.js');
const { handleWorkflowExecute } = await import('../src/workers/handlers/workflow-execute.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');
const { createPlanRow, executePlan } = await import('../src/lib/agent-plans.js');
const { executeAction, executeActionDirect } = await import('../src/lib/agent-actions.js');
const { promotableNoteDocument } = await import('../src/lib/legacy-notes.js');
const { documentRoleFor } = await import('../src/lib/document-access.js');
const { ensureDeftyDm, ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { documentTextParamsForViewer, receiptForViewer } = await import('../src/lib/document-draft-params.js');
const { sanitizeActionParamsForReceipt } = await import('../src/lib/receipt-params.js');
const { generateReceipt } = await import('../src/lib/receipts.js');
const { env } = await import('../src/lib/env.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;

/** The one answer for a document that is missing, hidden, or not the requester's to publish. */
const NOT_PUBLISHABLE = 'That document cannot be published to Knowledge. You can publish a document you created, or one in a drive open to the whole workspace.';

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('secfix', {
    routes: [{ path: '/api/workflows', app: workflowRoutes }, { path: '/api/agent', app: agentRoutes }, { path: '/api/agent-plans', app: agentPlanRoutes }],
  });
  await ensureDeftyMembership(fx.orgId);
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [[fx.orgId, fx.otherOrgId]];
    await fx.client.query('DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = ANY($1::text[]))', orgs);
    for (const table of ['workflow_rules', 'task_comments', 'tasks', 'projects', 'attention_events', 'attention_items', 'action_receipts',
      'agent_action_approvers', 'agent_actions', 'agent_plans', 'job_queue', 'wiki_pages', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await fx.teardown();
  }
  await closeDb();
});

const token = (label: string) => `secfix${label}${run}`;
const paragraph = (id: string, body: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text: body }] });

async function setTrust(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  await fx.client.query('UPDATE orgs SET trust_level = $1 WHERE id = $2', [level, fx.orgId]);
}

// ─── 1. Workspace task rules ────────────────────────────────────────────────

const ruleBody = (name: string) => ({
  name, trigger_type: 'task.status_changed', trigger_config: { to: 'done' }, action_type: 'add_comment', action_config: { template: 'Closed by a rule' },
});

/** A rule as it sat in the table before this change: made by `author`, whatever their role. */
async function storedRule(author: string, name: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO workflow_rules (id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by)
    VALUES ($1, $2, $3, 'task.status_changed', '{"to":"done"}', 'add_comment', $4, $5)`,
  [id, fx.orgId, name, JSON.stringify({ template: `Comment of ${name}` }), author]);
  return id;
}

async function ruleRow(id: string) {
  const { rows: [row] } = await fx.client.query('SELECT name, is_active, created_by FROM workflow_rules WHERE id = $1', [id]);
  return row as { name: string; is_active: boolean; created_by: string } | undefined;
}

test('a member or a guest cannot create, change or delete a workspace task rule', { skip }, async () => {
  const { member, guest } = fx.people;
  const rule = await storedRule(member, `Kept ${token('kept')}`);
  for (const [who, person] of [['member', member], ['guest', guest]] as const) {
    const name = `Refused ${token(who)}`;
    const attempts = [
      await fx.request(person, 'POST', '/api/workflows', ruleBody(name)),
      await fx.request(person, 'PATCH', `/api/workflows/${rule}`, { is_active: false, name }),
      await fx.request(person, 'DELETE', `/api/workflows/${rule}`),
    ];
    for (const response of attempts) {
      assert.equal(response.status, 403, `${who}: ${await response.clone().text()}`);
      assert.deepEqual(await response.json(), { error: 'Owner or admin role required', code: 'FORBIDDEN' });
    }
    assert.equal((await fx.client.query('SELECT 1 FROM workflow_rules WHERE org_id = $1 AND name = $2', [fx.orgId, name])).rowCount, 0, `${who} made no rule`);
    assert.deepEqual(await ruleRow(rule), { name: `Kept ${token('kept')}`, is_active: true, created_by: member }, `${who} changed nothing`);
  }
});

test('a member still reads the rules and their runs', { skip }, async () => {
  const { member, admin } = fx.people;
  const rule = await storedRule(admin, `Read ${token('read')}`);
  const runId = randomUUID();
  await fx.client.query(`INSERT INTO workflow_runs (id, rule_id, triggered_by_user_id, status, result) VALUES ($1, $2, $3, 'completed', '{"actions":[{"kind":"add_comment","ok":true}]}')`,
    [runId, rule, admin]);
  const list = await fx.request(member, 'GET', '/api/workflows');
  assert.equal(list.status, 200);
  assert.ok((await list.json() as Array<{ id: string }>).some((row) => row.id === rule), 'the member sees the rule');
  const runs = await fx.request(member, 'GET', `/api/workflows/${rule}/runs`);
  assert.equal(runs.status, 200);
  assert.deepEqual((await runs.json() as Array<{ id: string }>).map((row) => row.id), [runId]);
});

test('an owner or an admin creates, pauses and deletes rules, a member-made one included', { skip }, async () => {
  const { owner, admin, member } = fx.people;
  for (const [who, person] of [['owner', owner], ['admin', admin]] as const) {
    const created = await fx.request(person, 'POST', '/api/workflows', ruleBody(`Made ${token(who)}`));
    assert.equal(created.status, 201, `${who}: ${await created.clone().text()}`);
    const made = await created.json() as { id: string; created_by: string };
    assert.equal(made.created_by, person);
    // A rule a member made before the change is theirs to pause and remove.
    const old = await storedRule(member, `Old ${token(who)}`);
    const paused = await fx.request(person, 'PATCH', `/api/workflows/${old}`, { is_active: false });
    assert.equal(paused.status, 200, `${who}: ${await paused.clone().text()}`);
    assert.equal((await ruleRow(old))?.is_active, false);
    for (const id of [old, made.id]) {
      const removed = await fx.request(person, 'DELETE', `/api/workflows/${id}`);
      assert.equal(removed.status, 200, `${who}: ${await removed.clone().text()}`);
      assert.equal(await ruleRow(id), undefined);
    }
  }
});

test('a rule a member made before the change still runs', { skip }, async () => {
  const { member, admin } = fx.people;
  const project = randomUUID();
  const task = randomUUID();
  await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Secfix rules', $3, $4)`,
    [project, fx.orgId, `SF${run.slice(0, 6).toUpperCase()}`, admin]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by) VALUES ($1, $2, $3, 1, 'Ruled task', 'done', 'p2', $4)`,
    [task, fx.orgId, project, admin]);
  const name = `Running ${token('runs')}`;
  const rule = await storedRule(member, name);
  await handleWorkflowExecute({ id: randomUUID(), name: 'workflow-execute', attempts: 1,
    data: { workflow_id: rule, task_id: task, actor_user_id: admin, org_id: fx.orgId } } as any);
  const { rows } = await fx.client.query('SELECT content, user_id FROM task_comments WHERE task_id = $1', [task]);
  assert.deepEqual(rows, [{ content: `Comment of ${name}`, user_id: admin }]);
});

// ─── 2. note_to_wiki ────────────────────────────────────────────────────────

let memberDrive: Promise<string> | undefined;

/** A document `member` made, in their own drive (a person has one). */
async function ownDocument(label: string): Promise<{ id: string; title: string }> {
  const { member } = fx.people;
  memberDrive ??= fx.insertDrive({ kind: 'personal', ownerUserId: member, name: 'My drive' });
  const drive = await memberDrive;
  const title = `Own ${token(label)}`;
  const id = await fx.insertDocument({ driveId: drive, title, json: { type: 'doc', content: [paragraph(`own-${label}-${run}`, `Own words ${token(label)}`)] } });
  return { id, title };
}

/** A document the owner made in a private drive and shared with the team chat, which `member` is in. */
async function chatSharedDocument(label: string): Promise<{ id: string; title: string }> {
  const drive = await fx.insertDrive({ kind: 'private', name: `Private ${label}` });
  const title = `Chat shared ${token(label)}`;
  const id = await fx.insertDocument({ driveId: drive, title, json: { type: 'doc', content: [paragraph(`chat-${label}-${run}`, `Team only ${token(label)}`)] } });
  await fx.share(id, { space: fx.spaces.team }, 'view');
  return { id, title };
}

/** A document the owner made in the open Workspace drive. */
async function openDriveDocument(label: string): Promise<{ id: string; title: string }> {
  const title = `Open ${token(label)}`;
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId, title, json: { type: 'doc', content: [paragraph(`open-${label}-${run}`, `Open words ${token(label)}`)] } });
  return { id, title };
}

async function knowledgePages(title: string) {
  const { rows } = await fx.client.query('SELECT scope, user_id, content FROM wiki_pages WHERE org_id = $1 AND title = $2', [fx.orgId, title]);
  return rows as Array<{ scope: string; user_id: string; content: string }>;
}

async function privateChat(members: string[]): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, `secfix-room-${id.slice(0, 6)}`, 'private', fx.people.owner]);
  for (const user of members) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  return id;
}

/** `asker` asks Defty in `spaceId`; the stubbed model calls note_to_wiki on `noteId`. Returns the stored action, if any, and Defty's reply. */
async function askDeftyToPublish(asker: string, spaceId: string, noteId: string) {
  const callId = `toolu_secfix_${randomUUID().slice(0, 8)}`;
  const content = 'Publish that to Knowledge';
  const triggerId = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [triggerId, fx.orgId, spaceId, asker, content]);
  nextResponses = [
    { content: [{ type: 'tool_use', id: callId, name: 'note_to_wiki', input: { note_id: noteId, type: 'fact' } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' },
  ];
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1,
    data: { orgId: fx.orgId, spaceId, messageId: triggerId, userId: asker, orgName: 'Secfix org', content } } as any, { io: null } as any);
  const { rows: [action] } = await fx.client.query(
    'SELECT id, approval_status, approval_tier, params FROM agent_actions WHERE org_id = $1 AND tool_use_id = $2', [fx.orgId, callId]);
  const { rows: replies } = await fx.client.query(
    'SELECT content FROM messages WHERE org_id = $1 AND space_id = $2 AND id <> $3 ORDER BY created_at, id', [fx.orgId, spaceId, triggerId]);
  return { action: action as { id: string; approval_status: string; approval_tier: string; params: Record<string, unknown> } | undefined,
    reply: replies.map((row) => String(row.content)).join('\n') };
}

/** A note_to_wiki card as it was stored before this change: pending, at the old `quick` tier. */
async function storedCard(requester: string, noteId: string, title: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, 'native', 'note_to_wiki', $4::jsonb, 'quick', 'pending')`,
  [id, fx.orgId, requester, JSON.stringify({ note_id: noteId, type: 'fact', resolved_note_title: title })]);
  return id;
}

test('asked in chat at Autonomous trust, note_to_wiki waits as a full-review card that only its requester approves', { skip }, async () => {
  const { member, admin } = fx.people;
  await setTrust('autonomous');
  const doc = await ownDocument('chat');
  const room = await privateChat([member]);
  const { action } = await askDeftyToPublish(member, room, doc.id);
  assert.ok(action, 'the request is stored as a card');
  assert.deepEqual([action.approval_status, action.approval_tier], ['pending', 'full']);
  assert.deepEqual(await knowledgePages(doc.title), [], 'nothing is published before the requester approves');

  // The requester is active, so the card is theirs alone: an admin is not its reviewer.
  const byAdmin = await fx.request(admin, 'POST', `/api/agent/actions/${action.id}/approve`, {});
  assert.equal(byAdmin.status, 404, await byAdmin.clone().text());
  assert.deepEqual(await knowledgePages(doc.title), [], 'an admin cannot publish it for the requester');

  const approved = await fx.request(member, 'POST', `/api/agent/actions/${action.id}/approve`, {});
  assert.equal(approved.status, 200, await approved.clone().text());
  const pages = await knowledgePages(doc.title);
  assert.equal(pages.length, 1, 'published once the requester approves');
  assert.deepEqual([pages[0]!.scope, pages[0]!.user_id], ['org', member]);
  assert.ok(pages[0]!.content.includes(`Own words ${token('chat')}`));
});

test('asked in chat for a document someone shared with the chat, Defty stores no card and says why', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('autonomous');
  const doc = await chatSharedDocument('chatrefused');
  const { action, reply } = await askDeftyToPublish(member, fx.spaces.team, doc.id);
  assert.equal(action, undefined, 'no card for a document that is not the requester\'s to publish');
  assert.ok(reply.includes(NOT_PUBLISHABLE), reply);
  assert.deepEqual(await knowledgePages(doc.title), []);
});

test('as a step of an approved plan, note_to_wiki waits for its requester at every trust level, as the last step or one others depend on', { skip }, async () => {
  const { member } = fx.people;
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  for (const trust of ['conservative', 'standard', 'autonomous'] as const) {
    for (const shape of ['last', 'dependency'] as const) {
      const label = `${trust}-${shape}`;
      await setTrust(trust);
      const doc = await ownDocument(`plan${trust.slice(0, 4)}${shape.slice(0, 4)}`);
      const publish = { id: 'publish', description: 'Publish it', tool: 'note_to_wiki', params: { note_id: doc.id, type: 'fact' } };
      const { plan_id: planId } = await createPlanRow({
        org_id: fx.orgId, user_id: member, conversation_id: dm, title: `Publish ${label}`,
        steps: shape === 'last' ? [publish]
          : [publish, { id: 'remind', description: 'Then remind me', tool: 'create_reminder', params: { content: 'Check the page', remind_at: '2027-01-05T09:00:00Z' }, depends_on: ['publish'] }],
      });
      await fx.client.query(`UPDATE agent_plans SET status = 'approved' WHERE id = $1`, [planId]);
      await executePlan(planId, fx.orgId, member);

      const { rows: [plan] } = await fx.client.query('SELECT status, steps FROM agent_plans WHERE id = $1', [planId]);
      assert.equal(plan.status, 'paused', `${label}: ${JSON.stringify(plan)}`);
      assert.equal(plan.steps[0].status, 'waiting_approval', label);
      const { rows: actions } = await fx.client.query(
        'SELECT id, approval_status, approval_tier, user_id FROM agent_actions WHERE org_id = $1 AND plan_id = $2 AND action = $3', [fx.orgId, planId, 'note_to_wiki']);
      assert.equal(actions.length, 1, label);
      assert.deepEqual([actions[0].approval_status, actions[0].approval_tier, actions[0].user_id], ['pending', 'full', member], label);
      assert.deepEqual(await knowledgePages(doc.title), [], `${label}: nothing is published by the plan alone`);

      if (trust === 'autonomous' && shape === 'last') {
        const approved = await fx.request(member, 'POST', `/api/agent/actions/${actions[0].id}/approve`, {});
        assert.equal(approved.status, 200, await approved.clone().text());
        assert.equal((await knowledgePages(doc.title)).length, 1, 'the step publishes once its requester approves it');
      }
    }
  }
});

test('note_to_wiki never runs through direct execution: every caller gets a pending full-review card and nothing is published', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('autonomous');
  const doc = await ownDocument('direct');
  for (const options of [undefined, { source: 'background' as const }, { source: 'plan' as const }]) {
    const label = options?.source ?? 'no source';
    const outcome = await executeActionDirect('note_to_wiki', { note_id: doc.id, type: 'fact' }, fx.orgId, member, null, 'auto', options);
    assert.deepEqual([outcome.success, outcome.requiresApproval, outcome.approvalTier], [false, true, 'full'], `${label}: ${JSON.stringify(outcome)}`);
    const { rows: [row] } = await fx.client.query('SELECT approval_status, approval_tier, executed_at FROM agent_actions WHERE id = $1', [outcome.actionId]);
    assert.deepEqual(row, { approval_status: 'pending', approval_tier: 'full', executed_at: null }, label);
  }
  assert.deepEqual(await knowledgePages(doc.title), []);
});

test('a card stored before the change follows the document rule when its requester approves it', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');

  // Shared with a chat the requester is in: no longer theirs to publish.
  const shared = await chatSharedDocument('oldshared');
  const refusedCard = await storedCard(member, shared.id, shared.title);
  const refused = await fx.request(member, 'POST', `/api/agent/actions/${refusedCard}/approve`, {});
  assert.equal(refused.status, 200, await refused.clone().text());
  // A refused execution is an answer, not a server error: the card stays pending and says why.
  const answer = await refused.json() as { status?: string; error?: string };
  assert.deepEqual([answer.status, answer.error], ['pending', NOT_PUBLISHABLE], JSON.stringify(answer));
  const { rows: [kept] } = await fx.client.query('SELECT approval_status, executed_at FROM agent_actions WHERE id = $1', [refusedCard]);
  assert.deepEqual(kept, { approval_status: 'pending', executed_at: null });
  assert.deepEqual(await knowledgePages(shared.title), [], 'the chat-shared document is not published');

  // The requester's own document, and one in an open drive, still publish at the old tier.
  for (const doc of [await ownDocument('oldown'), await openDriveDocument('oldopen')]) {
    const card = await storedCard(member, doc.id, doc.title);
    const approved = await fx.request(member, 'POST', `/api/agent/actions/${card}/approve`, {});
    assert.equal(approved.status, 200, await approved.clone().text());
    const pages = await knowledgePages(doc.title);
    assert.equal(pages.length, 1, `${doc.title} is published`);
    assert.deepEqual([pages[0]!.scope, pages[0]!.user_id], ['org', member]);
  }
});

test('the document title kept for the card is shown to its requester only', async () => {
  const requester = randomUUID();
  const row = { id: randomUUID(), action: 'note_to_wiki', user_id: requester, approval_status: 'pending',
    params: { note_id: randomUUID(), type: 'fact', resolved_note_title: 'Private plan for Q3' } };
  assert.deepEqual(documentTextParamsForViewer(row, requester), row, 'the requester reads the title');
  for (const shown of [documentTextParamsForViewer(row, randomUUID()), documentTextParamsForViewer({ ...row, user_id: null }, requester)]) {
    assert.deepEqual(shown.params, { note_id: row.params.note_id, type: 'fact' }, 'anyone else reads the document by its id only');
    assert.ok(!JSON.stringify(shown).includes('Private plan'), JSON.stringify(shown));
  }
});

test('a fallback admin reviewer of a note_to_wiki card whose requester left reads no document title', { skip }, async () => {
  const { admin } = fx.people;
  const gone = await fx.addPerson({ role: 'member' });
  const drive = await fx.insertDrive({ kind: 'personal', ownerUserId: gone, name: 'Gone drive' });
  const title = `Left behind ${token('gone')}`;
  const doc = await fx.insertDocument({ driveId: drive, title });
  const card = await storedCard(gone, doc, title);
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, gone]);
  // The admin is the card's assigned reviewer, so its params are not redacted for them (D-003).
  await fx.client.query('INSERT INTO agent_action_approvers (id, org_id, action_id, user_id) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, card, admin]);

  const pending = await fx.request(admin, 'GET', '/api/agent/actions/pending');
  assert.equal(pending.status, 200, await pending.clone().text());
  const { actions } = await pending.json() as { actions: Array<{ id: string; params: Record<string, unknown> }> };
  const shown = actions.find((row) => row.id === card);
  assert.ok(shown, 'the admin reviews the card in the requester\'s place');
  assert.deepEqual(shown.params, { note_id: doc, type: 'fact' }, 'and reads the document by its id, not its title');
});

// Sol review round 1: a receipt copies its action's params, and its readers
// are not only the requester.
test('a note_to_wiki receipt names the document by its id only: never signed with the title, and an older one is shown without it', { skip }, async () => {
  const { admin } = fx.people;
  const gone = await fx.addPerson({ role: 'member' });
  const drive = await fx.insertDrive({ kind: 'personal', ownerUserId: gone, name: 'Receipt drive' });
  const title = `Receipt secret ${token('receipt')}`;
  const doc = await fx.insertDocument({ driveId: drive, title });
  const params = { note_id: doc, type: 'fact', resolved_note_title: title };
  const readReceipt = async (card: string) => {
    const response = await fx.request(admin, 'GET', `/api/agent/actions/${card}/receipt`);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { receipt: { action_params_json: Record<string, unknown> }; verified: boolean };
  };
  const assign = (card: string) => fx.client.query(
    'INSERT INTO agent_action_approvers (id, org_id, action_id, user_id) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, card, admin]);

  // The pure forms: what is signed, and what is shown.
  assert.deepEqual(sanitizeActionParamsForReceipt('note_to_wiki', params), { note_id: doc, type: 'fact' });
  assert.deepEqual(receiptForViewer({ action_name: 'note_to_wiki', action_params_json: params, result_json: null }).action_params_json, { note_id: doc, type: 'fact' });
  // Another action's param of the same name is not this rule's to remove.
  assert.deepEqual(sanitizeActionParamsForReceipt('create_reminder', { resolved_note_title: 'kept' }), { resolved_note_title: 'kept' });

  // A receipt signed now (an approval whose run was interrupted is one way to get one with no page published).
  const signedNow = await storedCard(gone, doc, title);
  const receipt = await generateReceipt({
    actionId: signedNow, orgId: fx.orgId, proposer: 'defty', proposerId: gone, approverId: admin,
    decision: 'approved', actionName: 'note_to_wiki', actionParams: params, resultJson: null,
  });
  assert.ok(receipt, 'the receipt is stored');
  const { rows: [stored] } = await fx.client.query('SELECT action_params_json FROM action_receipts WHERE action_id = $1', [signedNow]);
  assert.deepEqual(stored.action_params_json, { note_id: doc, type: 'fact' }, 'the title is never stored in a receipt');

  // A receipt signed before this fix holds the title in its row, and its signature covers it.
  const signedBefore = await storedCard(gone, doc, title);
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]))
      : value;
  const signatureBefore = createHmac('sha256', env.ENCRYPTION_KEY).update(JSON.stringify(sorted({
    actionId: signedBefore, orgId: fx.orgId, actionName: 'note_to_wiki', params, decision: 'approved', decisionReason: null,
    employeeId: null, proposer: 'defty', proposerId: gone, approverId: admin, resultHash: null,
  }))).digest('hex');
  await fx.client.query(`INSERT INTO action_receipts (id, org_id, action_id, proposer, proposer_id, approver_id, decision, action_name, action_params_json, signature_hmac)
    VALUES ($1, $2, $3, 'defty', $4, $5, 'approved', 'note_to_wiki', $6::jsonb, $7)`,
  [randomUUID(), fx.orgId, signedBefore, gone, admin, JSON.stringify(params), signatureBefore]);

  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, gone]);
  // The admin is each card's assigned reviewer, so a receipt's content is not redacted for them (D-003).
  await assign(signedNow);
  await assign(signedBefore);

  const now = await readReceipt(signedNow);
  assert.deepEqual(now.receipt.action_params_json, { note_id: doc, type: 'fact' });
  assert.equal(now.verified, true, 'the signature covers what was stored');
  // The older receipt is shown without the title and still verifies: the
  // signature is checked against the stored row, before anything is left out.
  const before = await readReceipt(signedBefore);
  assert.deepEqual(before.receipt.action_params_json, { note_id: doc, type: 'fact' });
  assert.equal(before.verified, true, 'a receipt signed with the title still verifies');

  // Leaving the title out for the reader does not hide a changed row: it no longer verifies.
  await fx.client.query(`UPDATE action_receipts SET action_params_json = jsonb_set(action_params_json, '{resolved_note_title}', '"Receipt secret, changed"')
    WHERE action_id = $1`, [signedBefore]);
  const changed = await readReceipt(signedBefore);
  assert.equal(changed.verified, false, 'a receipt whose stored title was changed does not verify');
  assert.deepEqual(changed.receipt.action_params_json, { note_id: doc, type: 'fact' });

  for (const shown of [now, before, changed]) assert.ok(!JSON.stringify(shown).includes('Receipt secret'), JSON.stringify(shown));
});

// A card with no active human requester (an agent's, or one whose requester
// left) is reviewed by the workspace's owners and admins. note_to_wiki
// publishes for everyone, guests included, so such a reviewer approves only
// a document they can open themselves.

/** A document the agent employee made and can open, in a private drive no admin is in, and the card its run stored for it. */
async function agentCard(label: string): Promise<{ id: string; title: string; card: string }> {
  const { agentUser } = fx.people;
  const { rows: [employee] } = await fx.client.query('SELECT id FROM agent_employees WHERE org_id = $1 AND user_id = $2', [fx.orgId, agentUser]);
  const drive = await fx.insertDrive({ kind: 'private', name: `Agent ${label}` });
  const title = `Agent made ${token(label)}`;
  const id = await fx.insertDocument({ driveId: drive, title, json: { type: 'doc', content: [paragraph(`agent-${label}-${run}`, `Agent words ${token(label)}`)] } });
  await fx.client.query('UPDATE documents SET created_by = $1 WHERE id = $2', [agentUser, id]);
  await fx.share(id, { user: agentUser }, 'view');
  assert.ok(await promotableNoteDocument(fx.orgId, agentUser, id), 'the agent made the document and can open it');
  const queued = await executeActionDirect('note_to_wiki', { note_id: id, type: 'fact' }, fx.orgId, agentUser, null, 'auto',
    { source: 'background', agentEmployeeId: employee.id });
  assert.deepEqual([queued.success, queued.requiresApproval, queued.approvalTier], [false, true, 'full'], JSON.stringify(queued));
  return { id, title, card: queued.actionId as string };
}

async function cardRow(id: string) {
  const { rows: [row] } = await fx.client.query('SELECT approval_status, approved_by_user_id, executed_at FROM agent_actions WHERE id = $1', [id]);
  return row as { approval_status: string; approved_by_user_id: string | null; executed_at: Date | null };
}

const unshare = (documentId: string, userId: string) => fx.client.query(
  `DELETE FROM document_shares WHERE document_id = $1 AND principal_type = 'user' AND principal_id = $2`, [documentId, userId]);

test('a reviewer standing in for the requester approves note_to_wiki only for a document they can open, and can still reject', { skip }, async () => {
  const { admin, agentUser } = fx.people;
  await setTrust('standard');

  // The admin cannot open the document: Approve is refused with the one text, and the card waits.
  const hidden = await agentCard('hidden');
  assert.equal(await documentRoleFor(admin, fx.orgId, hidden.id), null, 'the admin cannot open the document');
  const refused = await fx.request(admin, 'POST', `/api/agent/actions/${hidden.card}/approve`, {});
  assert.equal(refused.status, 200, await refused.clone().text());
  const answer = await refused.json() as { status?: string; error?: string };
  assert.deepEqual([answer.status, answer.error], ['pending', NOT_PUBLISHABLE], JSON.stringify(answer));
  assert.deepEqual(await cardRow(hidden.card), { approval_status: 'pending', approved_by_user_id: null, executed_at: null });
  assert.deepEqual(await knowledgePages(hidden.title), [], 'an admin cannot publish a document they cannot open');

  // Reject still works for them.
  const rejected = await fx.request(admin, 'POST', `/api/agent/actions/${hidden.card}/reject`, { reason: 'Not for the whole workspace' });
  assert.equal(rejected.status, 200, await rejected.clone().text());
  assert.equal((await cardRow(hidden.card)).approval_status, 'rejected');
  assert.deepEqual(await knowledgePages(hidden.title), []);

  // An admin who can open the document approves it, and it is published as the requester's.
  const open = await agentCard('opened');
  await fx.share(open.id, { user: admin }, 'view');
  const approved = await fx.request(admin, 'POST', `/api/agent/actions/${open.card}/approve`, {});
  assert.equal(approved.status, 200, await approved.clone().text());
  const pages = await knowledgePages(open.title);
  assert.equal(pages.length, 1, JSON.stringify(await cardRow(open.card)));
  assert.deepEqual([pages[0]!.scope, pages[0]!.user_id], ['org', agentUser]);
  assert.ok(pages[0]!.content.includes(`Agent words ${token('opened')}`));
});

test('a stand-in reviewer who loses the document between seeing the card and approving it is refused, and approves once they can open it again', { skip }, async () => {
  const { admin } = fx.people;
  await setTrust('standard');
  const doc = await agentCard('lostaccess');
  await fx.share(doc.id, { user: admin }, 'view');

  const pending = await fx.request(admin, 'GET', '/api/agent/actions/pending');
  assert.equal(pending.status, 200, await pending.clone().text());
  const { actions } = await pending.json() as { actions: Array<{ id: string; params: Record<string, unknown> }> };
  assert.ok(actions.some((row) => row.id === doc.card), 'the admin sees the card while they can open the document');

  await unshare(doc.id, admin);
  assert.equal(await documentRoleFor(admin, fx.orgId, doc.id), null);
  const late = await fx.request(admin, 'POST', `/api/agent/actions/${doc.card}/approve`, {});
  assert.equal(late.status, 200, await late.clone().text());
  const answer = await late.json() as { status?: string; error?: string };
  assert.deepEqual([answer.status, answer.error], ['pending', NOT_PUBLISHABLE], JSON.stringify(answer));
  assert.deepEqual(await cardRow(doc.card), { approval_status: 'pending', approved_by_user_id: null, executed_at: null });
  assert.deepEqual(await knowledgePages(doc.title), []);

  await fx.share(doc.id, { user: admin }, 'view');
  const approved = await fx.request(admin, 'POST', `/api/agent/actions/${doc.card}/approve`, {});
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await knowledgePages(doc.title)).length, 1);
});

test('the note_to_wiki executor publishes only under a known approval: the requester\'s own, or a stand-in who can open the document', { skip }, async () => {
  const { admin, member } = fx.people;
  const doc = await ownDocument('executor');
  const params = { note_id: doc.id, type: 'fact' };
  assert.equal(await documentRoleFor(admin, fx.orgId, doc.id), null, 'the admin cannot open the member\'s own document');

  // No approval at all, and one by somebody who cannot open the document: refused, with the one text.
  for (const options of [undefined, {}, { approvedByUserId: null }, { approvedByUserId: admin }, { approvedByUserId: randomUUID() }]) {
    const card = await storedCard(member, doc.id, doc.title);
    const outcome = await executeAction(card, 'note_to_wiki', params, fx.orgId, member, options);
    assert.deepEqual([outcome.success, outcome.error], [false, NOT_PUBLISHABLE], JSON.stringify(options));
  }
  assert.deepEqual(await knowledgePages(doc.title), []);

  const card = await storedCard(member, doc.id, doc.title);
  const outcome = await executeAction(card, 'note_to_wiki', params, fx.orgId, member, { approvedByUserId: member });
  assert.equal(outcome.success, true, JSON.stringify(outcome));
  assert.equal((await knowledgePages(doc.title)).length, 1);
});
