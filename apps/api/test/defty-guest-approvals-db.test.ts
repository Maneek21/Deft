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
const { asksOnlyToChangeDocument, handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');
const { agentRoutes } = await import('../src/routes/agent.js');
const { ownerOrAdminReviewsFrom } = await import('../src/lib/pending-approval-audience.js');
const { readDocumentForAgent } = await import('../src/lib/agent-document-tools.js');
const { deftyReader } = await import('../src/lib/document-agent-reads.js');
const { APPROVAL_BY_NOBODY_COPY, APPROVAL_BY_OTHERS_COPY, APPROVAL_CARD_COPY, DOCUMENT_CHANGED_COPY, REST_BY_NOBODY_COPY } = await import('../src/lib/agent-approval-copy.js');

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
  for (const table of ['attention_events', 'attention_items', 'document_suggestions', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_plans', 'job_queue', 'messages']) {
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

type ToolUse = { name: string; input: Record<string, unknown> };
const post = (space_name = teamName): ToolUse => ({ name: 'post_message', input: { space_name, content: 'The samples are here' } });
/** A document everyone in `spaceId` can edit, read by Defty for `person` there, and a change of its text. */
async function documentFor(person: string, spaceId: string): Promise<{ id: string; edit: ToolUse }> {
  const driveId = await fx.insertDrive({ kind: 'private' });
  const block = randomUUID();
  const id = await fx.insertDocument({ driveId, title: 'Plan', json: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: block }, content: [{ type: 'text', text: 'Alpha' }] }] } });
  for (const { user_id } of (await fx.client.query(`SELECT m.user_id FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = $1 AND u.kind = 'human'`, [spaceId])).rows) await fx.share(id, { user: user_id }, 'edit');
  await readDocumentForAgent(fx.orgId, person, id, undefined, deftyReader(person, spaceId));
  return { id, edit: { name: 'edit_document', input: { document_id: id, summary: 'Tighten it', ops: [{ op: 'replace', block_id: block, markdown: 'Beta' }] } } };
}
const count = (text: string, part: string) => text.split(part).length - 1;

/** What a run ends with, given in place of the model's own steps. */
const ran = (text: string, pendingActions: unknown[], executedActions: unknown[] = []) => async () => ({
  text, pendingActions, executedActions, assistantBlocks: [{ type: 'text', text }], model: 'test-model', tokensIn: 1, tokensOut: 1, citations: [], metrics: {},
});
const proposal = (use: ToolUse) => ({ action: use.name, params: use.input });

/** Defty's reply to `asker` in `spaceId`. With `propose` the model proposes a message for the team's room first, or the writes given. */
async function ask(asker: string, spaceId: string, content: string, says: string, propose: boolean | ToolUse[] = true, runQuery?: () => Promise<any>) {
  const messageId = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [messageId, fx.orgId, spaceId, asker, content]);
  nextResponses = [
    ...(propose ? [{ content: (propose === true ? [post()] : propose).map((use, index) => ({ type: 'tool_use', id: `toolu_${messageId.slice(0, 8)}_${index}`, ...use })), stop_reason: 'tool_use' }] : []),
    { content: [{ type: 'text', text: says }], stop_reason: 'end_turn' },
  ];
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1,
    data: { orgId: fx.orgId, spaceId, messageId, userId: asker, orgName: 'Harbour', content } } as any, { io: null, ...(runQuery ? { runQuery } : {}) } as any);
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

test('a change to a document and something else in one request: the change waits for the guest, and only the rest can’t be done here', { skip }, async () => {
  const { guest, member } = fx.people;
  for (const spaceId of [await dm(guest), await room(guest, member)]) {
    for (const [others, says] of [
      [[post()], `I suggested the change to the document. I drafted the message. ${APPROVAL_BY_NOBODY_COPY}`],
      [[post('no-such-room')], `I suggested the change to the document. ${APPROVAL_BY_NOBODY_COPY}`],
      // Told before it writes that nobody can approve the message, the model proposes only the change.
      [[], `I suggested the change to the document. ${APPROVAL_BY_NOBODY_COPY}`],
    ] as Array<[ToolUse[], string]>) {
      const { id, edit } = await documentFor(guest, spaceId);
      const reply = await ask(guest, spaceId, 'Tighten the document and post that the samples are here', says, [edit, ...others]);
      assert.equal(reply.content, `I suggested the change to the document.\n\n${APPROVAL_CARD_COPY}\n\n${REST_BY_NOBODY_COPY}`);
      assert.deepEqual(reply.metadata.pending_actions.map((action: any) => action.action), ['edit_document']);
      const { rows } = await fx.client.query('SELECT status FROM document_suggestions WHERE document_id = $1', [id]);
      assert.deepEqual(rows, [{ status: 'pending' }]);
    }
    assert.deepEqual([...new Set((await actionsIn(spaceId)).map((row) => row.action))], ['edit_document']);
  }
});

