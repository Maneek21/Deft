/**
 * M8: MCP document tools for people (personal MCP tokens) and outside agents
 * (BYOA employees): document_search, document_get, drive_list,
 * document_create and document_edit (spec 5.7; plan Task M8 with the 25 Nov
 * consult's changes; the M8 dispatch's rulings 1-5).
 *
 * - Public personal writes are unavailable. Exercise landing and contention
 *   directly on the underlying writer, independently of MCP admission.
 * - An employee uses its own grants, never an open drive's default role. Its
 *   document_edit needs a work item (a pending mention or task assignment);
 *   the asker is the work item's requester, the asker's words its source
 *   message only, both need edit, and the trust is the lower of the
 *   workspace's, its own and its credential's. The work item must still
 *   authorize the edit when it is called and inside the write.
 * - An employee whose user another employee shares is refused; a new clone
 *   gets its own user; canHoldDocumentAccessLocked locks an agent's users row.
 * - Consult C1 (a retry decides a refused claim again) and C2 (a busy claim
 *   answers EDIT_TAKEN_OVER without waiting); scopes.
 *
 * Against a disposable DB:
 *   pnpm --filter @deft/api test test/mcp-document-tools-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToText, yDocToJson } from '@deft/doc-schema';
import { startCollabTestServer, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { HUMAN_TOOLS, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS, HUMAN_TOOL_SCOPES, buildHumanToolSchemas } = await import('../src/lib/mcp-tools/human.js');
const { ALL_TOOLS, READ_ONLY_TOOLS, WRITE_TOOLS, toolSchemas } = await import('../src/lib/mcp-tools/index.js');
const { readCurrentDocument, writeDocument, DocumentWriteRefused } = await import('../src/collab/server.js');
const { listVersions } = await import('../src/lib/document-versions.js');
const { canHoldDocumentAccessLocked } = await import('../src/lib/drives.js');
const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
const { documentRoutes } = await import('../src/routes/documents.js');
const { db, closeDb } = await import('../src/lib/db.js');
const { shouldConsumeAgentDailyActionBudget } = await import('../src/lib/agent-tool-policy.js');
/** The module itself, for test seams (RED runs against older code). */
const writeTools = await import('../src/lib/agent-document-write-tools.js') as Record<string, any>;
const { executeAction, executeActionDirect } = await import('../src/lib/agent-actions.js');
const { mcpDocumentEditRequestKey, personEditPath, runMcpDocumentEditCall } = await import('../src/lib/agent-document-write-tools.js');
const { wasReplayed } = await import('../src/lib/mcp-tools/human/idempotency.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let srv: CollabTestServer | undefined;
let employeeId: string;
let employeeSlug: string;
const extraUsers: string[] = [];

type JSONContent = Parameters<typeof jsonToText>[0];
type Answer = { isError: boolean; content: any; text: string };

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('m8', {
    routes: [{ path: '/api/agent-employees', app: agentEmployeeRoutes }, { path: '/api/documents', app: documentRoutes }],
  });
  srv = await startCollabTestServer(fx);
  const { rows: [employee] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE user_id = $1', [fx.people.agentUser]);
  employeeId = employee.id;
  employeeSlug = employee.slug;
});

after(async () => {
  if (skip) return;
  await srv?.close();
  if (fx) {
    const q = (text: string) => fx.client.query(text, [[fx.orgId, fx.otherOrgId]]);
    for (const table of ['attention_events', 'attention_items', 'document_suggestions', 'document_user_settings', 'action_receipts', 'agent_action_approvers',
      'agent_actions', 'agent_channel_events', 'job_queue', 'messages', 'task_activity', 'tasks', 'projects', 'agent_mcp_call_audit', 'mcp_tokens']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`).catch(() => undefined);
    }
    await fx.teardown();
    if (extraUsers.length > 0) {
      const cleanup = new pg.Client({ connectionString: url! });
      await cleanup.connect();
      await cleanup.query('DELETE FROM users WHERE id = ANY($1::text[])', [extraUsers]);
      await cleanup.end();
    }
  }
  await closeDb();
});

const text = (value: unknown) => JSON.stringify(value) ?? '';
const token = (label: string) => `m8${label}${run}`;
const paragraph = (id: string, body: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text: body }] });

async function twoBlocks(driveId: string, prefix: string, title: string): Promise<{ id: string; a: string; b: string }> {
  const a = `${prefix}-a`;
  const b = `${prefix}-b`;
  const id = await fx.insertDocument({ driveId, title, json: { type: 'doc', content: [paragraph(a, 'Alpha intro'), paragraph(b, 'Beta body')] } });
  return { id, a, b };
}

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

async function setEmployeeTrust(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  // Its daily action count too: the file's direct edits are charged to it.
  await fx.client.query('UPDATE agent_employees SET trust_level = $1, daily_action_count = 0 WHERE id = $2', [level, employeeId]);
}

async function setMode(userId: string, mode: 'direct' | 'suggest' | 'suggest_when_open' | null): Promise<void> {
  await fx.client.query('DELETE FROM document_user_settings WHERE org_id = $1 AND user_id = $2', [fx.orgId, userId]);
  if (mode) {
    await fx.client.query('INSERT INTO document_user_settings (id, org_id, user_id, agent_edit_mode) VALUES ($1, $2, $3, $4)',
      [randomUUID(), fx.orgId, userId, mode]);
  }
}

async function postMessage(spaceId: string, userId: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [id, fx.orgId, spaceId, userId, content]);
  return id;
}

/** A chat mention from `asker` to the fixture's employee, queued as the BYOA work item (agent-employee-message's row). */
async function mention(asker: string, content: string): Promise<{ workItemId: string; messageId: string }> {
  const messageId = await postMessage(fx.spaces.team, asker, content);
  const workItemId = randomUUID();
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, $4, $5, 'mention', 'chat_mention', $6::jsonb, 'auto', 'pending')`,
  [workItemId, fx.orgId, asker, employeeId, messageId, JSON.stringify({ message_id: messageId, space_id: fx.spaces.team })]);
  return { workItemId, messageId };
}

function personCtx(userId: string, scopes = ['read:workspace', 'write:workspace']) {
  return { org_id: fx.orgId, user_id: userId, role: 'member' as const, scopes, token_id: `m8-person-${run}`, principal_kind: 'human' as const };
}

function employeeCtx(i: { trust?: 'conservative' | 'standard' | 'autonomous'; scopes?: string[]; tokenId?: string | null; id?: string; slug?: string } = {}) {
  return {
    org_id: fx.orgId, employee_id: i.id ?? employeeId, employee_slug: i.slug ?? employeeSlug, trust_level: i.trust ?? 'standard',
    ...(i.tokenId === null ? {} : { token_id: i.tokenId ?? `m8-employee-${run}` }),
    scopes: i.scopes ?? ['read:modules', 'read:workspace', 'write:workspace'],
  };
}

async function answer(result: Promise<{ content: Array<{ text: string }>; isError?: boolean }>): Promise<Answer> {
  const { content, isError } = await result;
  const body = content[0]?.text ?? '';
  let parsed: unknown = body;
  try { parsed = JSON.parse(body); } catch { /* text */ }
  return { isError: isError === true, content: parsed, text: body };
}

const person = (tool: string, args: Record<string, unknown>, ctx = personCtx(fx.people.member)) => answer(HUMAN_TOOLS[tool]!(args, ctx) as any);
const employee = (tool: string, args: Record<string, unknown>, ctx = employeeCtx()) => answer(ALL_TOOLS[tool]!({ ...args, caller_employee_slug: ctx.employee_slug }, ctx as any) as any);

async function editActions(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'edit_document'
    AND params->>'document_id' = $2 ORDER BY created_at, id`, [fx.orgId, documentId]);
  return rows;
}

async function suggestionsOf(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query('SELECT * FROM document_suggestions WHERE org_id = $1 AND document_id = $2 ORDER BY created_at, id', [fx.orgId, documentId]);
  return rows;
}

async function agentVersions(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT id, created_by, agent_user_id, action_id, edit_details FROM document_versions
    WHERE org_id = $1 AND document_id = $2 AND kind = 'agent' ORDER BY created_at, id`, [fx.orgId, documentId]);
  return rows;
}

const replaceB = (doc: { id: string; b: string }, body: string, extra: Record<string, unknown> = {}) => ({
  document_id: doc.id, ops: [{ op: 'replace', block_id: doc.b, markdown: body }], summary: 'Tighten the second paragraph',
  // Independent writer tests use this key to exercise claim ownership.
  idempotency_key: `m8-${randomUUID()}`, ...extra,
});

/** A private drive with these members. */
async function privateDrive(members: Array<[string, 'view' | 'comment' | 'edit' | 'full']>): Promise<string> {
  const driveId = await fx.insertDrive({ kind: 'private', name: `M8 private ${randomUUID().slice(0, 6)}` });
  for (const [user, role] of members) await fx.addDriveMember(driveId, { user }, role);
  return driveId;
}

// ---------------------------------------------------------------------------
// The brief's tests

const unavailable = { code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.' };

async function effectCounts() {
  const tables = ['agent_actions', 'document_suggestions', 'document_comments', 'native_create_requests',
    'job_queue', 'notifications', 'attention_items', 'action_receipts'];
  return Promise.all(tables.map(async table =>
    (await fx.client.query('SELECT count(*) FROM ' + table + ' WHERE org_id = $1', [fx.orgId])).rows));
}

for (const [name, input] of [
  ['document_edit', { ops: [{ op: 'append', markdown: 'No change' }], summary: 'Append' }],
  ['sheet_write_cells', { ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 42 }] }], summary: 'Set' }],
  ['document_comment', { body_markdown: 'No notice' }],
] as const) {
  test(name + ' refuses scoped personal calls before effects, receipts and delivery', { skip }, async () => {
    const doc = await twoBlocks(fx.workspaceDriveId, token(name), 'Unchanged');
    const snapshot = () => Promise.all([blocks(doc.id), agentVersions(doc.id), effectCounts()]);
    const before = await snapshot();
    const args = { ...input, document_id: doc.id };
    const keyed = { ...args, idempotency_key: 'repeat' };
    const actor = personCtx(fx.people.member);
    for (const ctx of [actor, { ...actor, principal_kind: 'oauth' as const, client_id: 'client', grant_id: 'grant' }]) {
      const calls = [args, keyed, keyed, { ...keyed, mode: 'suggest' }, { ...keyed, mode: 'direct' }];
      await Promise.all(calls.map(async payload => {
        const result = await HUMAN_TOOLS[name]!(payload, ctx);
        assert.deepEqual(result, { isError: true, content: [{ type: 'text', text: JSON.stringify(unavailable) }] });
        assert.equal(wasReplayed(result), false);
      }));
    }
    assert.deepEqual(await snapshot(), before);
  });

  test(name + ' retains personal scope and identity denials', { skip }, async () => {
    const actor = personCtx(fx.people.member);
    const before = await effectCounts();
    for (const [ctx, code] of [
      [{ ...actor, scopes: ['read:workspace'] }, 'SCOPE_MISSING'],
      [{ ...actor, token_id: undefined }, 'FORBIDDEN'],
      [{ ...actor, principal_kind: 'oauth' as const, client_id: 'client' }, 'FORBIDDEN'],
    ] as const) {
      const result = await HUMAN_TOOLS[name]!(input, { ...ctx, scopes: [...ctx.scopes] });
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content[0]!.text).code, code);
      assert.equal(wasReplayed(result), false);
    }
    assert.deepEqual(await effectCounts(), before);
  });
}

// Snapshot the public attempt separately, before installing writer hooks or taking claim locks.
async function assertPublicEditHeld(input: Record<string, unknown>, ctx: ReturnType<typeof personCtx>, attempts = 1) {
  const id = input.document_id;
  assert.equal(typeof id, 'string');
  const snapshot = () => Promise.all([
    fx.client.query('SELECT revision, content_text FROM documents WHERE org_id = ANY($1::text[]) AND id = $2',
      [[fx.orgId, fx.otherOrgId], id]).then(result => result.rows),
    editActions(String(id)), suggestionsOf(String(id)), agentVersions(String(id)), effectCounts(),
    fx.client.query('SELECT * FROM native_create_requests WHERE org_id = $1 ORDER BY id', [ctx.org_id])
      .then(result => result.rows),
  ]);
  const before = await snapshot();
  await Promise.all(Array.from({ length: attempts }, async () => {
    const result = await HUMAN_TOOLS.document_edit!(input, ctx);
    assert.deepEqual(result, { isError: true, content: [{ type: 'text', text: JSON.stringify(unavailable) }] });
    assert.equal(wasReplayed(result), false);
  }));
  assert.deepEqual(await snapshot(), before);
}

// Exercise the actual edit engine and its ownership hooks independently of public tool availability.
async function domainEdit(input: Record<string, unknown>, ctx = personCtx(fx.people.member)): Promise<Answer> {
  const key = mcpDocumentEditRequestKey(ctx.org_id,
    ['person', ctx.user_id, `personal-token:${ctx.token_id}`, String(input.idempotency_key)], input);
  assert.ok(key);
  const outcome = await runMcpDocumentEditCall({
    orgId: ctx.org_id, askerId: ctx.user_id, input, askerMessageText: null, key, path: personEditPath(),
    executeDirect: executeActionDirect, executeExisting: executeAction,
  });
  const actionId = outcome.pending?.existingActionId;
  const content = actionId ? { ...outcome.reply, action_id: actionId } : outcome.reply;
  return { isError: !!outcome.failed, content, text: JSON.stringify(content) };
}

