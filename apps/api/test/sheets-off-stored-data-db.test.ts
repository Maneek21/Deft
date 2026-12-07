/**
 * Switching spreadsheets off, then on again, loses nothing that was stored.
 *
 * With `DEFT_SHEETS_ENABLED=false` the access rule says nobody can open a spreadsheet
 * (lib/document-access-sql.ts). Two writers used to read that as a loss and clean up after it:
 * - the lost-access sweep and hooks cancelled every pending edit suggestion on a spreadsheet;
 * - approving a pending agent comment on a spreadsheet failed for good and cleared the comment's text.
 * Both now leave the rows as they are, and act again once the switch is on.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-off-stored-data-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { closeDb, db } from '../src/lib/db.js';
import { COMMENT_ON_DOCUMENT_ACTION, publishAgentComment } from '../src/lib/document-comments.js';
import { cancelLostDocumentSuggestionsInTx, DOCUMENT_EDIT_ACTION, finishLostDocumentCancellations } from '../src/lib/document-suggestions.js';
import { agentRoutes } from '../src/routes/agent.js';
import { documentRoutes } from '../src/routes/documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture | undefined;

async function withSheetsFlag<T>(value: 'true' | 'false', fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prev;
  }
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('sheets-off-stored', {
    routes: [
      { path: '/api/agent', app: agentRoutes },
      { path: '/api/documents', app: documentRoutes },
    ],
  });
});

after(async () => {
  if (fx) {
    const q = (text: string) => fx!.client.query(text, [[fx!.orgId, fx!.otherOrgId]]).catch(() => undefined);
    // These name the actions and documents the fixture's own teardown removes.
    for (const table of ['document_suggestions', 'document_comment_replies', 'document_comments', 'attention_events', 'attention_items',
      'action_receipts', 'agent_action_approvers', 'agent_actions', 'job_queue', 'messages']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`);
    }
    await fx.teardown();
  }
  await closeDb();
});

/** A spreadsheet made through the route, as its maker would. */
async function makeSheet(driveId: string, title: string): Promise<string> {
  const res = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: driveId, kind: 'spreadsheet', title });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { document: { id: string } }).document.id;
}

/** A pending action of `asker`, proposed by the agent in the team chat. */
async function seedAction(asker: string, action: string, params: Record<string, unknown>): Promise<string> {
  const messageId = randomUUID();
  const actionId = randomUUID();
  await fx!.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'A made-up proposal')`,
    [messageId, fx!.orgId, fx!.spaces.team, fx!.people.agentUser]);
  await fx!.client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, source, action, approval_tier, params, approval_status)
     VALUES ($1, $2, $3, $4, $5, 'mention', $6, 'quick', $7::jsonb, 'pending')`,
    [actionId, fx!.orgId, asker, fx!.spaces.team, messageId, action, JSON.stringify(params)]);
  return actionId;
}

/** A pending edit suggestion of `asker` on the document, with its action. */
async function seedSuggestion(documentId: string, asker: string): Promise<{ actionId: string; suggestionId: string }> {
  const actionId = await seedAction(asker, DOCUMENT_EDIT_ACTION, { document_id: documentId, summary: 'Update the figures' });
  const suggestionId = randomUUID();
  await fx!.client.query(
    `INSERT INTO document_suggestions
      (id, org_id, document_id, action_id, asker_user_id, agent_user_id, base_json, base_revision, ops, proposed_json, changed_block_ids, status)
     VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, 1, '[]'::jsonb, '{}'::jsonb, ARRAY['b1'], 'pending')`,
    [suggestionId, fx!.orgId, documentId, actionId, asker, fx!.people.agentUser]);
  return { actionId, suggestionId };
}

async function statusOf(s: { actionId: string; suggestionId: string }): Promise<string> {
  const { rows: [row] } = await fx!.client.query<{ suggestion: string; action: string }>(
    `SELECT s.status AS suggestion, a.approval_status AS action FROM document_suggestions s JOIN agent_actions a ON a.id = s.action_id WHERE s.id = $1`,
    [s.suggestionId]);
  return `${row!.suggestion}/${row!.action}`;
}

/** What the daily sweep runs for one workspace, and what every access-loss hook runs with a narrower scope. */
async function sweep(scope: { userId?: string; driveId?: string } = {}): Promise<string[]> {
  const ids = await db.transaction((tx) => cancelLostDocumentSuggestionsInTx(tx, { orgId: fx!.orgId, ...scope }));
  await finishLostDocumentCancellations(fx!.orgId, ids);
  return ids;
}

