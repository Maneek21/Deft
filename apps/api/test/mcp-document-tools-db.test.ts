/**
 * M8: MCP document tools for people (personal MCP tokens) and outside agents
 * (BYOA employees): document_search, document_get, drive_list,
 * document_create and document_edit (spec 5.7; plan Task M8 with the 25 Nov
 * consult's changes; the M8 dispatch's rulings 1-5).
 *
 * - A person's document_edit lands by their own setting: the call is their
 *   own instruction (no phrase needed), and their mode can only lower it.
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
      'agent_actions', 'agent_channel_events', 'job_queue', 'messages']) {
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
  await fx.client.query('UPDATE agent_employees SET trust_level = $1 WHERE id = $2', [level, employeeId]);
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
  document_id: doc.id, ops: [{ op: 'replace', block_id: doc.b, markdown: body }], summary: 'Tighten the second paragraph', ...extra,
});

/** A private drive with these members. */
async function privateDrive(members: Array<[string, 'view' | 'comment' | 'edit' | 'full']>): Promise<string> {
  const driveId = await fx.insertDrive({ kind: 'private', name: `M8 private ${randomUUID().slice(0, 6)}` });
  for (const [user, role] of members) await fx.addDriveMember(driveId, { user }, role);
  return driveId;
}

// ---------------------------------------------------------------------------
// The brief's tests