test('the rest is also named beside a document that is gone, and beside a change made at once', { skip }, async () => {
  const { guest } = fx.people;
  const spaceId = await dm(guest);
  const request = 'Tighten the document and post that the samples are here';
  const { id, edit } = await documentFor(guest, spaceId);
  const gone = await ask(guest, spaceId, request, '', false, ran('I drafted both.', [proposal({ ...edit, input: { ...edit.input, document_id: randomUUID() } }), proposal(post())]));
  assert.ok(gone.content.includes('I could not find that document.') && gone.content.endsWith(REST_BY_NOBODY_COPY), gone.content);
  assert.equal(count(gone.content, APPROVAL_BY_NOBODY_COPY), 0);

  for (const [says, shown] of [
    [`I changed the document. I sent the message to an admin. ${APPROVAL_BY_NOBODY_COPY}`, 'I changed the document.'],
    ['I drafted the message.', DOCUMENT_CHANGED_COPY],
  ]) {
    const done = await ask(guest, spaceId, request, '', false, ran(says!, [proposal(post())],
      [{ actionId: randomUUID(), action: 'edit_document', params: { document_id: id }, success: true, result: { document_id: id, landing: 'direct' } }]));
    assert.equal(done.content, `${shown}\n\n${REST_BY_NOBODY_COPY}`);
    assert.equal(done.metadata.agent_blocks[0].text, done.content);
  }
  assert.deepEqual(await actionsIn(spaceId).then((rows) => rows.filter((row) => row.action === 'post_message')), []);
});

test('a guest who only wants a document changed gets Defty’s question or explanation about it', { skip }, async () => {
  const { guest, member } = fx.people;
  for (const spaceId of [await dm(guest), await room(guest, member)]) {
    const { edit } = await documentFor(guest, spaceId);
    const before = await actionsIn(spaceId);
    // The model asks, and the action compiler asks nothing.
    const question = 'Which paragraph of the document should I tighten?';
    for (const request of ['Change the text of the document', 'Put the new dates in the document', 'Update the task table in the document']) {
      assert.equal((await ask(guest, spaceId, request, question, false)).content, question, request);
    }
    // The compiler asks. The answer goes on from there.
    nextCompiled = [{ name: 'request_action_clarification', input: { question: 'Which document do you mean?' } }];
    const asked = await ask(guest, spaceId, 'Change the text of the document', 'I need to know more.', false);
    assert.equal(asked.content, 'Which document do you mean?');
    assert.equal(asked.metadata.defty_pending.question, asked.content);
    // The change is proposed for a document that is not there.
    const gone = { ...edit, input: { ...edit.input, document_id: randomUUID() } };
    const explained = await ask(guest, spaceId, 'Tighten it', '', false, ran('I drafted the change.', [proposal(gone)]));
    assert.ok(explained.content.includes('I could not find that document.'), explained.content);
    nextCompiled = [gone];
    const compiled = await ask(guest, spaceId, 'Change the text of the document', 'I will look at it.', false);
    assert.ok(compiled.content.includes('I could not find that document.'), compiled.content);
    for (const reply of [asked, explained, compiled]) assert.doesNotMatch(reply.content, /can't do/);
    assert.deepEqual(await actionsIn(spaceId), before);
  }
});

test('which requests are about a change to a document alone', () => {
  for (const request of ['Change the second paragraph', 'Add a row to the budget sheet', 'Add a task list to the document', 'Rewrite the intro of the plan document and shorten it', 'In the document, change the date']) {
    assert.equal(asksOnlyToChangeDocument(request), true, request);
  }
  for (const request of ['Create a task to review the document', 'Send the document to Ana', 'Change the document, then create a task', 'Make a new spreadsheet', 'Mark HAR-12 done', 'Change the document. Remind Ana about it', 'Update the wiki page', 'Change the text of the document\nCreate a task to review the document']) {
    assert.equal(asksOnlyToChangeDocument(request), false, request);
  }
});

test('a wish for something else is still answered with what can’t be done here', { skip }, async () => {
  const { guest } = fx.people;
  const spaceId = await dm(guest);
  for (const request of ['Create a task to review the document', 'Create a new document about the samples', 'Change the document and post a message about it', 'Comment on the document that it is good']) {
    const reply = await ask(guest, spaceId, request, 'Which one do you mean?', false, ran('I drafted it for approval.', []));
    assert.equal(reply.content, APPROVAL_BY_NOBODY_COPY, request);
  }
});