test('Sheets off: the lost-access sweep and hooks leave a spreadsheet\'s pending suggestions; a real loss is cancelled once Sheets is on', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Made-up budget drive' });
  await fx.addDriveMember(drive, { user: member }, 'full');
  await fx.addDriveMember(drive, { user: member2 }, 'edit');
  const sheetId = await withSheetsFlag('true', () => makeSheet(drive, 'Made-up budget'));
  const documentId = await fx.insertDocument({ driveId: drive, title: 'Made-up plan' });
  const kept = await seedSuggestion(sheetId, member); // its asker keeps edit throughout
  const lostSheet = await seedSuggestion(sheetId, member2); // its asker loses edit while the switch is off
  const lostDocument = await seedSuggestion(documentId, member2);
  const all = [kept, lostSheet, lostDocument];
  const pending = async (which: typeof all) => Promise.all(which.map(statusOf));

  await withSheetsFlag('true', async () => {
    assert.deepEqual(await sweep(), [], 'Sheets on, everyone can edit: nothing is cancelled');
  });
  await withSheetsFlag('false', async () => {
    assert.deepEqual(await sweep(), [], 'Sheets off, nobody lost anything: nothing is cancelled');
    assert.deepEqual(await pending(all), ['pending/pending', 'pending/pending', 'pending/pending']);

    // member2 leaves the drive while the switch is off.
    await fx!.client.query(`DELETE FROM drive_members WHERE drive_id = $1 AND principal_type = 'user' AND principal_id = $2`, [drive, member2]);
    const cancelled = [...await sweep({ userId: member2 }), ...await sweep({ driveId: drive }), ...await sweep()];
    assert.deepEqual(cancelled, [lostDocument.actionId], 'the document suggestion is cancelled as ever; the spreadsheet ones are left');
    assert.equal(await statusOf(lostDocument), 'cancelled/expired');
    assert.deepEqual(await pending([kept, lostSheet]), ['pending/pending', 'pending/pending'], 'both spreadsheet suggestions are still pending');
  });
  await withSheetsFlag('true', async () => {
    assert.deepEqual(await sweep(), [lostSheet.actionId], 'Sheets on again: the asker who lost edit in between is caught by the next sweep');
    assert.equal(await statusOf(lostSheet), 'cancelled/expired');
    assert.equal(await statusOf(kept), 'pending/pending', 'the suggestion of the asker who still edits is as it was');
  });
});

test('Sheets off: approving a pending agent comment on a spreadsheet answers 404 and leaves it pending with its text; on again, it publishes', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, agentUser } = fx.people;
  const sheetId = await withSheetsFlag('true', () => makeSheet(fx!.workspaceDriveId, 'Made-up quotes'));
  const commentId = randomUUID();
  const words = 'Is 950 the final quote from the caterer?';
  const actionId = await seedAction(member, COMMENT_ON_DOCUMENT_ACTION, { document_id: sheetId, comment_id: commentId });
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, body_json, body_text, author_user_id, agent_user_id, action_id, is_deleted)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, true)`,
    [commentId, fx.orgId, sheetId, JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }] }),
      words, member, agentUser, actionId]);
  const stored = async () => (await fx!.client.query(
    `SELECT c.body_text, c.body_json, c.is_deleted, a.approval_status, a.approved_at, a.executed_at, a.error, a.result
     FROM document_comments c JOIN agent_actions a ON a.id = c.action_id WHERE c.id = $1`, [commentId])).rows[0];
  const before = await stored();
  assert.equal(before.approval_status, 'pending');

  await withSheetsFlag('false', async () => {
    const approval = await approveAction(actionId, member);
    assert.deepEqual([approval.status, 'code' in approval ? approval.code : null], ['error', 'NOT_FOUND'], JSON.stringify(approval));
    assert.deepEqual(await stored(), before, 'the approval wrote nothing: the action is pending and the comment keeps its text');

    const res = await fx!.request(member, 'POST', `/api/agent/actions/${actionId}/approve`);
    assert.equal(res.status, 404, await res.clone().text());
    assert.equal(((await res.json()) as { code: string }).code, 'NOT_FOUND');
    assert.deepEqual(await stored(), before, 'the route wrote nothing either');

    // The executor itself, for a caller that reaches it another way: not a final refusal, and nothing cleared.
    const outcome = await publishAgentComment({ orgId: fx!.orgId, actionId, params: { document_id: sheetId, comment_id: commentId } });
    assert.equal(outcome.success, false);
    assert.equal('terminal_refusal' in outcome.result, false, 'not a final refusal');
    assert.deepEqual(await stored(), before, 'the executor wrote nothing');
  });

  await withSheetsFlag('true', async () => {
    const approval = await approveAction(actionId, member);
    assert.equal(approval.status, 'approved', JSON.stringify(approval));
    const now = await stored();
    assert.deepEqual([now.is_deleted, now.body_text, now.approval_status, now.error], [false, words, 'approved', null], 'the comment is published with its words');
  });
});
