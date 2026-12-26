/**
 * The #629 merge: Defty's document tools answer to the same readers as every
 * other read (merge-629 rulings M-R1, M-R2, M-R4).
 *
 * - The readers of a conversation are #629's (lib/defty-audience.ts
 *   deftyConversationAudience): members; for an unarchived public room also
 *   workspace members, with no agent limits in these open rooms;
 *   never Defty. The document hold (lib/document-audience.ts) uses them.
 * - Document reads are held reads: a document not every reader can open is
 *   held back, the reply ends with LEFT_OUT_LINE, and the asker still gets
 *   the private notice. The legacy note aliases are held the same way.
 * - edit_document in a shared conversation runs only on a document every
 *   reader can open; otherwise it is refused with the shared-conversation
 *   code, and nothing is written, suggested or kept as an action row.
 * - A 1:1 DM with Defty is unchanged.
 *
 * The model is a stub (agent-llm's createAgentMessage); the reply worker, the
 * runner and the tools run for real against a disposable DB:
 *   pnpm --filter @deft/api test test/defty-shared-documents-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToText, yDocToJson } from '@deft/doc-schema';
import { startCollabTestServer, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

/** What the model was sent on each call of the run, as JSON. */
const providerCalls: string[] = [];
let nextResponses: Array<{ content: any[]; stop_reason: string }> = [];

const actualLlm = await import('../src/lib/agent-llm.js');
const { readDocumentForAgent } = await import('../src/lib/agent-document-tools.js');
const { deftyReader } = await import('../src/lib/document-agent-reads.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  createAgentMessage: async (params: { messages: unknown }) => {
    providerCalls.push(JSON.stringify(params.messages));
    const next = nextResponses.shift() ?? { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' };
    return { ...next, usage: { input_tokens: 5, output_tokens: 5 } };
  },
} });
// No provider is reached: the action compiler and the verifier fail fast.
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

const { executeToolCall } = await import('../src/lib/agent-context.js');
const { readCurrentDocument } = await import('../src/collab/server.js');
const { ensureDeftyDm, ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');
const {
  deftyConversationAudience, LEFT_OUT_LINE, SHARED_CONVERSATION_EDIT_REFUSAL, SHARED_CONVERSATION_READ_UNAVAILABLE, SHARED_CONVERSATION_REFUSAL,
} = await import('../src/lib/defty-audience.js');
const { runDocumentEditCall, TRIGGER_EDIT_DIRECT_LINE } = await import('../src/lib/agent-document-write-tools.js');
const { closeDb } = await import('../src/lib/db.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let srv: CollabTestServer | undefined;
let deftyId: string;

type JSONContent = Parameters<typeof jsonToText>[0];

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('m629');
  srv = await startCollabTestServer(fx);
  deftyId = await ensureDeftyMembership(fx.orgId);
});