test('a person\'s MCP document_edit lands by their own setting', { skip }, async () => {
  const { member } = fx.people;
  await setTrust('standard');

  // "Apply straight in": no phrase needed, the call is their own instruction.
  await setMode(member, 'direct');
  const direct = await twoBlocks(fx.workspaceDriveId, token('pdirect'), 'Person direct');
  const body = `Beta ${token('pdbody')}`;
  const applied = await person('document_edit', replaceB(direct, body));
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
  const queued = await person('document_edit', replaceB(suggested, `Beta ${token('psbody')}`));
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
  const notRaised = await person('document_edit', replaceB(raised, 'Beta raised', { mode: 'direct' }));
  assert.equal(notRaised.content.landing, 'suggest', notRaised.text);
  assert.equal(notRaised.content.reason, 'mode_suggest');
  await setMode(member, 'direct');
  const lowered = await twoBlocks(fx.workspaceDriveId, token('plower'), 'Person lower');
  const lower = await person('document_edit', replaceB(lowered, 'Beta lowered', { mode: 'suggest' }));
  assert.equal(lower.content.landing, 'suggest', lower.text);
  assert.equal(lower.content.reason, 'request_suggest');

  // Conservative and a suggestions-only drive still apply.
  await setTrust('conservative');
  const conservative = await twoBlocks(fx.workspaceDriveId, token('pcons'), 'Person conservative');
  const cons = await person('document_edit', replaceB(conservative, 'Beta conservative'));
  assert.equal(cons.content.reason, 'conservative_trust', cons.text);
  await setTrust('standard');
  const onlySuggest = await privateDrive([[member, 'full']]);
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = $1', [onlySuggest]);
  const suggestOnly = await twoBlocks(onlySuggest, token('pso'), 'Person suggest-only');
  const so = await person('document_edit', replaceB(suggestOnly, 'Beta suggest-only'));
  assert.equal(so.content.reason, 'drive_suggest_only', so.text);

  // A person who can only comment is refused.
  const commentDrive = await privateDrive([[fx.people.member2, 'comment']]);
  const commentOnly = await twoBlocks(commentDrive, token('pcomment'), 'Comment only');
  const refused = await person('document_edit', replaceB(commentOnly, 'Beta'), personCtx(fx.people.member2));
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
  const result = await employee('document_edit', replaceB(doc, 'Beta conservative', { work_item_id: ask.workItemId }), employeeCtx({ trust: 'conservative' }));
  assert.equal(result.content.landing, 'suggest', result.text);
  assert.equal(result.content.reason, 'conservative_trust');
  assert.deepEqual(await blocks(doc.id), [[doc.a, 'Alpha intro'], [doc.b, 'Beta body']]);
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

  // canHoldDocumentAccessLocked locks an agent's users row FOR SHARE (a person's is not locked).
  const holder = new pg.Client({ connectionString: url! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id = ANY($1::text[]) FOR UPDATE', [[fx.people.agentUser, fx.people.member]]);
    await assert.rejects(db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
      await canHoldDocumentAccessLocked(tx, fx.orgId, fx.people.agentUser);
    }), (error: any) => String(error?.code ?? error?.cause?.code) === '55P03' || /lock timeout/i.test(String(error?.message)), 'it waits for the agent\'s users row');
    const personHolds = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
      return canHoldDocumentAccessLocked(tx, fx.orgId, fx.people.member);
    });
    assert.equal(personHolds, true);
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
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
  const first = await person('document_edit', args, ctx);
  assert.equal(first.content.reason, 'asker_cannot_edit', first.text);
  const [claim] = await editActions(doc.id);
  assert.ok(claim.executed_at && claim.error, 'the claim was settled with the refusal');
  await fx.addDriveMember(driveId, { user: member2 }, 'edit');
  const retried = await person('document_edit', args, ctx);
  assert.equal(retried.isError, false, retried.text);
  assert.equal(retried.content.landing, 'direct');
  const after = await editActions(doc.id);
  assert.equal(after.length, 1, 'the same claim, not a second action');
  assert.equal(after[0].id, claim.id);
  assert.deepEqual(retried.content.undo, { action_id: claim.id });
  assert.equal((await blocks(doc.id))[1]![1], `Beta ${token('c1body')}`);
  // A retry once applied answers it again; it writes nothing more.
  const again = await person('document_edit', args, ctx);
  assert.equal(again.content.reason, 'already_applied', again.text);
  assert.equal((await agentVersions(doc.id)).length, 1);

  // C2: a refused claim (a block that isn't there), its row held by a write in flight: the retry doesn't wait.
  const busyKey = `m8-c2-${run}`;
  const missing = { document_id: doc.id, ops: [{ op: 'replace', block_id: 'no-such-block', markdown: 'x' }], summary: 'Fix', idempotency_key: busyKey };
  const refused = await person('document_edit', missing, ctx);
  assert.equal(refused.content.code, 'BLOCK_NOT_FOUND', refused.text);
  const busyClaim = (await editActions(doc.id)).find((row) => row.id !== claim.id)!;
  const holder = new pg.Client({ connectionString: url! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM agent_actions WHERE id = $1 FOR UPDATE', [busyClaim.id]);
    const started = Date.now();
    const busy = await Promise.race([
      person('document_edit', missing, ctx),
      new Promise<Answer>((resolve) => setTimeout(() => resolve({ isError: true, content: { code: 'WAITED' }, text: 'waited' }), 5_000)),
    ]);
    assert.equal(busy.content.code, 'EDIT_TAKEN_OVER', busy.text);
    assert.ok(Date.now() - started < 5_000, 'answered without waiting for the write');
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
  // Released: the retry takes the refused claim over and decides again (still refused, the same claim).
  const decidedAgain = await person('document_edit', missing, ctx);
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
  assert.equal(noWrite.text, 'Missing MCP scope: write:workspace');
  assert.equal((await person('document_create', { title: 'x' }, readOnly)).text, 'Missing MCP scope: write:workspace');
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

test('document_create: a person\'s document now, retry-safe; an employee\'s as a governed write', { skip }, async () => {
  const { member } = fx.people;
  const title = `Created ${token('create')}`;
  const key = `m8-create-${run}`;
  const made = await person('document_create', { title, markdown: '# Heading\n\nBody', idempotency_key: key });
  assert.equal(made.isError, false, made.text);
  assert.equal(made.content.created, true);
  assert.equal(made.content.title, title);
  const { rows: [created] } = await fx.client.query('SELECT created_by, title FROM documents WHERE id = $1', [made.content.document_id]);
  assert.deepEqual([created.created_by, created.title], [member, title]);
  const replay = await person('document_create', { title, markdown: '# Heading\n\nBody', idempotency_key: key });
  assert.equal(replay.content.document_id, made.content.document_id, 'the retry answers the same document');
  const { rows: stored } = await fx.client.query(`SELECT metadata FROM oauth_audit_events WHERE org_id = $1 AND event = 'mcp_idempotency_result'
    AND metadata->>'tool_name' = 'document_create'`, [fx.orgId]);
  assert.equal(stored.length, 1);
  assert.ok(!text(stored[0].metadata).includes(title), 'the stored answer keeps no title');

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
  for (const [old, replacement] of [['note_list', 'document_search'], ['note_get', 'document_get'], ['note_create', 'document_create'], ['note_update', 'document_edit']]) {
    assert.ok(String(byName.get(old!)?.description).startsWith(`Deprecated: use ${replacement}`), old);
  }
  assert.equal(byName.get('document_edit')?.inputSchema?.properties?.work_item_id, undefined);
  assert.ok(byName.get('document_edit')?.inputSchema?.properties?.idempotency_key);
  assert.ok((toolSchemas.find((schema) => schema.name === 'document_edit')?.inputSchema as any)?.properties?.work_item_id, 'an employee schema names the work item');
  // The executor charges a document write once, when it runs: the MCP call itself is not charged again.
  assert.equal(shouldConsumeAgentDailyActionBudget('document_edit'), false);
  assert.equal(shouldConsumeAgentDailyActionBudget('document_create'), false);
  const warn = mock.method(console, 'warn', () => undefined);
  try {
    await HUMAN_TOOLS.note_list!({}, personCtx(fx.people.member));
    assert.ok(warn.mock.calls.some((call) => call.arguments[0] === '[deprecated] note_list: use document_search'));
  } finally {
    warn.mock.restore();
  }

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
