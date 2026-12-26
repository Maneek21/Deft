/**
 * Agent edit suggestions (plan Task M6, with the 25 Nov consult's changes):
 * proposing, the list everyone sees and the review only the asker sees,
 * applying some blocks (the executor, moved here from M7), conflicts,
 * rejection from the chat card, the 14-day expiry, and the paths that close
 * a suggestion without a decision (the room rule, access loss). Only the
 * person who asked decides, with no owner or admin fallback.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-suggestions-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { agentActions } from '@deft/db/schema';
import { eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToText, yDocToJson } from '@deft/doc-schema';
import { EMPTY_DOCUMENT_BLOCK_ID } from '../src/collab/persistence.js';
import { readCurrentDocument } from '../src/collab/server.js';
import { _setReviewerRecheckHookForTest, viewerReviewAuthority } from '../src/lib/agent-approval-resolver.js';
import { syncApprovalToAttention, transitionAttentionItem } from '../src/lib/attention.js';
import { maintainAttentionSystem } from '../src/lib/attention-maintenance.js';
import { closeDb, db } from '../src/lib/db.js';
import { applyOpsToJson, undoAgentEdit, type DocumentEditOp } from '../src/lib/document-edit.js';
import {
  expireStaleSuggestions, proposeDocumentEdit, SUGGESTION_ACCESS_LOST_REASON, SUGGESTION_EXPIRED_REASON,
} from '../src/lib/document-suggestions.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { cancelLostRoomActions, LOST_ROOM_CANCEL_REASON } from '../src/lib/lost-room-action-cancellation.js';
import { agentRoutes } from '../src/routes/agent.js';
import { documentRoutes } from '../src/routes/documents.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import {
  documentSuggestionExpiryKey, ensureDocumentSuggestionExpiry, nextDocumentSuggestionExpiryRun,
} from '../src/workers/handlers/document-suggestion-expiry.js';
import { APPROVAL_INTERRUPTED_ERROR } from '../src/lib/agent-action-execution-lease.js';
import * as suggestionsModule from '../src/lib/document-suggestions.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestClient, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

type JSONContent = Parameters<typeof jsonToText>[0];

let fx: DrivesFixture | undefined;
let srv: CollabTestServer | undefined;
let deftyId = '';

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('suggest', {
    routes: [{ path: '/api/documents', app: documentRoutes }, { path: '/api/agent', app: agentRoutes }, { path: '/api/spaces', app: spaceRoutes }],
  });
  srv = await startCollabTestServer(fx);
  deftyId = await ensureDeftyMembership(fx.orgId);
});

after(async () => {
  _setReviewerRecheckHookForTest(null);
  await srv?.close();
  if (fx) {
    for (const table of ['document_suggestions', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'messages', 'job_queue']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.client.query("DELETE FROM job_queue WHERE dedupe_key LIKE 'document-suggestion-expiry:%' AND org_id IS NULL");
    await fx.teardown();
  }
  await closeDb();
});

// ---------------------------------------------------------------------------
// Helpers

const paragraph = (id: string, text: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const docOf = (...blocks: JSONContent[]): JSONContent => ({ type: 'doc', content: blocks });

type Doc = { id: string; a: string; b: string; c: string };

/** A document of three paragraphs (Alpha, Beta, Gamma) in the Workspace drive, or `driveId`. */
async function threeBlocks(driveId?: string): Promise<Doc> {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const id = await fx!.insertDocument({
    driveId: driveId ?? fx!.workspaceDriveId, title: 'Plan',
    json: docOf(paragraph(a, 'Alpha'), paragraph(b, 'Beta'), paragraph(c, 'Gamma')),
  });
  return { id, a, b, c };
}

/** The document's current content with block ids (live when loaded). */
async function liveJson(documentId: string): Promise<JSONContent> {
  const state = await readCurrentDocument(documentId, fx!.orgId);
  assert.ok(state, 'the document has a state');
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return ensureBlockIds(yDocToJson(doc));
  } finally {
    doc.destroy();
  }
}

/** The document's top-level blocks as [id, text]. */
async function blocks(documentId: string): Promise<Array<[string, string]>> {
  return ((await liveJson(documentId)).content ?? []).map((node) => [String(node.attrs?.id), jsonToText({ type: 'doc', content: [node] }).trim()]);
}

async function revision(documentId: string): Promise<number> {
  const { rows: [row] } = await fx!.client.query('SELECT revision FROM documents WHERE id = $1', [documentId]);
  return Number(row.revision);
}

/** Someone typing `text` at the end of block `id`, through the one writer. */
async function typeInto(documentId: string, userId: string, id: string, text: string): Promise<void> {
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId }, reason: 'restore',
    mutate: (doc) => {
      const element = doc.getXmlFragment('default').toArray()
        .find((child): child is Y.XmlElement => child instanceof Y.XmlElement && child.getAttribute('id') === id);
      assert.ok(element, `block ${id} is in the document`);
      const run = element.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText);
      assert.ok(run, `block ${id} holds text`);
      doc.transact(() => run.insert(run.length, text));
    },
  });
}

/** A chat of `type` with `members`. */
async function room(type: 'dm' | 'private', members: string[]): Promise<string> {
  const id = randomUUID();
  await fx!.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [id, fx!.orgId, `room-${id.slice(0, 8)}`, type, fx!.people.owner]);
  for (const user of members) {
    await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  return id;
}

const dms = new Map<string, string>();
/** The person's DM with Defty, where they asked. */
async function dmOf(userId: string): Promise<string> {
  if (!dms.has(userId)) dms.set(userId, await room('dm', [userId, deftyId]));
  return dms.get(userId)!;
}

const SUMMARY = 'Tighten the plan';