test('the edit engine respects personal settings independently of public MCP', { skip }, async () => {
  const { member } = fx.people;
  const ctx = personCtx(member);
  await setTrust('standard');

  // "Apply straight in": no phrase needed, the call is their own instruction.
  await setMode(member, 'direct');
  const direct = await twoBlocks(fx.workspaceDriveId, token('pdirect'), 'Person direct');
  const body = `Beta ${token('pdbody')}`;
  const appliedInput = replaceB(direct, body);
  await assertPublicEditHeld(appliedInput, ctx);
  const applied = await domainEdit(appliedInput, ctx);
  assert.equal(applied.isError, false, applied.text);
  assert.equal(applied.content.landing, 'direct');
  assert.equal(applied.content.reason, 'mode_direct');
  const [action] = await editActions(direct.id);
  assert.deepEqual(applied.content.undo, { action_id: action.id });
  assert.equal(action.source, 'mcp');
  assert.equal(action.user_id, member);
  assert.equal(action.agent_employee_id, null);
  assert.deepEqual(action.params, { document_id: direct.id, summary: 'Tighten the second paragraph' });
  assert.ok(!text(action).includes(body), 'the action keeps no document text');
  assert.deepEqual(await blocks(direct.id), [[direct.a, 'Alpha intro'], [direct.b, body]]);
  const [version] = await agentVersions(direct.id);
  assert.deepEqual([version.created_by, version.agent_user_id, version.action_id], [member, member, action.id], 'credited to them, at their own request');

  // "Always suggest first": a suggestion only they review, nothing written.
  await setMode(member, 'suggest');
  const suggested = await twoBlocks(fx.workspaceDriveId, token('psuggest'), 'Person suggest');
  const queuedInput = replaceB(suggested, `Beta ${token('psbody')}`);
  await assertPublicEditHeld(queuedInput, ctx);
  const queued = await domainEdit(queuedInput, ctx);
  assert.equal(queued.isError, false, queued.text);
  assert.equal(queued.content.landing, 'suggest');
  assert.equal(queued.content.reason, 'mode_suggest');
  const [pending] = await editActions(suggested.id);
  assert.equal(pending.approval_status, 'pending');
  assert.equal(queued.content.action_id, pending.id);
  const [suggestion] = await suggestionsOf(suggested.id);
  assert.equal(suggestion.asker_user_id, member);
  assert.equal(suggestion.agent_user_id, member);
  assert.deepEqual(await blocks(suggested.id), [[suggested.a, 'Alpha intro'], [suggested.b, 'Beta body']]);
  // They apply it themselves, through the document review.
  const review = await fx.request(member, 'GET', `/api/documents/${suggested.id}/suggestions/${suggestion.id}`);
  assert.equal(review.status, 200, await review.clone().text());
  const revision = ((await review.json()) as any).suggestion.revision;
  const apply = await fx.request(member, 'POST', `/api/documents/${suggested.id}/suggestions/${suggestion.id}/apply`, { block_ids: 'all', revision });
  assert.equal(apply.status, 200, await apply.clone().text());
  assert.equal((await blocks(suggested.id))[1]![1], `Beta ${token('psbody')}`);

  // Their mode "direct" never goes above their setting; "suggest" lowers it.
  const raised = await twoBlocks(fx.workspaceDriveId, token('praise'), 'Person raise');
  const notRaisedInput = replaceB(raised, 'Beta raised', { mode: 'direct' });
  await assertPublicEditHeld(notRaisedInput, ctx);
  const notRaised = await domainEdit(notRaisedInput, ctx);
  assert.equal(notRaised.content.landing, 'suggest', notRaised.text);
  assert.equal(notRaised.content.reason, 'mode_suggest');
  await setMode(member, 'direct');
  const lowered = await twoBlocks(fx.workspaceDriveId, token('plower'), 'Person lower');
  const lowerInput = replaceB(lowered, 'Beta lowered', { mode: 'suggest' });
  await assertPublicEditHeld(lowerInput, ctx);
  const lower = await domainEdit(lowerInput, ctx);
  assert.equal(lower.content.landing, 'suggest', lower.text);
  assert.equal(lower.content.reason, 'request_suggest');

  // Conservative and a suggestions-only drive still apply.
  await setTrust('conservative');
  const conservative = await twoBlocks(fx.workspaceDriveId, token('pcons'), 'Person conservative');
  const consInput = replaceB(conservative, 'Beta conservative');
  await assertPublicEditHeld(consInput, ctx);
  const cons = await domainEdit(consInput, ctx);
  assert.equal(cons.content.reason, 'conservative_trust', cons.text);
  await setTrust('standard');
  const onlySuggest = await privateDrive([[member, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [onlySuggest]);
  const suggestOnly = await twoBlocks(onlySuggest, token('pso'), 'Person suggest-only');
  const soInput = replaceB(suggestOnly, 'Beta suggest-only');
  await assertPublicEditHeld(soInput, ctx);
  const so = await domainEdit(soInput, ctx);
  assert.equal(so.content.reason, 'drive_suggest_only', so.text);

  // A person who can only comment is refused.
  const commentDrive = await privateDrive([[fx.people.member2, 'comment']]);
  const commentOnly = await twoBlocks(commentDrive, token('pcomment'), 'Comment only');
  const commenter = personCtx(fx.people.member2);
  const refusedInput = replaceB(commentOnly, 'Beta');
  await assertPublicEditHeld(refusedInput, commenter);
  const refused = await domainEdit(refusedInput, commenter);
  assert.equal(refused.isError, true);
  assert.equal(refused.content.reason, 'asker_cannot_edit', refused.text);
  assert.equal(refused.content.error, 'You can only comment on this document');
});

test('an employee sees a document only through its own grants, never an open drive\'s default role', { skip }, async () => {
  const word = token('grantword');
  // The open Workspace drive gives members edit by default; the employee gets nothing from it.
  const docId = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Open plan ${word}`, json: { type: 'doc', content: [paragraph('og-a', `Body ${word}`)] } });
  const asMember = await person('document_get', { document_id: docId });
  assert.equal(asMember.isError, false, 'a member reads it through the open drive');
  const hidden = await employee('document_get', { document_id: docId });
  assert.equal(hidden.isError, true);
  assert.equal(hidden.content.code, 'DOCUMENT_NOT_FOUND', hidden.text);
  const searched = await employee('document_search', { query: word });
  assert.equal(searched.isError, false, searched.text);
  assert.deepEqual(searched.content.documents, []);
  const listed = await employee('drive_list', {});
  assert.ok(!listed.content.drives.some((drive: any) => drive.id === fx.workspaceDriveId), 'the open drive is not listed for it');
  const listedOpen = await employee('drive_list', { drive_id: fx.workspaceDriveId });
  assert.equal(listedOpen.content.code, 'DRIVE_NOT_FOUND', listedOpen.text);

  // Shared with its own user: now it reads it, at the share's role.
  await fx.share(docId, { user: fx.people.agentUser }, 'view');
  const shared = await employee('document_get', { document_id: docId });
  assert.equal(shared.isError, false, shared.text);
  assert.equal(shared.content.role, 'view');
  assert.ok(shared.content.markdown.includes(word));
  const found = await employee('document_search', { query: word });
  assert.deepEqual(found.content.documents.map((hit: any) => hit.id), [docId]);

  // A drive it is a member of is listed with its role.
  const drive = await privateDrive([[fx.people.agentUser, 'comment']]);
  const inDrive = await employee('drive_list', {});
  assert.ok(inDrive.content.drives.some((row: any) => row.id === drive && row.role === 'comment'), text(inDrive.content));
});

test('an employee\'s document_edit with a mention from Sam lands by Sam\'s setting and is credited "Sam via {employee}"', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const doc = await twoBlocks(fx.workspaceDriveId, token('samdirect'), 'Sam plan');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const { workItemId, messageId } = await mention(sam, 'Please tighten the second paragraph of the plan');
  const body = `Beta ${token('sambody')}`;
  const edited = await employee('document_edit', replaceB(doc, body, { work_item_id: workItemId }));
  assert.equal(edited.isError, false, edited.text);
  assert.equal(edited.content.landing, 'direct');
  assert.equal(edited.content.reason, 'mode_direct');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, body]]);

  // The action: the employee's, for Sam, bound to the work item (consult change, binding).
  const [action] = await editActions(doc.id);
  assert.equal(action.agent_employee_id, employeeId);
  assert.equal(action.user_id, sam);
  assert.equal(action.source, 'mcp');
  assert.equal(action.message_id, messageId);
  assert.deepEqual(action.params, { document_id: doc.id, summary: 'Tighten the second paragraph', work_item_id: workItemId });
  assert.ok(!text(action).includes(body), 'no document text on the action');

  // Credited: by Sam, made by the employee's own user.
  const [version] = await agentVersions(doc.id);
  assert.deepEqual([version.created_by, version.agent_user_id, version.action_id], [sam, fx.people.agentUser, action.id]);
  const { rows: [names] } = await fx.client.query('SELECT (SELECT name FROM users WHERE id = $1) AS agent, (SELECT name FROM users WHERE id = $2) AS sam',
    [fx.people.agentUser, sam]);
  const listed = await listVersions({ orgId: fx.orgId, userId: sam, documentId: doc.id });
  const credited = listed.versions.find((row) => row.id === version.id);
  assert.equal(credited?.name, `${names.agent}, at ${names.sam}'s request: Tighten the second paragraph`);

  // Sam's setting "always suggest first": a suggestion only Sam reviews.
  await setMode(sam, 'suggest');
  const second = await twoBlocks(fx.workspaceDriveId, token('samsuggest'), 'Sam suggest');
  await fx.share(second.id, { user: fx.people.agentUser }, 'edit');
  const ask = await mention(sam, 'Please tighten it');
  const queued = await employee('document_edit', replaceB(second, 'Beta suggested', { work_item_id: ask.workItemId }));
  assert.equal(queued.content.landing, 'suggest', queued.text);
  assert.equal(queued.content.reason, 'mode_suggest');
  const [suggestion] = await suggestionsOf(second.id);
  assert.deepEqual([suggestion.asker_user_id, suggestion.agent_user_id], [sam, fx.people.agentUser]);

  // Ruling 1: only Sam's own message asks for a direct edit, never the employee's text or arguments.
  const third = await twoBlocks(fx.workspaceDriveId, token('samphrase'), 'Sam phrase');
  await fx.share(third.id, { user: fx.people.agentUser }, 'edit');
  const plain = await mention(sam, 'Please tighten it');
  const smuggled = await employee('document_edit', { ...replaceB(third, 'Beta smuggled', { work_item_id: plain.workItemId, mode: 'direct' }), summary: 'just do it' });
  assert.equal(smuggled.content.landing, 'suggest', smuggled.text);
  assert.equal(smuggled.content.reason, 'request_suggest');
  const fourth = await twoBlocks(fx.workspaceDriveId, token('samjust'), 'Sam just');
  await fx.share(fourth.id, { user: fx.people.agentUser }, 'edit');
  const asked = await mention(sam, 'Tighten the plan, just do it');
  const direct = await employee('document_edit', replaceB(fourth, 'Beta asked', { work_item_id: asked.workItemId }));
  assert.equal(direct.content.landing, 'direct', direct.text);
  assert.equal(direct.content.reason, 'request_direct');

  // Both need edit: an employee that can only view is refused; so is an asker who can't edit.
  const viewOnly = await twoBlocks(fx.workspaceDriveId, token('samview'), 'Sam view');
  await fx.share(viewOnly.id, { user: fx.people.agentUser }, 'view');
  const viewAsk = await mention(sam, 'Please tighten it, just do it');
  const cannot = await employee('document_edit', replaceB(viewOnly, 'Beta', { work_item_id: viewAsk.workItemId }));
  assert.equal(cannot.isError, true);
  assert.equal(cannot.content.reason, 'agent_cannot_edit', cannot.text);
  const theirs = await privateDrive([[fx.people.agentUser, 'edit']]);
  const notSams = await twoBlocks(theirs, token('notsams'), 'Not Sam\'s');
  const notSamsAsk = await mention(sam, 'Please tighten it, just do it');
  const askerCannot = await employee('document_edit', replaceB(notSams, 'Beta', { work_item_id: notSamsAsk.workItemId }));
  assert.equal(askerCannot.content.reason, 'asker_cannot_edit', askerCannot.text);
  assert.deepEqual(await blocks(notSams.id), [[notSams.a, 'Alpha intro'], [notSams.b, 'Beta body']]);
});

test('an employee\'s document_edit without a work item is refused as unprompted', { skip }, async () => {
  await setTrust('autonomous');
  await setEmployeeTrust('autonomous');
  await setMode(fx.people.member, 'direct');
  const doc = await twoBlocks(fx.workspaceDriveId, token('unprompted'), 'Unprompted');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const refused = await employee('document_edit', replaceB(doc, 'Beta unprompted'), employeeCtx({ trust: 'autonomous' }));
  assert.equal(refused.isError, true);
  assert.equal(refused.content.error, 'unprompted: you can comment instead', refused.text);
  assert.equal(refused.content.reason, 'unprompted');
  assert.deepEqual(await editActions(doc.id), [], 'nothing is claimed or queued');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
  // A work item that isn't this employee's pending mention or assignment counts as none.
  const unknown = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: randomUUID() }), employeeCtx({ trust: 'autonomous' }));
  assert.equal(unknown.content.code, 'WORK_ITEM_UNAVAILABLE', unknown.text);
  assert.equal(unknown.content.error, 'unprompted: you can comment instead');
});

test('an employee with Conservative trust only suggests even when the org is Autonomous', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('autonomous');
  await setEmployeeTrust('conservative');
  await setMode(sam, 'direct');
  const doc = await twoBlocks(fx.workspaceDriveId, token('consemp'), 'Conservative employee');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const ask = await mention(sam, 'Please tighten it, just do it');
  // T1: the org and the credential are Autonomous; only the employee's own level is Conservative.
  const result = await employee('document_edit', replaceB(doc, 'Beta conservative', { work_item_id: ask.workItemId }), employeeCtx({ trust: 'autonomous' }));
  assert.equal(result.content.landing, 'suggest', result.text);
  assert.equal(result.content.reason, 'conservative_trust');
  const [pending] = await editActions(doc.id);
  assert.equal(pending?.approval_status, 'pending', 'the suggestion persisted as a pending action');
  const [suggestion] = await suggestionsOf(doc.id);
  assert.equal(suggestion?.action_id, pending.id, 'with its suggestion');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
  assert.deepEqual(await agentVersions(doc.id), [], 'no agent version');
  // The reverse ceiling: the org Conservative, the employee and its credential Autonomous.
  await setTrust('conservative');
  await setEmployeeTrust('autonomous');
  const reverse = await twoBlocks(fx.workspaceDriveId, token('consorg'), 'Conservative workspace');
  await fx.share(reverse.id, { user: fx.people.agentUser }, 'edit');
  const ask3 = await mention(sam, 'Please tighten it, just do it');
  const orgCapped = await employee('document_edit', replaceB(reverse, 'Beta org', { work_item_id: ask3.workItemId }), employeeCtx({ trust: 'autonomous' }));
  assert.equal(orgCapped.content.reason, 'conservative_trust', orgCapped.text);
  assert.deepEqual(await agentVersions(reverse.id), []);
  await setTrust('autonomous');
  // The credential's level is a ceiling too: a Standard employee whose token carried Conservative.
  await setEmployeeTrust('standard');
  const other = await twoBlocks(fx.workspaceDriveId, token('consctx'), 'Conservative credential');
  await fx.share(other.id, { user: fx.people.agentUser }, 'edit');
  const ask2 = await mention(sam, 'Please tighten it, just do it');
  const capped = await employee('document_edit', replaceB(other, 'Beta capped', { work_item_id: ask2.workItemId }), employeeCtx({ trust: 'conservative' }));
  assert.equal(capped.content.reason, 'conservative_trust', capped.text);
});

test('an employee\'s edit is refused once its work item\'s source message is no longer readable', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const doc = await twoBlocks(fx.workspaceDriveId, token('srcgone'), 'Source gone');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const ask = await mention(sam, 'Please tighten it');
  await fx.client.query('UPDATE messages SET is_deleted = true WHERE id = $1', [ask.messageId]);
  const refused = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: ask.workItemId }));
  assert.equal(refused.isError, true);
  assert.equal(refused.content.code, 'WORK_ITEM_UNAVAILABLE', refused.text);
  assert.equal(refused.content.error, 'unprompted: you can comment instead');
  assert.deepEqual(await editActions(doc.id), []);
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
});

// ---------------------------------------------------------------------------
// One per ruling

test('ruling 2: a completed or cancelled work item authorizes nothing, also when it ends during the write', { skip }, async (t) => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const doc = await twoBlocks(fx.workspaceDriveId, token('wicomplete'), 'Completed work');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  // Completed (the runtime's fallback row closed): refused.
  const done = await mention(sam, 'Please tighten it');
  await fx.client.query('UPDATE agent_actions SET approval_status = \'approved\', approved_at = now(), executed_at = now() WHERE id = $1', [done.workItemId]);
  const completed = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: done.workItemId }));
  assert.equal(completed.content.code, 'WORK_ITEM_UNAVAILABLE', completed.text);
  // Pending, but its channel event was cancelled: refused.
  const cancelled = await mention(sam, 'Please tighten it');
  await fx.client.query(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, idempotency_key, payload, status)
    VALUES ($1, $2, $3, 'message.created', 'message', $4, $5, $6, $7::jsonb, 'cancelled')`,
  [randomUUID(), fx.orgId, employeeId, cancelled.messageId, fx.spaces.team, `message:${cancelled.messageId}:employee:${employeeId}`,
    JSON.stringify({ pending_action_id: cancelled.workItemId })]);
  const cancel = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: cancelled.workItemId }));
  assert.equal(cancel.content.code, 'WORK_ITEM_UNAVAILABLE', cancel.text);
  // Completed after the decision, before the write: checked again inside it, nothing written.
  const racing = await mention(sam, 'Please tighten it');
  t.after(() => writeTools._setBeforeDirectEditWriteHookForTest(null));
  writeTools._setBeforeDirectEditWriteHookForTest(async () => {
    await fx.client.query('UPDATE agent_actions SET approval_status = \'approved\', approved_at = now(), executed_at = now() WHERE id = $1', [racing.workItemId]);
  });
  const raced = await employee('document_edit', replaceB(doc, `Beta ${token('raced')}`, { work_item_id: racing.workItemId }));
  writeTools._setBeforeDirectEditWriteHookForTest(null);
  assert.equal(raced.isError, true, raced.text);
  assert.notEqual(raced.content.landing, 'direct');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']], 'nothing written');
  assert.deepEqual(await agentVersions(doc.id), []);
});

test('ruling 3: an employee sharing its user with a clone is refused every document tool; a new clone gets its own user; the users row is locked', { skip }, async (t) => {
  const doc = await twoBlocks(fx.workspaceDriveId, token('clonedoc'), 'Clone doc');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  // A clone made before M8: another employee row on the same user.
  const legacyClone = randomUUID();
  await fx.client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_byoa, runtime_kind, created_by)
    VALUES ($1, $2, $3, 'Agent copy', $4, 'custom', 'Test.', 'standard', true, true, 'custom_mcp', $5)`,
  [legacyClone, fx.orgId, fx.people.agentUser, `legacy-clone-${run}`, fx.people.owner]);
  try {
    const ask = await mention(fx.people.member, 'Please tighten it');
    for (const [tool, args] of [
      ['document_search', { query: 'plan' }], ['document_get', { document_id: doc.id }], ['drive_list', {}],
      ['document_create', { title: 'Nope' }], ['document_edit', replaceB(doc, 'Beta', { work_item_id: ask.workItemId })],
    ] as Array<[string, Record<string, unknown>]>) {
      const refused = await employee(tool, args);
      assert.equal(refused.isError, true, `${tool}: ${refused.text}`);
      assert.equal(refused.content.code, 'SHARED_AGENT_ACCOUNT', `${tool}: ${refused.text}`);
      assert.ok(!/select|insert|agent_employees|\bfrom\b/i.test(refused.content.error), `${tool}: no SQL in ${refused.text}`);
    }
  } finally {
    await fx.client.query('DELETE FROM agent_employees WHERE id = $1', [legacyClone]);
  }
  assert.equal((await employee('document_get', { document_id: doc.id })).isError, false, 'alone on its user again, it reads');

  // A new clone, through the route: its own user and membership, its source's rooms, none of its grants.
  const cloned = await fx.request(fx.people.owner, 'POST', `/api/agent-employees/${employeeId}/clone`, {});
  assert.equal(cloned.status, 201, await cloned.clone().text());
  const cloneId = ((await cloned.json()) as any).employee.id as string;
  const { rows: [clone] } = await fx.client.query('SELECT user_id, slug FROM agent_employees WHERE id = $1', [cloneId]);
  extraUsers.push(clone.user_id);
  t.after(async () => {
    await fx.client.query('DELETE FROM agent_employee_skills WHERE agent_employee_id = $1', [cloneId]);
    await fx.client.query('DELETE FROM agent_employees WHERE id = $1', [cloneId]);
  });
  assert.notEqual(clone.user_id, fx.people.agentUser, 'the clone has its own user');
  const { rows: [cloneUser] } = await fx.client.query('SELECT kind, is_agent, agent_employee_id FROM users WHERE id = $1', [clone.user_id]);
  assert.deepEqual([cloneUser.kind, cloneUser.is_agent, cloneUser.agent_employee_id], ['agent', true, cloneId]);
  const { rows: [membership] } = await fx.client.query('SELECT role, is_active FROM org_members WHERE org_id = $1 AND user_id = $2', [fx.orgId, clone.user_id]);
  assert.deepEqual([membership.role, membership.is_active], ['member', true]);
  const { rows: rooms } = await fx.client.query('SELECT space_id FROM space_members WHERE user_id = $1', [clone.user_id]);
  assert.deepEqual(rooms.map((row) => row.space_id), [fx.spaces.team], 'the source\'s rooms');
  const cloneCtx = employeeCtx({ id: cloneId, slug: clone.slug });
  const cloneRead = await employee('document_get', { document_id: doc.id }, cloneCtx);
  assert.equal(cloneRead.content.code, 'DOCUMENT_NOT_FOUND', `the source's grant doesn't reach the clone: ${cloneRead.text}`);
  assert.equal((await employee('document_get', { document_id: doc.id })).isError, false, 'the source is not refused as shared');

  // canHoldDocumentAccessLocked's locks (the agent's users row FOR SHARE, before the employee join; since fix round 1,
  // I2, a person's account too): proven, mode and order, by T11.
});

