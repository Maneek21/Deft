/**
 * What Defty does with a guest's request that needs a yes. The model is a stub; the reply worker, the runner and the
 * approvals run for real against a disposable database.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

let instructions = '';
let lastCall = '';
/** What the action compiler makes of the next request. Null: no provider is reached. */
let nextCompiled: Array<{ name: string; input: Record<string, unknown> }> | null = null;
let nextResponses: Array<{ content: any[]; stop_reason: string }> = [];
const at = (path: string) => new URL(path, import.meta.url).href;
mock.module(at('../src/lib/agent-llm.ts'), { namedExports: {
  ...await import('../src/lib/agent-llm.js'),
  createAgentMessage: async (params: { messages: unknown; system: string }) => {
    instructions = params.system;
    lastCall = JSON.stringify(params.messages);
    return { ...(nextResponses.shift() ?? { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }), usage: { input_tokens: 5, output_tokens: 5 } };
  },
} });
mock.module(at('../src/lib/llm.ts'), { namedExports: { ...await import('../src/lib/llm.js'), llm: async () => {
  if (!nextCompiled) throw new Error('no provider in this test');
  const toolCalls = nextCompiled;
  nextCompiled = null;
  return { text: '', toolCalls, usage: { input: 1, output: 1 }, model: 'test-compiler' };
} } });
mock.module(at('../src/lib/app-installed-tool-discovery.ts'), { namedExports: {
  ...await import('../src/lib/app-installed-tool-discovery.js'), installedToolSchemas: async () => [],
} });
mock.module(at('../src/lib/mcp-tools.ts'), { namedExports: { ...await import('../src/lib/mcp-tools.js'), getMCPToolsForAgent: async () => [] } });
mock.module(at('../src/lib/retrieve-context.ts'), { namedExports: { ...await import('../src/lib/retrieve-context.js'), retrieveContext: async () => [] } });
mock.module(at('../src/lib/org-ai-config.ts'), { namedExports: {
  ...await import('../src/lib/org-ai-config.js'),
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
  getOrgAIConfig: async () => ({ api_keys: {} }),
} });

const { closeDb } = await import('../src/lib/db.js');
const { ensureDeftyDm, ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');
const { agentRoutes } = await import('../src/routes/agent.js');
const { ownerOrAdminReviewsFrom } = await import('../src/lib/pending-approval-audience.js');
const { APPROVAL_BY_NOBODY_COPY, APPROVAL_BY_OTHERS_COPY, APPROVAL_CARD_COPY } = await import('../src/lib/agent-approval-copy.js');

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let teamName: string;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('guest-approvals', { routes: [{ path: '/api/agent', app: agentRoutes }] });
  await ensureDeftyMembership(fx.orgId);
  teamName = (await fx.client.query('SELECT name FROM spaces WHERE id = $1', [fx.spaces.team])).rows[0].name;
});
after(async () => {
  if (skip) return;
  for (const table of ['attention_events', 'attention_items', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_plans', 'job_queue', 'messages']) {
    await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  }
  await fx.teardown();
  await closeDb();
});

async function room(...members: string[]): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`, [id, fx.orgId, `room-${id.slice(0, 6)}`, fx.people.owner]);
  for (const user of members) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  return id;
}
const dm = async (person: string) => (await ensureDeftyDm(fx.orgId, person))!;
const listedFor = async (person: string, spaceId: string) => {
  const { actions } = await (await fx.request(person, 'GET', '/api/agent/actions/pending')).json() as { actions: Array<{ id: string }> };
  const here = new Set((await actionsIn(spaceId)).map((row) => row.id));
  return actions.filter((action) => here.has(action.id)).length;
};
const actionsIn = async (spaceId: string) => (await fx.client.query('SELECT id, action, approval_status FROM agent_actions WHERE conversation_id = $1', [spaceId])).rows;

/** Defty's reply to `asker` in `spaceId`. With `propose` the model proposes a message for the team's room first. */
async function ask(asker: string, spaceId: string, content: string, says: string, propose = true) {
  const messageId = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [messageId, fx.orgId, spaceId, asker, content]);
  nextResponses = [
    ...(propose ? [{ content: [{ type: 'tool_use', id: `toolu_${messageId.slice(0, 8)}`, name: 'post_message', input: { space_name: teamName, content: 'The samples are here' } }], stop_reason: 'tool_use' }] : []),
    { content: [{ type: 'text', text: says }], stop_reason: 'end_turn' },
  ];
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1,
    data: { orgId: fx.orgId, spaceId, messageId, userId: asker, orgName: 'Harbour', content } } as any, { io: null } as any);
  const { rows: [reply] } = await fx.client.query(`SELECT content, metadata FROM messages WHERE org_id = $1 AND metadata->>'reply_to_message_id' = $2`, [fx.orgId, messageId]);
  assert.ok(reply, 'Defty answers');
  return reply as { content: string; metadata: any };
}
const REQUEST = `Post "The samples are here" in the team room`;

test('who may approve a guest’s request: the owner and the admins who read its room, and nobody in the guest’s own chat with Defty', { skip }, async () => {
  const { owner, admin, member, guest } = fx.people;
  for (const [spaceId, reviewers] of [
    [await dm(guest), []], [await room(guest, member), []], [await room(guest, admin), [admin]], [fx.spaces.team, [owner, admin]],
  ] as Array<[string, string[]]>) {
    const id = randomUUID();
    await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, action, params, approval_tier, approval_status, source)
      VALUES ($1, $2, $3, $4, 'post_message', '{"space_name":"x","content":"y"}', 'quick', 'pending', 'chat')`, [id, fx.orgId, guest, spaceId]);
    for (const person of [owner, admin, member, guest]) {
      assert.equal(await listedFor(person, spaceId), reviewers.includes(person) ? 1 : 0);
      if (!reviewers.includes(person)) assert.ok((await fx.request(person, 'POST', `/api/agent/actions/${id}/approve`, {})).status >= 403);
    }
    assert.equal(await ownerOrAdminReviewsFrom(fx.orgId, spaceId), reviewers.length > 0, 'asked before there is an action, the answer is the same');
    assert.equal((await actionsIn(spaceId))[0].approval_status, 'pending');
    await fx.client.query('DELETE FROM attention_items WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM agent_actions WHERE id = $1', [id]);
  }
});

