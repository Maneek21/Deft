/**
 * The edits of Defty and of agent employees in documents and spreadsheets a
 * guest can open are suggestions, whatever the trust level, the asker's
 * setting or their words (lib/document-edit-landing.ts, rule 4a:
 * `guest_can_open`).
 *
 * - "Can open" is the one access check (visibleDocumentIdSql) for any active
 *   guest of the workspace, the asker included.
 * - It is asked before the write and again inside it; the one inside counts.
 * - A check that fails leaves nothing written.
 * - A person's own AI app edits as their own setting says.
 *
 * The model is a stub (agent-llm's createAgentMessage); the reply worker,
 * the runner, the tools and the approvals run for real against a disposable DB:
 *   pnpm --filter @deft/api test test/defty-guest-document-edits-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToText, yDocToJson } from '@deft/doc-schema';
import { cellKey } from '@deft/sheet-schema';
import { startCollabTestServer, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

process.env.DEFT_SHEETS_ENABLED = 'true';

/** What the model was sent on each call of the run, as JSON. */
const providerCalls: string[] = [];
/** Its instructions on the last call. */
let instructions = '';
let nextResponses: Array<{ content: any[]; stop_reason: string }> = [];
const at = (path: string) => new URL(path, import.meta.url).href;

const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(at('../src/lib/agent-llm.ts'), { namedExports: {
  ...actualLlm,
  createAgentMessage: async (params: { messages: unknown; system: string }) => {
    instructions = params.system;
    providerCalls.push(JSON.stringify(params.messages));
    return { ...(nextResponses.shift() ?? { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }), usage: { input_tokens: 5, output_tokens: 5 } };
  },
} });
// No provider is reached: the action compiler and the verifier fail fast.
mock.module(at('../src/lib/llm.ts'), { namedExports: { ...await import('../src/lib/llm.js'), llm: async () => { throw new Error('no provider in this test'); } } });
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

const { db, closeDb } = await import('../src/lib/db.js');
/** Which of the two checks fails, for the tests of a check that throws: the one before the write, or the one inside it. */
let failingCheck: 'before' | 'inside' | null = null;
let checksAsked = 0;
const actualLanding = await import('../src/lib/document-edit-landing.js') as Record<string, any>;
mock.module(at('../src/lib/document-edit-landing.ts'), { namedExports: {
  ...actualLanding,
  guestCanOpenDocument: async (orgId: string, documentId: string, reader?: unknown) => {
    checksAsked += 1;
    const inside = reader !== undefined && reader !== db;
    if (failingCheck === (inside ? 'inside' : 'before')) throw new Error('the check failed in this test');
    return actualLanding.guestCanOpenDocument(orgId, documentId, ...(reader === undefined ? [] : [reader]));
  },
} });