test('ruling 4: a retry decides a claim refused before again (C1), and a claim busy in a write answers EDIT_TAKEN_OVER at once (C2)', { skip }, async () => {
  const { member2 } = fx.people;
  await setTrust('standard');
  await setMode(member2, 'direct');
  const driveId = await privateDrive([[member2, 'comment']]);
  const doc = await twoBlocks(driveId, token('c1doc'), 'C1 plan');
  const key = `m8-c1-${run}`;
  const args = replaceB(doc, `Beta ${token('c1body')}`, { idempotency_key: key });
  const ctx = personCtx(member2);
  // C1: refused while they can only comment; given edit, the same request decides again and writes, under the same claim.
  await assertPublicEditHeld(args, ctx);
  const first = await domainEdit(args, ctx);
  assert.equal(first.content.reason, 'asker_cannot_edit', first.text);
  const [claim] = await editActions(doc.id);
  assert.ok(claim.executed_at && claim.error, 'the claim was settled with the refusal');
  await fx.addDriveMember(driveId, { user: member2 }, 'edit');
  await assertPublicEditHeld(args, ctx);
  const retried = await domainEdit(args, ctx);
  assert.equal(retried.isError, false, retried.text);
  assert.equal(retried.content.landing, 'direct');
  const after = await editActions(doc.id);
  assert.equal(after.length, 1, 'the same claim, not a second action');
  assert.equal(after[0].id, claim.id);
  assert.deepEqual(retried.content.undo, { action_id: claim.id });
  assert.equal((await blocks(doc.id))[1]![1], `Beta ${token('c1body')}`);
  // A retry once applied answers it again; it writes nothing more.
  await assertPublicEditHeld(args, ctx);
  const again = await domainEdit(args, ctx);
  assert.equal(again.content.reason, 'already_applied', again.text);
  assert.equal((await agentVersions(doc.id)).length, 1);

  // C2: a refused claim (a block that isn't there), its row held by a write in flight: the retry doesn't wait.
  const busyKey = `m8-c2-${run}`;
  const missing = { document_id: doc.id, ops: [{ op: 'replace', block_id: 'no-such-block', markdown: 'x' }], summary: 'Fix', idempotency_key: busyKey };
  await assertPublicEditHeld(missing, ctx);
  const refused = await domainEdit(missing, ctx);
  assert.equal(refused.content.code, 'BLOCK_NOT_FOUND', refused.text);
  const busyClaim = (await editActions(doc.id)).find((row) => row.id !== claim.id)!;
  await assertPublicEditHeld(missing, ctx);
  const holder = new pg.Client({ connectionString: url! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM agent_actions WHERE id = $1 FOR UPDATE', [busyClaim.id]);
    const started = Date.now();
    const busy = await Promise.race([
      domainEdit(missing, ctx),
      new Promise<Answer>((resolve) => setTimeout(() => resolve({ isError: true, content: { code: 'WAITED' }, text: 'waited' }), 5_000)),
    ]);
    assert.equal(busy.content.code, 'EDIT_TAKEN_OVER', busy.text);
    assert.ok(Date.now() - started < 5_000, 'answered without waiting for the write');
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
  // Released: the retry takes the refused claim over and decides again (still refused, the same claim).
  await assertPublicEditHeld(missing, ctx);
  const decidedAgain = await domainEdit(missing, ctx);
  assert.equal(decidedAgain.content.code, 'BLOCK_NOT_FOUND', decidedAgain.text);
  assert.equal((await editActions(doc.id)).length, 2, 'no new action');
});

test('ruling 5: reads need read:workspace and writes write:workspace; legacy employee credentials are refused', { skip }, async () => {
  const doc = await twoBlocks(fx.workspaceDriveId, token('scopes'), 'Scopes');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  for (const name of ['document_search', 'document_get', 'drive_list']) {
    assert.equal(HUMAN_TOOL_SCOPES[name], 'read:workspace');
    assert.ok(HUMAN_READ_TOOLS.has(name) && typeof READ_ONLY_TOOLS[name] === 'function', name);
  }
  for (const name of ['document_create', 'document_edit']) {
    assert.equal(HUMAN_TOOL_SCOPES[name], 'write:workspace');
    assert.ok(HUMAN_WRITE_TOOLS.has(name) && typeof WRITE_TOOLS[name] === 'function', name);
  }
  const readOnly = personCtx(fx.people.member, ['read:workspace']);
  assert.equal((await person('document_get', { document_id: doc.id }, readOnly)).isError, false);
  const noWrite = await person('document_edit', replaceB(doc, 'Beta'), readOnly);
  assert.equal(noWrite.isError, true);
  assert.equal(noWrite.content.code, 'SCOPE_MISSING');
  assert.match(noWrite.content.error, /Missing MCP scope: write:workspace/);
  for (const actor of [readOnly, await noteWriter(['read:workspace'])]) {
    await assertOptionalRefusal('document_create', { title: 'x' }, actor, {
      code: 'SCOPE_MISSING', error: 'Missing MCP scope: write:workspace. Reconnect with this scope.',
    });
  }
  assert.equal((await person('document_get', { document_id: doc.id }, personCtx(fx.people.member, []))).text, 'Missing MCP scope: read:workspace');
  const employeeReadOnly = employeeCtx({ scopes: ['read:modules', 'read:workspace'] });
  assert.equal((await employee('document_get', { document_id: doc.id }, employeeReadOnly)).isError, false);
  assert.equal((await employee('document_edit', replaceB(doc, 'Beta'), employeeReadOnly)).text, 'Missing MCP scope: write:workspace');
  assert.equal((await employee('document_get', { document_id: doc.id }, employeeCtx({ scopes: ['read:modules'] }))).text, 'Missing MCP scope: read:workspace');
  assert.equal((await employee('document_get', { document_id: doc.id }, employeeCtx({ tokenId: null }))).text,
    'Document tools require a first-class employee MCP token');
});

// ---------------------------------------------------------------------------
// The rest of the surface

const unknownCompletion = { code: 'UNKNOWN_COMPLETION', error: 'Check the original receipt before trying again.' };
const invalidCredential = { code: 'FORBIDDEN', error: 'This connection cannot perform the requested action.' };
const reviewSharing = { code: 'PREVIEW_REQUIRED', error: 'Create a private note and review sharing in Deft.' };

function errorEnvelope(payload: { code: string; error: string }) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

async function optionalWriteState() {
  const rows = async (query: string) => (await fx.client.query(query, [fx.orgId])).rows;
  return Promise.all([
    effectCounts(),
    rows('SELECT id, title, icon, revision, content_text, is_deleted, drive_id, folder_id FROM documents WHERE org_id = $1 ORDER BY id'),
    rows('SELECT id FROM drives WHERE org_id = $1 ORDER BY id'),
    rows('SELECT id FROM doc_folders WHERE org_id = $1 ORDER BY id'),
    rows('SELECT * FROM document_shares WHERE org_id = $1 ORDER BY id'),
    rows('SELECT id FROM document_versions WHERE org_id = $1 ORDER BY id'),
    rows('SELECT * FROM native_create_requests WHERE org_id = $1 ORDER BY id'),
    rows("SELECT id, metadata FROM oauth_audit_events WHERE org_id = $1 AND event = 'mcp_idempotency_result' ORDER BY id"),
  ]);
}

async function assertOptionalRefusal(
  tool: 'document_create' | 'note_update' | 'note_archive' | 'note_create',
  args: Record<string, unknown>, ctx: ReturnType<typeof personCtx>, expected: { code: string; error: string },
) {
  const before = await optionalWriteState();
  const result = await HUMAN_TOOLS[tool]!(args, ctx);
  assert.deepEqual(result, errorEnvelope(expected), tool);
  assert.equal(wasReplayed(result), false);
  assert.deepEqual(await optionalWriteState(), before, tool);
}

test('document_create holds unknown keys, creates privately without a key and reprojects verified receipts', { skip }, async () => {
  const { member } = fx.people;
  const title = `Created ${token('create')}`;
  const key = `m8-create-${run}`;
  const ctx = await noteWriter();
  const input = { title, markdown: '# Heading\n\nBody' };
  const keyed = { ...input, idempotency_key: key };
  await assertOptionalRefusal('document_create', keyed, personCtx(member), invalidCredential);
  await assertOptionalRefusal('document_create', keyed, ctx, unknownCompletion);
  await assertOptionalRefusal('document_create', keyed, ctx, unknownCompletion);

  const result = await HUMAN_TOOLS.document_create!(input, ctx);
  assert.equal(wasReplayed(result), false);
  const made = await answer(Promise.resolve(result));
  assert.equal(made.isError, false, made.text);
  assert.equal(made.content.created, true);
  assert.equal(made.content.title, title);
  const { rows: [created] } = await fx.client.query('SELECT created_by, title FROM documents WHERE id = $1', [made.content.document_id]);
  assert.deepEqual([created.created_by, created.title], [member, title]);
  const read = await person('document_get', { document_id: made.content.document_id }, ctx);
  assert.equal(read.isError, false);
  assert.match(read.content.markdown, /Heading[\s\S]*Body/);
  const { rows: stored } = await fx.client.query(`SELECT metadata FROM oauth_audit_events WHERE org_id = $1 AND event = 'mcp_idempotency_result'
    AND metadata->>'tool_name' = 'document_create'`, [fx.orgId]);
  assert.deepEqual(stored, [], 'no historical success or title stored');

  // Verified replay has its own fixture key. Neither held attempt supplied proof.
  const { createHmac } = await import('node:crypto');
  const { env } = await import('../src/lib/env.js');
  const { mcpIntent } = await import('../src/lib/mcp-intent.js');
  const { writeScope } = await import('../src/lib/mcp-tools/human/idempotency.js');
  const { nativeCreateRequests } = await import('@deft/db/schema');
  const proofKey = key + '-verified';
  const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
  const intent = mcpIntent(secret, writeScope('document_create', proofKey, ctx), input);
  await db.insert(nativeCreateRequests).values({ ...intent, resource_id: made.content.document_id });
  try {
    const before = await optionalWriteState();
    const replay = await HUMAN_TOOLS.document_create!({ ...input, idempotency_key: proofKey }, ctx);
    assert.equal(wasReplayed(replay), true);
    assert.deepEqual(replay, result, 'same authorized document and title');
    assert.deepEqual(await optionalWriteState(), before);
    const receipt = await fx.client.query('SELECT * FROM native_create_requests WHERE org_id = $1 AND id = $2', [fx.orgId, intent.id]);
    assert.equal(receipt.rows.length, 1);
    assert.equal(receipt.rows[0].resource_id, made.content.document_id);
    assert.ok(!text(receipt.rows[0]).includes(title), 'the stored answer keeps no title');
  } finally {
    await fx.client.query('DELETE FROM native_create_requests WHERE org_id = $1 AND id = $2', [fx.orgId, intent.id]);
  }
});

test('employee document_create remains a governed write', { skip }, async () => {

  // An employee: Standard creates it as its own user, in its own My drive; Conservative waits for approval.
  await setEmployeeTrust('standard');
  const mine = await employee('document_create', { title: `Agent doc ${run}` });
  assert.equal(mine.isError, false, mine.text);
  const { rows: [agentDoc] } = await fx.client.query('SELECT d.created_by, dr.kind, dr.owner_user_id FROM documents d JOIN drives dr ON dr.id = d.drive_id WHERE d.id = $1',
    [mine.content.document_id]);
  assert.deepEqual([agentDoc.created_by, agentDoc.kind, agentDoc.owner_user_id], [fx.people.agentUser, 'personal', fx.people.agentUser]);
  await setEmployeeTrust('conservative');
  const waits = await employee('document_create', { title: `Agent draft ${run}` }, employeeCtx({ trust: 'conservative' }));
  assert.equal(waits.content.status, 'queued_for_approval', waits.text);
});

test('the old note tools are deprecated aliases; a person\'s schemas carry no work item; the writer checks an employee and its asker', { skip }, async () => {
  const schemas = buildHumanToolSchemas(toolSchemas as unknown as Array<Record<string, unknown>>);
  const byName = new Map(schemas.map((schema) => [String(schema.name), schema as any]));
  for (const [old, replacement] of [['note_list', 'document_search'], ['note_get', 'document_get'], ['note_create', 'document_create'], ['note_update', 'the Deft app']]) {
    assert.ok(String(byName.get(old!)?.description).startsWith(`Deprecated: use ${replacement}`), old);
  }
  assert.equal(byName.get('document_edit')?.inputSchema?.properties?.work_item_id, undefined);
  assert.ok(byName.get('document_edit')?.inputSchema?.properties?.idempotency_key);
  assert.ok((toolSchemas.find((schema) => schema.name === 'document_edit')?.inputSchema as any)?.properties?.work_item_id, 'an employee schema names the work item');
  // The executor charges a document write once, when it runs: the MCP call itself is not charged again.
  assert.equal(shouldConsumeAgentDailyActionBudget('document_edit'), false);
  assert.equal(shouldConsumeAgentDailyActionBudget('document_create'), false);
  // (The aliases' behaviour and every warning: the fix round 1 test T10.)

  // The one writer: an employee's own user writes for its asker only when both can edit, for an agent edit or a suggestion.
  const doc = await twoBlocks(fx.workspaceDriveId, token('writer'), 'Writer');
  const write = (reason: 'agent_edit' | 'import') => writeDocument({
    orgId: fx.orgId, documentId: doc.id, actor: { kind: 'agent', userId: fx.people.agentUser, askerId: fx.people.member, actionId: randomUUID() },
    reason, mutate: (d) => { d.getXmlFragment('default').push([new Y.XmlElement('paragraph')]); },
  });
  const forbidden = (error: unknown) => error instanceof DocumentWriteRefused && error.code === 'FORBIDDEN';
  await assert.rejects(write('agent_edit'), forbidden, 'the employee has no role on it');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  await write('agent_edit');
  await assert.rejects(write('import'), forbidden, 'only an agent edit or a suggestion');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'view');
  await assert.rejects(write('agent_edit'), forbidden, 'view is not enough');
});

// ---------------------------------------------------------------------------
// Fix round 1 (task review: I1-I7 and T1-T12)

const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
const { issuePersonalMcpToken, issueScopedEmployeeMcpToken } = await import('../src/lib/mcp-token.js');
const { handleAgentEmployeeTask } = await import('../src/workers/handlers/agent-employee-task.js');
const { Hono } = await import('hono');
/** The modules themselves, for constants that may not exist yet (RED runs against older code). */
const suggestionsModule = await import('../src/lib/document-suggestions.js') as Record<string, any>;
const documentTools = await import('../src/lib/mcp-tools/documents.js') as Record<string, any>;
/** Consult fixes: the shared read helper and the REST document route, for their seams. */
const documentReadModule = await import('../src/lib/agent-document-tools.js') as Record<string, any>;
const documentsRouteModule = await import('../src/routes/documents.js') as Record<string, any>;
const { executeToolCall } = await import('../src/lib/agent-context.js');
const { collabTestSeams } = await import('../src/collab/server.js');
const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');

const mcpApp = new Hono();
mcpApp.route('/api/mcp/v1', mcpServerV1Routes);
let rpcId = 0;

/** One tools/call through /api/mcp/v1 with `bearer` (token auth and the real dispatch). */
async function rpc(bearer: string, name: string, args: Record<string, unknown>): Promise<{ status: number; isError: boolean; text: string; result: unknown }> {
  const res = await mcpApp.request('/api/mcp/v1', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json() as any;
  const out = Array.isArray(body?.result?.content) ? body.result.content.map((item: any) => item.text).join('\n') : JSON.stringify(body);
  return { status: res.status, isError: body?.result?.isError === true || Boolean(body?.error), text: out, result: body?.result };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Another connection, its transaction rolled back and closed at the end. */
async function withHolder<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

/** The backend PID of a connection. */
async function backendPid(client: pg.Client): Promise<number> {
  return (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
}

/**
 * Fix round 2 (N2): the backends blocked by `holderPid` (pg_blocking_pids),
 * once there are at least `count` of them, with what each runs. Fails the
 * test when they don't appear within `ms`: a missing wait is never silent.
 *
 * Within one read, a backend's query comes from a status snapshot taken when
 * the read starts, while its wait and pg_blocking_pids are read later, live:
 * a backend may show as blocked while its query is still the statement before
 * (e.g. `begin`). So once enough backends are seen blocked, a second read
 * confirms them. fx.client is autocommit, so each read is its own transaction
 * with a fresh snapshot, taken after they were seen blocked; while the holder
 * holds, each then shows the waiting statement. Don't call this inside BEGIN
 * on fx.client: both reads would share one snapshot.
 */
type BlockedRow = { pid: number; query: string | null; wait_event_type: string | null; blockers: number[] };
async function blockedBy(holderPid: number, count: number, ms = 5_000): Promise<Array<{ pid: number; query: string; blockers: number[] }>> {
  const deadline = Date.now() + ms;
  const read = async () => (await fx.client.query<BlockedRow>(`SELECT pid, query, wait_event_type, pg_blocking_pids(pid) AS blockers
    FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid)) ORDER BY pid`, [holderPid])).rows;
  for (;;) {
    let rows = await read();
    if (rows.length >= count) {
      const seen = new Set(rows.map((row) => row.pid));
      rows = await read();
      if (rows.length >= count && rows.every((row) => seen.has(row.pid) && row.wait_event_type === 'Lock')) {
        return rows.map(({ pid, query, blockers }) => ({ pid, query: query ?? '', blockers }));
      }
    }
    if (Date.now() > deadline) {
      assert.fail(`expected ${count} backend(s) blocked by ${holderPid}, confirmed by a second read; found ${JSON.stringify(rows.map(({ pid, query, wait_event_type }) => ({ pid, query: query == null ? null : query.slice(0, 80), wait_event_type })))}`);
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** Fix round 2 (N1): one row-lock probe, its own statement (autocommit, NOWAIT): 'locked' when it got the lock, 'busy' when held. */
async function probeLock(client: pg.Client, statement: string, values: unknown[]): Promise<'locked' | 'busy'> {
  try {
    await client.query(`${statement} NOWAIT`, values);
    return 'locked';
  } catch (error) {
    if (lockUnavailable(error)) return 'busy';
    throw error;
  }
}

/** The SQLSTATE codes and messages along an error's cause chain (Drizzle wraps the driver's error as `cause`). */
function errorChain(error: unknown): { codes: string[]; messages: string } {
  const codes: string[] = [];
  let messages = '';
  for (let current: any = error, depth = 0; current && depth < 6; current = current.cause, depth += 1) {
    if (typeof current.code === 'string') codes.push(current.code);
    messages += ` ${String(current.message ?? '')}`;
  }
  return { codes, messages };
}

const lockUnavailable = (error: unknown) => {
  const { codes, messages } = errorChain(error);
  return codes.includes('55P03') || /could not obtain lock|lock timeout/i.test(messages);
};

/** Fix round 3 (R3): `promise` within `ms`, or the test fails naming `what`; the bound's timer never keeps the run alive. */
async function within<T>(promise: Promise<T>, what: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new assert.AssertionError({ message: `${what}: not within ${ms} ms` })), ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fix round 3 (R3): runs `body`, then always `teardown` (every hook released
 * and reset, every started call settled), itself bounded. The body's failure
 * is the one reported; a teardown that fails or hangs fails the test too.
 */
async function withTeardown(what: string, body: () => Promise<void>, teardown: () => Promise<unknown>): Promise<void> {
  let failure: unknown = null;
  try {
    await body();
  } catch (error) {
    failure = error;
  }
  try {
    await within(teardown(), `${what}: teardown`, 15_000);
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
}

async function revisionOf(documentId: string): Promise<number> {
  const { rows: [row] } = await fx.client.query('SELECT revision FROM documents WHERE id = $1', [documentId]);
  return row.revision;
}

async function privateRoom(members: string[]): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, `m8-room-${id.slice(0, 6)}`, 'private', fx.people.owner]);
  for (const user of members) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  return id;
}

/** A mention from `asker` in `spaceId` to `toEmployee`, queued as its work item. */
async function mentionIn(spaceId: string, asker: string, content: string, toEmployee = employeeId): Promise<{ workItemId: string; messageId: string }> {
  const messageId = await postMessage(spaceId, asker, content);
  const workItemId = randomUUID();
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, $4, $5, 'mention', 'chat_mention', $6::jsonb, 'auto', 'pending')`,
  [workItemId, fx.orgId, asker, toEmployee, messageId, JSON.stringify({ message_id: messageId, space_id: spaceId })]);
  return { workItemId, messageId };
}

/** An employee's edit for Sam left as a suggestion (Sam's setting "always suggest first"). */
async function employeeSuggestion(label: string) {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'suggest');
  const doc = await twoBlocks(fx.workspaceDriveId, token(label), `Suggested ${label}`);
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const ask = await mention(sam, 'Please tighten the second paragraph');
  const body = `Beta ${token(`${label}body`)}`;
  const queued = await employee('document_edit', replaceB(doc, body, { work_item_id: ask.workItemId }));
  assert.equal(queued.content.landing, 'suggest', queued.text);
  const [action] = await editActions(doc.id);
  const [suggestion] = await suggestionsOf(doc.id);
  assert.ok(action && suggestion, 'an action and its suggestion');
  return { doc, action, suggestion, ask, body };
}

/** Sam applies the whole suggestion through the document review. */
async function applyAsSam(documentId: string, suggestionId: string): Promise<Response> {
  const review = await fx.request(fx.people.member, 'GET', `/api/documents/${documentId}/suggestions/${suggestionId}`);
  assert.equal(review.status, 200, await review.clone().text());
  const revision = ((await review.json()) as any).suggestion.revision;
  return fx.request(fx.people.member, 'POST', `/api/documents/${documentId}/suggestions/${suggestionId}/apply`, { block_ids: 'all', revision });
}

const complete = (workItemId: string) => fx.client.query(
  `UPDATE agent_actions SET approval_status = 'approved', approved_at = now(), executed_at = now(), result = '{"work_outcome":"completed"}'::jsonb WHERE id = $1`, [workItemId]);
const cancel = (workItemId: string) => fx.client.query(`UPDATE agent_actions SET approval_status = 'expired' WHERE id = $1`, [workItemId]);
/** Consult confirm C1: an explicit cancellation of a work item, a rejection or an outcome of cancelled. */
const reject = (workItemId: string) => fx.client.query(`UPDATE agent_actions SET approval_status = 'rejected' WHERE id = $1`, [workItemId]);
const cancelOutcome = (workItemId: string) => fx.client.query(
  `UPDATE agent_actions SET approval_status = 'approved', approved_at = now(), executed_at = now(), result = '{"work_outcome":"cancelled"}'::jsonb WHERE id = $1`, [workItemId]);

/** The work item's Agent Channel event (its delivery), with `status`. */
async function workItemEvent(ask: { workItemId: string; messageId: string }, status: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, idempotency_key, payload, status)
    VALUES ($1, $2, $3, 'message.created', 'message', $4, $5, $6, $7::jsonb, $8)`,
  [id, fx.orgId, employeeId, ask.messageId, fx.spaces.team, `message:${ask.messageId}:employee:${employeeId}`,
    JSON.stringify({ pending_action_id: ask.workItemId }), status]);
  return id;
}

test('fix round 1 (I1 a): a work item completed or cancelled while the employee\'s suggestion is made leaves none', { skip }, async (t) => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'suggest');
  t.after(() => writeTools._setDirectEditRecheckHookForTest(null));
  for (const [label, end] of [['done', complete], ['gone', cancel]] as const) {
    const doc = await twoBlocks(fx.workspaceDriveId, token(`i1a${label}`), `Ends ${label}`);
    await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
    const ask = await mention(sam, 'Please tighten the second paragraph');
    // Inside the suggestion's own transaction, before its checks: the work item ends.
    writeTools._setDirectEditRecheckHookForTest(async () => { writeTools._setDirectEditRecheckHookForTest(null); await end(ask.workItemId); });
    const result = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: ask.workItemId }));
    writeTools._setDirectEditRecheckHookForTest(null);
    assert.equal(result.isError, true, `${label}: ${result.text}`);
    assert.equal(result.content.landing, 'refuse', `${label}: ${result.text}`);
    assert.deepEqual(await suggestionsOf(doc.id), [], `${label}: no suggestion`);
    const actions = await editActions(doc.id);
    assert.ok(actions.every((action) => action.approval_status !== 'pending'), `${label}: nothing waits for review`);
    assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
  }
});