test('a guest in their own chat with Defty: it says that it can’t do this here, and no request is left behind', { skip }, async () => {
  const { guest } = fx.people;
  const spaceId = await dm(guest);
  const reply = await ask(guest, spaceId, REQUEST, 'The team room is open to you. I have drafted the message. An owner or admin has to approve it.');
  assert.equal(reply.content, `The team room is open to you.\n\n${APPROVAL_BY_NOBODY_COPY}`);
  assert.deepEqual(await actionsIn(spaceId), []);
  assert.equal(reply.metadata.pending_actions, undefined);
  assert.equal(reply.metadata.defty_pending, undefined);
  assert.ok(instructions.includes(APPROVAL_BY_NOBODY_COPY) && !instructions.includes('Say that an owner or admin has to approve it.'));
  assert.match(lastCall, /Not done and not queued/);
  assert.deepEqual((await fx.client.query(`SELECT id FROM messages WHERE space_id = $1 AND content LIKE '%samples are here%'`, [fx.spaces.team])).rows, [], 'nothing is posted');
});

test('there Defty asks for no details of what it can’t do, and says it once', { skip }, async () => {
  const { guest } = fx.people;
  const spaceId = await dm(guest);
  for (const says of [APPROVAL_BY_NOBODY_COPY, 'Which channel should it go to? The approval card is ready.']) {
    const reply = await ask(guest, spaceId, 'Post a message about the samples', says, false);
    assert.equal(reply.content.split(APPROVAL_BY_NOBODY_COPY).length, 2, reply.content);
    assert.doesNotMatch(reply.content, /card|one detail|owner or admin/);
    assert.equal(reply.metadata.defty_pending, undefined);
  }
  assert.deepEqual(await actionsIn(spaceId), []);
  // A question that needs no yes is answered as before.
  assert.equal((await ask(guest, spaceId, 'What is the team room for?', 'It is for everybody.', false)).content, 'It is for everybody.');
});

