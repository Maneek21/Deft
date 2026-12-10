/**
 * Switching spreadsheets off, then on again, loses nothing that was stored.
 *
 * With `DEFT_SHEETS_ENABLED=false` the access rule says nobody can open a spreadsheet
 * (lib/document-access-sql.ts). Three writers used to read that as a loss and clean up after it:
 * - the lost-access sweep and hooks cancelled every pending edit suggestion on a spreadsheet;
 * - approving a pending agent comment on a spreadsheet failed for good and cleared the comment's text.
 * - the check before a push resolved an item that names a spreadsheet, as if the person had lost it
 *   (the list and the read of one item only leave such an item out).
 * All three now leave the rows as they are, and act again once the switch is on.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-off-stored-data-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import { attentionItems } from '@deft/db/schema';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { filterVisibleAttentionItems } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { COMMENT_ON_DOCUMENT_ACTION, publishAgentComment } from '../src/lib/document-comments.js';
import { cancelLostDocumentSuggestionsInTx, DOCUMENT_EDIT_ACTION, finishLostDocumentCancellations } from '../src/lib/document-suggestions.js';
import { humanAttentionList } from '../src/lib/mcp-tools/human.js';
import { agentRoutes } from '../src/routes/agent.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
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
      { path: '/api/attention', app: attentionRoutes },
      { path: '/api/inbox', app: inboxRoutes },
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

test('Sheets off: the attention list, its counts, the badge, the read of one item and the check before a push hide an item that names a spreadsheet and leave its row as it was; on again, it is back and open; a real loss is still resolved', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Made-up budget drive' });
  await fx.addDriveMember(drive, { user: member }, 'full');
  const sheet = await withSheetsFlag('true', () => makeSheet(drive, 'Made-up budget'));
  const lostSheet = await withSheetsFlag('true', () => makeSheet(drive, 'Made-up forecast'));
  const page = await fx.insertDocument({ driveId: drive, title: 'Made-up notes' });
  const lostPage = await fx.insertDocument({ driveId: drive, title: 'Made-up minutes' });
  const lostPageWhileOff = await fx.insertDocument({ driveId: drive, title: 'Made-up agenda' });
  const all = [sheet, lostSheet, page, lostPage, lostPageWhileOff];
  // Each is shared with one person, who gets a "shared with you" item that names it by its source.
  await withSheetsFlag('true', async () => {
    for (const id of all) {
      const res = await fx!.request(member, 'POST', `/api/documents/${id}/shares`, { principal_type: 'user', principal_id: member2, role: 'view' });
      assert.equal(res.status, 201, await res.clone().text());
    }
  });
  // And a mention in the spreadsheet and in one document: an unread notice, which the badge counts, and whose
  // item names its document in `metadata.document_id`.
  const mention = { sheet: randomUUID(), page: randomUUID() };
  t.after(() => fx!.client.query('DELETE FROM notifications WHERE id = ANY($1::text[])', [Object.values(mention)]).catch(() => undefined));
  for (const [id, target] of [[mention.sheet, sheet], [mention.page, page]] as const) {
    await fx.client.query(`INSERT INTO notifications (id, org_id, user_id, type, title, body, link, metadata)
      VALUES ($1, $2, $3, 'document_mention', 'Made-up mention', 'made-up notice', $4, $5::jsonb)`,
    [id, fx.orgId, member2, `/d/${target}`, JSON.stringify({ document_id: target })]);
  }
  const unshare = (id: string) => fx!.client.query(
    `DELETE FROM document_shares WHERE org_id = $1 AND document_id = $2 AND principal_type = 'user' AND principal_id = $3`, [fx!.orgId, id, member2]);
  type Item = typeof attentionItems.$inferSelect;
  const items = async (): Promise<Item[]> => db.select().from(attentionItems).where(eq(attentionItems.user_id, member2));
  const sharedItem = async (id: string): Promise<Item> => {
    const item = (await items()).find((row) => row.source_type === 'document' && row.source_id === id);
    assert.ok(item, 'the share raised an item');
    return item;
  };
  const mentionItem = async (noticeId: string): Promise<Item> => {
    const item = (await items()).find((row) => (row.metadata as Record<string, unknown> | null)?.legacy_notification_id === noticeId);
    assert.ok(item, 'the notice raised an item');
    return item;
  };
  /** The stored item: its state, how it was closed, and its version. */
  const stored = (item: Item): string => `${item.state}/${item.resolution}/v${item.version}`;
  /** What the person is shown: the ids of their listed items, and every count beside them. */
  const shown = async () => {
    const res = await fx!.request(member2, 'GET', '/api/attention');
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { items: Array<{ id: string }>; counts: Record<'needs_you' | 'updates', { count: number }> };
    const mcp = await humanAttentionList({ lane: 'all' }, { org_id: fx!.orgId, user_id: member2, role: 'member', scopes: ['read:workspace'] } as never);
    const tool = JSON.parse((mcp.content[0] as { text: string }).text) as { items: Array<{ id: string }>; counts: Record<string, { count: number } | undefined> };
    const badge = await fx!.request(member2, 'GET', '/api/inbox?count_only=1');
    assert.equal(badge.status, 200, await badge.clone().text());
    const listed = body.items.map((item) => item.id).sort();
    // Every open item of this person fits on one page, so each pair of lane counts adds up to the rows listed.
    assert.equal(body.counts.needs_you.count + body.counts.updates.count, listed.length, 'the lane counts are the rows listed');
    assert.deepEqual(tool.items.map((item) => item.id).sort(), listed, 'MCP lists the same items');
    assert.equal((tool.counts.needs_you?.count ?? 0) + (tool.counts.updates?.count ?? 0), listed.length, 'the MCP counts are the rows listed');
    return { listed, badge: ((await badge.json()) as { unread_count: number }).unread_count };
  };
  /**
   * The check a queued push makes before it is sent (lib/web-push.ts). It is handed the stored row, so it is
   * where an item the person can no longer see is resolved. The read of that one item by its id agrees with it.
   */
  const pushWouldSend = async (item: Item): Promise<boolean> => {
    const sends = (await filterVisibleAttentionItems(member2, [item])).length === 1;
    const read = await fx!.request(member2, 'GET', `/api/attention/${item.id}`);
    assert.equal(read.status, sends ? 200 : 404, `the read of the one item agrees: ${await read.clone().text()}`);
    return sends;
  };
  const has = (listed: string[], item: Item) => listed.includes(item.id);
  const resolved = /^resolved\/source_access_removed\//;

  let before = { listed: [] as string[], badge: 0 };
  let asStored: Record<string, string> = {};
  await withSheetsFlag('true', async () => {
    const first = await shown();
    for (const id of all) assert.ok(has(first.listed, await sharedItem(id)), 'on: every shared document is listed');
    for (const id of Object.values(mention)) assert.ok(has(first.listed, await mentionItem(id)), 'on: and both mentions');
    // A real loss while Sheets is on, of an ordinary document: left out of the list, and resolved by the check before its push.
    await unshare(lostPage);
    assert.equal(await pushWouldSend(await sharedItem(lostPage)), false);
    assert.match(stored(await sharedItem(lostPage)), resolved, 'on: the lost document item is resolved');
    before = await shown();
    assert.ok(!has(before.listed, await sharedItem(lostPage)));
    asStored = {
      sheet: stored(await sharedItem(sheet)), lostSheet: stored(await sharedItem(lostSheet)), mention: stored(await mentionItem(mention.sheet)),
    };
    for (const state of Object.values(asStored)) assert.match(state, /^open_/, 'the spreadsheet items are open');
  });
  const spreadsheetItems = async () => ({
    sheet: await sharedItem(sheet), lostSheet: await sharedItem(lostSheet), mention: await mentionItem(mention.sheet),
  });
  const storedNow = async () => Object.fromEntries(Object.entries(await spreadsheetItems()).map(([name, item]) => [name, stored(item)]));

  await withSheetsFlag('false', async () => {
    const off = await shown();
    const hidden = await spreadsheetItems();
    for (const item of Object.values(hidden)) assert.ok(!has(off.listed, item), 'off: no item that names a spreadsheet is listed');
    assert.equal(off.listed.length, before.listed.length - 3, 'off: only those three left the list, and so the counts');
    assert.equal(off.badge, before.badge - 1, 'off: the badge no longer counts the mention in the spreadsheet');
    for (const item of Object.values(hidden)) assert.equal(await pushWouldSend(item), false, 'off: a push for a spreadsheet item is not sent');
    assert.equal(await pushWouldSend(await sharedItem(page)), true, 'off: a push for a document item is');
    assert.equal(await pushWouldSend(await mentionItem(mention.page)), true, 'off: and for a mention in a document');
    assert.deepEqual(await storedNow(), asStored, 'off: the spreadsheet items are stored as they were');
    // Losses while Sheets is off: the document's item is resolved now, the spreadsheet's waits for the switch.
    await unshare(lostPageWhileOff);
    await unshare(lostSheet);
    assert.equal(await pushWouldSend(await sharedItem(lostPageWhileOff)), false);
    assert.equal(await pushWouldSend(await sharedItem(lostSheet)), false);
    assert.match(stored(await sharedItem(lostPageWhileOff)), resolved, 'off: a lost document item is still resolved');
    assert.deepEqual(await storedNow(), asStored, 'off: the lost spreadsheet item waits, as it was');
    assert.equal((await shown()).listed.length, off.listed.length - 1, 'off: the list and the counts follow');
  });

  await withSheetsFlag('true', async () => {
    const back = await shown();
    assert.ok(has(back.listed, await sharedItem(sheet)), 'on again: the spreadsheet item is back');
    assert.ok(has(back.listed, await mentionItem(mention.sheet)), 'on again: and the mention in it');
    assert.ok(!has(back.listed, await sharedItem(lostSheet)), 'on again: the one lost meanwhile is not');
    assert.equal(back.badge, before.badge, 'on again: the badge counts the mention again');
    assert.equal(await pushWouldSend(await sharedItem(sheet)), true, 'on again: its push is sent');
    assert.equal(await pushWouldSend(await mentionItem(mention.sheet)), true);
    assert.equal(stored(await sharedItem(sheet)), asStored.sheet, 'on again: it is open, as it was');
    assert.equal(stored(await mentionItem(mention.sheet)), asStored.mention);
    assert.equal(await pushWouldSend(await sharedItem(lostSheet)), false);
    assert.match(stored(await sharedItem(lostSheet)), resolved, 'on again: the spreadsheet lost meanwhile is resolved by the first check');
  });
});