const { readCurrentDocument } = await import('../src/collab/server.js');
const { readCurrentSheet } = await import('../src/lib/sheets.js');
const { ensureDeftyDm, ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');
const { documentRoutes } = await import('../src/routes/documents.js');
const { ALL_TOOLS } = await import('../src/lib/mcp-tools/index.js');
const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
const { readDocumentForAgent } = await import('../src/lib/agent-document-tools.js');
const { deftyReader, employeeReader } = await import('../src/lib/document-agent-reads.js');
const writeTools = await import('../src/lib/agent-document-write-tools.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let srv: CollabTestServer | undefined;
let employeeId: string;
let employeeSlug: string;

type JSONContent = Parameters<typeof jsonToText>[0];

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('guest-edits', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  srv = await startCollabTestServer(fx);
  await ensureDeftyMembership(fx.orgId);
  const { rows: [employee] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE user_id = $1', [fx.people.agentUser]);
  employeeId = employee.id;
  employeeSlug = employee.slug;
});

after(async () => {
  if (skip) return;
  await srv?.close();
  if (fx) {
    for (const table of ['attention_events', 'attention_items', 'document_suggestions', 'document_user_settings', 'action_receipts', 'agent_action_approvers', 'agent_actions',
      'agent_channel_events', 'agent_plans', 'job_queue', 'messages', 'agent_mcp_call_audit']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const text = (value: unknown) => JSON.stringify(value) ?? '';
const token = (label: string) => `ge${label}${run}`;
const paragraph = (id: string, body: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text: body }] });

// ---------------------------------------------------------------------------
// Places and documents

type Place = { driveId: string; folderId?: string };
type Item = { id: string; kind: 'document' | 'spreadsheet'; b: string };

/** A private room with these members. */
async function insertRoom(members: string[]): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [id, fx.orgId, `guest-edits-${id.slice(0, 6)}`, fx.people.owner]);
  for (const user of members) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  return id;
}

/** A private drive the member manages, opened to `rooms` with edit. */
async function memberDrive(rooms: string[] = []): Promise<string> {
  const driveId = await fx.insertDrive({ kind: 'private', name: `Guest edits ${randomUUID().slice(0, 6)}` });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  for (const space of rooms) await fx.addDriveMember(driveId, { space }, 'edit');
  return driveId;
}

let made = 0;
async function insertItem(kind: Item['kind'], place: Place): Promise<Item> {
  made += 1;
  const prefix = token(`i${made}`);
  if (kind === 'document') {
    const id = await fx.insertDocument({
      ...place, title: `Plan ${made}`, json: { type: 'doc', content: [paragraph(`${prefix}-a`, 'Alpha intro'), paragraph(`${prefix}-b`, 'Beta body')] },
    });
    return { id, kind, b: `${prefix}-b` };
  }
  const created = await answer(HUMAN_TOOLS.document_create!({
    title: `Sheet ${made}`, kind, drive_id: place.driveId, ...(place.folderId ? { folder_id: place.folderId } : {}),
    columns: [{ name: 'Name', type: 'text' }, { name: 'Value', type: 'text' }], initial_rows: [['Alpha', 'Beta body']], idempotency_key: prefix,
  }, personCtx()) as any);
  assert.equal(created.isError, false, created.text);
  return { id: created.content.document_id, kind, b: 'B1' };
}

/** What the edited paragraph or cell says now ("Beta body" at first). */
async function bodyOf(item: Item): Promise<unknown> {
  if (item.kind === 'spreadsheet') {
    const sheet = await readCurrentSheet(fx.orgId, item.id);
    assert.ok(sheet);
    return sheet.snapshot.cells[cellKey(sheet.snapshot.rows[0]!, sheet.snapshot.cols[1]!)];
  }
  const state = await readCurrentDocument(item.id, fx.orgId);
  assert.ok(state, 'the document has a state');
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    const block = (ensureBlockIds(yDocToJson(doc)).content ?? []).find((node) => node.attrs?.id === item.b);
    return block ? jsonToText({ type: 'doc', content: [block] }).trim() : undefined;
  } finally {
    doc.destroy();
  }
}

const editInput = (item: Item, body: string): Record<string, unknown> => ({
  document_id: item.id, summary: 'Tighten the second part',
  ops: item.kind === 'document' ? [{ op: 'replace', block_id: item.b, markdown: body }] : [{ op: 'set_cells', cells: [{ cell: item.b, raw: body }] }],
});

async function setTrust(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  await fx.client.query('UPDATE orgs SET trust_level = $1 WHERE id = $2', [level, fx.orgId]);
}