/** The three operations most tests use: replace a, add a block after b, delete c. */
const threeOps = (d: Doc): DocumentEditOp[] => [
  { op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' },
  { op: 'insert_after', block_id: d.b, markdown: 'A new point' },
  { op: 'delete', block_id: d.c },
];

type Suggested = { actionId: string; suggestionId: string };

/**
 * A pending `edit_document` action, as Defty's reply in the asker's chat
 * stores it (M7), and its suggestion, proposed in the same transaction.
 */
async function suggest(d: Doc, i: { asker?: string; ops?: DocumentEditOp[]; room?: string } = {}): Promise<Suggested> {
  const asker = i.asker ?? fx!.people.member;
  const chat = i.room ?? await dmOf(asker);
  const messageId = randomUUID();
  await fx!.client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'I have a suggestion')",
    [messageId, fx!.orgId, chat, deftyId]);
  const actionId = randomUUID();
  await fx!.client.query(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, $4, $5, 'mention', 'edit_document', $6, 'quick', 'pending')`,
  [actionId, fx!.orgId, asker, chat, messageId, JSON.stringify({ document_id: d.id, summary: SUMMARY })]);
  const { suggestionId } = await db.transaction((tx) => proposeDocumentEdit(tx, {
    orgId: fx!.orgId, documentId: d.id, actionId, askerId: asker, agentUserId: deftyId, ops: i.ops ?? threeOps(d),
  }));
  return { actionId, suggestionId };
}

type SuggestionState = {
  status: string; selected_block_ids: string[] | null; applied_block_ids: string[] | null; changed_block_ids: string[];
  resolved_by: string | null; resolved_at: Date | null; reviewed_revision: string | null;
};

async function suggestion(id: string): Promise<SuggestionState> {
  const { rows: [row] } = await fx!.client.query(`SELECT status, selected_block_ids, applied_block_ids, changed_block_ids, resolved_by, resolved_at,
    reviewed_revision FROM document_suggestions WHERE id = $1`, [id]);
  return row;
}

async function action(id: string): Promise<{ approval_status: string; error: string | null; executed_at: Date | null; approved_by_user_id: string | null; params: Record<string, unknown>; result: unknown }> {
  const { rows: [row] } = await fx!.client.query('SELECT approval_status, error, executed_at, approved_by_user_id, params, result FROM agent_actions WHERE id = $1', [id]);
  return row;
}

/** `value` as JSON reads it back (no undefined properties). */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const call = async (userId: string, method: string, path: string, body?: unknown) => {
  const response = await fx!.request(userId, method, path, body);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const listPath = (d: Doc) => `/api/documents/${d.id}/suggestions`;
const reviewPath = (d: Doc, s: Suggested) => `/api/documents/${d.id}/suggestions/${s.suggestionId}`;
const applyPath = (d: Doc, s: Suggested) => `${reviewPath(d, s)}/apply`;
const rejectPath = (d: Doc, s: Suggested) => `${reviewPath(d, s)}/reject`;

/** Makes the suggestion and its action look `ageMs` old (in the database's clock: timestamps carry no zone). */
async function age(s: Suggested, ageMs: number): Promise<void> {
  const at = "now() - ($2::bigint * interval '1 millisecond')";
  await fx!.client.query(`UPDATE document_suggestions SET created_at = ${at}, updated_at = ${at} WHERE id = $1`, [s.suggestionId, ageMs]);
  await fx!.client.query(`UPDATE agent_actions SET created_at = ${at}, updated_at = ${at} WHERE id = $1`, [s.actionId, ageMs]);
}

const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// The brief's tests

test('a proposed edit stores base, ops and proposed content and shows as pending to everyone, in full only to the asker', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const base = await liveJson(d.id);
  const at = await revision(d.id);
  const s = await suggest(d);

  const { rows: [row] } = await fx!.client.query('SELECT * FROM document_suggestions WHERE id = $1', [s.suggestionId]);
  const preview = applyOpsToJson(base, threeOps(d), { idSeed: s.actionId });
  assert.deepEqual(row.base_json, plain(base), 'the base is the live content');
  assert.equal(Number(row.base_revision), at);
  assert.deepEqual(row.ops, threeOps(d));
  assert.deepEqual(row.proposed_json, plain(preview.json));
  assert.deepEqual(row.changed_block_ids, preview.changedBlockIds);
  assert.equal(preview.changedBlockIds.length, 3);
  assert.equal(row.status, 'pending');
  assert.equal(row.asker_user_id, fx!.people.member);
  assert.equal(row.agent_user_id, deftyId);
  // Rule C4: the action names the suggestion and carries no document text.
  assert.deepEqual((await action(s.actionId)).params, { document_id: d.id, summary: SUMMARY, suggestion_id: s.suggestionId });
  assert.equal(await revision(d.id), at, 'proposing changes nothing');

  // The asker sees their own in the list; everyone else who can open the document only a count and a name.
  const mine = await call(fx!.people.member, 'GET', listPath(d));
  assert.equal(mine.status, 200);
  assert.equal(mine.body.mine.length, 1);
  assert.equal(mine.body.mine[0].id, s.suggestionId);
  assert.equal(mine.body.mine[0].status, 'pending');
  assert.equal(mine.body.mine[0].summary, SUMMARY);
  assert.equal(mine.body.mine[0].block_count, 3);
  // M9: the agent by id only, for the asker's banner (named through their own members list).
  assert.equal(mine.body.mine[0].agent_user_id, deftyId);
  assert.deepEqual(mine.body.others, []);
  const theirs = await call(fx!.people.member2, 'GET', listPath(d));
  assert.deepEqual(theirs, { status: 200, body: { mine: [], others: [{ pending: 1, asker_name: 'member' }] } });
  // A guest who shares no chat with the asker reads "A collaborator".
  const guest = await fx!.addPerson({ role: 'guest' });
  await fx!.share(d.id, { user: guest }, 'view');
  assert.deepEqual(await call(guest, 'GET', listPath(d)), { status: 200, body: { mine: [], others: [{ pending: 1, asker_name: 'A collaborator' }] } });
  assert.equal((await call(fx!.people.guest, 'GET', listPath(d))).status, 404, 'someone who cannot open the document');
  assert.equal((await call(fx!.people.outsider, 'GET', listPath(d))).status, 404, 'another workspace');

  // In full, to the asker only.
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  assert.equal(review.status, 200);
  const blocksById = new Map((base.content ?? []).map((node) => [String(node.attrs?.id), node]));
  const proposedById = new Map((preview.json.content ?? []).map((node) => [String(node.attrs?.id), node]));
  const added = preview.changedBlockIds[1]!;
  assert.equal(review.body.suggestion.id, s.suggestionId);
  assert.equal(review.body.suggestion.status, 'pending');
  assert.deepEqual(review.body.suggestion.asker, { id: fx!.people.member, name: 'member' });
  assert.equal(review.body.suggestion.revision, at);
  assert.deepEqual(review.body.suggestion.blocks, plain([
    // DOCS-UI U3 (A3): each block's previous sibling in the proposed document, by id (null first, or removed).
    { block_id: d.a, before: blocksById.get(d.a), after: proposedById.get(d.a), conflict: false, previous_block_id: null },
    { block_id: added, before: null, after: proposedById.get(added), conflict: false, previous_block_id: d.b },
    { block_id: d.c, before: blocksById.get(d.c), after: null, conflict: false, previous_block_id: null },
  ]));
  assert.equal(proposedById.get(added)?.type, 'paragraph');
  for (const viewer of [fx!.people.member2, fx!.people.owner, guest]) {
    const refused = await call(viewer, 'GET', reviewPath(d, s));
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'NOT_REQUESTER');
    assert.doesNotMatch(JSON.stringify(refused.body), /Alpha|Beta|Gamma|new point/);
  }
  assert.equal((await call(fx!.people.guest, 'GET', reviewPath(d, s))).status, 404);
  assert.equal((await call(fx!.people.outsider, 'GET', reviewPath(d, s))).status, 404);
  assert.equal((await call(fx!.people.member, 'GET', `/api/documents/${(await threeBlocks()).id}/suggestions/${s.suggestionId}`)).status, 404,
    'a suggestion is read on its own document only');
});

test('DOCS-UI U3: the review gives each block its previous sibling in the proposed document, to the asker only', { skip: !url && SKIP }, async () => {
  // Insert X after A, then replace A with "A + Z", and delete C: proposed A, Z, X, B; the review lists X, A, Z, C.
  const d = await threeBlocks();
  const s = await suggest(d, { ops: [
    { op: 'insert_after', block_id: d.a, markdown: 'Xray' },
    { op: 'replace', block_id: d.a, markdown: 'Alpha again\n\nZulu' },
    { op: 'delete', block_id: d.c },
  ] });
  const { rows: [row] } = await fx!.client.query('SELECT proposed_json, changed_block_ids FROM document_suggestions WHERE id = $1', [s.suggestionId]);
  const proposedIds = ((row.proposed_json as JSONContent).content ?? []).map((node) => String(node.attrs?.id));
  const [x, a, z, c] = row.changed_block_ids as [string, string, string, string];
  assert.equal(a, d.a);
  assert.equal(c, d.c);
  assert.deepEqual(proposedIds, [d.a, z, x, d.b], 'the proposed order is A, Z, X, B');

  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  assert.equal(review.status, 200);
  const shown = review.body.suggestion.blocks as Array<{ block_id: string; previous_block_id: string | null }>;
  assert.deepEqual(shown.map((block) => [block.block_id, block.previous_block_id]), [[x, z], [d.a, null], [z, d.a], [d.c, null]]);
  // It matches the proposed document: the id just before each block there, and null for the removed block.
  for (const block of shown) {
    const at = proposedIds.indexOf(block.block_id);
    assert.equal(block.previous_block_id, at <= 0 ? null : proposedIds[at - 1], block.block_id);
  }
  // Rule C4: an id, never text.
  for (const block of shown) assert.ok(block.previous_block_id === null || proposedIds.includes(block.previous_block_id));

  // Anyone else: still 403 NOT_REQUESTER, with no blocks and none of their ids.
  for (const viewer of [fx!.people.member2, fx!.people.owner]) {
    const refused = await call(viewer, 'GET', reviewPath(d, s));
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'NOT_REQUESTER');
    assert.equal(refused.body.blocks, undefined);
    assert.equal(refused.body.suggestion, undefined);
    const text = JSON.stringify(refused.body);
    assert.doesNotMatch(text, /previous_block_id|Xray|Zulu|Alpha/);
    for (const id of [x, z]) assert.ok(!text.includes(id), 'no proposed block id');
  }
});

test('only the asker may apply or reject; anyone else gets 403 NOT_REQUESTER', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d);
  const before = await blocks(d.id);
  for (const viewer of [fx!.people.member2, fx!.people.owner, fx!.people.admin]) {
    const applied = await call(viewer, 'POST', applyPath(d, s), { block_ids: 'all' });
    assert.equal(applied.status, 403, 'apply');
    assert.equal(applied.body.code, 'NOT_REQUESTER');
    const rejected = await call(viewer, 'POST', rejectPath(d, s));
    assert.equal(rejected.status, 403, 'reject');
    assert.equal(rejected.body.code, 'NOT_REQUESTER');
    // The chat card, the Inbox and MCP approve and reject through the action routes: the same answer.
    for (const verb of ['approve', 'reject']) {
      const card = await call(viewer, 'POST', `/api/agent/actions/${s.actionId}/${verb}`, {});
      assert.equal(card.status, 403, `card ${verb}: ${JSON.stringify(card.body)}`);
      assert.equal(card.body.code, 'NOT_REQUESTER', `card ${verb}`);
    }
  }
  // Someone who can't open the document learns nothing: 404, as for no suggestion at all.
  for (const stranger of [fx!.people.guest, fx!.people.outsider]) {
    for (const [method, path, body] of [['POST', applyPath(d, s), { block_ids: 'all' }], ['POST', rejectPath(d, s), undefined],
      ['POST', `/api/agent/actions/${s.actionId}/approve`, {}], ['POST', `/api/agent/actions/${s.actionId}/reject`, {}]] as const) {
      const answer = await call(stranger, method, path, body);
      assert.equal(answer.status, 404, `${path}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, 'NOT_FOUND');
    }
  }
  // A block the suggestion doesn't change, an empty choice and an unknown key are 400.
  for (const body of [{ block_ids: [d.b] }, { block_ids: [] }, { block_ids: 'all', extra: true }, { revision: 1 }]) {
    assert.equal((await call(fx!.people.member, 'POST', applyPath(d, s), body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await suggestion(s.suggestionId)).status, 'pending');
  assert.equal((await action(s.actionId)).approval_status, 'pending');
  assert.deepEqual(await blocks(d.id), before);
});