test('there the same is said when the action compiler drafts the request, with a clear target and an unclear one', { skip }, async () => {
  const { guest, member } = fx.people;
  for (const spaceId of [await dm(guest), await room(guest, member)]) {
    for (const calls of [
      [{ name: 'post_message', input: { space_name: teamName, content: 'The samples are here' } }],
      [{ name: 'post_message', input: { space_name: 'no-such-room', content: 'The samples are here' } }],
      [{ name: 'post_message', input: { space_name: teamName, content: 'The samples are here' } }, { name: 'update_task_status', input: { task_identifier: 'NONE-404', new_status: 'done' } }],
      [{ name: 'add_dependency', input: { source_task_identifier: 'one', target_task_identifier: 'two' } }],
      [{ name: 'request_action_clarification', input: { question: 'Which room do you mean?', draft_actions: [{ action: 'post_message', params: { content: 'The samples are here' } }] } }],
    ]) {
      nextCompiled = calls;
      const reply = await ask(guest, spaceId, 'Send a message about the samples', 'The team room is open to you. I have drafted the message.', false);
      assert.equal(nextCompiled, null, 'the compiler was asked');
      assert.equal(reply.content, `The team room is open to you.\n\n${APPROVAL_BY_NOBODY_COPY}`, JSON.stringify(calls));
      assert.deepEqual([reply.metadata.action_graph, reply.metadata.proposal_preparation_warnings, reply.metadata.pending_actions, reply.metadata.defty_pending], [undefined, undefined, undefined, undefined]);
    }
    assert.deepEqual(await actionsIn(spaceId), []);
  }
});

test('where somebody can approve, what the compiler drafts for a guest waits, and an unclear target is asked for', { skip }, async () => {
  const { guest, admin } = fx.people;
  const spaceId = await room(guest, admin);
  nextCompiled = [{ name: 'post_message', input: { space_name: teamName, content: 'The samples are here' } }];
  const waits = await ask(guest, spaceId, 'Send a message about the samples', 'I drafted the message.', false);
  assert.ok(waits.content.includes(APPROVAL_BY_OTHERS_COPY), waits.content);
  assert.equal(waits.metadata.action_graph.actions.length, 1);
  assert.equal(await listedFor(admin, spaceId), 1);
  nextCompiled = [{ name: 'post_message', input: { space_name: 'no-such-room', content: 'The samples are here' } }];
  const unclear = await ask(guest, spaceId, 'Send a message about the samples', 'I drafted the message.', false);
  assert.ok(unclear.metadata.proposal_preparation_warnings.length > 0 && unclear.content.includes(unclear.metadata.proposal_preparation_warnings[0]), unclear.content);
  assert.ok(!unclear.content.includes(APPROVAL_BY_NOBODY_COPY));
  assert.equal(await listedFor(admin, spaceId), 1);
});

test('a guest in a private room without an owner or admin hears the same; with one, the request waits for them', { skip }, async () => {
  const { guest, member, admin, owner } = fx.people;
  const without = await room(guest, member);
  assert.ok((await ask(guest, without, REQUEST, 'I drafted the message.')).content.endsWith(APPROVAL_BY_NOBODY_COPY));
  assert.deepEqual(await actionsIn(without), []);

  for (const [spaceId, reviewer, other] of [[await room(guest, admin), admin, owner], [fx.spaces.team, owner, member]] as const) {
    const reply = await ask(guest, spaceId, REQUEST, 'I drafted the message.');
    assert.ok(reply.content.includes(APPROVAL_BY_OTHERS_COPY), reply.content);
    assert.ok(!reply.content.includes(APPROVAL_BY_NOBODY_COPY));
    assert.deepEqual((await actionsIn(spaceId)).map((row) => row.approval_status), ['pending']);
    assert.deepEqual([await listedFor(reviewer, spaceId), await listedFor(other, spaceId), await listedFor(guest, spaceId)], [1, 0, 0]);
  }
});

test('a member gets their own card, in a private chat with Defty and in a room', { skip }, async () => {
  const { member, guest } = fx.people;
  for (const spaceId of [await dm(member), await room(member, guest)]) {
    const reply = await ask(member, spaceId, REQUEST, 'I drafted the message.');
    assert.ok(reply.content.includes(APPROVAL_CARD_COPY), reply.content);
    assert.ok(!reply.content.includes(APPROVAL_BY_NOBODY_COPY) && !reply.content.includes(APPROVAL_BY_OTHERS_COPY));
    assert.equal(await listedFor(member, spaceId), 1);
  }
});