async function setMode(userId: string, mode: 'direct' | 'suggest' | 'suggest_when_open'): Promise<void> {
  await fx.client.query('DELETE FROM document_user_settings WHERE org_id = $1 AND user_id = $2', [fx.orgId, userId]);
  await fx.client.query('INSERT INTO document_user_settings (id, org_id, user_id, agent_edit_mode) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, userId, mode]);
}

async function editActions(documentId: string): Promise<any[]> {
  return (await fx.client.query(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'edit_document' AND params->>'document_id' = $2 ORDER BY created_at, id`,
    [fx.orgId, documentId])).rows;
}

async function suggestionsOf(documentId: string): Promise<any[]> {
  return (await fx.client.query('SELECT * FROM document_suggestions WHERE org_id = $1 AND document_id = $2 ORDER BY created_at, id', [fx.orgId, documentId])).rows;
}

async function agentVersions(documentId: string): Promise<any[]> {
  return (await fx.client.query(`SELECT id, action_id FROM document_versions WHERE org_id = $1 AND document_id = $2 AND kind = 'agent'`, [fx.orgId, documentId])).rows;
}

// ---------------------------------------------------------------------------
// Asking

type Answer = { isError: boolean; content: any; text: string };
async function answer(result: Promise<{ content: Array<{ text: string }>; isError?: boolean }>): Promise<Answer> {
  const { content, isError } = await result;
  const body = content[0]?.text ?? '';
  let parsed: unknown = body;
  try { parsed = JSON.parse(body); } catch { /* text */ }
  return { isError: isError === true, content: parsed, text: body };
}

function personCtx() {
  return {
    org_id: fx.orgId, user_id: fx.people.member, role: 'member' as const, scopes: ['read:workspace', 'write:workspace'],
    token_id: `guest-edits-person-${run}`, principal_kind: 'human' as const,
  };
}

/** The reply worker answering `content` from `asker` in `spaceId`: the stubbed model makes one edit, then answers. The model's tool result. */
async function askDefty(i: { asker: string; spaceId: string; content: string; item: Item; body: string }): Promise<{ content: any; isError: boolean }> {
  const messageId = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [messageId, fx.orgId, i.spaceId, i.asker, i.content]);
  providerCalls.length = 0;
  const id = `toolu_ge_${randomUUID().slice(0, 8)}`;
  const name = i.item.kind === 'document' ? 'edit_document' : 'write_sheet_cells';
  // Read earlier in the conversation: an edit that replaces words nobody read is refused.
  if (i.item.kind === 'document') await readDocumentForAgent(fx.orgId, i.asker, i.item.id, undefined, deftyReader(i.asker, i.spaceId));
  nextResponses = [
    { content: [{ type: 'tool_use', id, name, input: editInput(i.item, i.body) }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' },
  ];
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 1,
    data: { orgId: fx.orgId, spaceId: i.spaceId, messageId, userId: i.asker, orgName: 'Guest edits', content: i.content } } as any, { io: null } as any);
  for (const call of providerCalls) {
    for (const message of JSON.parse(call) as Array<{ role: string; content: unknown }>) {
      if (message.role !== 'user' || !Array.isArray(message.content)) continue;
      const block = (message.content as Array<Record<string, any>>).find((part) => part.type === 'tool_result' && part.tool_use_id === id);
      if (block) return { content: JSON.parse(String(block.content)), isError: block.is_error === true };
    }
  }
  throw new Error('the model was given no result for its edit');
}

const memberDm = async () => (await ensureDeftyDm(fx.orgId, fx.people.member))!;

/** The edit waits as one suggestion only its asker reviews, and nothing was written. */
async function assertSuggested(item: Item, reply: { content: any; isError: boolean }, label: string): Promise<any> {
  assert.equal(reply.isError, false, `${label}: ${text(reply)}`);
  assert.deepEqual([reply.content.landing, reply.content.reason], ['suggest', 'guest_can_open'], label);
  assert.equal(reply.content.undo, undefined, label);
  assert.equal(await bodyOf(item), 'Beta body', `${label}: nothing changed`);
  assert.deepEqual(await agentVersions(item.id), [], `${label}: no version`);
  const actions = await editActions(item.id);
  assert.deepEqual(actions.map((row) => [row.approval_status, row.executed_at]), [['pending', null]], label);
  const suggestions = await suggestionsOf(item.id);
  assert.deepEqual(suggestions.map((row) => [row.action_id, row.status]), [[actions[0].id, 'pending']], label);
  return suggestions[0];
}

/** Both checks at once: the one before the write, and the one inside it. */
async function landingsOf(item: Item, who: { agentEmployeeId?: string; agentUserId?: string; personOwnCall?: boolean } = {}): Promise<Array<[string, string]>> {
  const { member } = fx.people;
  const decide = item.kind === 'document' ? writeTools.decideDocumentEdit : writeTools.decideSheetEdit;
  if (item.kind === 'document') await readDocumentForAgent(fx.orgId, member, item.id, undefined, deftyReader(member, null));
  const decided = await decide({ orgId: fx.orgId, askerId: member, background: false, input: editInput(item, 'Beta new'), askerMessageText: 'just do it', ...who });
  assert.notEqual(decided.kind, 'refuse', text(decided));
  const before = (decided as { landing: { landing: string; reason: string } }).landing;
  const inside = await db.transaction((tx) => writeTools.chatEditLandingInTx(tx, {
    orgId: fx.orgId, askerId: member, documentId: item.id, params: editInput(item, 'Beta new'), requestOverride: null, askerMessageText: 'just do it', ...who,
  }));
  return [[before.landing, before.reason], [inside.landing, inside.reason]];
}

// ---------------------------------------------------------------------------
// The rule

test('a document or spreadsheet in a room with a guest: Defty suggests at Standard and Autonomous, with either setting, also when the asker says "just do it"', { skip }, async () => {
  const { member, guest } = fx.people;
  const driveId = await memberDrive([await insertRoom([member, guest])]);
  const dm = await memberDm();
  for (const kind of ['document', 'spreadsheet'] as const) {
    for (const trust of ['standard', 'autonomous'] as const) {
      for (const mode of ['direct', 'suggest_when_open'] as const) {
        for (const content of ['Please tighten the second part', 'Tighten the second part, just do it']) {
          await setTrust(trust);
          await setMode(member, mode);
          const item = await insertItem(kind, { driveId });
          const reply = await askDefty({ asker: member, spaceId: dm, content, item, body: 'Beta new' });
          await assertSuggested(item, reply, `${kind} / ${trust} / ${mode} / ${content}`);
        }
      }
    }
  }
});

test('asked in the room itself, with the guest in it, Defty suggests too', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('autonomous');
  await setMode(member, 'direct');
  const room = await insertRoom([member, guest]);
  const driveId = await memberDrive([room]);
  for (const kind of ['document', 'spreadsheet'] as const) {
    const item = await insertItem(kind, { driveId });
    await assertSuggested(item, await askDefty({ asker: member, spaceId: room, content: 'Tighten the second part, just do it', item, body: 'Beta new' }), kind);
  }
});

test('a guest who asks for the edit counts as a guest who can open the document', { skip }, async () => {
  const guest = await fx.addPerson({ role: 'guest' });
  await setTrust('standard');
  await setMode(guest, 'direct');
  const driveId = await memberDrive([await insertRoom([fx.people.member, guest])]);
  const dm = (await ensureDeftyDm(fx.orgId, guest))!;
  const item = await insertItem('document', { driveId });
  await assertSuggested(item, await askDefty({ asker: guest, spaceId: dm, content: 'Tighten the second part, just do it', item, body: 'Beta new' }), 'the asker is a guest');
  // What Defty tells them of it: this one is theirs to review, and nobody can approve anything else in their own chat with it.
  assert.match(instructions, /The person asking is a guest, and no owner or admin of the workspace reads this conversation, so nobody can approve a change you propose here, except a change to a document\. /);
  assert.match(instructions, /A change to a document waits as a suggestion for the guest to review: say so\./);
  // In a room an owner or admin reads, they approve the rest.
  const shared = await insertRoom([fx.people.admin, guest]);
  await askDefty({ asker: guest, spaceId: shared, content: 'Tighten the second part', item: await insertItem('document', { driveId: await memberDrive([shared]) }), body: 'Beta new' });
  assert.match(instructions, /The person asking is a guest\. An owner or admin of the workspace decides on what you propose for them, except a change to a document: /);
  assert.match(instructions, /A change to a document waits as a suggestion for the guest to review: say so, and do not say that an owner or admin has to approve it\./);
});

test('every way a guest can open it counts: a room\'s drive, the drive itself, a room\'s folder, a share with the person, a share with a room', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  for (const kind of ['document', 'spreadsheet'] as const) {
    const room = await insertRoom([member, guest]);
    const ways: Array<[string, () => Promise<Item>]> = [
      ['a room\'s drive', async () => insertItem(kind, { driveId: await memberDrive([room]) })],
      ['the drive itself', async () => {
        const driveId = await memberDrive();
        await fx.addDriveMember(driveId, { user: guest }, 'view');
        return insertItem(kind, { driveId });
      }],
      ['a room\'s folder', async () => {
        const driveId = await memberDrive();
        const folderId = await fx.insertFolder({ driveId });
        await fx.linkFolder(folderId, room, 'view');
        return insertItem(kind, { driveId, folderId });
      }],
      ['a share with the person', async () => {
        const item = await insertItem(kind, { driveId: await memberDrive() });
        await fx.share(item.id, { user: guest }, 'view');
        return item;
      }],
      ['a share with a room', async () => {
        const item = await insertItem(kind, { driveId: await memberDrive() });
        await fx.share(item.id, { space: room }, 'view');
        return item;
      }],
    ];
    for (const [way, make] of ways) {
      assert.deepEqual(await landingsOf(await make()), [['suggest', 'guest_can_open'], ['suggest', 'guest_can_open']], `${kind}: ${way}`);
    }
  }
});

test('with no guest who can open it, the edit goes straight in as before', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const left = await insertRoom([member, guest]);
  const switchedOff = await insertRoom([member, await fx.addPerson({ role: 'guest', active: false })]);
  const withoutGuest = await insertRoom([member]);
  const direct = [['direct', 'request_direct'], ['direct', 'request_direct']];
  for (const kind of ['document', 'spreadsheet'] as const) {
    assert.deepEqual(await landingsOf(await insertItem(kind, { driveId: fx.workspaceDriveId })), direct, `${kind}: the Workspace drive, which gives guests nothing`);
    assert.deepEqual(await landingsOf(await insertItem(kind, { driveId: await memberDrive([withoutGuest]) })), direct, `${kind}: the guest is only in another room`);
    assert.deepEqual(await landingsOf(await insertItem(kind, { driveId: await memberDrive([switchedOff]) })), direct, `${kind}: the guest's membership is off`);
    const item = await insertItem(kind, { driveId: await memberDrive([left]) });
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), left, guest]);
    assert.deepEqual((await landingsOf(item)).map(([landing]) => landing), ['suggest', 'suggest'], `${kind}: while the guest is in the room`);
    await fx.removeSpaceMember(left, guest);
    assert.deepEqual(await landingsOf(item), direct, `${kind}: once the guest has left the room`);
  }
  // Through the whole run: written at once, with its undo.
  for (const kind of ['document', 'spreadsheet'] as const) {
    const item = await insertItem(kind, { driveId: await memberDrive([withoutGuest]) });
    const reply = await askDefty({ asker: member, spaceId: await memberDm(), content: 'Tighten the second part, just do it', item, body: 'Beta new' });
    assert.equal(reply.content.landing, 'direct', text(reply));
    assert.ok(reply.content.undo?.action_id);
    assert.equal(await bodyOf(item), 'Beta new');
  }
});