for (const mode of ['all', 'some'] as const) {
  test(`directly applying ${mode} blocks resolves the same seen Inbox approval before maintenance`, { skip: !url && SKIP }, async () => {
    const { orgId, people: { member: userId }, client } = fx!;
    const d = await threeBlocks();
    const s = await suggest(d);
    const [pending] = await db.select().from(agentActions).where(eq(agentActions.id, s.actionId)).limit(1);
    assert.ok(pending);
    const items = await syncApprovalToAttention(pending, { deliver: false });
    const item = items.find((candidate) => candidate?.user_id === userId);
    assert.ok(item);
    assert.equal(item.state, 'open_unseen');
    await transitionAttentionItem({ orgId, userId, itemId: item.id, state: 'open_seen', actorUserId: userId });

    const readItem = async () => {
      const { rows } = await client.query(
        `SELECT state, seen_at::text AS seen, resolved_at, resolution FROM attention_items
         WHERE id = $1 AND org_id = $2 AND user_id = $3 AND source_type = 'agent_action' AND source_id = $4`,
        [item.id, orgId, userId, s.actionId],
      );
      assert.equal(rows.length, 1);
      return rows[0];
    };
    const beforeApply = await readItem();
    assert.equal(beforeApply.state, 'open_seen');
    assert.ok(beforeApply.seen);
    assert.equal(beforeApply.resolved_at, null);

    const applied = await call(userId, 'POST', applyPath(d, s), {
      block_ids: mode === 'all' ? 'all' : [d.a], revision: await revision(d.id),
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.status, mode === 'all' ? 'accepted' : 'partially_accepted');
    // Read immediately after the response, without refreshing the Inbox or running a sweep.
    const afterApply = await readItem();
    assert.equal(afterApply.state, 'resolved');
    assert.equal(afterApply.resolution, 'approved');
    assert.ok(afterApply.resolved_at);
    assert.equal(afterApply.seen, beforeApply.seen);
  });
}

test('accepting only the second paragraph on an empty document inserts one block and can be undone', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const userId = fx!.people.member;
  await removeBlocks(d.id, userId, [d.a, d.b, d.c]);
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: EMPTY_DOCUMENT_BLOCK_ID, markdown: 'First\n\nSecond' }] });
  const [, added] = (await suggestion(s.suggestionId)).changed_block_ids;
  assert.ok(added);
  const applied = await call(userId, 'POST', applyPath(d, s), { block_ids: [added], revision: await revision(d.id) });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_accepted');
  assert.deepEqual(await blocks(d.id), [[added, 'Second']]);
  assert.deepEqual(await undoAgentEdit({ orgId: fx!.orgId, actionId: s.actionId, userId }),
    { restoredBlockIds: [added], conflictedBlockIds: [] });
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, (await readCurrentDocument(d.id, fx!.orgId))!);
    assert.equal(doc.getXmlFragment('default').length, 0);
  } finally {
    doc.destroy();
  }
});

test('applying some blocks applies only those, marks the suggestion partially accepted and the action approved', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d);
  const added = (await suggestion(s.suggestionId)).changed_block_ids[1]!;
  const at = await revision(d.id);
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [added, d.a], revision: at });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_accepted');
  assert.deepEqual(applied.body.applied_block_ids, [d.a, added]);
  // The deletion of Gamma wasn't chosen.
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha, tightened'], [d.b, 'Beta'], [added, 'A new point'], [d.c, 'Gamma']]);

  const row = await suggestion(s.suggestionId);
  assert.equal(row.status, 'partially_accepted');
  assert.deepEqual(row.selected_block_ids, [d.a, added]);
  assert.deepEqual(row.applied_block_ids, [d.a, added]);
  assert.equal(row.resolved_by, fx!.people.member);
  assert.ok(row.resolved_at);
  assert.equal(Number(row.reviewed_revision), at);
  const done = await action(s.actionId);
  assert.equal(done.approval_status, 'approved');
  assert.equal(done.approved_by_user_id, fx!.people.member);
  assert.ok(done.executed_at);
  assert.equal(done.error, null);
  // References only (rule C4).
  assert.deepEqual(Object.keys(done.result as object).sort(), ['applied_block_ids', 'document_id', 'status', 'suggestion_id', 'version_id']);

  // The same agent version as a direct edit of those blocks: credited to the asker and Defty.
  const { rows: [version] } = await fx!.client.query(`SELECT id, kind, name, created_by, agent_user_id, edit_details FROM document_versions
    WHERE document_id = $1 AND action_id = $2`, [d.id, s.actionId]);
  assert.equal(version.id, applied.body.version_id);
  assert.equal(version.kind, 'agent');
  assert.equal(version.name, `Agent edit: ${SUMMARY}`);
  assert.equal(version.created_by, fx!.people.member);
  assert.equal(version.agent_user_id, deftyId);
  assert.deepEqual(version.edit_details.changed_block_ids, [d.a, added]);

  // Undo works on it as on a direct edit.
  const undone = await call(fx!.people.member, 'POST', `/api/documents/agent-edits/${s.actionId}/undo`);
  assert.equal(undone.status, 200);
  assert.deepEqual([...undone.body.restored_block_ids].sort(), [d.a, added].sort());
  assert.deepEqual(undone.body.conflicted_block_ids, []);
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha'], [d.b, 'Beta'], [d.c, 'Gamma']]);
});

test('G2: a guest asker reviews only the current document: a block changed or deleted since shows as it is now, never as it was', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const guest = await fx!.addPerson({ role: 'guest' });
  await fx!.share(d.id, { user: guest }, 'edit');
  const s = await suggest(d, { asker: guest, ops: [
    { op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' },
    { op: 'replace', block_id: d.b, markdown: 'Beta, tightened' },
    { op: 'replace', block_id: d.c, markdown: 'Gamma, tightened' },
  ] });
  await typeInto(d.id, fx!.people.member2, d.a, ' and more');
  await writeDocument({
    orgId: fx!.orgId, documentId: d.id, actor: { kind: 'user', userId: fx!.people.member2 }, reason: 'restore',
    mutate: (doc) => {
      const fragment = doc.getXmlFragment('default');
      const at = fragment.toArray().findIndex((node) => node instanceof Y.XmlElement && node.getAttribute('id') === d.c);
      if (at >= 0) fragment.delete(at, 1);
    },
  });

  const review = await call(guest, 'GET', reviewPath(d, s));
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const shown = new Map(review.body.suggestion.blocks.map((block: { block_id: string; before: unknown; conflict: boolean }) => [block.block_id, block]));
  const text = (value: unknown) => JSON.stringify(value);
  assert.ok(text((shown.get(d.a) as { before: unknown }).before).includes('Alpha and more'), 'a changed block as it is now');
  assert.equal((shown.get(d.a) as { conflict: boolean }).conflict, true);
  assert.ok(text((shown.get(d.b) as { before: unknown }).before).includes('Beta'), 'an unchanged block as it is (and was)');
  assert.equal((shown.get(d.b) as { conflict: boolean }).conflict, false);
  assert.equal((shown.get(d.c) as { before: unknown }).before, null, 'a block deleted since: nothing of it');
  assert.equal((shown.get(d.c) as { conflict: boolean }).conflict, true);
  assert.ok(!text(review.body).includes('Gamma"'), 'the deleted text is nowhere in the answer');

  // A guest can inspect the current blocks but cannot decide, even with edit access.
  const denied = { status: 403, body: { code: 'FORBIDDEN', error: 'You can no longer act on this suggestion' } };
  assert.deepEqual(await call(guest, 'POST', applyPath(d, s), { block_ids: [d.b], revision: await revision(d.id) }), denied);
  assert.deepEqual(await call(guest, 'POST', rejectPath(d, s)), denied);
  assert.equal((await suggestion(s.suggestionId)).status, 'pending');
  assert.equal((await action(s.actionId)).approval_status, 'pending');

  // Let the asker decide as a member, then verify that losing the role hides the history again.
  const setRole = (role: 'guest' | 'member') => fx!.client.query(
    'UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [fx!.orgId, guest, role]);
  await setRole('member');
  assert.deepEqual(await call(guest, 'POST', rejectPath(d, s)), { status: 200, body: { status: 'rejected' } });
  await setRole('guest');
  const settled = await call(guest, 'GET', reviewPath(d, s));
  assert.equal(settled.status, 200);
  assert.ok(!text(settled.body.suggestion.blocks).includes('tightened'), 'no proposed text once settled');
  assert.ok(text(settled.body.suggestion.blocks).includes('Alpha and more'), 'the blocks as they are now');

  // A member asker still sees the base, as before.
  const member = await suggest(d, { ops: [{ op: 'replace', block_id: d.b, markdown: 'Beta, again' }] });
  await typeInto(d.id, fx!.people.member2, d.b, ' too');
  const memberReview = await call(fx!.people.member, 'GET', reviewPath(d, member));
  assert.ok(text(memberReview.body.suggestion.blocks[0].before).includes('"Beta"'), 'the base text, unchanged for members');
});

test('a block someone changed since the base is marked as a conflict; applying it anyway applies it', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' }, { op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }] });
  const first = await call(fx!.people.member, 'GET', reviewPath(d, s));
  await typeInto(d.id, fx!.people.member2, d.a, ' and more');
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  assert.deepEqual(review.body.suggestion.blocks.map((block: { block_id: string; conflict: boolean }) => [block.block_id, block.conflict]),
    [[d.a, true], [d.b, false]]);
  assert.ok(review.body.suggestion.revision > first.body.suggestion.revision);

  // Applying at the revision the first review was read at: the document moved since.
  const stale = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: first.body.suggestion.revision });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'REVISION_CHANGED');
  assert.equal((await suggestion(s.suggestionId)).status, 'pending', 'still reviewable');
  assert.equal((await suggestion(s.suggestionId)).selected_block_ids, null);
  assert.equal((await action(s.actionId)).approval_status, 'pending');

  // At the revision just reviewed, the conflicted block goes in anyway: the asker chose.
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: review.body.suggestion.revision });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_accepted');
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha, tightened'], [d.b, 'Beta'], [d.c, 'Gamma']]);
});