test('fix round 1 (I1 b): an employee\'s suggestion applies after its work item completes, never after it is cancelled', { skip }, async () => {
  // Completed: the employee's turn ended; Sam's own approval applies it.
  const done = await employeeSuggestion('i1bdone');
  await complete(done.ask.workItemId);
  const applied = await applyAsSam(done.doc.id, done.suggestion.id);
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await blocks(done.doc.id))[1]![1], done.body);

  // Cancelled explicitly (rejected, closed with the outcome cancelled, or its channel event cancelled): refused, the
  // suggestion cancelled, nothing written. (Consult confirm C1: the attention sweep's TTL expiry is not one.)
  for (const how of ['rejected', 'outcome', 'event'] as const) {
    const gone = await employeeSuggestion(`i1b${how}`);
    const revision = await revisionOf(gone.doc.id);
    if (how === 'rejected') await reject(gone.ask.workItemId);
    else if (how === 'outcome') await cancelOutcome(gone.ask.workItemId);
    else await workItemEvent(gone.ask, 'cancelled');
    const refused = await applyAsSam(gone.doc.id, gone.suggestion.id);
    assert.notEqual(refused.status, 200, `${how}: ${await refused.clone().text()}`);
    const [action] = await editActions(gone.doc.id);
    const recorded = JSON.parse(action.error);
    assert.equal(recorded.error, suggestionsModule.SUGGESTION_WORK_ITEM_CANCELLED_REASON ?? 'the work-item reason', how);
    assert.equal(recorded.result, null, how);
    const [suggestion] = await suggestionsOf(gone.doc.id);
    assert.equal(suggestion.status, 'cancelled', how);
    assert.deepEqual(await blocks(gone.doc.id), [[gone.doc.a, 'Alpha intro'], [gone.doc.b, 'Beta body']], how);
    assert.equal(await revisionOf(gone.doc.id), revision, how);
  }
});

test('fix round 1 (I2): an employee creating in its My drive and its management take account, then membership: no deadlock', { skip }, async () => {
  const agent = fx.people.agentUser;
  await withHolder(async (holder) => {
    // Agent management's order: the account, then the membership (lib/agent-management.ts).
    const holderPid = await backendPid(holder);
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [agent]);
    const creating = createDocumentFromParamsSafe(agent, `Cycle ${run}`);
    // Fix round 2 (N2): the create is blocked by this transaction, at the account lock, holding nothing on org_members.
    const [create] = await blockedBy(holderPid, 1);
    assert.deepEqual(create!.blockers, [holderPid], 'blocked by management only');
    assert.match(create!.query, /locked_account/, 'waiting at the account lock');
    const { rows: [membershipLocks] } = await fx.client.query(`SELECT count(*)::int AS n FROM pg_locks
      WHERE pid = $1 AND relation = 'org_members'::regclass`, [create!.pid]);
    assert.equal(membershipLocks.n, 0, 'it has not asked for the membership yet');
    let managed: unknown = null;
    try {
      // Management now asks for the membership: free at once (NOWAIT), as nobody holds it.
      await holder.query('SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 FOR NO KEY UPDATE NOWAIT', [fx.orgId, agent]);
    } catch (error) {
      managed = error;
    }
    await holder.query(managed ? 'ROLLBACK' : 'COMMIT');
    const created = await creating;
    assert.equal(managed, null, `management got the membership: ${String((managed as any)?.message ?? '')}`);
    assert.equal(created.error, null, `the create finished: ${created.error}`);
  });
});

/** createDocumentFromParams as `creatorId`, its error (if any) kept rather than thrown. */
async function createDocumentFromParamsSafe(creatorId: string, title: string): Promise<{ error: string | null }> {
  try {
    const created = await writeTools.createDocumentFromParams({ orgId: fx.orgId, creatorId, params: { title } });
    return { error: created.ok ? null : created.error };
  } catch (error) {
    return { error: String((error as any)?.cause?.message ?? (error as any)?.message ?? error) };
  }
}

test('fix round 1 (T11, fix round 2 N1): the grant check share-locks account, membership and employee, in that order', { skip }, async () => {
  const { agentUser, member } = fx.people;
  const accountSql = 'SELECT 1 FROM users WHERE id = $1';
  const membershipSql = 'SELECT 1 FROM org_members WHERE org_id = $2 AND user_id = $1';
  const employeeSql = 'SELECT 1 FROM agent_employees WHERE id = $1';
  // The modes: with the check's transaction open, another share-locker gets through and FOR UPDATE doesn't.
  for (const userId of [agentUser, member]) {
    const held = deferred();
    const release = deferred();
    const holding = db.transaction(async (tx) => {
      const holds = await canHoldDocumentAccessLocked(tx, fx.orgId, userId);
      held.resolve();
      await release.promise;
      return holds;
    });
    let holds: unknown;
    try {
      await Promise.race([held.promise, holding]);
      await withHolder(async (client) => {
        assert.equal(await probeLock(client, `${accountSql} FOR SHARE`, [userId]), 'locked', `${userId}: account shared`);
        assert.equal(await probeLock(client, `${accountSql} FOR UPDATE`, [userId]), 'busy', `${userId}: account held`);
        assert.equal(await probeLock(client, `${membershipSql} FOR SHARE`, [userId, fx.orgId]), 'locked', `${userId}: membership shared`);
        assert.equal(await probeLock(client, `${membershipSql} FOR UPDATE`, [userId, fx.orgId]), 'busy', `${userId}: membership held`);
        if (userId === agentUser) {
          assert.equal(await probeLock(client, `${employeeSql} FOR SHARE`, [employeeId]), 'locked', 'employee shared');
          assert.equal(await probeLock(client, `${employeeSql} FOR UPDATE`, [employeeId]), 'busy', 'employee held');
        }
      });
    } finally {
      // Fix round 3 (R1): released and settled here, so a failed probe never leaves the check's transaction open.
      release.resolve();
      holds = await holding.catch((error: unknown) => error);
    }
    assert.equal(holds, true);
  }

  // The order, step by step: with each row held elsewhere, the check is blocked first by the account holder only,
  // then (the account released) by the membership holder only, then by the employee holder only.
  const holders: pg.Client[] = [];
  let checking: Promise<unknown> | null = null;
  try {
    const hold = async (statement: string, values: unknown[]) => {
      const client = new pg.Client({ connectionString: url! });
      await client.connect();
      holders.push(client);
      await client.query('BEGIN');
      await client.query(`${statement} FOR UPDATE`, values);
      return { client, pid: await backendPid(client) };
    };
    const account = await hold(accountSql, [agentUser]);
    const membership = await hold(membershipSql, [agentUser, fx.orgId]);
    const employee = await hold(employeeSql, [employeeId]);
    checking = db.transaction((tx) => canHoldDocumentAccessLocked(tx, fx.orgId, agentUser)).catch((error) => error);
    const [first] = await blockedBy(account.pid, 1);
    assert.deepEqual(first!.blockers, [account.pid], 'first: the account, before membership and employee');
    await account.client.query('ROLLBACK');
    const [second] = await blockedBy(membership.pid, 1);
    assert.equal(second!.pid, first!.pid);
    assert.deepEqual(second!.blockers, [membership.pid], 'then the membership, before the employee');
    await withHolder(async (client) => {
      assert.equal(await probeLock(client, `${accountSql} FOR UPDATE`, [agentUser]), 'busy', 'the account is held by the check now');
    });
    await membership.client.query('ROLLBACK');
    const [third] = await blockedBy(employee.pid, 1);
    assert.equal(third!.pid, first!.pid);
    assert.deepEqual(third!.blockers, [employee.pid], 'then the employee');
    await withHolder(async (client) => {
      assert.equal(await probeLock(client, `${membershipSql} FOR UPDATE`, [agentUser, fx.orgId]), 'busy', 'the membership is held by the check now');
    });
    await employee.client.query('ROLLBACK');
    assert.equal(await checking, true);
  } finally {
    for (const client of holders) {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(() => undefined);
    }
    if (checking) await checking;
  }
});

test('fix round 1 (I3): a refusal found inside the write is recorded as one, and a retry after access returns lands', { skip }, async (t) => {
  const { member2 } = fx.people;
  await setTrust('standard');
  await setMode(member2, 'direct');
  const driveId = await privateDrive([[member2, 'edit']]);
  const doc = await twoBlocks(driveId, token('i3doc'), 'Write-time refusal');
  const args = replaceB(doc, `Beta ${token('i3body')}`, { idempotency_key: `m8-i3-${run}` });
  const ctx = personCtx(member2);
  await assertPublicEditHeld(args, ctx);
  t.after(() => writeTools._setBeforeDirectEditWriteHookForTest(null));
  // Decided direct; before the write, member2 drops to comment: the writer refuses, decided again: a refusal.
  writeTools._setBeforeDirectEditWriteHookForTest(async () => {
    writeTools._setBeforeDirectEditWriteHookForTest(null);
    await fx.addDriveMember(driveId, { user: member2 }, 'comment');
  });
  const refused = await domainEdit(args, ctx);
  writeTools._setBeforeDirectEditWriteHookForTest(null);
  await assertPublicEditHeld(args, ctx);
  assert.equal(refused.isError, true, refused.text);
  assert.equal(refused.content.landing, 'refuse', refused.text);
  assert.equal(refused.content.reason, 'asker_cannot_edit');
  const [claim] = await editActions(doc.id);
  assert.equal(claim.result?.landing, 'refuse', 'recorded as a refusal, as one decided before the write');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
  // Access back: the same request decides again and lands, under the same claim.
  await fx.addDriveMember(driveId, { user: member2 }, 'edit');
  await assertPublicEditHeld(args, ctx);
  const retried = await domainEdit(args, ctx);
  assert.equal(retried.content.landing, 'direct', retried.text);
  assert.deepEqual(retried.content.undo, { action_id: claim.id });
  assert.equal((await editActions(doc.id)).length, 1);
  assert.equal((await blocks(doc.id))[1]![1], `Beta ${token('i3body')}`);
});