test('a guest given access after the edit was decided and before it is written: a suggestion, nothing written', { skip }, async (t) => {
  const { member, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  t.after(() => writeTools._setBeforeDirectEditWriteHookForTest(null));
  for (const kind of ['document', 'spreadsheet'] as const) {
    const item = await insertItem(kind, { driveId: await memberDrive() });
    let decidedDirect = false;
    writeTools._setBeforeDirectEditWriteHookForTest(async (documentId: string) => {
      if (documentId !== item.id) return;
      decidedDirect = true;
      await fx.share(item.id, { user: guest }, 'view');
    });
    const reply = await askDefty({ asker: member, spaceId: await memberDm(), content: 'Tighten the second part, just do it', item, body: 'Beta new' });
    writeTools._setBeforeDirectEditWriteHookForTest(null);
    assert.equal(decidedDirect, true, `${kind}: it was decided direct first`);
    await assertSuggested(item, reply, kind);
  }
});

test('the asker accepts the suggestion: written once; until then the guest reads neither its text nor a version of it', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('autonomous');
  await setMode(member, 'direct');
  const driveId = await memberDrive([await insertRoom([member, guest])]);
  for (const kind of ['document', 'spreadsheet'] as const) {
    const item = await insertItem(kind, { driveId });
    const phrase = token(`accept${kind}`);
    const reply = await askDefty({ asker: member, spaceId: await memberDm(), content: 'Tighten the second part, just do it', item, body: phrase });
    const suggestion = await assertSuggested(item, reply, kind);

    const base = `/api/documents/${item.id}`;
    // The status first: an answer that failed for another reason would hide the text too.
    const reads: Array<[string, number]> = [
      [base, 200], [`${base}?content=1`, 200], [`${base}/suggestions`, 200], [`${base}/suggestions/${suggestion.id}`, 403],
      [`${base}/versions`, 403], [`${base}/sheet`, kind === 'spreadsheet' ? 200 : 400],
    ];
    for (const [path, status] of reads) {
      const seen = await fx.request(guest, 'GET', path);
      const answered = await seen.text();
      assert.equal(seen.status, status, `${kind}: ${path}: ${answered}`);
      assert.ok(!answered.includes(phrase), `${kind}: ${path}`);
    }

    const review = await fx.request(member, 'GET', `${base}/suggestions/${suggestion.id}`);
    assert.equal(review.status, 200);
    const { suggestion: { revision } } = await review.json() as { suggestion: { revision: number } };
    const apply = () => fx.request(member, 'POST', `${base}/suggestions/${suggestion.id}/apply`, { block_ids: 'all', revision });
    const applied = await apply();
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.equal(await bodyOf(item), phrase);
    await apply();
    assert.equal(await bodyOf(item), phrase);
    assert.equal((await agentVersions(item.id)).length, 1, `${kind}: written once`);
  }
});