test('rejecting from the chat card marks the suggestion rejected', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  const s = await suggest(d);
  const rejected = await call(fx!.people.member, 'POST', `/api/agent/actions/${s.actionId}/reject`, {});
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.status, 'rejected');
  const row = await suggestion(s.suggestionId);
  assert.equal(row.status, 'rejected');
  assert.equal(row.resolved_by, fx!.people.member);
  assert.ok(row.resolved_at);
  assert.equal((await action(s.actionId)).approval_status, 'rejected');
  assert.deepEqual(await blocks(d.id), before);
  // Settled: applying it now is refused.
  const late = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: 'all' });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'SUGGESTION_ALREADY_RESOLVING');

  // From the document as well.
  const t = await suggest(d);
  assert.deepEqual(await call(fx!.people.member, 'POST', rejectPath(d, t)), { status: 200, body: { status: 'rejected' } });
  assert.equal((await suggestion(t.suggestionId)).status, 'rejected');
  assert.equal((await action(t.actionId)).approval_status, 'rejected');
  assert.deepEqual(await blocks(d.id), before);
});

test('a suggestion pending for 14 days expires, closes its action and leaves a version note', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const old = await suggest(d);
  const recent = await suggest(d, { asker: fx!.people.member2 });
  await age(old, 14 * DAY + 60 * 60_000);
  await age(recent, 13 * DAY);
  const content = await liveJson(d.id);
  const at = await revision(d.id);
  // The day it was suggested, d MMM yyyy, as stored (UTC).
  const { rows: [{ day }] } = await fx!.client.query("SELECT to_char(created_at, 'FMDD Mon YYYY') AS day FROM document_suggestions WHERE id = $1",
    [old.suggestionId]);

  assert.ok(await expireStaleSuggestions(new Date()) >= 1);
  assert.equal((await suggestion(old.suggestionId)).status, 'expired');
  const closed = await action(old.actionId);
  assert.equal(closed.approval_status, 'expired');
  assert.equal(closed.error, SUGGESTION_EXPIRED_REASON);
  assert.equal((await suggestion(recent.suggestionId)).status, 'pending');
  assert.equal((await action(recent.actionId)).approval_status, 'pending');

  const { rows: notes } = await fx!.client.query("SELECT kind, name, content_json, created_by FROM document_versions WHERE document_id = $1 AND kind = 'named'", [d.id]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].name, `Defty's suggestion from ${day} expired without review`);
  assert.deepEqual(notes[0].content_json, plain(content), 'the note holds the content as it is');
  assert.equal(notes[0].created_by, null);
  assert.equal(await revision(d.id), at, 'no content change');
  assert.deepEqual(await liveJson(d.id), content);
  // A second pass closes nothing more.
  await expireStaleSuggestions(new Date());
  assert.equal((await fx!.client.query("SELECT 1 FROM document_versions WHERE document_id = $1 AND kind = 'named'", [d.id])).rowCount, 1);

  // Exactly 14 days old at a fixed now expires too (14 days or more), once.
  const e = await threeBlocks();
  const exact = await suggest(e);
  const fixedNow = new Date();
  const created = new Date(fixedNow.getTime() - 14 * DAY).toISOString().replace('Z', '');
  await fx!.client.query('UPDATE document_suggestions SET created_at = $2::timestamp WHERE id = $1', [exact.suggestionId, created]);
  await fx!.client.query('UPDATE agent_actions SET created_at = $2::timestamp WHERE id = $1', [exact.actionId, created]);
  await expireStaleSuggestions(fixedNow);
  await expireStaleSuggestions(fixedNow);
  assert.equal((await suggestion(exact.suggestionId)).status, 'expired');
  assert.equal((await action(exact.actionId)).approval_status, 'expired');
  assert.equal((await fx!.client.query("SELECT 1 FROM document_versions WHERE document_id = $1 AND kind = 'named'", [e.id])).rowCount, 1);

  // The daily job: each day's run has its own key, scheduled once.
  assert.equal(documentSuggestionExpiryKey(new Date('2026-11-27T10:00:00Z')), 'document-suggestion-expiry:2026-11-27');
  assert.equal(nextDocumentSuggestionExpiryRun(new Date('2026-11-27T02:00:00Z')).toISOString(), '2026-11-27T03:00:00.000Z');
  assert.equal(nextDocumentSuggestionExpiryRun(new Date('2026-11-27T03:00:00Z')).toISOString(), '2026-11-28T03:00:00.000Z');
  const when = new Date('2031-01-15T09:00:00Z');
  const key = documentSuggestionExpiryKey(nextDocumentSuggestionExpiryRun(when));
  await fx!.client.query('DELETE FROM job_queue WHERE dedupe_key = $1', [key]);
  await ensureDocumentSuggestionExpiry(when);
  await ensureDocumentSuggestionExpiry(when);
  const { rows: jobs } = await fx!.client.query('SELECT name, org_id FROM job_queue WHERE dedupe_key = $1', [key]);
  assert.deepEqual(jobs, [{ name: 'document-suggestion-expiry', org_id: null }]);
  await fx!.client.query('DELETE FROM job_queue WHERE dedupe_key = $1', [key]);
});

test('removing the asker from the chat that gave them edit cancels the suggestion and its action', { skip: !url && SKIP }, async () => {
  const drive = await fx!.insertDrive({ kind: 'private' });
  const d = await threeBlocks(drive);
  await fx!.share(d.id, { space: fx!.spaces.team }, 'edit');
  const mine = await suggest(d);
  const theirs = await suggest(d, { asker: fx!.people.member2 });
  const removed = await call(fx!.people.owner, 'DELETE', `/api/spaces/${fx!.spaces.team}/members/${fx!.people.member}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await suggestion(mine.suggestionId)).status, 'cancelled');
  const closed = await action(mine.actionId);
  assert.equal(closed.approval_status, 'expired');
  assert.equal(closed.error, SUGGESTION_ACCESS_LOST_REASON);
  // member2 still edits it through the chat.
  assert.equal((await suggestion(theirs.suggestionId)).status, 'pending');
  assert.equal((await action(theirs.actionId)).approval_status, 'pending');
  assert.equal((await call(fx!.people.member, 'GET', reviewPath(d, mine))).status, 404);
  await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx!.spaces.team, fx!.people.member]);
});

// ---------------------------------------------------------------------------
// The consult's tests

test('a suggestion is still reviewable after 2 days', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d);
  await age(s, 2 * DAY);
  await maintainAttentionSystem(new Date());
  await expireStaleSuggestions(new Date());
  assert.equal((await action(s.actionId)).approval_status, 'pending', 'the 24-hour approval TTL leaves it alone');
  assert.equal((await suggestion(s.suggestionId)).status, 'pending');
  assert.equal((await call(fx!.people.member, 'GET', reviewPath(d, s))).status, 200);
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: 'all', revision: await revision(d.id) });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'accepted');
  const added = (await suggestion(s.suggestionId)).changed_block_ids[1]!;
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha, tightened'], [d.b, 'Beta'], [added, 'A new point']]);
});

test('a room-rule cancellation marks the suggestion cancelled', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const chat = await room('private', [fx!.people.member]);
  const s = await suggest(d, { room: chat });
  // The person leaves the chat the request came from; they still edit the document (an open drive).
  await fx!.removeSpaceMember(chat, fx!.people.member);
  const closedIds = await cancelLostRoomActions({ orgId: fx!.orgId });
  assert.ok(closedIds.includes(s.actionId));
  const closed = await action(s.actionId);
  assert.equal(closed.approval_status, 'expired');
  assert.equal(closed.error, LOST_ROOM_CANCEL_REASON);
  assert.equal((await suggestion(s.suggestionId)).status, 'cancelled');
});

test("an admin can't approve or reject someone else's suggestion", { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  // Asked in the public team chat, which owners and admins read.
  const s = await suggest(d, { room: fx!.spaces.team });
  // Both can open the document (the open Workspace drive): 403 NOT_REQUESTER, whichever check refuses them.
  const refusedFor = async (userId: string) => {
    for (const verb of ['approve', 'reject']) {
      const answer = await call(userId, 'POST', `/api/agent/actions/${s.actionId}/${verb}`, {});
      assert.equal(answer.status, 403, `${verb}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, 'NOT_REQUESTER', verb);
    }
  };
  await refusedFor(fx!.people.admin);
  await refusedFor(fx!.people.owner);
  // With the asker no longer active, reviews of their ordinary actions fall to owners and admins; never this one.
  await fx!.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx!.orgId, fx!.people.member]);
  try {
    for (const userId of [fx!.people.admin, fx!.people.owner]) {
      await refusedFor(userId);
      const authority = (await viewerReviewAuthority({ id: userId, org_id: fx!.orgId }, [s.actionId])).get(s.actionId);
      assert.deepEqual(authority, { viewer_can_approve: false, viewer_can_reject: false });
    }
  } finally {
    await fx!.client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [fx!.orgId, fx!.people.member]);
  }
  assert.equal((await action(s.actionId)).approval_status, 'pending');
  assert.equal((await suggestion(s.suggestionId)).status, 'pending');
  assert.deepEqual(await blocks(d.id), before);
});