test('I4: note content is held while the independent writer respects the suggest-only drive', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const driveId = await privateDrive([[member, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [driveId]);
  const doc = await twoBlocks(driveId, token('i4doc'), 'Suggest-only note');
  const content = '<p>Rewritten by note_update</p>';
  const key = `m8-i4-${run}`;
  const ctx = await noteWriter();
  await assertOptionalRefusal('note_update', { note_id: doc.id, content, idempotency_key: key }, personCtx(member), invalidCredential);
  await assertContentHeld(ctx, doc.id, content, key);
  await assertContentHeld(ctx, doc.id, content);
  assert.deepEqual(await suggestionsOf(doc.id), []);

  const updated = await domainEdit(replaceB(doc, 'Rewritten by note_update'), ctx);
  assert.equal(updated.isError, false, updated.text);
  assert.equal(updated.content.landing, 'suggest');
  assert.equal(updated.content.reason, 'drive_suggest_only');
  assert.equal((await agentVersions(doc.id)).length, 0, 'nothing changed yet');
  const [suggestion] = await suggestionsOf(doc.id);
  assert.equal(suggestion?.asker_user_id, member, 'a suggestion they review');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
});

test('I5: keyless personal edit is unavailable and an employee retry is the same request', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const doc = await twoBlocks(fx.workspaceDriveId, token('i5doc'), 'Keyed');
  const { idempotency_key: _dropped, ...unkeyed } = replaceB(doc, 'Beta unkeyed');
  const refused = await person('document_edit', unkeyed);
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.content, unavailable);
  assert.ok(!/select|insert|agent_actions/i.test(refused.text), 'no SQL');
  assert.deepEqual(await editActions(doc.id), [], 'nothing claimed or written');
  const schema = buildHumanToolSchemas(toolSchemas as unknown as Array<Record<string, unknown>>).find((row) => row.name === 'document_edit') as any;
  assert.ok(schema.inputSchema.required.includes('idempotency_key'), 'the schema requires it');

  // An employee's request is its work item, document and operations: a retry answers the first edit.
  await setEmployeeTrust('standard');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const ask = await mention(member, 'Please add a closing line');
  const call = { document_id: doc.id, ops: [{ op: 'append', markdown: `Gamma ${token('i5append')}` }], summary: 'Close it', work_item_id: ask.workItemId };
  const first = await employee('document_edit', call);
  const again = await employee('document_edit', call);
  assert.equal(first.content.landing, 'direct', first.text);
  assert.equal(again.content.reason, 'already_applied', again.text);
  assert.deepEqual(again.content.undo, first.content.undo);
  assert.equal((await editActions(doc.id)).length, 1);
  assert.equal((await blocks(doc.id)).filter(([, body]) => body === `Gamma ${token('i5append')}`).length, 1, 'appended once');
});

test('fix round 1 (I6, T5): approving after the employee loses edit is refused, naming the agent; nothing changes', { skip }, async () => {
  const lost = await employeeSuggestion('t5');
  await fx.share(lost.doc.id, { user: fx.people.agentUser }, 'view');
  const revision = await revisionOf(lost.doc.id);
  const refused = await applyAsSam(lost.doc.id, lost.suggestion.id);
  assert.notEqual(refused.status, 200, await refused.clone().text());
  const [action] = await editActions(lost.doc.id);
  const recorded = JSON.parse(action.error);
  assert.equal(recorded.error, suggestionsModule.SUGGESTION_AGENT_ACCESS_LOST_REASON ?? 'the agent-access reason');
  assert.equal(recorded.result, null);
  assert.ok(!String(recorded.error).includes('person who asked'), 'it doesn\'t blame the asker');
  assert.deepEqual(await blocks(lost.doc.id), [[lost.doc.a, 'Alpha intro'], [lost.doc.b, 'Beta body']]);
  assert.equal(await revisionOf(lost.doc.id), revision);
  assert.deepEqual(await agentVersions(lost.doc.id), []);
});

test('fix round 1 (T2): the source room must stay readable by the employee and by the asker', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  for (const leaver of [fx.people.agentUser, sam]) {
    const room = await privateRoom([sam, fx.people.agentUser]);
    const doc = await twoBlocks(fx.workspaceDriveId, token(`t2${leaver.slice(0, 4)}`), 'Private ask');
    await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
    const ask = await mentionIn(room, sam, 'Please tighten it, just do it');
    await fx.removeSpaceMember(room, leaver);
    const refused = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: ask.workItemId }));
    assert.equal(refused.content.code, 'WORK_ITEM_UNAVAILABLE', refused.text);
    assert.deepEqual(await editActions(doc.id), []);
    assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
  }
});

test('fix round 1 (T3): a work item addressed to another employee authorizes nothing', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const otherEmployee = randomUUID();
  const otherUser = await fx.addPerson({ kind: 'agent', agentEmployeeId: otherEmployee });
  await fx.client.query(`UPDATE agent_employees SET trust_level = 'standard' WHERE id = $1`, [otherEmployee]);
  const doc = await twoBlocks(fx.workspaceDriveId, token('t3doc'), 'Someone else\'s ask');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  await fx.share(doc.id, { user: otherUser }, 'edit');
  const theirs = await mentionIn(fx.spaces.team, sam, 'Please tighten it, just do it', otherEmployee);
  const refused = await employee('document_edit', replaceB(doc, 'Beta', { work_item_id: theirs.workItemId }));
  assert.equal(refused.content.code, 'WORK_ITEM_UNAVAILABLE', refused.text);
  assert.deepEqual(await editActions(doc.id), []);
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
});

test('fix round 1 (T4): another workspace\'s document is not found, as a missing one is, and stays unchanged', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const foreignDrive = randomUUID();
  await fx.client.query(`INSERT INTO drives (id, org_id, name, kind, default_role, created_by) VALUES ($1, $2, 'Foreign', 'open', 'edit', $3)`,
    [foreignDrive, fx.otherOrgId, fx.people.outsider]);
  const secret = token('foreignsecret');
  const foreign = await fx.insertDocument({ driveId: foreignDrive, title: `Foreign ${secret}`, json: { type: 'doc', content: [paragraph('fx-a', `Body ${secret}`), paragraph('fx-b', 'Beta body')] } });
  const missing = randomUUID();
  const revision = await revisionOf(foreign);
  assert.deepEqual((await person('document_get', { document_id: foreign })).content, (await person('document_get', { document_id: missing })).content);
  const foreignGet = await employee('document_get', { document_id: foreign });
  assert.deepEqual(foreignGet.content, (await employee('document_get', { document_id: missing })).content);
  assert.ok(!foreignGet.text.includes(secret));
  const ask = await mention(sam, 'Please tighten it, just do it');
  const edit = (documentId: string) => employee('document_edit', { document_id: documentId, ops: [{ op: 'replace', block_id: 'fx-b', markdown: 'Changed' }], summary: 'Fix', work_item_id: ask.workItemId });
  const foreignEdit = await edit(foreign);
  const missingEdit = await edit(missing);
  assert.equal(foreignEdit.isError, true);
  assert.deepEqual(foreignEdit.content, missingEdit.content, 'the same not-found');
  assert.ok(!foreignEdit.text.includes(secret));
  const ctx = personCtx(fx.people.member);
  for (const document_id of [foreign, missing]) {
    await assertPublicEditHeld({ document_id, ops: [{ op: 'replace', block_id: 'fx-b', markdown: 'Changed' }],
      summary: 'Fix', idempotency_key: `m8-t4-${run}` }, ctx);
  }
  const { rows: [after] } = await fx.client.query('SELECT revision, content_text FROM documents WHERE id = $1', [foreign]);
  assert.equal(after.revision, revision);
  assert.ok(String(after.content_text).includes('Beta body') && !String(after.content_text).includes('Changed'));
});

test('fix round 1 (T6): read-only tokens through /api/mcp/v1 are refused document_create and document_edit, writing nothing', { skip }, async () => {
  const { member } = fx.people;
  const doc = await twoBlocks(fx.workspaceDriveId, token('t6doc'), 'Read-only tokens');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const personToken = await issuePersonalMcpToken({ orgId: fx.orgId, userId: member, name: 'M8 read-only', scopes: ['read:workspace'], createdBy: member });
  const employeeToken = await issueScopedEmployeeMcpToken({ orgId: fx.orgId, employeeId, resourceScopes: ['read:workspace'], bcryptRounds: 4 });
  const ask = await mention(member, 'Please tighten it');
  const counts = async () => (await fx.client.query(`SELECT (SELECT count(*)::int FROM documents WHERE org_id = $1) AS documents,
    (SELECT count(*)::int FROM agent_actions WHERE org_id = $1 AND action IN ('edit_document', 'create_document')) AS actions`, [fx.orgId])).rows[0];
  const before = await counts();
  for (const bearer of [personToken.raw, employeeToken.raw]) {
    const read = await rpc(bearer, 'document_get', { document_id: doc.id });
    assert.equal(read.isError, false, `the read scope reads: ${read.text}`);
    const created = await rpc(bearer, 'document_create', { title: `Nope ${run}`, idempotency_key: `m8-t6c-${run}` });
    assert.equal(created.isError, true);
    assert.match(created.text, /Missing MCP scope: write:workspace/);
    const edited = await rpc(bearer, 'document_edit', { ...replaceB(doc, 'Beta'), work_item_id: ask.workItemId });
    assert.equal(edited.isError, true);
    assert.match(edited.text, /Missing MCP scope: write:workspace/);
  }
  assert.deepEqual(await counts(), before, 'no document or action was made');
});