after(async () => {
  if (skip) return;
  await srv?.close();
  if (fx) {
    const q = (text: string) => fx.client.query(text, [[fx.orgId, fx.otherOrgId]]);
    for (const table of ['attention_events', 'attention_items', 'document_suggestions', 'document_user_settings', 'action_receipts',
      'agent_action_approvers', 'agent_actions', 'agent_plans', 'job_queue', 'messages']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`);
    }
    await fx.teardown();
  }
  await closeDb();
});

const text = (value: unknown) => JSON.stringify(value) ?? '';
const token = (label: string) => `m629${label}${run}`;
const paragraph = (id: string, body: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text: body }] });

/** A document of two paragraphs, `${prefix}-a` and `${prefix}-b`, the second holding `phrase`. */
async function twoBlocks(driveId: string, prefix: string, title: string, phrase: string): Promise<{ id: string; a: string; b: string }> {
  const a = `${prefix}-a`;
  const b = `${prefix}-b`;
  const id = await fx.insertDocument({ driveId, title, json: { type: 'doc', content: [paragraph(a, 'Alpha intro'), paragraph(b, `Beta ${phrase}`)] } });
  return { id, a, b };
}

/** The document's top-level blocks as [id, text]. */
async function blocks(documentId: string): Promise<Array<[string, string]>> {
  const state = await readCurrentDocument(documentId, fx.orgId);
  assert.ok(state, 'the document has a state');
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return (ensureBlockIds(yDocToJson(doc)).content ?? []).map((node) => [String(node.attrs?.id), jsonToText({ type: 'doc', content: [node] }).trim()]);
  } finally {
    doc.destroy();
  }
}

async function setTrust(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  await fx.client.query('UPDATE orgs SET trust_level = $1 WHERE id = $2', [level, fx.orgId]);
}

async function setMode(userId: string, mode: 'direct' | 'suggest' | null): Promise<void> {
  await fx.client.query('DELETE FROM document_user_settings WHERE org_id = $1 AND user_id = $2', [fx.orgId, userId]);
  if (mode) {
    await fx.client.query('INSERT INTO document_user_settings (id, org_id, user_id, agent_edit_mode) VALUES ($1, $2, $3, $4)',
      [randomUUID(), fx.orgId, userId, mode]);
  }
}

/** A chat of the workspace with these members (Defty among them). */
async function insertChat(members: string[], type: 'public' | 'private', archived = false): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, fx.orgId, `m629-room-${id.slice(0, 6)}`, type, fx.people.owner, archived]);
  for (const user of [...members, deftyId]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  return id;
}

type Call = { id: string; name: string; input: Record<string, unknown> };

/**
 * The reply worker answering a new message `content` from `asker` in
 * `spaceId`: the stubbed model makes `calls`, then answers `answer`. Returns
 * the trigger id, the tool results the model was given (by tool_use id) and
 * Defty's reply to the trigger.
 */
async function askDefty(i: { asker: string; spaceId: string; content: string; calls: Call[]; answer?: string }) {
  const triggerId = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [triggerId, fx.orgId, i.spaceId, i.asker, i.content]);
  providerCalls.length = 0;
  // Read earlier in the conversation: an edit that replaces words nobody read is refused.
  for (const { name, input } of i.calls) {
    if (name === 'edit_document') await readDocumentForAgent(fx.orgId, i.asker, String(input.document_id), undefined, deftyReader(i.asker, i.spaceId));
  }
  nextResponses = [
    { content: i.calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input })), stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: i.answer ?? 'Here is what I found.' }], stop_reason: 'end_turn' },
  ];
  const job = { id: randomUUID(), name: 'agent-reply', attempts: 1,
    data: { orgId: fx.orgId, spaceId: i.spaceId, messageId: triggerId, userId: i.asker, orgName: 'M629 org', content: i.content } };
  await handleAgentReply(job as any, { io: null } as any);
  const { rows } = await fx.client.query(`SELECT content, metadata FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3
    AND metadata->>'reply_to_message_id' = $4`, [fx.orgId, i.spaceId, deftyId, triggerId]);
  return { triggerId, results: toolResults(), reply: rows[0] as { content: string; metadata: any } | undefined };
}

/** Every tool result the model was given in this run, by tool_use id, parsed. */
function toolResults(): Map<string, { content: any; isError: boolean }> {
  const found = new Map<string, { content: any; isError: boolean }>();
  for (const call of providerCalls) {
    for (const message of JSON.parse(call) as Array<{ role: string; content: unknown }>) {
      if (message.role !== 'user' || !Array.isArray(message.content)) continue;
      for (const block of message.content as Array<Record<string, any>>) {
        if (block.type !== 'tool_result') continue;
        let content: unknown = block.content;
        try { content = JSON.parse(String(block.content)); } catch { /* text */ }
        found.set(block.tool_use_id, { content, isError: block.is_error === true });
      }
    }
  }
  return found;
}

/** The edit_document actions on a document. */
async function editActions(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'edit_document'
    AND params->>'document_id' = $2 ORDER BY created_at, id`, [fx.orgId, documentId]);
  return rows;
}

async function suggestionsOf(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query('SELECT id FROM document_suggestions WHERE org_id = $1 AND document_id = $2', [fx.orgId, documentId]);
  return rows;
}

/** The notice jobs queued for a reply to `triggerId` in `spaceId`. */
async function noticeJobs(spaceId: string, triggerId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT data FROM job_queue WHERE org_id = $1 AND name = 'defty-document-notice'
    AND data->>'replyKey' = $2`, [fx.orgId, `${spaceId}:${triggerId}`]);
  return rows.map((row) => row.data);
}

const editCall = (id: string, documentId: string, blockId: string, markdown: string): Call => ({
  id, name: 'edit_document',
  input: { document_id: documentId, ops: [{ op: 'replace', block_id: blockId, markdown }], summary: 'Tidy the second paragraph' },
});

let myDrive: string | null = null;
/** The member's own My drive: nobody else can open what is in it. */
async function memberMyDrive(): Promise<string> {
  myDrive ??= await fx.insertDrive({ kind: 'personal', ownerUserId: fx.people.member, name: 'M629: My drive' });
  return myDrive;
}

// The first agent has a share. Other agents and guests have none by default.
async function workspaceDocument(prefix: string, title: string, phrase: string) {
  const doc = await twoBlocks(fx.workspaceDriveId, prefix, title, phrase);
  await fx.share(doc.id, { user: fx.people.agentUser }, 'view');
  return doc;
}

test('an active agent whose owner left cannot hide workspace documents from another agent in a public room', { skip }, async (t) => {
  const { employeeDocumentGet } = await import('../src/lib/mcp-tools/documents.js');
  const { member, member2, owner, admin, guest, agentUser } = fx.people;
  const formerOwner = await fx.addPerson({ active: false });
  const otherId = randomUUID();
  const other = await fx.addPerson({ kind: 'agent', agentEmployeeId: otherId });
  await fx.client.query(`UPDATE agent_employees SET created_by = $3, heartbeat_overrides = '{"owner_left":true}'
    WHERE org_id = $1 AND id = $2`, [fx.orgId, otherId, formerOwner]);
  t.after(async () => {
    await fx.client.query('UPDATE agent_employees SET is_active = false WHERE org_id = $1 AND id = $2', [fx.orgId, otherId]);
  });

  const { rows: [caller] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE org_id = $1 AND user_id = $2',
    [fx.orgId, agentUser]);
  const phrase = token('workspace');
  const doc = await workspaceDocument(token('legacy'), 'Workspace guide', phrase);
  const members = [member, member2, owner, admin, agentUser];
  const room = await insertChat(members, 'public');
  const read = async (space: string, documentId = doc.id) => employeeDocumentGet({ document_id: documentId }, {
    org_id: fx.orgId, employee_id: caller.id, employee_slug: caller.slug, trust_level: 'conservative',
    token_id: randomUUID(), scopes: ['read:workspace'],
    room: { audience: await deftyConversationAudience(fx.orgId, space, agentUser), lookups: 'members' },
  });

  for (const space of [await insertChat(members, 'private'), room, await insertChat([...members, other], 'public')]) {
    const answer = await read(space);
    assert.ok(text(answer.content).includes(phrase), text(answer.content));
  }
  for (const space of [await insertChat([...members, other], 'private'), await insertChat([...members, guest], 'public')]) {
    assert.match(text((await read(space)).content), /DOCUMENT_NOT_FOUND/);
  }
  const unshared = await twoBlocks(fx.workspaceDriveId, token('unshared'), 'No agent share', phrase);
  assert.match(text((await read(room, unshared.id)).content), /DOCUMENT_NOT_FOUND/, 'the caller still needs its own share');
});

test('an unshared agent does not hide a workspace document in an open public room', { skip }, async () => {
  const { member, guest } = fx.people;
  const agentUser = await fx.addPerson({ kind: 'agent', agentEmployeeId: randomUUID() });
  const { documentRoleFor } = await import('../src/lib/document-access.js');
  const phrase = token('public');
  const doc = await workspaceDocument(token('publicdoc'), 'Public roadmap', phrase);
  const read = (room: string) => executeToolCall('read_document', { document_id: doc.id }, fx.orgId, member, room);
  const room = await insertChat([member, fx.people.agentUser, agentUser], 'public');
  assert.equal(await documentRoleFor(agentUser, fx.orgId, doc.id), null);
  assert.ok(text((await read(room)).result).includes(phrase));
  for (const other of [
    await insertChat([member, agentUser], 'private'),
    await insertChat([member, agentUser], 'public', true),
    await insertChat([member, guest, agentUser], 'public'),
  ]) assert.equal((await read(other)).withheld, true);
  assert.equal(await documentRoleFor(agentUser, fx.orgId, doc.id), null, 'no share was added');
});

test('public room: read_document on a document a guest reader can\'t open is held, and the reply ends with the left-out line', { skip }, async () => {
  const { member, guest } = fx.people;
  const phrase = token('guestread');
  const title = `Roadmap ${token('title')}`;
  const doc = await workspaceDocument(token('gr'), title, phrase);
  const room = await insertChat([member, guest], 'public');
  const call: Call = { id: `toolu_m629_read_${run}`, name: 'read_document', input: { document_id: doc.id } };
  const { triggerId, results, reply } = await askDefty({ asker: member, spaceId: room, content: '@Defty what does the roadmap say?', calls: [call] });

  assert.deepEqual(results.get(call.id)?.content?.result, { id: doc.id, withheld: true }, 'the model is given the reference only');
  assert.ok(!text(providerCalls).includes(phrase) && !text(providerCalls).includes(title), 'no text or title reaches the model');
  assert.ok(reply, 'Defty replied');
  assert.equal(reply.content, `Here is what I found.\n\n_${LEFT_OUT_LINE}_`, 'the reply says something was left out, naming nothing');
  assert.ok(!text(reply).includes(title) && !text(reply).includes(phrase));
  const notices = await noticeJobs(room, triggerId);
  assert.equal(notices.length, 1, 'the asker is still told privately');
  assert.deepEqual(notices[0].withheld, [{ type: 'document', id: doc.id }]);

  // Once the guest can open it too, every reader can: it is shown, with no notice. Its drive (the
  // open Workspace drive, which the guest can't see) is not named, and since review C1
  // that removal is said too.
  await fx.share(doc.id, { user: guest }, 'view');
  const again = await askDefty({ asker: member, spaceId: room, content: '@Defty and now?', calls: [{ ...call, id: `toolu_m629_read2_${run}` }] });
  const shown = again.results.get(`toolu_m629_read2_${run}`)?.content?.result;
  assert.ok(String(shown?.markdown).includes(phrase), 'every reader can open it: shown');
  assert.equal(shown?.drive, null, 'its drive is not named');
  assert.equal(again.reply?.content, `Here is what I found.\n\n_${LEFT_OUT_LINE}_`);
  assert.deepEqual(await noticeJobs(room, again.triggerId), [], 'nothing withheld by reference: no notice');
});

test('one audience (M-R1): a public room\'s readers include workspace members who aren\'t in it; an archived or private room\'s don\'t', { skip }, async () => {
  const { member } = fx.people;
  const phrase = token('alone');
  const doc = await twoBlocks(await memberMyDrive(), token('al'), `Alone ${token('t')}`, phrase);

  // Only the asker (and Defty) are members, but every active member of the workspace reads a public room.
  const publicRoom = await insertChat([member], 'public');
  const held = await executeToolCall('read_document', { document_id: doc.id }, fx.orgId, member, publicRoom);
  assert.deepEqual(held.result, { id: doc.id, withheld: true }, text(held.result));
  assert.equal(held.withheld, true, 'the left-out signal');
  assert.deepEqual(held.withheldDocuments, [{ type: 'document', id: doc.id }], 'what the asker\'s notice names');
  assert.ok(!text(held).includes(phrase));

  // An archived public room is read by its members only; so is a private room.
  for (const room of [await insertChat([member], 'public', true), await insertChat([member], 'private')]) {
    const shown = await executeToolCall('read_document', { document_id: doc.id }, fx.orgId, member, room);
    assert.ok(String((shown.result as any).markdown).includes(phrase), text(shown.result));
    assert.equal(shown.withheld, undefined);
    assert.deepEqual(shown.withheldDocuments, []);
  }
});

test('edit_document in a public room: refused with the shared code on a document a guest can\'t open, no action row; edits as before on one every reader can open', { skip }, async () => {
  const { member, member2, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'suggest');
  const room = await insertChat([member, guest], 'public');

  const hidden = await workspaceDocument(token('eh'), `Edit held ${token('t')}`, token('heldbody'));
  const refusedCall = editCall(`toolu_m629_edit_held_${run}`, hidden.id, hidden.b, 'Beta, tidied');
  const refused = await askDefty({ asker: member, spaceId: room, content: '@Defty tidy the plan, just do it', calls: [refusedCall] });
  // M9 carry-forward 5: an edit's refusal has its own wording, with no SQL or "lookup"; the code is the shared one.
  // The gate's answer, and the marker (set by the gate alone) the runner ends the turn on.
  const unreachable = async () => { throw new Error('a refused edit runs nothing'); };
  const gate = await runDocumentEditCall({
    orgId: fx.orgId, askerId: member, background: false, input: refusedCall.input, askerMessageText: '@Defty tidy the plan, just do it',
    conversationId: room, toolUseId: `toolu_m629_edit_gate_${run}`, executeDirect: unreachable as any, executeExisting: unreachable as any,
    audience: await deftyConversationAudience(fx.orgId, room, member),
  });
  assert.deepEqual(gate, {
    reply: {
      error: 'Other people can read this conversation, and not all of them can open this document. Ask me in a direct message to edit it.',
      code: SHARED_CONVERSATION_READ_UNAVAILABLE,
    },
    failed: true, executed: { actionId: null, success: false }, sharedConversationRefused: true,
  });
  // #642 merge: like a refused read, the refused edit is Defty's whole reply, in its own fixed words;
  // the model is not asked to word it.
  assert.equal(refused.reply?.content, SHARED_CONVERSATION_EDIT_REFUSAL);
  assert.notEqual(refused.reply?.content, SHARED_CONVERSATION_REFUSAL, 'not the read tools\' generic refusal');
  assert.equal(refused.results.get(refusedCall.id), undefined, 'the turn ended at the refusal: the model was not given it to word');
  assert.equal(providerCalls.length, 1, 'one model call: the one that asked for the edit');
  assert.deepEqual(await editActions(hidden.id), [], 'no action row is kept, not even a settled claim');
  assert.deepEqual(await suggestionsOf(hidden.id), [], 'nothing suggested');
  assert.deepEqual(await blocks(hidden.id), [[hidden.a, 'Alpha intro'], [hidden.b, `Beta ${token('heldbody')}`]], 'nothing written');
  assert.equal(refused.reply?.metadata?.pending_actions, undefined, 'no card');
  assert.ok(!text(providerCalls).includes(token('heldbody')), 'no document text reached the model');

  // On a document every reader of the room can open, the M5-M7 rules are unchanged: the asker's words make it direct.
  // The room has no guest: in a document a guest can open, Defty only suggests (defty-guest-document-edits-db).
  const open = await workspaceDocument(token('eo'), `Edit open ${token('t')}`, token('openbody'));
  const membersRoom = await insertChat([member, member2], 'public');
  const appliedCall = editCall(`toolu_m629_edit_open_${run}`, open.id, open.b, `Beta ${token('tidied')}`);
  const applied = await askDefty({ asker: member, spaceId: membersRoom, content: '@Defty tidy the plan, just do it', calls: [appliedCall] });
  const landed = applied.results.get(appliedCall.id);
  assert.ok(landed && !landed.isError, text(landed));
  const [action, ...more] = await editActions(open.id);
  assert.equal(more.length, 0, 'one action');
  assert.equal(landed.content.landing, 'direct');
  assert.equal(landed.content.reason, 'request_direct');
  assert.deepEqual(landed.content.undo, { action_id: action.id });
  assert.equal(landed.content.withheld, undefined, 'every reader can open it: not withheld');
  assert.equal(action.approval_status, 'approved');
  assert.ok(action.executed_at && !action.error);
  assert.deepEqual(await blocks(open.id), [[open.a, 'Alpha intro'], [open.b, `Beta ${token('tidied')}`]]);
  assert.ok(!applied.reply?.content.includes(LEFT_OUT_LINE), 'nothing was left out');

  // The room with the guest, and a document shared with that guest: every reader can open it, so nothing is held back, and Defty suggests.
  const shared = await workspaceDocument(token('es'), `Edit shared ${token('t')}`, token('sharedbody'));
  await fx.share(shared.id, { user: guest }, 'view');
  const suggestedCall = editCall(`toolu_m629_edit_shared_${run}`, shared.id, shared.b, `Beta ${token('sharedtidied')}`);
  const suggested = await askDefty({ asker: member, spaceId: room, content: '@Defty tidy the plan, just do it', calls: [suggestedCall] });
  const waiting = suggested.results.get(suggestedCall.id);
  assert.ok(waiting && !waiting.isError, text(waiting));
  assert.equal(waiting.content.withheld, undefined, 'every reader can open it: not withheld');
  assert.deepEqual([waiting.content.landing, waiting.content.reason, waiting.content.undo], ['suggest', 'guest_can_open', undefined]);
  assert.deepEqual((await editActions(shared.id)).map((row) => [row.approval_status, row.executed_at]), [['pending', null]], 'one action, waiting');
  assert.equal((await suggestionsOf(shared.id)).length, 1, 'one suggestion');
  assert.deepEqual(await blocks(shared.id), [[shared.a, 'Alpha intro'], [shared.b, `Beta ${token('sharedbody')}`]], 'nothing written');
  assert.ok(!suggested.reply?.content.includes(LEFT_OUT_LINE), 'nothing was left out');
});

test('169 review 4: a read that answered, a refused lookup and a refused edit in one batch: only the edit\'s refusal', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'suggest');
  const room = await insertChat([member, guest], 'public');
  const hidden = await workspaceDocument(token('rx'), `Read then edit ${token('t')}`, token('readeditbody'));
  const read: Call = { id: `toolu_169_read_${run}`, name: 'search_tasks', input: { query: token('none') } };
  const lookup: Call = { id: `toolu_169_cal_${run}`, name: 'check_calendar', input: {} };
  const edit = editCall(`toolu_169_edit_${run}`, hidden.id, hidden.b, 'Beta, tidied');
  const asked = await askDefty({ asker: member, spaceId: room, content: '@Defty find my tasks, check my calendar and tidy the plan, just do it',
    calls: [read, lookup, edit], answer: 'CanaryAnswer from the model' });
  assert.equal(asked.reply?.content, SHARED_CONVERSATION_EDIT_REFUSAL, 'the lookup read something, so only the edit is refused in words');
  assert.deepEqual(await editActions(hidden.id), [], 'no action row');
});

test('#642 merge: a refused lookup and a refused edit in one batch: the reply is both fixed refusals, in order, and nothing else', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'suggest');
  const room = await insertChat([member, guest], 'public');
  const hidden = await workspaceDocument(token('mx'), `Mixed ${token('t')}`, token('mixedbody'));
  const lookup: Call = { id: `toolu_m629_mixed_cal_${run}`, name: 'check_calendar', input: {} };
  const edit = editCall(`toolu_m629_mixed_edit_${run}`, hidden.id, hidden.b, 'Beta, tidied');
  const asked = await askDefty({ asker: member, spaceId: room, content: '@Defty check my calendar and tidy the plan, just do it',
    calls: [lookup, edit], answer: 'CanaryAnswer from the model' });
  assert.equal(asked.reply?.content, `${SHARED_CONVERSATION_REFUSAL}\n\n${SHARED_CONVERSATION_EDIT_REFUSAL}`);
  assert.equal(providerCalls.length, 1, 'the model is not asked to word either refusal');
  assert.deepEqual(await editActions(hidden.id), [], 'no action row');
  assert.deepEqual(await suggestionsOf(hidden.id), [], 'nothing suggested');
  assert.equal(asked.reply?.metadata?.pending_actions, undefined, 'no card');
  assert.ok(!text(asked.reply).includes(token('mixedbody')) && !text(asked.reply).includes('CanaryAnswer'));
});

// Review C1 (gpt-6.1-sol on the #642 merge): a refusal that ends the batch
// doesn't hide an edit that already went in. The fixed refusal keeps its
// words, and the reply adds the landed-edits report the failure and
// audience-changed replies use (consult O-F3): no document named, the undo id
// in the text, and the structured Undo reference in the metadata (M9).
for (const order of ['direct edit first', 'refused edit first'] as const) {
  test(`review C1: a direct edit and a refused edit in one batch (${order}): the edit lands, and the fixed refusal is followed by its receipt and Undo reference`, { skip }, async () => {
    const { member, member2 } = fx.people;
    await setTrust('standard');
    await setMode(member, 'suggest');
    // No guest can open the first document; the other reader can't open the second.
    const room = await insertChat([member, member2], 'private');
    const tag = order === 'direct edit first' ? 'c1d' : 'c1r';
    const open = await workspaceDocument(token(`${tag}o`), `C1 open ${token(`${tag}ot`)}`, token(`${tag}obody`));
    const hidden = await twoBlocks(await memberMyDrive(), token(`${tag}h`), `C1 held ${token(`${tag}ht`)}`, token(`${tag}hbody`));
    const landed = `Beta ${token(`${tag}tidied`)}`;
    const direct = editCall(`toolu_m629_${tag}_direct_${run}`, open.id, open.b, landed);
    const refused = editCall(`toolu_m629_${tag}_refused_${run}`, hidden.id, hidden.b, 'Beta, tidied');
    const asked = await askDefty({ asker: member, spaceId: room, content: '@Defty tidy both plans, just do it',
      calls: order === 'direct edit first' ? [direct, refused] : [refused, direct], answer: 'CanaryAnswer from the model' });

    // The committed change, and nothing for the held document.
    const [action, ...more] = await editActions(open.id);
    assert.equal(more.length, 0, 'one action');
    assert.equal(action?.approval_status, 'approved');
    assert.ok(action?.executed_at && !action.error, 'the edit went in');
    assert.deepEqual(await blocks(open.id), [[open.a, 'Alpha intro'], [open.b, landed]]);
    assert.deepEqual(await editActions(hidden.id), [], 'no action row for the refused edit');
    assert.deepEqual(await blocks(hidden.id), [[hidden.a, 'Alpha intro'], [hidden.b, `Beta ${token(`${tag}hbody`)}`]]);

    // The refusal verbatim, then the receipt; the model isn't asked to word either.
    assert.equal(providerCalls.length, 1, 'one model call');
    assert.equal(asked.reply?.content, `${SHARED_CONVERSATION_EDIT_REFUSAL}\n\n${TRIGGER_EDIT_DIRECT_LINE(action.id)}`);
    assert.ok(asked.reply?.content.startsWith(SHARED_CONVERSATION_EDIT_REFUSAL), 'the refusal keeps its words');
    // The structured Undo reference (M9 carry-forward 4).
    assert.deepEqual(asked.reply?.metadata?.document_edits, [{ action_id: action.id, document_id: open.id, landing: 'direct' }]);
    assert.equal(asked.reply?.metadata?.pending_actions, undefined, 'no card');
    // Nothing names either document, or what the edit wrote.
    for (const leaked of [token(`${tag}ot`), token(`${tag}obody`), token(`${tag}tidied`), token(`${tag}ht`), token(`${tag}hbody`), 'CanaryAnswer']) {
      assert.ok(!text(asked.reply).includes(leaked), `the reply names no ${leaked}`);
    }
  });
}

test('a 1:1 DM with Defty is unchanged: the asker\'s own document is read and edited as before', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'suggest');
  const phrase = token('dmbody');
  const doc = await twoBlocks(await memberMyDrive(), token('dm'), `DM draft ${token('t')}`, phrase);
  const dm = (await ensureDeftyDm(fx.orgId, member))!;

  const read: Call = { id: `toolu_m629_dm_read_${run}`, name: 'read_document', input: { document_id: doc.id } };
  const first = await askDefty({ asker: member, spaceId: dm, content: 'What does my draft say?', calls: [read] });
  assert.ok(String(first.results.get(read.id)?.content?.result?.markdown).includes(phrase), 'the asker\'s own DM gets the document');
  assert.equal(first.reply?.content, 'Here is what I found.', 'no left-out line');
  assert.deepEqual(await noticeJobs(dm, first.triggerId), []);

  const call = editCall(`toolu_m629_dm_edit_${run}`, doc.id, doc.b, `Beta ${token('dmtidied')}`);
  const second = await askDefty({ asker: member, spaceId: dm, content: 'Tidy my draft, just do it', calls: [call] });
  const landed = second.results.get(call.id);
  assert.ok(landed && !landed.isError, text(landed));
  assert.equal(landed.content.landing, 'direct');
  assert.equal(landed.content.reason, 'request_direct');
  assert.equal(landed.content.title, `DM draft ${token('t')}`, 'the DM reply names the document');
  assert.equal((await editActions(doc.id)).length, 1);
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, `Beta ${token('dmtidied')}`]]);
});

test('the legacy search_notes alias in a public room is held the same way', { skip }, async () => {
  const { member, guest } = fx.people;
  const phrase = token('notealias');
  const doc = await workspaceDocument(token('na'), `Notes ${phrase}`, phrase);
  const room = await insertChat([member, guest], 'public');

  const held = await executeToolCall('search_notes', { query: phrase }, fx.orgId, member, room);
  assert.deepEqual(held.result, { notes: [], count: 0, some_left_out: true }, text(held.result));
  assert.equal(held.withheld, true, 'the reply would end with the left-out line');
  assert.deepEqual(held.withheldDocuments, [{ type: 'document', id: doc.id }]);
  assert.deepEqual(held.citations, [], 'no citation names it');
  assert.ok(!text(held).includes(phrase), 'neither its title nor a snippet');
  assert.ok(!text(held.result).includes(doc.id), 'nor its id');

  // Through the reply worker, the alias ends the reply with the line too.
  const call: Call = { id: `toolu_m629_notes_${run}`, name: 'search_notes', input: { query: phrase } };
  const asked = await askDefty({ asker: member, spaceId: room, content: '@Defty find my notes', calls: [call] });
  assert.equal(asked.reply?.content, `Here is what I found.\n\n_${LEFT_OUT_LINE}_`);

  // In the asker's DM with Defty it is found as before.
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  const shown = await executeToolCall('search_notes', { query: phrase }, fx.orgId, member, dm);
  assert.deepEqual((shown.result as any).notes.map((row: { id: string }) => row.id), [doc.id]);
  assert.ok(String((shown.result as any).notes[0].snippet).includes(phrase));
  assert.equal(shown.withheld, undefined);
});

// A list in a shared conversation leaves out the rows not every reader can
// open, and says only that it did (owner, 25 Dec).

test('a list in a shared room says that something was left out, not what or how many; the asker\'s notice names every item', { skip }, async () => {
  const { member, guest } = fx.people;
  const phrase = token('leftout');
  const room = await insertChat([member, guest], 'private');
  // Everyone in the room can open what is in this drive.
  const roomDrive = await fx.insertDrive({ kind: 'private', name: `Room ${token('rd')}` });
  await fx.addDriveMember(roomDrive, { space: room }, 'view');
  const shown = await twoBlocks(roomDrive, token('lo'), `Shown ${phrase}`, phrase);
  const hidden: Array<{ drive: string; driveName: string; id: string; title: string }> = [];
  const hide = async (count: number) => {
    while (hidden.length < count) {
      const driveName = `Kept ${token('hd')}x${hidden.length}`;
      const title = `Kept ${token('ht')}x${hidden.length} ${phrase}`;
      const drive = await fx.insertDrive({ kind: 'private', name: driveName });
      await fx.addDriveMember(drive, { user: member }, 'full');
      const { id } = await twoBlocks(drive, token(`hb${hidden.length}`), title, phrase);
      hidden.push({ drive, driveName, id, title });
    }
  };
  const calls: Call[] = [
    { id: `toolu_m629_lodocs_${run}`, name: 'search_documents', input: { query: phrase, limit: 20 } },
    { id: `toolu_m629_lonotes_${run}`, name: 'search_notes', input: { query: phrase, limit: 20 } },
    { id: `toolu_m629_lodrives_${run}`, name: 'list_drive', input: {} },
  ];
  const ask = async (spaceId: string) => {
    const asked = await askDefty({ asker: member, spaceId, content: '@Defty what do we have?', calls });
    return { ...asked, given: calls.map((call) => text(asked.results.get(call.id)?.content)) };
  };

  // Nothing left out: nothing is said.
  for (const [name, list] of [['search_documents', 'documents'], ['search_notes', 'notes']] as const) {
    const all = await executeToolCall(name, { query: phrase }, fx.orgId, member, room);
    assert.deepEqual((all.result as any)[list].map((row: { id: string }) => row.id), [shown.id]);
    assert.equal((all.result as any).count, 1);
    assert.ok(!('some_left_out' in (all.result as any)), text(all.result));
    assert.equal(all.withheld, undefined);
  }

  await hide(1);
  const one = await ask(room);
  await hide(7);
  const seven = await ask(room);
  assert.deepEqual(seven.given, one.given, 'one or seven left out: the model is given the same, byte for byte');
  for (const [at, given] of seven.given.entries()) {
    const { result } = JSON.parse(given);
    assert.equal(result.some_left_out, true, given);
    if (at < 2) assert.deepEqual([(result.documents ?? result.notes).map((row: { id: string }) => row.id), result.count], [[shown.id], 1]);
    else assert.deepEqual([result.drives.map((row: { id: string }) => row.id), result.truncated], [[roomDrive], false]);
  }
  for (const item of hidden) {
    for (const leaked of Object.values(item)) assert.ok(!text(providerCalls).includes(leaked), `the model is given no ${leaked}`);
  }
  assert.equal(seven.reply?.content, `Here is what I found.\n\n_${LEFT_OUT_LINE}_`);

  // The asker is still told of each one, in their own DM.
  const jobs = await noticeJobs(room, seven.triggerId);
  assert.equal(jobs.length, 1);
  for (const item of hidden) {
    for (const ref of [{ type: 'document', id: item.id }, { type: 'drive', id: item.drive }]) {
      assert.equal(jobs[0].withheld.filter((held: { type: string; id: string }) => held.type === ref.type && held.id === ref.id).length, 1, text(ref));
    }
  }
  const { handleDeftyDocumentNotice } = await import('../src/workers/handlers/defty-document-notice.js');
  await handleDeftyDocumentNotice({ id: randomUUID(), name: 'defty-document-notice', data: jobs[0], attempts: 1, orgId: fx.orgId });
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  const { rows: notices } = await fx.client.query('SELECT content FROM messages WHERE org_id = $1 AND space_id = $2 AND content LIKE $3',
    [fx.orgId, dm, `%${token('ht')}x6%`]);
  assert.equal(notices.length, 1);
  for (const item of hidden) for (const name of [item.title, item.driveName]) assert.ok(notices[0].content.includes(name), notices[0].content);

  // In that DM every list is whole.
  const own = await ask(dm);
  for (const [at, given] of own.given.entries()) {
    const { result } = JSON.parse(given);
    assert.ok(!('some_left_out' in result), given);
    const listed = new Set((result.documents ?? result.notes ?? result.drives).map((row: { id: string }) => row.id));
    for (const item of hidden) assert.ok(listed.has(at < 2 ? item.id : item.drive), given);
    if (at < 2) assert.equal(result.count, 8);
  }
});

test('a list in a shared room is filled with what everyone there can open, whatever else the asker has', { skip }, async () => {
  const { member, guest } = fx.people;
  const phrase = token('filled');
  const room = await insertChat([member, guest], 'private');
  const roomDrive = await fx.insertDrive({ kind: 'private', name: `Room ${token('fd')}` });
  await fx.addDriveMember(roomDrive, { space: room }, 'view');
  const openIds = new Set<string>();
  for (let i = 0; i < 4; i += 1) openIds.add((await twoBlocks(roomDrive, token(`fo${i}`), `Open ${i}`, phrase)).id);
  const kept = await fx.insertDrive({ kind: 'private', name: `Kept ${token('fk')}` });
  await fx.addDriveMember(kept, { user: member }, 'full');
  const hidden: string[] = [];
  const read = async () => Promise.all([
    executeToolCall('search_documents', { query: phrase, limit: 3 }, fx.orgId, member, room),
    executeToolCall('search_notes', { query: phrase, limit: 3 }, fx.orgId, member, room),
    executeToolCall('list_drive', { drive_id: roomDrive }, fx.orgId, member, room),
  ]);
  const given: string[] = [];
  for (const count of [0, 1, 7]) {
    // Named after the words searched for and changed last: ahead of every open one in both searches.
    while (hidden.length < count) hidden.push((await twoBlocks(kept, token(`fh${hidden.length}`), `${phrase} ${phrase} ${phrase}`, `${phrase} ${phrase}`)).id);
    const [documents, notes, drive] = await read();
    for (const [answer, list] of [[documents, 'documents'], [notes, 'notes']] as const) {
      const rows = (answer.result as any)[list] as Array<{ id: string }>;
      assert.equal(rows.length, 3, `${list}: the page is full with ${count} others`);
      assert.ok(rows.every((row) => openIds.has(row.id)));
      const left = answer.withheldDocuments ?? [];
      assert.equal(left.length, Math.min(count, 3), 'the asker hears of what their own page had');
      assert.ok(left.every((ref) => ref.type === 'drive' || hidden.includes(ref.id)));
      assert.equal(answer.withheld, count > 0 ? true : undefined);
    }
    assert.deepEqual([(drive.result as any).documents.length, (drive.result as any).truncated], [4, false]);
    given.push(text([documents.result, notes.result, drive.result]));
  }
  assert.equal(new Set(given).size, 1, 'the model is given the same each time');
});

test('a list in a shared room says there are more when more can be shown there', { skip }, async () => {
  const { member, guest } = fx.people;
  const room = await insertChat([member, guest], 'private');
  const roomDrive = await fx.insertDrive({ kind: 'private', name: `Room ${token('tr')}` });
  await fx.addDriveMember(roomDrive, { space: room }, 'view');
  // 100 fit on a page.
  const insert = (count: number, position: number, driveId: string) => fx.client.query(`INSERT INTO documents
      (id, org_id, drive_id, title, content_json, content_text, position, created_by)
    SELECT gen_random_uuid()::text, $1, $2, 'Page ' || n, '{"type":"doc","content":[]}'::jsonb, '', $3, $4 FROM generate_series(1, $5) n`,
  [fx.orgId, driveId, position, member, count]);
  await insert(100, 5, roomDrive);
  const list = async () => (await executeToolCall('list_drive', { drive_id: roomDrive }, fx.orgId, member, room)).result as any;
  assert.deepEqual([(await list()).documents.length, (await list()).truncated], [100, false]);
  await insert(1, 6, roomDrive);
  assert.deepEqual([(await list()).documents.length, (await list()).truncated], [100, true]);
});

test('the asker\'s notice names fifty items and says how many more there are', { skip }, async () => {
  const { documentNoticeJobData, enqueueWithheldDocumentNotice, withheldNoticeText } = await import('../src/lib/document-audience.js');
  const { db } = await import('../src/lib/db.js');
  const replyKey = token('more');
  const withheld = Array.from({ length: 62 }, (_, i) => ({ type: 'document' as const, id: `${replyKey}-${i}` }));
  await enqueueWithheldDocumentNotice(db, { orgId: fx.orgId, askerId: fx.people.member, spaceId: fx.spaces.team, withheld: [...withheld, withheld[0]!], replyKey });
  const { rows } = await fx.client.query("SELECT data FROM job_queue WHERE org_id = $1 AND data->>'replyKey' = $2", [fx.orgId, replyKey]);
  const job = documentNoticeJobData(rows[0].data)!;
  assert.deepEqual([job.withheld.length, job.more], [50, 12]);
  assert.equal(withheldNoticeText(['Plan', 'Budget'], 'team', 12), "I didn't quote Plan, Budget and 12 more in #team because not everyone there can open them.");
  assert.equal(withheldNoticeText(['Plan'], 'team', 0), "I didn't quote Plan in #team because not everyone there can open it.");
  await fx.client.query("DELETE FROM job_queue WHERE org_id = $1 AND data->>'replyKey' = $2", [fx.orgId, replyKey]);
});

test('a list in a shared room says there are more only from the rows it shows', { skip }, async () => {
  const { holdDocumentToolResponse } = await import('../src/lib/document-audience.js');
  const { member, guest } = fx.people;
  const room = await insertChat([member, guest], 'private');
  const roomDrive = await fx.insertDrive({ kind: 'private', name: `Room ${token('md')}` });
  await fx.addDriveMember(roomDrive, { space: room }, 'view');
  const shown = await twoBlocks(roomDrive, token('ms'), 'Shown', 'shown');
  const hidden = await twoBlocks(await memberMyDrive(), token('mh'), 'Kept', 'kept');
  const hold = async (result: Record<string, unknown>) => (await holdDocumentToolResponse({
    orgId: fx.orgId, askerId: member, conversationId: room, toolName: 'list_drive', response: { result, citations: [] },
  })).result;
  const row = (doc: { id: string }) => ({ id: doc.id, title: 'A title' });
  const folder = { drive: { id: roomDrive, name: 'Room' }, folder: null, folders: [], truncated: true };
  assert.deepEqual(await hold({ ...folder, documents: [row(shown), row(hidden)] }),
    { ...folder, documents: [row(shown)], truncated: false, some_left_out: true });
  assert.deepEqual(await hold({ ...folder, documents: [row(shown)] }), { ...folder, documents: [row(shown)] }, 'a whole page still says there are more');
  const drives = { drives: [{ id: roomDrive, name: 'Room' }, { id: await memberMyDrive(), name: 'Mine' }], truncated: true };
  assert.deepEqual(await hold(drives), { drives: [{ id: roomDrive, name: 'Room' }], truncated: false, some_left_out: true });
});

// Review C1 (gpt-6.1-sol on the #629 merge): what is held back without a
// withheld document reference still ends the reply with the left-out line.

test('review C1: read_canvas of a room the asker reads but another reader can\'t names nothing and says something was left out', { skip }, async () => {
  const { member, member2 } = fx.people;
  // The canvas's room: only the asker (and Defty) are in it.
  const canvasRoom = randomUUID();
  const canvasRoomName = `m629-canvas-${token('room')}`;
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [canvasRoom, fx.orgId, canvasRoomName, 'private', fx.people.owner]);
  for (const user of [member, deftyId]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), canvasRoom, user]);
  }
  // The conversation: member2 reads it too, and can't read the canvas's room.
  const room = await insertChat([member, member2], 'private');

  const held = await executeToolCall('read_canvas', { space_name: canvasRoomName }, fx.orgId, member, room);
  assert.equal((held.result as any).code, 'SPACE_NOT_FOUND', text(held.result));
  assert.ok(!text(held).includes(canvasRoomName), 'the room is not named');
  assert.equal(held.withheld, true, 'the left-out signal, though no document reference was withheld');

  const call: Call = { id: `toolu_m629_canvas_${run}`, name: 'read_canvas', input: { space_name: canvasRoomName } };
  const asked = await askDefty({ asker: member, spaceId: room, content: '@Defty what is on the canvas?', calls: [call] });
  // The runner may replace an ungrounded answer after a failed lookup; either way the reply ends with the line.
  assert.ok(asked.reply?.content.endsWith(`\n\n_${LEFT_OUT_LINE}_`), asked.reply?.content);
  assert.ok(!asked.reply?.content.includes(canvasRoomName), 'the reply text doesn\'t name the room');

  // In the asker's DM with Defty the room is read as before (it has no canvas).
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  const own = await executeToolCall('read_canvas', { space_name: canvasRoomName }, fx.orgId, member, dm);
  assert.deepEqual(own.result, { space: canvasRoomName, canvas: null, exists: false });
  assert.equal(own.withheld, undefined);
});

test('review C1: a drive name not every reader can see is removed from a shown document, and the reply says something was left out', { skip }, async () => {
  const { member, member2 } = fx.people;
  const phrase = token('drivename');
  const driveName = `Member's private drive ${token('dn')}`;
  const drive = await fx.insertDrive({ kind: 'private', name: driveName });
  await fx.addDriveMember(drive, { user: member }, 'full');
  const doc = await twoBlocks(drive, token('dnd'), `Drive name ${token('t')}`, phrase);
  // member2 opens the document through a share, which gives no role on its drive.
  await fx.share(doc.id, { user: member2 }, 'view');
  const room = await insertChat([member, member2], 'private');

  const read = await executeToolCall('read_document', { document_id: doc.id }, fx.orgId, member, room);
  assert.ok(String((read.result as any).markdown).includes(phrase), 'every reader can open the document: shown');
  assert.equal((read.result as any).drive, null, 'its drive is not named');
  assert.ok(!text(read).includes(driveName));
  assert.deepEqual(read.withheldDocuments, [], 'no document reference was withheld');
  assert.equal(read.withheld, true, 'the drive name was left out');

  const found = await executeToolCall('search_documents', { query: phrase }, fx.orgId, member, room);
  const rows = (found.result as any).documents as any[];
  assert.deepEqual(rows.map((row) => [row.id, row.drive_name]), [[doc.id, null]], text(found.result));
  assert.ok(!text(found).includes(driveName));
  assert.ok(!text(found.result).includes(drive), 'nor its id');
  assert.equal(found.withheld, true);

  const call: Call = { id: `toolu_m629_drive_${run}`, name: 'read_document', input: { document_id: doc.id } };
  const asked = await askDefty({ asker: member, spaceId: room, content: '@Defty what does the doc say?', calls: [call] });
  assert.equal(asked.reply?.content, `Here is what I found.\n\n_${LEFT_OUT_LINE}_`);

  // In the asker's DM with Defty the drive is named, and nothing is said to be left out.
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  const own = await executeToolCall('read_document', { document_id: doc.id }, fx.orgId, member, dm);
  assert.deepEqual((own.result as any).drive, { id: drive, name: driveName });
  assert.equal(own.withheld, undefined);
});