test('two applies with different selections: one wins, the other gets 409', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' }, { op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }] });
  const at = await revision(d.id);
  const answers = await Promise.all([
    call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: at }),
    call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.b], revision: at }),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409], JSON.stringify(answers));
  const winner = answers.find((answer) => answer.status === 200)!;
  const loser = answers.find((answer) => answer.status === 409)!;
  assert.equal(loser.body.code, 'SUGGESTION_ALREADY_RESOLVING');
  const chosen = winner.body.applied_block_ids as string[];
  assert.equal(chosen.length, 1);
  assert.deepEqual((await suggestion(s.suggestionId)).applied_block_ids, chosen);
  // Only the winner's block changed.
  const expected: Array<[string, string]> = chosen[0] === d.a
    ? [[d.a, 'Alpha, tightened'], [d.b, 'Beta'], [d.c, 'Gamma']]
    : [[d.a, 'Alpha'], [d.b, 'Beta, tightened'], [d.c, 'Gamma']];
  assert.deepEqual(await blocks(d.id), expected);
});

test('approving from the card after the document changed sends the asker to the review', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d);
  await typeInto(d.id, fx!.people.member2, d.b, ' (typed)');
  const afterTyping = await blocks(d.id);
  const card = await call(fx!.people.member, 'POST', `/api/agent/actions/${s.actionId}/approve`, {});
  assert.equal(card.status, 409, JSON.stringify(card.body));
  assert.equal(card.body.code, 'REVIEW_IN_DOCUMENT');
  assert.equal((await action(s.actionId)).approval_status, 'pending');
  const row = await suggestion(s.suggestionId);
  assert.equal(row.status, 'pending');
  assert.equal(row.selected_block_ids, null);
  assert.deepEqual(await blocks(d.id), afterTyping, 'nothing applied');
  // The review in the document applies it.
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: 'all', revision: review.body.suggestion.revision });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'accepted');

  // A document no one has changed: the card applies every block, as it showed them.
  const e = await threeBlocks();
  const t = await suggest(e);
  const approved = await call(fx!.people.member, 'POST', `/api/agent/actions/${t.actionId}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal((await suggestion(t.suggestionId)).status, 'accepted');
  const added = (await suggestion(t.suggestionId)).changed_block_ids[1]!;
  assert.deepEqual(await blocks(e.id), [[e.a, 'Alpha, tightened'], [e.b, 'Beta'], [added, 'A new point']]);

  // A change landing between the check and the write: nothing is applied, and the action and suggestion wait again.
  const f = await threeBlocks();
  const u = await suggest(f);
  _setReviewerRecheckHookForTest(async (point, actionId) => {
    if (point === 'before_decision' && actionId === u.actionId) await typeInto(f.id, fx!.people.member2, f.b, ' (late)');
  });
  try {
    const raced = await call(fx!.people.member, 'POST', `/api/agent/actions/${u.actionId}/approve`, {});
    assert.equal(raced.status, 409, JSON.stringify(raced.body));
    assert.equal(raced.body.code, 'REVIEW_IN_DOCUMENT');
  } finally {
    _setReviewerRecheckHookForTest(null);
  }
  const reopened = await action(u.actionId);
  assert.equal(reopened.approval_status, 'pending');
  assert.equal(reopened.executed_at, null);
  assert.equal((await suggestion(u.suggestionId)).status, 'pending');
  assert.deepEqual(await blocks(f.id), [[f.a, 'Alpha'], [f.b, 'Beta (late)'], [f.c, 'Gamma']]);
  assert.equal((await fx!.client.query("SELECT 1 FROM document_versions WHERE action_id = $1 AND kind = 'agent'", [u.actionId])).rowCount, 0);
});

// ---------------------------------------------------------------------------
// Fix round 1 (review I1–I3)

/** Holds the action's approval lease from the test's own connection (not the app's advisory pool) while `run` runs. */
async function holdingApprovalLease(actionId: string, run: () => Promise<void>): Promise<void> {
  const key = `agent-approval:${actionId}`;
  await fx!.client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  try {
    await run();
  } finally {
    await fx!.client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
  }
}

/** How many requests are waiting for an advisory lock in this database. */
async function lockWaiters(): Promise<number> {
  const { rows: [row] } = await fx!.client.query(`SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
  return row.n;
}

/** Someone removing blocks `ids` from the document, through the one writer. */
async function removeBlocks(documentId: string, userId: string, ids: string[]): Promise<void> {
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId }, reason: 'restore',
    mutate: (doc) => {
      const fragment = doc.getXmlFragment('default');
      doc.transact(() => {
        for (const id of ids) {
          const at = fragment.toArray().findIndex((child) => child instanceof Y.XmlElement && child.getAttribute('id') === id);
          assert.ok(at >= 0, `block ${id} is in the document`);
          fragment.delete(at, 1);
        }
      });
    },
  });
}

/** A document of one paragraph per text, in the Workspace drive; returns its id and the block ids. */
async function blocksDoc(...texts: string[]): Promise<{ id: string; ids: string[] }> {
  const ids = texts.map(() => randomUUID());
  const id = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Plan', json: docOf(...texts.map((text, k) => paragraph(ids[k]!, text))) });
  return { id, ids };
}

test('fix round 1 (I1): a card approval holding the approval lease first decides; the apply behind it never touches its choice', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d);
  const at = await revision(d.id);
  let card: Promise<{ status: number; body: any }> | undefined;
  let apply: Promise<{ status: number; body: any }> | undefined;
  await holdingApprovalLease(s.actionId, async () => {
    card = call(fx!.people.member, 'POST', `/api/agent/actions/${s.actionId}/approve`, {});
    await pollUntil(async () => (await lockWaiters()) === 1, 'the card waits for the lease');
    apply = call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: at });
    await pollUntil(async () => (await lockWaiters()) === 2, 'the apply waits behind the card');
    // Only the lease holder moves the suggestion: nothing has touched it while both wait.
    const waiting = await suggestion(s.suggestionId);
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.selected_block_ids, null);
  });
  const [byCard, byApply] = await Promise.all([card!, apply!]);
  assert.equal(byCard.status, 200, JSON.stringify(byCard.body));
  assert.equal(byApply.status, 409, JSON.stringify(byApply.body));
  assert.equal(byApply.body.code, 'SUGGESTION_ALREADY_RESOLVING');
  const row = await suggestion(s.suggestionId);
  assert.equal(row.status, 'accepted', 'the card applied every block, as it showed them');
  assert.deepEqual(row.selected_block_ids, row.changed_block_ids);
  assert.deepEqual(row.applied_block_ids, row.changed_block_ids);
  const added = row.changed_block_ids[1]!;
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha, tightened'], [d.b, 'Beta'], [added, 'A new point']]);
});

test('fix round 1 (I1): a retried apply and a card retry behind an apply leave its choice as it is', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' }, { op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }] });
  const at = await revision(d.id);
  const answers: Array<Promise<{ status: number; body: any }>> = [];
  await holdingApprovalLease(s.actionId, async () => {
    answers.push(call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: at }));
    await pollUntil(async () => (await lockWaiters()) === 1, 'the apply waits for the lease');
    answers.push(call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.b], revision: at }));
    await pollUntil(async () => (await lockWaiters()) === 2, 'the retried apply waits behind it');
    assert.equal((await suggestion(s.suggestionId)).status, 'pending');
  });
  const [first, retried] = await Promise.all(answers);
  assert.equal(first!.status, 200, JSON.stringify(first!.body));
  assert.deepEqual(first!.body.applied_block_ids, [d.a]);
  assert.equal(retried!.status, 409, JSON.stringify(retried!.body));
  assert.equal(retried!.body.code, 'SUGGESTION_ALREADY_RESOLVING');
  // A card retry afterwards: already decided, the choice unchanged.
  const card = await call(fx!.people.member, 'POST', `/api/agent/actions/${s.actionId}/approve`, {});
  assert.equal(card.status, 200, JSON.stringify(card.body));
  const row = await suggestion(s.suggestionId);
  assert.equal(row.status, 'partially_accepted');
  assert.deepEqual(row.selected_block_ids, [d.a]);
  assert.deepEqual(row.applied_block_ids, [d.a]);
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha, tightened'], [d.b, 'Beta'], [d.c, 'Gamma']]);
});