test('fix round 1 (T7): C2 under contention: a call behind a write in flight answers EDIT_TAKEN_OVER at once; of two calls queued on the claim lock, the one displaced answers while the other writes; one claim, one version', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const ctx = personCtx(member);
  for (const scenario of ['write', 'claim-lock'] as const) {
    const doc = await twoBlocks(fx.workspaceDriveId, token(`t7${scenario}`), `Contended ${scenario}`);
    const appended = `Gamma ${token(`t7${scenario}body`)}`;
    const args = { document_id: doc.id, ops: [{ op: 'append', markdown: appended }], summary: 'Close it', idempotency_key: `m8-t7-${scenario}-${run}` };
    await assertPublicEditHeld(args, ctx, 2);
    // The first call to reach the write stops there, holding its claim row and the document.
    const reached = deferred();
    const release = deferred();
    // Fix round 3 (R3): every call started here, settled in the teardown whatever failed.
    const started: Array<Promise<Answer>> = [];
    const call = () => {
      const answered = domainEdit(args, ctx);
      started.push(answered);
      return answered;
    };
    await withTeardown(`T7 ${scenario}`, async () => {
      writeTools._setDirectEditRecheckHookForTest(async () => {
        writeTools._setDirectEditRecheckHookForTest(null);
        reached.resolve();
        await release.promise;
      });
      if (scenario === 'write') {
        const first = call();
        const early = await within(Promise.race([reached.promise.then(() => null), first]), `${scenario}: the first call reaches its write`);
        assert.equal(early, null, `${scenario}: the first call answered before its write: ${early?.text}`);
        // Fix round 2 (N2): the first call's write really holds its claim row.
        const [claim] = await editActions(doc.id);
        await withHolder(async (client) => {
          assert.equal(await probeLock(client, 'SELECT 1 FROM agent_actions WHERE id = $1 FOR UPDATE', [claim.id]), 'busy', 'the write holds the claim');
        });
        call();
      } else {
        // Both calls queue on the claim transaction's advisory lock, held here, then race. The one that finds
        // the claim held in a write answers at once (C2); the one displaced refuses at its early ownership check,
        // or at the check in its own write, which it reaches first (it queues for the document in the turn its
        // early check returns). The narrow order in which it waits behind the other's write is R2's case 2.
        const key = writeTools.mcpDocumentEditRequestKey(fx.orgId, ['person', member, `personal-token:${ctx.token_id}`, args.idempotency_key], args);
        await withHolder(async (holder) => {
          const holderPid = await backendPid(holder);
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-document-edit:${key}`]);
          call();
          call();
          // Fix round 2 (N2): both callers are queued on this very lock before it is released.
          const waiting = await blockedBy(holderPid, 2);
          assert.equal(new Set(waiting.map((row) => row.pid)).size, 2, 'two distinct backends');
          for (const row of waiting) assert.match(row.query, /pg_advisory_xact_lock/, 'each waits on the claim lock');
          await holder.query('COMMIT');
        });
      }
      const calls = [...started];
      const { which, answer } = await within(Promise.race(calls.map((one, index) => one.then((answered) => ({ which: index, answer: answered })))),
        `${scenario}: one call answered while the other writes`);
      assert.equal(answer.content.code, 'EDIT_TAKEN_OVER', `${scenario}: ${answer.text}`);
      release.resolve();
      const other = await within(calls[1 - which]!, `${scenario}: the writer answers once released`);
      assert.equal(other.content.landing, 'direct', `${scenario}: ${other.text}`);
      assert.equal((await editActions(doc.id)).length, 1, `${scenario}: one claim`);
      assert.equal((await agentVersions(doc.id)).length, 1, `${scenario}: one version`);
      assert.equal((await blocks(doc.id)).filter(([, body]) => body === appended).length, 1, `${scenario}: applied once`);
    }, async () => {
      release.resolve();
      writeTools._setDirectEditRecheckHookForTest(null);
      await Promise.allSettled(started);
    });
  }
});

test('fix round 1 (T8, #633): a database failure in a person\'s or an employee\'s document call reaches the client sanitized', { skip }, async (t) => {
  const { member } = fx.people;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(member, 'direct');
  const personToken = await issuePersonalMcpToken({ orgId: fx.orgId, userId: member, name: 'M8 writer', scopes: ['read:workspace', 'write:workspace'], createdBy: member });
  const employeeToken = await issueScopedEmployeeMcpToken({ orgId: fx.orgId, employeeId, resourceScopes: ['read:workspace', 'write:workspace'], bcryptRounds: 4 });
  const faultTitle = `m8 fault ${run}`;
  const documentsFault = `m8_documents_fault_${run}`;
  const actionsFault = `m8_actions_fault_${run}`;
  const drop = async () => {
    await fx.client.query(`ALTER TABLE documents DROP CONSTRAINT IF EXISTS ${documentsFault}`);
    await fx.client.query(`ALTER TABLE agent_actions DROP CONSTRAINT IF EXISTS ${actionsFault}`);
  };
  t.after(drop);
  await fx.client.query(`ALTER TABLE documents ADD CONSTRAINT ${documentsFault} CHECK (title <> '${faultTitle}') NOT VALID`);
  await fx.client.query(`ALTER TABLE agent_actions ADD CONSTRAINT ${actionsFault}
    CHECK (org_id <> '${fx.orgId}' OR runtime_request_key IS NULL OR runtime_request_key NOT LIKE 'document-edit:%') NOT VALID`);
  const doc = await twoBlocks(fx.workspaceDriveId, token('t8doc'), 'Faulty');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const ask = await mention(member, 'Please tighten it, just do it');
  const before = await optionalWriteState();
  const personalEdit = await rpc(personToken.raw, 'document_edit', replaceB(doc, 'Beta'));
  assert.equal(personalEdit.isError, true);
  assert.deepEqual(JSON.parse(personalEdit.text), unavailable);
  assert.deepEqual(await optionalWriteState(), before);
  const keyed = await rpc(personToken.raw, 'document_create', { title: faultTitle, idempotency_key: `m8-t8c-${run}` });
  assert.equal(keyed.status, 200);
  assert.deepEqual(keyed.result, errorEnvelope(unknownCompletion));
  assert.deepEqual(await optionalWriteState(), before);

  // Only the unkeyed attempt reaches the failing documents constraint.
  const fault = await rpc(personToken.raw, 'document_create', { title: faultTitle });
  assert.equal(fault.status, 200);
  assert.deepEqual(fault.result, errorEnvelope({
    code: 'UNKNOWN_COMPLETION', error: 'Server error processing the document. Check the current state before retrying.',
  }));
  assert.deepEqual(await optionalWriteState(), before);
  const employeeFault = await rpc(employeeToken.raw, 'document_edit', replaceB(doc, 'Beta', { work_item_id: ask.workItemId }));
  await drop();
  assert.match(employeeFault.text, /server error/i, employeeFault.text);
  assert.match(fault.text, /server error/i, fault.text);
  for (const outcome of [keyed, fault, employeeFault]) {
    assert.equal(outcome.isError, true, outcome.text);
    for (const leak of [documentsFault, actionsFault, 'violates', 'constraint', 'agent_actions', '"documents"', 'insert into', 'params:', faultTitle, fx.orgId]) {
      assert.ok(!outcome.text.toLowerCase().includes(leak.toLowerCase()), `no ${leak} in ${outcome.text}`);
    }
  }
  const recovered = await rpc(personToken.raw, 'document_create', { title: faultTitle });
  assert.equal(recovered.isError, false, recovered.text);
  assert.equal(JSON.parse(recovered.text).created, true);
});

test('fix round 1 (T9): a task assignment\'s assigner and a bound mention\'s author are the asker; a cancelled assignment authorizes nothing', { skip }, async () => {
  const { member, member2 } = fx.people;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(member, 'direct');
  await setMode(member2, 'suggest');
  // A real assignment event (agent-employee-task's handler), from member.
  const projectId = randomUUID();
  const taskId = randomUUID();
  await fx.client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, NULL)', [projectId, fx.orgId, `M8 ${run}`, `M8${run.slice(0, 3)}`.toUpperCase()]);
  // Assigned to the employee's user, as a real assignment is (consult O-F1: the item authorizes only while it is).
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id) VALUES ($1, $2, $3, 1, 'Tidy the plan', 'todo', $4, $5)`,
    [taskId, fx.orgId, projectId, member, fx.people.agentUser]);
  await handleAgentEmployeeTask({ id: randomUUID(), name: 'agent-employee-task', attempts: 1, data: { taskId, orgId: fx.orgId, employeeId, assignedBy: member } } as any);
  const { rows: [work] } = await fx.client.query(`SELECT id, channel_event_id FROM agent_actions WHERE org_id = $1 AND agent_employee_id = $2
    AND action = 'task_assigned' AND params->>'task_id' = $3`, [fx.orgId, employeeId, taskId]);
  assert.ok(work?.channel_event_id, 'the assignment is bound to its event');
  const doc = await twoBlocks(fx.workspaceDriveId, token('t9task'), 'Assigned plan');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  const assigned = await employee('document_edit', replaceB(doc, `Beta ${token('t9body')}`, { work_item_id: work.id }));
  assert.equal(assigned.content.landing, 'direct', assigned.text);
  assert.equal(assigned.content.reason, 'mode_direct', 'member\'s setting, not member2\'s');
  const [action] = await editActions(doc.id);
  assert.equal(action.user_id, member);
  assert.equal(action.channel_event_id, work.channel_event_id);
  assert.equal(action.message_id, null);
  assert.equal(action.params.work_item_id, work.id);
  const [version] = await agentVersions(doc.id);
  assert.deepEqual([version.created_by, version.agent_user_id], [member, fx.people.agentUser]);
  // Cancelled: authorizes nothing more.
  await fx.client.query(`UPDATE agent_channel_events SET status = 'cancelled' WHERE id = $1`, [work.channel_event_id]);
  const later = await twoBlocks(fx.workspaceDriveId, token('t9later'), 'Assigned later');
  await fx.share(later.id, { user: fx.people.agentUser }, 'edit');
  const refused = await employee('document_edit', replaceB(later, 'Beta', { work_item_id: work.id }));
  assert.equal(refused.content.code, 'WORK_ITEM_UNAVAILABLE', refused.text);

  // The requester rule's bound-author case: the row's user_id is member2, the delivery it cites is member's message.
  const messageId = await postMessage(fx.spaces.team, member, 'Please tighten the second paragraph');
  await fx.client.query(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, payload, status)
    VALUES ($1, $2, $3, 'message.created', 'message', $4, $5, $6, $7, $8::jsonb, 'delivered')`,
  [randomUUID(), fx.orgId, employeeId, messageId, fx.spaces.team, member, `message:${messageId}:employee:${employeeId}`, JSON.stringify({ author_role: 'member' })]);
  const boundItem = randomUUID();
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, $4, $5, 'mcp', 'chat_mention', '{}'::jsonb, 'auto', 'pending')`, [boundItem, fx.orgId, member2, employeeId, messageId]);
  const bound = await twoBlocks(fx.workspaceDriveId, token('t9bound'), 'Bound author');
  await fx.share(bound.id, { user: fx.people.agentUser }, 'edit');
  const byAuthor = await employee('document_edit', replaceB(bound, 'Beta bound', { work_item_id: boundItem }));
  assert.equal(byAuthor.content.landing, 'direct', `member's setting decides: ${byAuthor.text}`);
  const [boundAction] = await editActions(bound.id);
  assert.equal(boundAction.user_id, member, 'the resolved asker');
  assert.equal(boundAction.params.work_item_id, boundItem);
  const [boundVersion] = await agentVersions(bound.id);
  assert.equal(boundVersion.created_by, member, 'credited to the author');
});

test('fix round 1 (T10): every old note tool is a deprecated adapter onto its document tool', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const schemas = new Map(buildHumanToolSchemas(toolSchemas as unknown as Array<Record<string, unknown>>).map((schema) => [String(schema.name), schema as any]));
  const expected: Record<string, [string, string]> = {
    note_list: ['Deprecated: use document_search. ', '[deprecated] note_list: use document_search'],
    note_get: ['Deprecated: use document_get. ', '[deprecated] note_get: use document_get'],
    note_create: ['Deprecated: use document_create. ', '[deprecated] note_create: use document_create'],
    note_update: ['Deprecated: use the Deft app. ', '[deprecated] note_update: use the Deft app'],
    note_archive: ['Deprecated: use the Deft app (move the document to the trash). ', '[deprecated] note_archive: move the document to the trash in the Deft app'],
  };
  for (const [name, [description]] of Object.entries(expected)) assert.ok(String(schemas.get(name)?.description).startsWith(description), name);
  const warn = mock.method(console, 'warn', () => undefined);
  const warned = (line: string) => warn.mock.calls.some((call) => call.arguments.length === 1 && call.arguments[0] === line);
  try {
    const word = token('aliasword');
    const ctx = await noteWriter();
    const input = { title: `Alias ${word}`, content: `<p>Hello from the alias ${word}</p>` };
    await assertOptionalRefusal('note_create', input, personCtx(member), invalidCredential);
    const created = await person('note_create', input, ctx);
    assert.equal(created.isError, false, created.text);
    const noteId = created.content.note.id as string;
    const { rows: [placed] } = await fx.client.query('SELECT dr.kind, dr.owner_user_id, d.created_by FROM documents d JOIN drives dr ON dr.id = d.drive_id WHERE d.id = $1', [noteId]);
    assert.deepEqual([placed.kind, placed.owner_user_id, placed.created_by], ['personal', member, member], 'document_create\'s My drive');
    const got = await person('note_get', { note_id: noteId }, ctx);
    assert.match(got.content.content, /Hello from the alias/);
    assert.ok(!String(got.content.content).includes('<!-- block:'), 'no block markers');
    const listed = await person('note_list', { query: word }, ctx);
    assert.ok(listed.content.some((row: any) => row.id === noteId), listed.text);
    const content = '<p>Changed through document_edit</p>';
    const key = `m8-t10-${run}`;
    await assertOptionalRefusal('note_update', { note_id: noteId, content, idempotency_key: key }, personCtx(member), invalidCredential);
    await assertContentHeld(ctx, noteId, content, key);
    await assertContentHeld(ctx, noteId, content);
    assert.equal((await agentVersions(noteId)).length, 0);
    const archive = { note_id: noteId };
    await assertOptionalRefusal('note_archive', archive, personCtx(member), invalidCredential);
    await assertOptionalRefusal('note_archive', archive, ctx, {
      code: 'PREVIEW_REQUIRED', error: 'Review and move this document to trash in Deft.',
    });
    const deleted = async () => (await fx.client.query(
      'SELECT is_deleted FROM documents WHERE org_id = $1 AND id = $2', [fx.orgId, noteId])).rows[0].is_deleted;
    assert.equal(await deleted(), false);

    // The writer still lands directly. Read Markdown through the alias, then trash through Web.
    const blockId = (await blocks(noteId))[0]?.[0];
    assert.ok(blockId);
    const updated = await domainEdit(replaceB({ id: noteId, b: blockId }, 'Changed through document_edit'), ctx);
    assert.equal(updated.isError, false, updated.text);
    assert.equal(updated.content.landing, 'direct', updated.text);
    const changed = await person('note_get', { note_id: noteId }, ctx);
    assert.equal(changed.isError, false, changed.text);
    assert.match(changed.content.content, /Changed through document\\?_edit/, 'the content as Markdown (which escapes the underscore)');
    assert.equal((await agentVersions(noteId)).length, 1, 'an edit through the edit engine, with its version');
    const trash = await fx.request(member, 'DELETE', `/api/documents/${noteId}`);
    assert.equal(trash.status, 200, await trash.clone().text());
    assert.deepEqual((await trash.json() as { deleted_ids: string[] }).deleted_ids, [noteId]);
    assert.equal(await deleted(), true, 'in the trash');
    for (const [name, [, line]] of Object.entries(expected)) assert.ok(warned(line), `${name} logs "${line}"`);
  } finally {
    warn.mock.restore();
  }
});

// ---------------------------------------------------------------------------
// Fix round 2 (I4 a, I4 b, N3)

const agentDocumentTools = await import('../src/lib/agent-document-tools.js') as Record<string, any>;

test('I4 a: shared notes require review while the placement writer enforces grants and membership', { skip }, async () => {
  const { member } = fx.people;
  const { createNoteDocument, noteContentJson } = await import('../src/lib/legacy-notes.js');
  const ctx = await noteWriter();
  const orgInput = { title: '   ', content: `<p>Org ${token('i4aorg')}</p>`, visibility: 'org' as const, icon: '📝' };
  const chatInput = { title: `Chat ${token('i4achat')}`, content: '<p>For the team</p>', visibility: 'space' as const, visibility_space_id: fx.spaces.team };
  const outside = { title: `Outside ${token('i4aout')}`, visibility: 'space' as const, visibility_space_id: fx.spaces.other };
  for (const input of [orgInput, chatInput, outside]) {
    await assertOptionalRefusal('note_create', input, personCtx(member), invalidCredential);
    await assertOptionalRefusal('note_create', input, ctx, reviewSharing);
  }

  const personal = await person('note_create', { ...orgInput, visibility: 'private' }, ctx);
  assert.equal(personal.isError, false, personal.text);
  assert.equal(personal.content.note.title, 'Untitled');
  const { id: orgId } = await createNoteDocument({
    orgId: fx.orgId, userId: member, title: personal.content.note.title, icon: orgInput.icon,
    visibility: orgInput.visibility, json: noteContentJson(orgInput.content),
  });
  const { rows: [orgDoc] } = await fx.client.query(`SELECT d.title, d.icon, d.created_by, dr.system_key FROM documents d JOIN drives dr ON dr.id = d.drive_id
    WHERE d.id = $1`, [orgId]);
  assert.deepEqual([orgDoc.title, orgDoc.icon, orgDoc.created_by, orgDoc.system_key], ['Untitled', '📝', member, 'shared_notes']);
  const { rows: orgShares } = await fx.client.query(`SELECT principal_type, principal_id, role FROM document_shares WHERE document_id = $1`, [orgId]);
  assert.deepEqual(orgShares.map((row) => [row.principal_type, row.principal_id, row.role]), [['user', member, 'edit']]);
  // A chat note: shared with that chat to view.
  const chat = await createNoteDocument({
    orgId: fx.orgId, userId: member, title: chatInput.title, json: noteContentJson(chatInput.content),
    visibility: chatInput.visibility, spaceId: chatInput.visibility_space_id,
  });
  const { rows: chatShares } = await fx.client.query(`SELECT principal_type, principal_id, role FROM document_shares WHERE document_id = $1`, [chat.id]);
  assert.deepEqual(chatShares.map((row) => [row.principal_type, row.principal_id, row.role]), [['space', fx.spaces.team, 'view']]);
  // A chat the person isn't in: refused, nothing made.
  const before = await optionalWriteState();
  await assert.rejects(createNoteDocument({
    orgId: fx.orgId, userId: member, title: outside.title, json: noteContentJson(''),
    visibility: outside.visibility, spaceId: outside.visibility_space_id,
  }), { code: 'NOT_FOUND', message: 'Space not found' });
  assert.deepEqual(await optionalWriteState(), before);
  const { rows: made } = await fx.client.query(`SELECT id FROM documents WHERE org_id = $1 AND title = $2`, [fx.orgId, `Outside ${token('i4aout')}`]);
  assert.deepEqual(made, []);
  // No public schema gained a placement argument.
  const schemas = buildHumanToolSchemas(toolSchemas as unknown as Array<Record<string, unknown>>);
  const create = schemas.find((schema) => schema.name === 'document_create') as any;
  assert.deepEqual(Object.keys(create.inputSchema.properties).sort(), ['columns', 'drive_id', 'folder_id', 'idempotency_key', 'initial_rows', 'kind', 'markdown', 'parent_document_id', 'title']);
});

test('fix round 2 (I4 b): note_list with no query lists, through document_search\'s helper, the recent documents the person can open', { skip }, async () => {
  const { member, member2 } = fx.people;
  const mine = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Recent ${token('i4bmine')}`, json: { type: 'doc', content: [paragraph('i4b-a', `Start of ${token('i4btext')}`)] } });
  const theirsDrive = await privateDrive([[member2, 'full']]);
  const theirs = await fx.insertDocument({ driveId: theirsDrive, title: `Hidden ${token('i4btheirs')}` });
  // Newest first: the member's document is touched last.
  await fx.client.query('UPDATE documents SET updated_at = now() + interval \'1 minute\' WHERE id = $1', [mine]);
  const listed = await person('note_list', { limit: 5 });
  assert.equal(listed.isError, false, listed.text);
  const rows = listed.content as Array<Record<string, unknown>>;
  assert.equal(rows[0]?.id, mine, 'the newest document first');
  assert.ok(!rows.some((row) => row.id === theirs), 'never a document they can\'t open');
  // The same shape document_search's helper gives (a drive name and the start of the text), not F15's listing.
  assert.ok(Object.hasOwn(rows[0]!, 'drive_name') && !Object.hasOwn(rows[0]!, 'drive_kind'), JSON.stringify(rows[0]));
  assert.match(String(rows[0]!.snippet), new RegExp(token('i4btext')));
  // The same internal mode through the helper itself; the public search still needs words.
  const helper = await agentDocumentTools.searchDocumentsForAgent({ orgId: fx.orgId, askerId: member, query: '', limit: 5, recent: true });
  assert.equal(helper[0]?.id, mine);
  const noWords = await person('document_search', { query: '   ' });
  assert.equal(noWords.content.code, 'QUERY_REQUIRED', noWords.text);
});

async function noteWriter(scopes?: string[]) {
  const ctx = personCtx(fx.people.member, scopes);
  const { tokenId } = await issuePersonalMcpToken({
    orgId: ctx.org_id, userId: ctx.user_id, createdBy: ctx.user_id, name: 'Note fixture', scopes: ctx.scopes,
  });
  return { ...ctx, token_id: tokenId };
}

async function assertContentHeld(ctx: ReturnType<typeof personCtx>, note_id: string, content: string, key?: string) {
  const state = () => Promise.all([revisionOf(note_id), blocks(note_id), agentVersions(note_id),
    editActions(note_id), suggestionsOf(note_id), effectCounts()]);
  const before = await state();
  const args = { note_id, content, ...(key ? { idempotency_key: key } : {}) };
  await assertOptionalRefusal('note_update', args, ctx, key ? unknownCompletion : {
    code: 'UNSUPPORTED_IN_CLIENT', error: 'Open the document in Deft to make this change.',
  });
  assert.deepEqual(await state(), before);
}

test('N3: keyed note content stays unknown and unkeyed content is unsupported on both drives', { skip }, async () => {
  const ctx = await noteWriter();
  await setTrust('standard');
  await setMode(ctx.user_id, 'direct');
  const driveId = await privateDrive([[ctx.user_id, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [driveId]);
  for (const [drive, label, body, key] of [
    [fx.workspaceDriveId, 'direct', `<p>Direct ${token('n3dbody')}</p>`, `m8-n3d-${run}`],
    [driveId, 'suggest', `<p>Suggested ${token('n3sbody')}</p>`, `m8-n3s-${run}`],
  ] as const) {
    const doc = await twoBlocks(drive, token('n3' + label), 'Held ' + label);
    await assertContentHeld(ctx, doc.id, body, key);
    await assertContentHeld(ctx, doc.id, body, key);
    await assertContentHeld(ctx, doc.id, body);
    const stored = await fx.client.query(`SELECT 1 FROM oauth_audit_events WHERE org_id = $1
      AND event = 'mcp_idempotency_result' AND metadata->>'idempotency_key' = $2`, [fx.orgId, key]);
    assert.deepEqual(stored.rows, []);
  }
});

test('N3 writer control: direct retry retains undo and suggestion retry retains the action', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const direct = await twoBlocks(fx.workspaceDriveId, token('n3direct'), 'Replayed direct');
  const directArgs = replaceB(direct, `Direct ${token('n3dbody')}`);
  const first = await domainEdit(directArgs);
  assert.equal(first.content.landing, 'direct', first.text);
  // Fix round 3 (R4): the first answer checked against the edit action it made, before the replay is compared to it.
  const [written] = await editActions(direct.id);
  assert.equal(first.content.reason, 'mode_direct', first.text);
  assert.deepEqual(first.content.undo, { action_id: written.id }, 'the undo names the persisted edit action');
  assert.equal(written.result.landing, 'direct');
  assert.equal(written.result.version_id, (await agentVersions(direct.id))[0]?.id, 'the action holds the version written');
  const again = await domainEdit(directArgs);
  assert.equal(again.content.reason, 'already_applied');
  assert.equal(again.content.landing, first.content.landing);
  assert.deepEqual(again.content.undo, first.content.undo);
  assert.equal((await editActions(direct.id)).length, 1, 'one edit action');
  assert.equal((await agentVersions(direct.id)).length, 1, 'written once');

  const driveId = await privateDrive([[member, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [driveId]);
  const suggested = await twoBlocks(driveId, token('n3suggest'), 'Replayed suggestion');
  const suggestArgs = replaceB(suggested, `Suggested ${token('n3sbody')}`);
  const queued = await domainEdit(suggestArgs);
  assert.equal(queued.content.landing, 'suggest', queued.text);
  assert.ok(queued.content.action_id, 'the suggestion\'s action');
  const replayed = await domainEdit(suggestArgs);
  assert.equal(replayed.content.reason, 'already_suggested');
  assert.equal(replayed.content.landing, queued.content.landing);
  assert.equal(replayed.content.action_id, queued.content.action_id);
  assert.equal((await suggestionsOf(suggested.id)).length, 1, 'one suggestion');
  const actions = await editActions(suggested.id);
  assert.equal(actions.length, 1);
  assert.ok(!text(actions[0].params).includes(token('n3sbody')), 'no content in action parameters');
});

// ---------------------------------------------------------------------------
// Fix round 3 (R2): a call whose claim is taken over while it is on its way to
// the write. The caller's ruling: consult C2 promises no wait inside the claim
// transaction; a displaced call refuses at the early ownership check when the
// takeover is already visible there, and otherwise may wait behind at most
// one write by the new owner, then refuses at its ownership check in its own
// write, with nothing written. Both cases are ordered by seams, not timing.

/** Fix round 3 (R2): what both cases leave: one claim, settled by its new owner with the one version; written once, nothing else. */
async function assertWrittenOnceBy(documentId: string, claimId: string, owner: string, appended: string): Promise<void> {
  const actions = await editActions(documentId);
  assert.equal(actions.length, 1, 'one claim');
  const [claim] = actions;
  assert.equal(claim.id, claimId);
  assert.equal(claim.tool_use_id, owner, 'still the new owner\'s: the displaced call stamped nothing');
  assert.ok(claim.executed_at, 'settled');
  assert.equal(claim.error, null);
  assert.equal(claim.approval_status, 'approved');
  const versions = await agentVersions(documentId);
  assert.equal(versions.length, 1, 'exactly one applied version');
  assert.equal(versions[0].action_id, claimId);
  assert.equal(claim.result.landing, 'direct');
  assert.equal(claim.result.version_id, versions[0].id);
  assert.equal((await blocks(documentId)).filter(([, body]) => body === appended).length, 1, 'applied once');
  assert.equal((await suggestionsOf(documentId)).length, 0, 'no suggestion');
  const { rows: requestActions } = await fx.client.query('SELECT id FROM agent_actions WHERE org_id = $1 AND runtime_request_key = $2',
    [fx.orgId, claim.runtime_request_key]);
  assert.equal(requestActions.length, 1, 'no other action for the request');
  const { rows: receipts } = await fx.client.query('SELECT id FROM action_receipts WHERE org_id = $1 AND action_id = $2', [fx.orgId, claimId]);
  assert.equal(receipts.length, 1, 'one receipt');
}

test('fix round 3 (R2, case 1): a call paused before its ownership check, its claim taken over by a call now in its write, answers EDIT_TAKEN_OVER before that write is released', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const ctx = personCtx(member);
  const doc = await twoBlocks(fx.workspaceDriveId, token('r2c1'), 'Displaced before its check');
  const appended = `Gamma ${token('r2c1body')}`;
  const args = { document_id: doc.id, ops: [{ op: 'append', markdown: appended }], summary: 'Close it', idempotency_key: `m8-r2c1-${run}` };
  await assertPublicEditHeld(args, ctx, 2);
  const aPaused = deferred();
  const resumeA = deferred();
  const bInWrite = deferred();
  const releaseB = deferred();
  const started: Array<Promise<Answer>> = [];
  let beforeWrites = 0;
  let rechecks = 0;
  await withTeardown('R2 case 1', async () => {
    // A stops once its edit is decided direct, before the write path's ownership check; later calls go on.
    writeTools._setBeforeDirectEditWriteHookForTest(async () => {
      beforeWrites += 1;
      if (beforeWrites === 1) {
        aPaused.resolve();
        await resumeA.promise;
      }
    });
    // The first call to decide its landing inside a write (B) stops there, holding the document and the claim row.
    writeTools._setDirectEditRecheckHookForTest(async () => {
      rechecks += 1;
      if (rechecks === 1) {
        bInWrite.resolve();
        await releaseB.promise;
      }
    });
    const a = domainEdit(args, ctx);
    started.push(a);
    const aEarly = await within(Promise.race([aPaused.promise.then(() => null), a]), 'A reaches its write path');
    assert.equal(aEarly, null, `A answered before its write path: ${aEarly?.text}`);
    const [claimed] = await editActions(doc.id);
    const b = domainEdit(args, ctx);
    started.push(b);
    let bSettled = false;
    b.then(() => { bSettled = true; }, () => { bSettled = true; });
    const bEarly = await within(Promise.race([bInWrite.promise.then(() => null), b]), 'B takes the claim over and reaches its write');
    assert.equal(bEarly, null, `B answered before its write: ${bEarly?.text}`);
    const [taken] = await editActions(doc.id);
    assert.equal(taken.id, claimed.id, 'the same claim');
    assert.notEqual(taken.tool_use_id, claimed.tool_use_id, 'B owns the claim now');
    await withHolder(async (client) => {
      assert.equal(await probeLock(client, 'SELECT 1 FROM agent_actions WHERE id = $1 FOR UPDATE', [claimed.id]), 'busy', 'B\'s write holds the claim');
    });
    // A goes on to its ownership check, with B still in its write.
    resumeA.resolve();
    const answerA = await within(a, 'A answers while B is still in its write');
    assert.equal(answerA.content.code, 'EDIT_TAKEN_OVER', answerA.text);
    assert.equal(bSettled, false, 'B was still in its write when A answered');
    assert.equal(rechecks, 1, 'A never reached a write');
    releaseB.resolve();
    const answerB = await within(b, 'B answers once released');
    assert.equal(answerB.content.landing, 'direct', answerB.text);
    assert.deepEqual(answerB.content.undo, { action_id: claimed.id });
    await assertWrittenOnceBy(doc.id, claimed.id, taken.tool_use_id, appended);
  }, async () => {
    resumeA.resolve();
    releaseB.resolve();
    writeTools._setBeforeDirectEditWriteHookForTest(null);
    writeTools._setDirectEditRecheckHookForTest(null);
    await Promise.allSettled(started);
  });
});

test('fix round 3 (R2, case 2): a call paused after its ownership check, its claim then taken over by a call now in its write, waits for that write and refuses at its ownership check in its own write', { skip }, async () => {
  assert.equal(typeof suggestionsModule._setDirectEditOwnershipHookForTest, 'function', 'the ownership seam (fix round 3)');
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const ctx = personCtx(member);
  const doc = await twoBlocks(fx.workspaceDriveId, token('r2c2'), 'Displaced after its check');
  const appended = `Gamma ${token('r2c2body')}`;
  const args = { document_id: doc.id, ops: [{ op: 'append', markdown: appended }], summary: 'Close it', idempotency_key: `m8-r2c2-${run}` };
  await assertPublicEditHeld(args, ctx, 2);
  const aChecked = deferred();
  const resumeA = deferred();
  const bInWrite = deferred();
  const releaseB = deferred();
  const started: Array<Promise<Answer>> = [];
  let passed = 0;
  let rechecks = 0;
  let bReleased = false;
  // Whether B had been released when A's own ownership check in its write refused it (null: it never did).
  let refusedInWriteAfterRelease: boolean | null = null;
  await withTeardown('R2 case 2', async () => {
    // A stops right after its early ownership check passed, before its write; later calls go on.
    suggestionsModule._setDirectEditOwnershipHookForTest(async (stage: string) => {
      if (stage === 'passed_early_check') {
        passed += 1;
        if (passed === 1) {
          aChecked.resolve();
          await resumeA.promise;
        }
      } else if (stage === 'refused_in_write') {
        refusedInWriteAfterRelease = bReleased;
      }
    });
    writeTools._setDirectEditRecheckHookForTest(async () => {
      rechecks += 1;
      if (rechecks === 1) {
        bInWrite.resolve();
        await releaseB.promise;
      }
    });
    const a = domainEdit(args, ctx);
    started.push(a);
    const aEarly = await within(Promise.race([aChecked.promise.then(() => null), a]), 'A passes its early ownership check');
    assert.equal(aEarly, null, `A answered before its write: ${aEarly?.text}`);
    const [claimed] = await editActions(doc.id);
    const b = domainEdit(args, ctx);
    started.push(b);
    const bEarly = await within(Promise.race([bInWrite.promise.then(() => null), b]), 'B takes the claim over and reaches its write');
    assert.equal(bEarly, null, `B answered before its write: ${bEarly?.text}`);
    const [taken] = await editActions(doc.id);
    assert.equal(taken.id, claimed.id, 'the same claim');
    assert.notEqual(taken.tool_use_id, claimed.tool_use_id, 'B owns the claim now');
    await withHolder(async (client) => {
      assert.equal(await probeLock(client, 'SELECT 1 FROM agent_actions WHERE id = $1 FOR UPDATE', [claimed.id]), 'busy', 'B\'s write holds the claim');
    });
    let aSettled = false;
    a.then(() => { aSettled = true; }, () => { aSettled = true; });
    // A goes on to its write. Between the seam and the document's writer queue it does no I/O, so one turn
    // of the event loop (a barrier, not a timed wait) has it queued behind B's write.
    resumeA.resolve();
    await new Promise<void>((done) => { setImmediate(done); });
    assert.equal(aSettled, false, 'A waits behind B\'s write');
    assert.equal(refusedInWriteAfterRelease, null, 'A has not reached its own write yet');
    bReleased = true;
    releaseB.resolve();
    const answerB = await within(b, 'B answers once released');
    assert.equal(answerB.content.landing, 'direct', answerB.text);
    const answerA = await within(a, 'A answers once B\'s write has ended');
    assert.equal(answerA.content.code, 'EDIT_TAKEN_OVER', answerA.text);
    assert.equal(refusedInWriteAfterRelease, true, 'A was refused by its ownership check in its own write, which ran after B\'s write');
    assert.equal(rechecks, 1, 'A never decided its landing in a write');
    await assertWrittenOnceBy(doc.id, claimed.id, taken.tool_use_id, appended);
  }, async () => {
    resumeA.resolve();
    releaseB.resolve();
    suggestionsModule._setDirectEditOwnershipHookForTest?.(null);
    writeTools._setDirectEditRecheckHookForTest(null);
    await Promise.allSettled(started);
  });
});

// ---------------------------------------------------------------------------
// Consult fixes (consult-M8-settlement.md): S-F1, O-F1, O-F2, S-F2, S-F3.

/** A document of the fixture's workspace drive the employee can edit. */
async function employeeEditable(label: string): Promise<{ id: string; a: string; b: string }> {
  const doc = await twoBlocks(fx.workspaceDriveId, token(label), `Consult ${label}`);
  await fx.share(doc.id, { user: fx.people.agentUser }, 'edit');
  return doc;
}

const ageWorkItem = (workItemId: string, hours: number) =>
  fx.client.query(`UPDATE agent_actions SET created_at = now() - make_interval(hours => $2) WHERE id = $1`, [workItemId, hours]);

test('consult S-F1: access lost during the live read reads as not found: MCP document_get, Defty\'s read_document and REST GET', { skip }, async () => {
  assert.equal(typeof documentReadModule._setAfterLiveDocumentReadHookForTest, 'function', 'the live-read seam');
  assert.equal(typeof documentsRouteModule._setDocumentGetHookForTest, 'function', 'the REST read seam');
  const { member } = fx.people;
  const driveId = await fx.insertDrive({ kind: 'private', name: `M8 S-F1 ${run}` });
  const phrase = token('sf1secret');
  const viewable = async (label: string) => {
    const id = await fx.insertDocument({ driveId, title: `S-F1 ${label}`, json: { type: 'doc', content: [paragraph(`${token(label)}-a`, `Secret ${phrase}`)] } });
    await fx.share(id, { user: member }, 'view');
    return id;
  };
  const revoke = (documentId: string) => fx.client.query('DELETE FROM document_shares WHERE document_id = $1 AND principal_id = $2', [documentId, member]);
  let revokedDuringRead = 0;
  await withTeardown('S-F1', async () => {
    // Access kept through the read: it reads.
    const kept = await viewable('sf1kept');
    const read = await person('document_get', { document_id: kept });
    assert.equal(read.isError, false, read.text);
    assert.ok(read.text.includes(phrase), 'the control reads the text');
    for (const via of ['mcp', 'defty'] as const) {
      const id = await viewable(`sf1${via}`);
      // The share is revoked, and the revocation commits, after the live read and before the answer.
      documentReadModule._setAfterLiveDocumentReadHookForTest(async (documentId: string) => {
        if (documentId !== id) return;
        revokedDuringRead += 1;
        await revoke(id);
      });
      if (via === 'mcp') {
        const lost = await person('document_get', { document_id: id });
        assert.equal(lost.isError, true, lost.text);
        assert.equal(lost.content.code, 'DOCUMENT_NOT_FOUND', lost.text);
        assert.ok(!lost.text.includes(phrase), 'MCP: no text');
      } else {
        const { result } = await executeToolCall('read_document', { document_id: id }, fx.orgId, member);
        assert.equal((result as any)?.code, 'DOCUMENT_NOT_FOUND', text(result));
        assert.ok(!text(result).includes(phrase), 'Defty: no text');
      }
    }
    // REST: revoked, and committed, while the request reads the document.
    const rest = await viewable('sf1rest');
    documentsRouteModule._setDocumentGetHookForTest(async (documentId: string) => {
      if (documentId !== rest) return;
      revokedDuringRead += 1;
      await revoke(rest);
    });
    const response = await fx.request(member, 'GET', `/api/documents/${rest}?content=1`);
    const body = await response.text();
    assert.equal(response.status, 404, body);
    assert.ok(!body.includes(phrase), 'REST: no text');
    assert.equal(revokedDuringRead, 3, 'each revocation came during its read');
  }, async () => {
    documentReadModule._setAfterLiveDocumentReadHookForTest?.(null);
    documentsRouteModule._setDocumentGetHookForTest?.(null);
  });
});

test('consult O-F1: a mention authorizes an edit for 24 hours; work_item_close closes only the employee\'s own pending item, idempotently', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  // A pending mention 25 hours old: refused, nothing written.
  const old = await mention(sam, 'Please tighten the second paragraph');
  await ageWorkItem(old.workItemId, 25);
  const oldDoc = await employeeEditable('of1old');
  const refusedOld = await employee('document_edit', replaceB(oldDoc, 'Beta old', { work_item_id: old.workItemId }));
  assert.equal(refusedOld.content.code, 'WORK_ITEM_UNAVAILABLE', refusedOld.text);
  assert.equal((await agentVersions(oldDoc.id)).length, 0, 'nothing written');
  // 23 hours old: it still authorizes.
  const recent = await mention(sam, 'Please tighten the second paragraph');
  await ageWorkItem(recent.workItemId, 23);
  const recentDoc = await employeeEditable('of1recent');
  const edited = await employee('document_edit', replaceB(recentDoc, 'Beta recent', { work_item_id: recent.workItemId }));
  assert.equal(edited.content.landing, 'direct', edited.text);

  // work_item_close: the item is settled as completed, then authorizes nothing; closing it again answers the same.
  assert.equal(typeof ALL_TOOLS.work_item_close, 'function', 'the tool is served');
  assert.ok(toolSchemas.some((schema) => schema.name === 'work_item_close'), 'and listed');
  const closed = await employee('work_item_close', { work_item_id: recent.workItemId });
  assert.equal(closed.isError, false, closed.text);
  assert.equal(closed.content.closed, true, closed.text);
  const { rows: [row] } = await fx.client.query('SELECT approval_status, executed_at, result FROM agent_actions WHERE id = $1', [recent.workItemId]);
  assert.equal(row.approval_status, 'approved');
  assert.ok(row.executed_at, 'settled');
  assert.equal(row.result.work_outcome, 'completed');
  const closedDoc = await employeeEditable('of1closed');
  const afterClose = await employee('document_edit', replaceB(closedDoc, 'Beta closed', { work_item_id: recent.workItemId }));
  assert.equal(afterClose.content.code, 'WORK_ITEM_UNAVAILABLE', afterClose.text);
  const again = await employee('work_item_close', { work_item_id: recent.workItemId });
  assert.equal(again.isError, false, again.text);
  assert.equal(again.content.closed, true, 'idempotent');

  // Never an action that isn't a work item, nor another employee's item, nor an unknown id: nothing changes.
  const [editAction] = await editActions(recentDoc.id);
  const notWork = await employee('work_item_close', { work_item_id: editAction.id });
  assert.equal(notWork.content.code, 'WORK_ITEM_NOT_FOUND', notWork.text);
  const otherEmployee = randomUUID();
  await fx.client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_byoa, runtime_kind, created_by)
    VALUES ($1, $2, $3, 'Other agent', $4, 'custom', 'Test.', 'standard', true, true, 'custom_mcp', $5)`,
  [otherEmployee, fx.orgId, fx.people.agentUser, `of1-other-${run}`, fx.people.owner]);
  try {
    const theirs = await mentionIn(fx.spaces.team, sam, 'For the other agent', otherEmployee);
    const refusedTheirs = await employee('work_item_close', { work_item_id: theirs.workItemId });
    assert.equal(refusedTheirs.content.code, 'WORK_ITEM_NOT_FOUND', refusedTheirs.text);
    const { rows: [still] } = await fx.client.query('SELECT approval_status FROM agent_actions WHERE id = $1', [theirs.workItemId]);
    assert.equal(still.approval_status, 'pending', 'another employee\'s item is untouched');
    await fx.client.query('DELETE FROM agent_actions WHERE id = $1', [theirs.workItemId]);
  } finally {
    await fx.client.query('DELETE FROM agent_employees WHERE id = $1', [otherEmployee]);
  }
  const unknown = await employee('work_item_close', { work_item_id: randomUUID() });
  assert.equal(unknown.content.code, 'WORK_ITEM_NOT_FOUND', unknown.text);
});

test('consult O-F1: a task assignment authorizes while its task is still the employee\'s and open, and for 24 hours', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(member, 'direct');
  const projectId = randomUUID();
  const taskId = randomUUID();
  await fx.client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, NULL)',
    [projectId, fx.orgId, `M8 O-F1 ${run}`, `F1${run.slice(0, 3)}`.toUpperCase()]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id) VALUES ($1, $2, $3, 1, 'Tidy the plan', 'todo', $4, $5)`,
    [taskId, fx.orgId, projectId, member, fx.people.agentUser]);
  await handleAgentEmployeeTask({ id: randomUUID(), name: 'agent-employee-task', attempts: 1, data: { taskId, orgId: fx.orgId, employeeId, assignedBy: member } } as any);
  const { rows: [work] } = await fx.client.query(`SELECT id FROM agent_actions WHERE org_id = $1 AND agent_employee_id = $2
    AND action = 'task_assigned' AND params->>'task_id' = $3`, [fx.orgId, employeeId, taskId]);
  assert.ok(work, 'the assignment\'s work item');
  const tryEdit = async (label: string) => employee('document_edit', replaceB(await employeeEditable(label), `Beta ${label}`, { work_item_id: work.id }));
  const setTask = (patch: string, values: unknown[] = []) => fx.client.query(`UPDATE tasks SET ${patch} WHERE id = $1`, [taskId, ...values]);

  assert.equal((await tryEdit('of1assigned')).content.landing, 'direct', 'assigned and open');
  // Reassigned to someone else: refused.
  await setTask('assignee_id = $2', [member]);
  assert.equal((await tryEdit('of1reassigned')).content.code, 'WORK_ITEM_UNAVAILABLE', 'reassigned');
  // An additional assignee counts as assigned.
  await fx.client.query('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), taskId, fx.people.agentUser]);
  assert.equal((await tryEdit('of1additional')).content.landing, 'direct', 'an additional assignee');
  // Done, or cancelled: refused.
  await setTask(`status = 'done'`);
  assert.equal((await tryEdit('of1done')).content.code, 'WORK_ITEM_UNAVAILABLE', 'done');
  await setTask(`status = 'cancelled'`);
  assert.equal((await tryEdit('of1cancelled')).content.code, 'WORK_ITEM_UNAVAILABLE', 'cancelled');
  // Open and assigned again, but the item is 25 hours old: refused.
  await setTask(`status = 'in_progress', assignee_id = $2`, [fx.people.agentUser]);
  assert.equal((await tryEdit('of1reopened')).content.landing, 'direct', 'reopened');
  await ageWorkItem(work.id, 25);
  assert.equal((await tryEdit('of1aged')).content.code, 'WORK_ITEM_UNAVAILABLE', '25 hours old');
});

test('consult O-F1: the asker\'s "just do it" counts only from a message less than 24 hours old; approval after the window still applies', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'suggest');
  const fresh = await mention(sam, 'Tighten the plan, just do it');
  const freshEdit = await employee('document_edit', replaceB(await employeeEditable('of1fresh'), 'Beta fresh', { work_item_id: fresh.workItemId }));
  assert.equal(freshEdit.content.landing, 'direct', freshEdit.text);
  assert.equal(freshEdit.content.reason, 'request_direct');
  // The same words in a message 25 hours old, on a work item still within its window: the phrase counts for nothing.
  const old = await mention(sam, 'Tighten the plan, just do it');
  await fx.client.query(`UPDATE messages SET created_at = now() - interval '25 hours' WHERE id = $1`, [old.messageId]);
  const oldEdit = await employee('document_edit', replaceB(await employeeEditable('of1oldphrase'), 'Beta old phrase', { work_item_id: old.workItemId }));
  assert.equal(oldEdit.content.landing, 'suggest', oldEdit.text);
  assert.equal(oldEdit.content.reason, 'mode_suggest', 'Sam\'s own setting decides');

  // A suggestion already queued: Sam's approval is the authority, also once its work item is past the window (I1).
  const queued = await employeeSuggestion('of1approve');
  await ageWorkItem(queued.ask.workItemId, 25);
  const applied = await applyAsSam(queued.doc.id, queued.suggestion.id);
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await blocks(queued.doc.id))[1]![1], queued.body);
});

test('O-F2: unkeyed note content stays unsupported across changes, repeats and suggestions', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const note = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `O-F2 ${run}`, json: { type: 'doc', content: [paragraph(`${token('of2')}-a`, 'Start')] } });
  const contentA = `<p>Alpha ${token('of2a')}</p>`;
  const contentB = `<p>Bravo ${token('of2b')}</p>`;
  const ctx = await noteWriter();
  for (const content of [contentA, contentB, contentA, contentA, '<p>Start</p>']) {
    await assertContentHeld(ctx, note, content);
  }
  const driveId = await privateDrive([[member, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [driveId]);
  const suggested = await fx.insertDocument({ driveId, title: `O-F2 suggest ${run}`, json: { type: 'doc', content: [paragraph(`${token('of2s')}-a`, 'Start')] } });
  await assertContentHeld(ctx, suggested, contentA);
  await assertContentHeld(ctx, suggested, contentA);
});

test('O-F2 writer control: A/B/A writes three versions, unchanged content and repeated suggestions are stable', { skip }, async () => {
  const { liveDocumentState, editLeavesContent } = await import('../src/lib/agent-document-write-tools.js');
  const { member } = fx.people;
  await setTrust('standard');
  await setMode(member, 'direct');
  const note = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `O-F2 ${run}`, json: { type: 'doc', content: [paragraph(`${token('of2')}-a`, 'Start')] } });
  const contentA = `Alpha ${token('of2a')}`;
  const contentB = `Bravo ${token('of2b')}`;
  const inputFor = async (id: string, body: string) => {
    const state = await liveDocumentState(fx.orgId, id);
    assert.ok(state && state.blockIds[0]);
    const input = replaceB({ id, b: state.blockIds[0] }, body, { idempotency_key: state.contentHash });
    return { input, unchanged: editLeavesContent(state.json, input) };
  };
  const bodies = async (documentId: string) => (await blocks(documentId)).map(([, body]) => body);
  for (const [step, content] of [['A', contentA], ['B', contentB], ['A again', contentA]] as const) {
    const { input, unchanged } = await inputFor(note, content);
    assert.equal(unchanged, false);
    const answered = await domainEdit(input);
    assert.equal(answered.isError, false, `${step}: ${answered.text}`);
    assert.equal(answered.content.landing, 'direct', `${step}: ${answered.text}`);
  }
  assert.equal((await agentVersions(note)).length, 3, 'the third call wrote');
  assert.deepEqual(await bodies(note), [`Alpha ${token('of2a')}`], 'the note reads A');
  const revision = await revisionOf(note);
  assert.equal((await inputFor(note, contentA)).unchanged, true);
  assert.equal((await agentVersions(note)).length, 3, 'no new version');
  assert.equal(await revisionOf(note), revision, 'nothing stored');

  // An exact retry from the same starting state replays: on a suggest-only drive, the same suggestion.
  const driveId = await privateDrive([[member, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [driveId]);
  const suggested = await fx.insertDocument({ driveId, title: `O-F2 suggest ${run}`, json: { type: 'doc', content: [paragraph(`${token('of2s')}-a`, 'Start')] } });
  const queued = await domainEdit((await inputFor(suggested, contentA)).input);
  assert.equal(queued.content.landing, 'suggest', queued.text);
  assert.ok(queued.content.action_id, queued.text);
  const replayed = await domainEdit((await inputFor(suggested, contentA)).input);
  assert.equal(replayed.content.landing, 'suggest', replayed.text);
  assert.equal(replayed.content.action_id, queued.content.action_id, 'the same request');
  assert.equal((await suggestionsOf(suggested)).length, 1, 'one suggestion');
  assert.equal((await editActions(suggested)).length, 1, 'one action');
});

test('consult O-F2: an employee\'s document_edit takes an optional idempotency_key: X, Y, then X again under one work item writes; the same key replays', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const ask = await mention(sam, 'Please rework the second paragraph');
  const doc = await employeeEditable('of2emp');
  const bodyX = `Beta X ${token('of2x')}`;
  const bodyY = `Beta Y ${token('of2y')}`;
  const keyed = (body: string, key: string) => replaceB(doc, body, { work_item_id: ask.workItemId, idempotency_key: key });
  for (const [body, key] of [[bodyX, `of2-1-${run}`], [bodyY, `of2-2-${run}`], [bodyX, `of2-3-${run}`]] as const) {
    const edited = await employee('document_edit', keyed(body, key));
    assert.equal(edited.content.landing, 'direct', `${key}: ${edited.text}`);
  }
  assert.equal((await agentVersions(doc.id)).length, 3, 'X again, under its own key, wrote');
  assert.equal((await blocks(doc.id))[1]![1], bodyX);
  const retried = await employee('document_edit', keyed(bodyX, `of2-3-${run}`));
  assert.equal(retried.content.reason, 'already_applied', retried.text);
  assert.equal((await agentVersions(doc.id)).length, 3, 'the retry wrote nothing');
  const schema = toolSchemas.find((row) => row.name === 'document_edit') as any;
  assert.ok(schema.inputSchema.properties.idempotency_key, 'the employee schema offers it');
  assert.ok(!schema.inputSchema.required.includes('idempotency_key'), 'optional for an employee');
});

test('consult S-F2: a work item cancelled while the apply waits for the document is fenced inside the write; one completed still applies; the item is held FOR SHARE', { skip }, async () => {
  assert.equal(typeof suggestionsModule._setSuggestionApplyBeforeWriteHookForTest, 'function', 'the apply seam');
  let fired = 0;
  const inCommit = deferred();
  const releaseCommit = deferred();
  const started: Array<Promise<unknown>> = [];
  await withTeardown('S-F2', async () => {
    // Cancelled (rejected: consult confirm C1) after the apply's checks, while it waits for the document: refused in
    // the write, nothing written.
    const gone = await employeeSuggestion('sf2gone');
    const revision = await revisionOf(gone.doc.id);
    suggestionsModule._setSuggestionApplyBeforeWriteHookForTest(async () => {
      fired += 1;
      await reject(gone.ask.workItemId);
    });
    const refused = await applyAsSam(gone.doc.id, gone.suggestion.id);
    assert.notEqual(refused.status, 200, await refused.clone().text());
    const [action] = await editActions(gone.doc.id);
    assert.equal(JSON.parse(action.error).error, suggestionsModule.SUGGESTION_WORK_ITEM_CANCELLED_REASON);
    assert.equal((await suggestionsOf(gone.doc.id))[0].status, 'cancelled');
    assert.deepEqual(await blocks(gone.doc.id), [[gone.doc.a, 'Alpha intro'], [gone.doc.b, 'Beta body']]);
    assert.equal(await revisionOf(gone.doc.id), revision, 'nothing stored');

    // Completed meanwhile (the employee's turn ended): it still applies (I1).
    const done = await employeeSuggestion('sf2done');
    suggestionsModule._setSuggestionApplyBeforeWriteHookForTest(async () => {
      fired += 1;
      await complete(done.ask.workItemId);
    });
    const applied = await applyAsSam(done.doc.id, done.suggestion.id);
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.equal((await blocks(done.doc.id))[1]![1], done.body);
    assert.equal(fired, 2);
    suggestionsModule._setSuggestionApplyBeforeWriteHookForTest(null);

    // Fenced through commit: paused just before the write commits, the work item is held (FOR UPDATE can't take it),
    // and so (consult confirm S-F2) is its Agent Channel event.
    const held = await employeeSuggestion('sf2held');
    const heldEvent = await workItemEvent(held.ask, 'delivered');
    collabTestSeams.beforeWriteCommit = async (documentId: string) => {
      if (documentId !== held.doc.id) return;
      inCommit.resolve();
      await releaseCommit.promise;
    };
    const applying = applyAsSam(held.doc.id, held.suggestion.id);
    started.push(applying);
    const early = await within(Promise.race([inCommit.promise.then(() => null), applying]), 'the apply reaches its commit');
    assert.equal(early, null, 'the apply paused before its commit');
    await withHolder(async (client) => {
      assert.equal(await probeLock(client, 'SELECT 1 FROM agent_actions WHERE id = $1 FOR UPDATE', [held.ask.workItemId]), 'busy',
        'the work item is held until the write commits');
      assert.equal(await probeLock(client, 'SELECT 1 FROM agent_channel_events WHERE id = $1 FOR UPDATE', [heldEvent]), 'busy',
        'its channel event is held until the write commits');
    });
    releaseCommit.resolve();
    const heldApplied = await within(applying, 'the apply commits once released');
    assert.equal(heldApplied.status, 200, await heldApplied.clone().text());
  }, async () => {
    releaseCommit.resolve();
    suggestionsModule._setSuggestionApplyBeforeWriteHookForTest?.(null);
    collabTestSeams.beforeWriteCommit = null;
    await Promise.allSettled(started);
  });
});

test('consult S-F3: a breaker tripped between the decision and the write makes the employee\'s edit a suggestion', { skip }, async () => {
  const sam = fx.people.member;
  await setTrust('standard');
  await setEmployeeTrust('standard');
  await setMode(sam, 'direct');
  const ask = await mention(sam, 'Please tighten the second paragraph');
  const doc = await employeeEditable('sf3');
  let tripped = 0;
  await withTeardown('S-F3', async () => {
    writeTools._setBeforeDirectEditWriteHookForTest(async (documentId: string) => {
      if (documentId !== doc.id) return;
      tripped += 1;
      await fx.client.query('UPDATE agent_employees SET unhealthy = true WHERE id = $1', [employeeId]);
    });
    const edited = await employee('document_edit', replaceB(doc, `Beta ${token('sf3body')}`, { work_item_id: ask.workItemId }));
    assert.equal(tripped, 1, 'decided direct, then the breaker tripped');
    assert.equal(edited.content.landing, 'suggest', edited.text);
    assert.equal(edited.content.reason, 'conservative_trust', edited.text);
    assert.equal((await agentVersions(doc.id)).length, 0, 'nothing written');
    assert.equal((await suggestionsOf(doc.id)).length, 1, 'a suggestion');
    assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
  }, async () => {
    writeTools._setBeforeDirectEditWriteHookForTest(null);
    await fx.client.query('UPDATE agent_employees SET unhealthy = false WHERE id = $1', [employeeId]);
  });
});

// ---------------------------------------------------------------------------
// Consult confirmation (consult-M8-confirm-settlement.md): S-F2 and C1.

test('consult confirm S-F2: the apply\'s check inside its write reads the work item\'s event FOR SHARE: a cancellation of the event alone, in flight then, is waited for and refuses the apply', { skip }, async () => {
  assert.equal(typeof suggestionsModule._setSuggestionApplyInWriteHookForTest, 'function', 'the in-write seam');
  const gone = await employeeSuggestion('cfsf2');
  const eventId = await workItemEvent(gone.ask, 'delivered');
  const revision = await revisionOf(gone.doc.id);
  const holder = new pg.Client({ connectionString: url! });
  await holder.connect();
  const holderPid = await backendPid(holder);
  const inFlight = deferred();
  const started: Array<Promise<unknown>> = [];
  await withTeardown('confirm S-F2', async () => {
    // Inside the apply's write, just before its check: the event (and only the event) is being cancelled, its row
    // updated by another transaction that hasn't committed yet (as routes/agent-channel.ts's ack does first).
    suggestionsModule._setSuggestionApplyInWriteHookForTest(async (actionId: string) => {
      if (actionId !== gone.action.id) return;
      await holder.query('BEGIN');
      await holder.query(`UPDATE agent_channel_events SET status = 'cancelled', work_outcome = 'cancelled', updated_at = now() WHERE id = $1`, [eventId]);
      inFlight.resolve();
    });
    const applying = applyAsSam(gone.doc.id, gone.suggestion.id);
    started.push(applying);
    const early = await within(Promise.race([inFlight.promise.then(() => null), applying]), 'the apply reaches its check');
    assert.equal(early, null, 'the cancellation is in flight before the check');
    // The check waits for the event's row (FOR SHARE), behind the cancellation; then the cancellation commits.
    const [waiting] = await blockedBy(holderPid, 1);
    assert.ok(waiting, 'the apply waits for the event');
    await holder.query('COMMIT');
    const refused = await within(applying, 'the apply answers once the cancellation committed') as Response;
    assert.notEqual(refused.status, 200, await refused.clone().text());
    const [action] = await editActions(gone.doc.id);
    assert.equal(JSON.parse(action.error).error, suggestionsModule.SUGGESTION_WORK_ITEM_CANCELLED_REASON);
    assert.equal((await suggestionsOf(gone.doc.id))[0].status, 'cancelled');
    assert.deepEqual(await blocks(gone.doc.id), [[gone.doc.a, 'Alpha intro'], [gone.doc.b, 'Beta body']], 'nothing written');
    assert.equal(await revisionOf(gone.doc.id), revision, 'nothing stored');
    assert.equal((await agentVersions(gone.doc.id)).length, 0, 'no agent version');
  }, async () => {
    suggestionsModule._setSuggestionApplyInWriteHookForTest?.(null);
    await holder.query('ROLLBACK').catch(() => undefined);
    await Promise.allSettled(started);
    await holder.end().catch(() => undefined);
  });
});

test('consult confirm C1: the attention sweep\'s expiry of a work item is not a cancellation: the asker still applies its suggestion; an explicit cancellation still refuses', { skip }, async () => {
  // A day later the real sweep expires the pending work item (its 24-hour TTL); Sam's approval still applies it.
  const aged = await employeeSuggestion('c1aged');
  await ageWorkItem(aged.ask.workItemId, 25);
  await maintainAttentionSystem();
  const { rows: [item] } = await fx.client.query('SELECT approval_status FROM agent_actions WHERE id = $1', [aged.ask.workItemId]);
  assert.equal(item.approval_status, 'expired', 'the sweep expired the work item');
  const applied = await applyAsSam(aged.doc.id, aged.suggestion.id);
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await blocks(aged.doc.id))[1]![1], aged.body, 'applied');

  // An explicit cancellation still refuses it, with nothing written.
  for (const how of ['rejected', 'outcome', 'event'] as const) {
    const gone = await employeeSuggestion(`c1${how}`);
    const revision = await revisionOf(gone.doc.id);
    if (how === 'rejected') await reject(gone.ask.workItemId);
    else if (how === 'outcome') await cancelOutcome(gone.ask.workItemId);
    else await workItemEvent(gone.ask, 'cancelled');
    const refused = await applyAsSam(gone.doc.id, gone.suggestion.id);
    assert.notEqual(refused.status, 200, `${how}: ${await refused.clone().text()}`);
    const [action] = await editActions(gone.doc.id);
    assert.equal(JSON.parse(action.error).error, suggestionsModule.SUGGESTION_WORK_ITEM_CANCELLED_REASON, how);
    assert.deepEqual(await blocks(gone.doc.id), [[gone.doc.a, 'Alpha intro'], [gone.doc.b, 'Beta body']], how);
    assert.equal(await revisionOf(gone.doc.id), revision, how);
  }
});