// ---------------------------------------------------------------------------
// Agent employees, over their own connection

const EDIT_TOOL = { document: 'document_edit', spreadsheet: 'sheet_write_cells' } as const;

/** The trust of the workspace and of the employee. */
async function setTrusts(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  await setTrust(level);
  await fx.client.query('UPDATE agent_employees SET trust_level = $1, daily_action_count = 0 WHERE id = $2', [level, employeeId]);
}

/** The employee edits `item`, asked by the member in a message with these words. */
async function askEmployee(item: Item, i: { content?: string; body?: string; trust?: string } = {}): Promise<Answer> {
  const messageId = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [messageId, fx.orgId, fx.spaces.team, fx.people.member, i.content ?? 'Tighten the second part, just do it']);
  const workItemId = randomUUID();
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, $4, $5, 'mention', 'chat_mention', $6::jsonb, 'auto', 'pending')`,
  [workItemId, fx.orgId, fx.people.member, employeeId, messageId, JSON.stringify({ message_id: messageId, space_id: fx.spaces.team })]);
  if (item.kind === 'document') await readDocumentForAgent(fx.orgId, fx.people.agentUser, item.id, undefined, employeeReader(employeeId));
  return answer(ALL_TOOLS[EDIT_TOOL[item.kind]]!({ ...editInput(item, i.body ?? 'Beta new'), work_item_id: workItemId, caller_employee_slug: employeeSlug }, {
    org_id: fx.orgId, employee_id: employeeId, employee_slug: employeeSlug, trust_level: i.trust ?? 'standard', token_id: `guest-edits-employee-${run}`,
    scopes: ['read:modules', 'read:workspace', 'write:workspace'],
  } as any) as any);
}

/** A document or spreadsheet in a drive the employee edits, opened to `rooms`. */
async function employeeItem(kind: Item['kind'], rooms: string[] = []): Promise<Item> {
  const driveId = await memberDrive(rooms);
  await fx.addDriveMember(driveId, { user: fx.people.agentUser }, 'edit');
  return insertItem(kind, { driveId });
}

test('an agent employee suggests too, at Standard and Autonomous, with either setting, also when the asker says "just do it"', { skip }, async () => {
  const { member, guest } = fx.people;
  const room = await insertRoom([member, guest]);
  for (const kind of ['document', 'spreadsheet'] as const) {
    for (const trust of ['standard', 'autonomous'] as const) {
      for (const mode of ['direct', 'suggest_when_open'] as const) {
        for (const content of ['Please tighten the second part', 'Tighten the second part, just do it']) {
          await setTrusts(trust);
          await setMode(member, mode);
          const item = await employeeItem(kind, [room]);
          const suggestion = await assertSuggested(item, await askEmployee(item, { content, trust }), `${kind} / ${trust} / ${mode} / ${content}`);
          assert.deepEqual([suggestion.asker_user_id, suggestion.agent_user_id], [member, fx.people.agentUser]);
        }
      }
    }
    // Conservative is a suggestion everywhere, and still says so.
    await setTrusts('conservative');
    const reply = await askEmployee(await employeeItem(kind, [room]), { trust: 'conservative' });
    assert.deepEqual([reply.content.landing, reply.content.reason], ['suggest', 'conservative_trust'], reply.text);
  }
});

test('for an agent employee every way a guest can open it counts, and with no such guest it edits as before', { skip }, async () => {
  const { member, guest, agentUser } = fx.people;
  const who = { agentEmployeeId: employeeId, agentUserId: agentUser };
  await setTrusts('standard');
  await setMode(member, 'direct');
  const room = await insertRoom([member, guest]);
  for (const kind of ['document', 'spreadsheet'] as const) {
    const ways: Array<[string, () => Promise<Item>]> = [
      ['a room\'s drive', () => employeeItem(kind, [room])],
      ['the drive itself', async () => {
        const driveId = await memberDrive();
        await fx.addDriveMember(driveId, { user: agentUser }, 'edit');
        await fx.addDriveMember(driveId, { user: guest }, 'view');
        return insertItem(kind, { driveId });
      }],
      ['a room\'s folder', async () => {
        const driveId = await memberDrive();
        await fx.addDriveMember(driveId, { user: agentUser }, 'edit');
        const folderId = await fx.insertFolder({ driveId });
        // A room is linked to one folder at most.
        await fx.linkFolder(folderId, await insertRoom([member, guest]), 'view');
        return insertItem(kind, { driveId, folderId });
      }],
      ['a share with the person', async () => {
        const item = await employeeItem(kind);
        await fx.share(item.id, { user: guest }, 'view');
        return item;
      }],
      ['a share with a room', async () => {
        const item = await employeeItem(kind);
        await fx.share(item.id, { space: room }, 'view');
        return item;
      }],
    ];
    for (const [way, make] of ways) {
      assert.deepEqual(await landingsOf(await make(), who), [['suggest', 'guest_can_open'], ['suggest', 'guest_can_open']], `${kind}: ${way}`);
    }
    const item = await employeeItem(kind, [await insertRoom([member])]);
    const reply = await askEmployee(item);
    assert.deepEqual([reply.content.landing, reply.content.reason], ['direct', 'request_direct'], reply.text);
    assert.ok(reply.content.undo?.action_id);
    assert.equal(await bodyOf(item), 'Beta new');
  }
});

test('an agent employee: a guest given access after the edit was decided and before it is written', { skip }, async (t) => {
  const { member, guest } = fx.people;
  await setTrusts('standard');
  await setMode(member, 'direct');
  t.after(() => writeTools._setBeforeDirectEditWriteHookForTest(null));
  for (const kind of ['document', 'spreadsheet'] as const) {
    const item = await employeeItem(kind);
    let decidedDirect = false;
    writeTools._setBeforeDirectEditWriteHookForTest(async (documentId: string) => {
      if (documentId !== item.id) return;
      decidedDirect = true;
      await fx.share(item.id, { user: guest }, 'view');
    });
    const reply = await askEmployee(item);
    writeTools._setBeforeDirectEditWriteHookForTest(null);
    assert.equal(decidedDirect, true, `${kind}: it was decided direct first`);
    await assertSuggested(item, reply, kind);
  }
});

test('a person\'s own AI app edits such a document as their setting says', { skip }, async () => {
  const { member, guest } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const room = await insertRoom([member, guest]);
  for (const kind of ['document', 'spreadsheet'] as const) {
    const own = await insertItem(kind, { driveId: await memberDrive([room]) });
    if (kind === 'document') await HUMAN_TOOLS.document_get!({ document_id: own.id }, personCtx());
    const byPerson = await answer(HUMAN_TOOLS[EDIT_TOOL[kind]]!({ ...editInput(own, 'Beta by the person'), idempotency_key: randomUUID() }, personCtx()) as any);
    assert.deepEqual([byPerson.content.landing, byPerson.content.reason], ['direct', 'mode_direct'], byPerson.text);
    assert.equal(await bodyOf(own), 'Beta by the person');
    assert.deepEqual((await landingsOf(own, { personOwnCall: true })).map(([landing]) => landing), ['direct', 'direct'], kind);
  }
});

test('a check that fails, before the write or inside it, writes nothing', { skip }, async (t) => {
  const { member } = fx.people;
  await setTrust('autonomous');
  await setMode(member, 'direct');
  t.after(() => { failingCheck = null; });
  for (const kind of ['document', 'spreadsheet'] as const) {
    for (const check of ['before', 'inside'] as const) {
      const item = await insertItem(kind, { driveId: await memberDrive() });
      checksAsked = 0;
      failingCheck = check;
      const dm = await memberDm();
      // The run ends there: the model gets no result to go on with, and the asker gets the reply of a run that failed.
      await assert.rejects(askDefty({ asker: member, spaceId: dm, content: 'Tighten the second part, just do it', item, body: 'Beta new' }),
        { message: 'the model was given no result for its edit' });
      failingCheck = null;
      const label = `${kind}, the check ${check} the write`;
      assert.equal(checksAsked, check === 'before' ? 1 : 2, `${label}: stopped at the check that failed`);
      assert.equal(providerCalls.length, 1, label);
      const { rows: [reply] } = await fx.client.query(`SELECT metadata FROM messages WHERE org_id = $1 AND space_id = $2
        AND metadata->>'is_agent_reply' = 'true' ORDER BY created_at DESC LIMIT 1`, [fx.orgId, dm]);
      assert.deepEqual([reply.metadata.model, reply.metadata.document_edits, reply.metadata.pending_actions], ['agent-error', undefined, undefined], label);
      assert.deepEqual(await suggestionsOf(item.id), [], label);
      assert.equal(await bodyOf(item), 'Beta body', label);
      assert.deepEqual(await agentVersions(item.id), [], label);
    }
  }
});