test('fix round 1 (I2): a chosen block someone deleted goes back with its proposed content after its previous sibling', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }] });
  await removeBlocks(d.id, fx!.people.member2, [d.b]);
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  assert.deepEqual(review.body.suggestion.blocks.map((block: { block_id: string; conflict: boolean }) => [block.block_id, block.conflict]), [[d.b, true]]);
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.b], revision: review.body.suggestion.revision });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'accepted');
  assert.deepEqual(applied.body.applied_block_ids, [d.b]);
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha'], [d.b, 'Beta, tightened'], [d.c, 'Gamma']]);
  // Undo takes the put-back block out again.
  const undone = await call(fx!.people.member, 'POST', `/api/documents/agent-edits/${s.actionId}/undo`);
  assert.deepEqual(undone.body, { restored_block_ids: [d.b], conflicted_block_ids: [] });
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha'], [d.c, 'Gamma']]);
});

test('fix round 1 (I2): a mixed choice replaces, puts back after the previous sibling or at the end, and counts a deletion already made', { skip: !url && SKIP }, async () => {
  // A B C D E F; the suggestion replaces A, B and D and deletes E.
  const doc = await blocksDoc('Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta');
  const [a, b, c, dd, e, f] = doc.ids as [string, string, string, string, string, string];
  const d: Doc = { id: doc.id, a, b, c };
  const s = await suggest(d, { ops: [
    { op: 'replace', block_id: a, markdown: 'Alpha 2' }, { op: 'replace', block_id: b, markdown: 'Beta 2' },
    { op: 'replace', block_id: dd, markdown: 'Delta 2' }, { op: 'delete', block_id: e },
  ] });
  // Someone removes B, C, D and E: A and F are left.
  await removeBlocks(doc.id, fx!.people.member2, [b, c, dd, e]);
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  assert.deepEqual(review.body.suggestion.blocks.map((block: { block_id: string; conflict: boolean }) => [block.block_id, block.conflict]),
    [[a, false], [b, true], [dd, true], [e, true]]);
  // Everything but A: B goes back after A (its previous sibling); D's previous sibling C is gone for good, so D goes to the end; E is already gone.
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [b, dd, e], revision: review.body.suggestion.revision });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_accepted');
  assert.deepEqual(applied.body.applied_block_ids, [b, dd, e]);
  assert.deepEqual(await blocks(doc.id), [[a, 'Alpha'], [b, 'Beta 2'], [f, 'Zeta'], [dd, 'Delta 2']]);
});

test('fix round 1 (I3): a source that goes away after the action is claimed closes the suggestion with the approval', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  const { rows: [{ agent_employee_id: employeeId }] } = await fx!.client.query('SELECT agent_employee_id FROM users WHERE id = $1', [fx!.people.agentUser]);
  // An employee's edit for the member, citing the member's message to it in the team chat.
  const messageId = randomUUID();
  await fx!.client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Agent, tighten the plan')",
    [messageId, fx!.orgId, fx!.spaces.team, fx!.people.member]);
  const actionId = randomUUID();
  await fx!.client.query(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, source, action, params, approval_tier, approval_status, agent_employee_id)
    VALUES ($1, $2, $3, $4, $5, 'mcp', 'edit_document', $6, 'quick', 'pending', $7)`,
  [actionId, fx!.orgId, fx!.people.member, fx!.spaces.team, messageId, JSON.stringify({ document_id: d.id, summary: SUMMARY }), employeeId]);
  const { suggestionId } = await db.transaction((tx) => proposeDocumentEdit(tx, {
    orgId: fx!.orgId, documentId: d.id, actionId, askerId: fx!.people.member, agentUserId: fx!.people.agentUser, ops: threeOps(d),
  }));
  // The message is deleted after the action is claimed, before the executor runs.
  _setReviewerRecheckHookForTest(async (point, id) => {
    if (point === 'before_execute' && id === actionId) await fx!.client.query('UPDATE messages SET is_deleted = true WHERE id = $1', [messageId]);
  });
  try {
    await call(fx!.people.member, 'POST', `/api/agent/actions/${actionId}/approve`, {});
  } finally {
    _setReviewerRecheckHookForTest(null);
  }
  const closed = await action(actionId);
  assert.equal(closed.approval_status, 'approved');
  assert.ok(closed.executed_at);
  assert.match(String(closed.error), /no longer available/);
  assert.equal((await suggestion(suggestionId)).status, 'cancelled');
  assert.deepEqual(await blocks(d.id), before);
});

test('fix round 1 (I3): an interrupted approval, settled by recovery, closes its suggestion', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  const s = await suggest(d);
  // An approval claimed the action and the suggestion, then its process went away: no outcome was recorded.
  await fx!.client.query(`UPDATE agent_actions SET approval_status = 'approved', approved_at = clock_timestamp(), approved_by_user_id = $2,
    result = '{"lifecycle_state":"executing"}' WHERE id = $1`, [s.actionId, fx!.people.member]);
  await fx!.client.query(`UPDATE document_suggestions SET status = 'applying', selected_block_ids = changed_block_ids, reviewed_revision = base_revision
    WHERE id = $1`, [s.suggestionId]);
  // The next approval holds the lease, finds no live executor and settles it as failed.
  await call(fx!.people.member, 'POST', `/api/agent/actions/${s.actionId}/approve`, {});
  const settled = await action(s.actionId);
  assert.equal(settled.approval_status, 'approved');
  assert.ok(settled.executed_at);
  assert.equal(settled.error, APPROVAL_INTERRUPTED_ERROR);
  assert.equal((await suggestion(s.suggestionId)).status, 'cancelled');
  assert.deepEqual(await blocks(d.id), before);
});

// ---------------------------------------------------------------------------
// Fix round 2 (re-review I1, N1, N2)

/** The backend holding the action's approval lease, or null. */
async function leaseHolderPid(actionId: string): Promise<number | null> {
  const { rows } = await fx!.client.query(`SELECT pid FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
  [`agent-approval:${actionId}`]);
  return rows[0]?.pid ?? null;
}

async function claimOf(suggestionId: string): Promise<{ status: string; claim_token: string | null; selected_block_ids: string[] | null }> {
  const { rows: [row] } = await fx!.client.query('SELECT status, claim_token, selected_block_ids FROM document_suggestions WHERE id = $1', [suggestionId]);
  return row;
}

test('fix round 2 (I1): a request whose lease is lost mid-request neither releases nor overwrites the new holder\'s claim', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' }, { op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }] });
  const at = await revision(d.id);
  let staleToken: string | null = null;
  // After this request's claim, before it claims the action: its advisory connection dies, and another request now holds the claim.
  _setReviewerRecheckHookForTest(async (point, id) => {
    if (point !== 'before_decision' || id !== s.actionId) return;
    staleToken = (await claimOf(s.suggestionId)).claim_token;
    const pid = await leaseHolderPid(s.actionId);
    assert.ok(pid, 'the request holds the lease');
    await fx!.client.query('SELECT pg_terminate_backend($1)', [pid]);
    await pollUntil(async () => (await leaseHolderPid(s.actionId)) === null, 'the lease is gone');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fx!.client.query("UPDATE document_suggestions SET claim_token = 'the-new-holder', selected_block_ids = ARRAY[$2], updated_at = now() WHERE id = $1",
      [s.suggestionId, d.b]);
  });
  let answer: { status: number; body: any };
  try {
    answer = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: at });
  } finally {
    _setReviewerRecheckHookForTest(null);
  }
  assert.ok(staleToken, 'the request claimed with a token of its own');
  assert.equal(answer!.status, 409, JSON.stringify(answer!.body));
  assert.equal(answer!.body.code, 'SUGGESTION_ALREADY_RESOLVING');
  // The new holder's claim is as it left it; nothing was applied.
  assert.deepEqual(await claimOf(s.suggestionId), { status: 'applying', claim_token: 'the-new-holder', selected_block_ids: [d.b] });
  assert.equal((await action(s.actionId)).approval_status, 'pending');
  assert.deepEqual(await blocks(d.id), before);
  // A write under the old token changes nothing either.
  await suggestionsModule.releaseSuggestionClaimInTx(db, s.actionId, staleToken!);
  await db.transaction((tx) => suggestionsModule.syncSuggestionWithAction(tx, s.actionId, 'cancelled', staleToken!));
  assert.deepEqual(await claimOf(s.suggestionId), { status: 'applying', claim_token: 'the-new-holder', selected_block_ids: [d.b] });
});

test('fix round 2 (N1): replace then delete of a block someone already deleted brings nothing back', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  // The reviewed proposal deletes B: its replacement is deleted again.
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }, { op: 'delete', block_id: d.b }] });
  assert.deepEqual((await suggestion(s.suggestionId)).changed_block_ids, [d.b]);
  await removeBlocks(d.id, fx!.people.member2, [d.b]);
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  assert.deepEqual(review.body.suggestion.blocks.map((block: { block_id: string; after: unknown }) => [block.block_id, block.after]), [[d.b, null]]);
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.b], revision: review.body.suggestion.revision });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'accepted');
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha'], [d.c, 'Gamma']]);
});

test('fix round 2 (N1): an insert_after chain whose anchor is gone goes in at its place in the proposal, the chain root at the end', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const s = await suggest(d, { ops: [{ op: 'insert_after', block_id: d.b, markdown: 'Xray' }, { op: 'insert_after', block_id: d.b, markdown: 'Yankee' }] });
  const [x, y] = (await suggestion(s.suggestionId)).changed_block_ids as [string, string];
  await removeBlocks(d.id, fx!.people.member2, [d.b]);
  const review = await call(fx!.people.member, 'GET', reviewPath(d, s));
  // X followed B in the proposal; B is gone, so X (the chain's root) goes to the end, and Y follows X.
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: 'all', revision: review.body.suggestion.revision });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'accepted');
  assert.deepEqual(applied.body.applied_block_ids, [x, y]);
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha'], [d.c, 'Gamma'], [x, 'Xray'], [y, 'Yankee']]);
  const undone = await call(fx!.people.member, 'POST', `/api/documents/agent-edits/${s.actionId}/undo`);
  assert.deepEqual([...undone.body.restored_block_ids].sort(), [x, y].sort());
  assert.deepEqual(await blocks(d.id), [[d.a, 'Alpha'], [d.c, 'Gamma']]);

  // Choosing only Y: its previous sibling in the proposal (X) isn't coming, so Y goes to the end alone.
  const e = await threeBlocks();
  const t = await suggest(e, { ops: [{ op: 'insert_after', block_id: e.b, markdown: 'Xray' }, { op: 'insert_after', block_id: e.b, markdown: 'Yankee' }] });
  const [, onlyY] = (await suggestion(t.suggestionId)).changed_block_ids as [string, string];
  await removeBlocks(e.id, fx!.people.member2, [e.b]);
  const second = await call(fx!.people.member, 'POST', applyPath(e, t), { block_ids: [onlyY], revision: await revision(e.id) });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.status, 'partially_accepted');
  assert.deepEqual(await blocks(e.id), [[e.a, 'Alpha'], [e.c, 'Gamma'], [onlyY, 'Yankee']]);
});

test('fix round 2 (N1): a mixed choice applies the reviewed result block by block', { skip: !url && SKIP }, async () => {
  // A B C D: replace A, delete B, replace C with two blocks, insert after D.
  const doc = await blocksDoc('Alpha', 'Beta', 'Gamma', 'Delta');
  const [a, b, c, dd] = doc.ids as [string, string, string, string];
  const d: Doc = { id: doc.id, a, b, c };
  const s = await suggest(d, { ops: [
    { op: 'replace', block_id: a, markdown: 'Alpha 2' }, { op: 'delete', block_id: b },
    { op: 'replace', block_id: c, markdown: 'Gamma 2\n\nGamma 3' }, { op: 'insert_after', block_id: dd, markdown: 'Echo' },
  ] });
  const changed = (await suggestion(s.suggestionId)).changed_block_ids;
  const [, , , g3, echo] = changed as [string, string, string, string, string];
  assert.deepEqual(changed.slice(0, 3), [a, b, c]);
  // Someone deletes C meanwhile; the asker takes everything but A.
  await removeBlocks(doc.id, fx!.people.member2, [c]);
  const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [b, c, g3, echo], revision: await revision(doc.id) });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_accepted');
  assert.deepEqual(applied.body.applied_block_ids, [b, c, g3, echo]);
  // B deleted; C' (gone) back after its previous sibling in the proposal (A), G3 after C'; Echo after D; A unchanged.
  assert.deepEqual(await blocks(doc.id), [[a, 'Alpha'], [c, 'Gamma 2'], [g3, 'Gamma 3'], [dd, 'Delta'], [echo, 'Echo']]);
});

test('fix round 2 (N2): an apply that cannot get the approval lease in time answers 409 and changes nothing', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  const s = await suggest(d);
  const setWait = (suggestionsModule as { _setSuggestionApplyLeaseWaitForTest?: (ms: number) => void })._setSuggestionApplyLeaseWaitForTest;
  assert.equal(typeof setWait, 'function', 'the apply path has a lease deadline');
  // The code waits for the lease up to LEASE_WAIT_MS. The test checks only
  // that it waited for most of that: the API's clock and the WSL Postgres
  // clock can drift apart, and the database's lock_timeout may end the wait
  // a little early, so it allows CLOCK_SKEW_MARGIN_MS of slack (consult
  // confirm T2).
  const LEASE_WAIT_MS = 1_500;
  const CLOCK_SKEW_MARGIN_MS = 1_000;
  setWait!(LEASE_WAIT_MS);
  let late: Promise<unknown> | undefined;
  try {
    await holdingApprovalLease(s.actionId, async () => {
      const started = Date.now();
      const attempt = call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: 'all', revision: await revision(d.id) });
      late = attempt;
      const answer = await Promise.race([attempt, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 8_000))]);
      assert.notEqual(answer, 'still waiting', 'the apply gave up within its deadline');
      const settled = answer as { status: number; body: any };
      assert.equal(settled.status, 409, JSON.stringify(settled.body));
      assert.equal(settled.body.code, 'SUGGESTION_ALREADY_RESOLVING');
      assert.ok(Date.now() - started >= LEASE_WAIT_MS - CLOCK_SKEW_MARGIN_MS, 'it waited for the lease first');
      assert.deepEqual(await claimOf(s.suggestionId), { status: 'pending', claim_token: null, selected_block_ids: null });
    });
  } finally {
    setWait?.(10_000);
    await late;
  }
  assert.equal((await action(s.actionId)).approval_status, 'pending');
  assert.deepEqual(await blocks(d.id), before);
});

// ---------------------------------------------------------------------------
// Fix round 3 (re-review: residual I1)

test('fix round 3 (I1): a request that loses its lease inside preparation never takes over the claim of the request now holding the lease', { skip: !url && SKIP }, async () => {
  const d = await threeBlocks();
  const before = await blocks(d.id);
  const s = await suggest(d, { ops: [{ op: 'replace', block_id: d.a, markdown: 'Alpha, tightened' }, { op: 'replace', block_id: d.b, markdown: 'Beta, tightened' }] });
  const at = await revision(d.id);
  const key = `agent-approval:${s.actionId}`;
  let bHoldsLease = false;
  suggestionsModule._setSuggestionClaimPauseForTest(async (id) => {
    if (id !== s.actionId) return;
    // 1. Request A has passed its lease check and is inside preparation: it loses its lease and pauses.
    const pid = await leaseHolderPid(s.actionId);
    assert.ok(pid, 'request A holds the lease');
    await fx!.client.query('SELECT pg_terminate_backend($1)', [pid]);
    await pollUntil(async () => (await leaseHolderPid(s.actionId)) === null, "A's lease is gone");
    // 2. Request B takes the lease and claims, block B only.
    await fx!.client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
    bHoldsLease = true;
    const claimedByB = await fx!.client.query(`UPDATE document_suggestions
      SET status = 'applying', claim_token = 'request-b', selected_block_ids = ARRAY[$2], reviewed_revision = $3, updated_at = now()
      WHERE id = $1 AND status = 'pending'`, [s.suggestionId, d.b, at]);
    assert.equal(claimedByB.rowCount, 1, 'request B claimed');
    // 3. B is delayed before deciding the action, and its claim ages past two minutes.
    await fx!.client.query("UPDATE document_suggestions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [s.suggestionId]);
    // 4. A resumes.
  });
  let answer: { status: number; body: any };
  try {
    answer = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a], revision: at });
  } finally {
    suggestionsModule._setSuggestionClaimPauseForTest(null);
    if (bHoldsLease) await fx!.client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
  }
  assert.ok(bHoldsLease, 'request B took the lease while A was paused');
  // B's claim is exactly as B left it: A changed nothing.
  const { rows: [claim] } = await fx!.client.query(`SELECT status, claim_token, selected_block_ids, reviewed_revision::int AS reviewed_revision,
      updated_at < now() - interval '2 minutes' AS still_aged
    FROM document_suggestions WHERE id = $1`, [s.suggestionId]);
  assert.deepEqual(claim, { status: 'applying', claim_token: 'request-b', selected_block_ids: [d.b], reviewed_revision: at, still_aged: true });
  assert.equal(answer!.status, 409, JSON.stringify(answer!.body));
  assert.equal(answer!.body.code, 'SUGGESTION_ALREADY_RESOLVING');
  assert.equal((await action(s.actionId)).approval_status, 'pending');
  assert.deepEqual(await blocks(d.id), before);
});

test('a list the edit changes in several points is applied point by point, and undone', { skip: !url && SKIP }, async () => {
  const id = randomUUID();
  const point = (text: string): JSONContent => ({ type: 'listItem', content: [{ type: 'paragraph', attrs: { id: randomUUID() }, content: [{ type: 'text', text }] }] });
  const before = ['Order the paper', 'Call the printer', 'Fold the maps', 'Pack the boxes'];
  const make = async () => {
    const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Packing list',
      json: docOf({ type: 'bulletList', attrs: { id }, content: before.map(point) }) });
    const d: Doc = { id: documentId, a: id, b: '', c: '' };
    return { d, s: await suggest(d, { ops: [{ op: 'replace', block_id: id, markdown: '- Order the paper\n- Call the printer today\n- Fold the maps twice\n- Pack the boxes\n- Lock the door' }] }) };
  };
  const items = async (documentId: string) => ((await liveJson(documentId)).content![0]!.content ?? []).map((item) => jsonToText({ type: 'doc', content: item.content }).trim());

  const { d, s } = await make();
  const apply = (blockIds: string[], to = { d, s }) => call(fx!.people.member, 'POST', applyPath(to.d, to.s), { block_ids: blockIds });
  // A point the list hasn't got, and one of a block the suggestion doesn't change.
  for (const wrong of [[`${id}.p9`], ['other.p0'], [`${id}.p0`, 'other']]) assert.equal((await apply(wrong)).status, 400, wrong.join());
  const applied = await apply([`${id}.p2`, `${id}.p0`]);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_accepted');
  assert.deepEqual([...applied.body.applied_block_ids].sort(), [`${id}.p0`, `${id}.p2`]);
  assert.deepEqual(await items(d.id), ['Order the paper', 'Call the printer today', 'Fold the maps', 'Pack the boxes', 'Lock the door']);
  assert.equal((await suggestion(s.suggestionId)).status, 'partially_accepted');
  const undone = await call(fx!.people.member, 'POST', `/api/documents/agent-edits/${s.actionId}/undo`);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.deepEqual(await items(d.id), before);

  // Every point is the whole list.
  const whole = await make();
  const all = await apply([`${id}.p0`, `${id}.p1`, `${id}.p2`], whole);
  assert.equal(all.body.status, 'accepted', JSON.stringify(all.body));
  assert.deepEqual(all.body.applied_block_ids, [id]);
  assert.deepEqual(await items(whole.d.id), ['Order the paper', 'Call the printer today', 'Fold the maps twice', 'Pack the boxes', 'Lock the door']);
});

/** A packing list with a line of text after it, and a suggestion that changes three of its points. */
async function pointsSuggested(): Promise<{ d: Doc; s: Suggested }> {
  const [id, note] = [randomUUID(), randomUUID()];
  const item = (text: string, ...more: JSONContent[]): JSONContent => ({ type: 'listItem', content: [paragraph(randomUUID(), text), ...more] });
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Packing list', json: docOf(
    { type: 'bulletList', attrs: { id }, content: [
      item('Order the paper'), item('Call the printer', { type: 'bulletList', attrs: { id: randomUUID() }, content: [item('Ask for a proof')] }), item('Fold the maps'), item('Pack the boxes'),
    ] },
    paragraph(note, 'Note'),
  ) });
  const d: Doc = { id: documentId, a: id, b: note, c: '' };
  return { d, s: await suggest(d, { ops: [{ op: 'replace', block_id: id, markdown: '- Order the paper today\n- Call the printer\n  - Ask for two proofs\n- Fold the maps\n- Pack the boxes twice' }] }) };
}

/** Types `text` at the end of the first run of text that holds `at`, wherever it stands. */
function typeAfter(doc: Y.Doc, at: string, text: string): void {
  const find = (node: Y.XmlFragment | Y.XmlElement): Y.XmlText | null => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) { if (child.toString().includes(at)) return child; continue; }
      const found = child instanceof Y.XmlElement ? find(child) : null;
      if (found) return found;
    }
    return null;
  };
  const run = find(doc.getXmlFragment('default'));
  assert.ok(run, `"${at}" is in the document`);
  doc.transact(() => run.insert(run.length, text));
}

/** What someone does to the document after the suggestion, and whether single points can still be applied. */
const SINCE: Array<{ what: string; fits: boolean; change: (doc: Y.Doc) => void }> = [
  { what: 'words in a point of the list', fits: false, change: (doc) => typeAfter(doc, 'Fold the maps', ' neatly') },
  { what: 'words in a point under a point', fits: false, change: (doc) => typeAfter(doc, 'Ask for a proof', ' on paper') },
  { what: 'the points in another order', fits: false, change: (doc) => doc.transact(() => {
    const list = doc.getXmlFragment('default').get(0) as Y.XmlElement;
    const last = (list.get(3) as Y.XmlElement).clone();
    list.delete(3, 1);
    list.insert(0, [last]);
  }) },
  { what: 'the list deleted', fits: false, change: (doc) => doc.transact(() => doc.getXmlFragment('default').delete(0, 1)) },
  { what: 'words in another block', fits: true, change: (doc) => typeAfter(doc, 'Note', ' to all') },
];

for (const how of ['not stored yet', 'stored'] as const) {
  test(`single points go into the list as it was reviewed, and never over what somebody wrote in it since (${how})`, { skip: !url && SKIP }, async () => {
    for (const { what, fits, change } of SINCE) {
      const { d, s } = await pointsSuggested();
      let client: CollabTestClient | null = null;
      try {
        const reviewedAt = await revision(d.id);
        if (how === 'stored') {
          await writeDocument({ orgId: fx!.orgId, documentId: d.id, actor: { kind: 'user', userId: fx!.people.member2 }, reason: 'restore', mutate: change });
        } else {
          client = connectCollab({ url: srv!.url, documentId: d.id, token: await tokenFor(fx!.people.member2, fx!.orgId) });
          await client.waitSynced();
          const before = JSON.stringify(await liveJson(d.id));
          change(client.ydoc);
          await pollUntil(async () => JSON.stringify(await liveJson(d.id)) !== before, 'the server has the change');
        }
        const now = await blocks(d.id);
        // As read at the revision now, or, not stored yet, at the one the review showed.
        const revisionNow = how === 'stored' ? await revision(d.id) : reviewedAt;
        const apply = (at: number) => call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [`${d.a}.p0`], revision: at });
        let applied = await apply(revisionNow);
        if (how === 'not stored yet') {
          // The write stores the change first, so the review is read again.
          assert.equal(applied.body.code, 'REVISION_CHANGED', what);
          assert.deepEqual(await blocks(d.id), now, `${what}: nothing is written`);
          applied = await apply(await revision(d.id));
        }
        if (fits && applied.status === 200) {
          assert.match((await blocks(d.id))[0]![1], /Order the paper today/, what);
          assert.deepEqual((await blocks(d.id)).slice(1), now.slice(1), what);
          assert.equal((await suggestion(s.suggestionId)).status, 'partially_accepted');
          continue;
        }
        assert.ok(!fits, `${what}: ${JSON.stringify(applied.body)}`);
        assert.equal(applied.status, 409, `${what}: ${JSON.stringify(applied.body)}`);
        assert.equal(applied.body.code, 'REVISION_CHANGED', what);
        assert.deepEqual(await blocks(d.id), now, `${what}: nothing is written`);
        assert.equal((await suggestion(s.suggestionId)).status, 'pending', what);
        assert.equal((await action(s.actionId)).approval_status, 'pending', what);
      } finally {
        client?.destroy();
      }
    }
  });
}

test('a point of a changed list is taken alone, one it has not got is refused, also beside the whole list', { skip: !url && SKIP }, async () => {
  const { d, s } = await pointsSuggested();
  const before = await blocks(d.id);
  for (const wrong of [[d.a, `${d.a}.p9`], [`${d.a}.p9`], [d.a, `${d.a}.p0`, `${d.a}.p7`]]) {
    assert.equal((await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: wrong })).status, 400, wrong.join());
  }
  assert.deepEqual(await blocks(d.id), before);
  const whole = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [d.a, `${d.a}.p0`] });
  assert.equal(whole.body.status, 'accepted', JSON.stringify(whole.body));
  assert.deepEqual(whole.body.applied_block_ids, [d.a]);
});

test('every point of a list goes in only while the list is as it was reviewed, and then the whole change is in', { skip: !url && SKIP }, async () => {
  for (const changed of [true, false]) {
    const { d, s } = await pointsSuggested();
    // A point the suggestion leaves alone, or another block.
    await writeDocument({ orgId: fx!.orgId, documentId: d.id, actor: { kind: 'user', userId: fx!.people.member2 }, reason: 'restore',
      mutate: (doc) => (changed ? typeAfter(doc, 'Fold the maps', ' neatly') : typeAfter(doc, 'Note', ' to all')) });
    const now = await blocks(d.id);
    const applied = await call(fx!.people.member, 'POST', applyPath(d, s), { block_ids: [0, 1, 2].map((at) => `${d.a}.p${at}`), revision: await revision(d.id) });
    if (changed) {
      assert.equal(applied.status, 409, JSON.stringify(applied.body));
      assert.equal(applied.body.code, 'REVISION_CHANGED');
      assert.deepEqual(await blocks(d.id), now, 'nothing is written');
      assert.equal((await suggestion(s.suggestionId)).status, 'pending');
      assert.equal((await action(s.actionId)).approval_status, 'pending');
      continue;
    }
    assert.equal(applied.body.status, 'accepted', JSON.stringify(applied.body));
    assert.deepEqual(applied.body.applied_block_ids, [d.a]);
    assert.equal((await suggestion(s.suggestionId)).status, 'accepted');
    const text = (await blocks(d.id))[0]![1];
    for (const point of ['Order the paper today', 'Ask for two proofs', 'Fold the maps', 'Pack the boxes twice']) assert.match(text, new RegExp(point));
    assert.deepEqual((await blocks(d.id)).slice(1), now.slice(1));
  }
});
