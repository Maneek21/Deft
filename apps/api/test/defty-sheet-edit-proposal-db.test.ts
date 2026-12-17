/**
 * Finding R (8 Dec): asked to add a budget row, Defty answered "I could not prepare any approval proposals. The
 * edit document draft needs ops." although the edit was waiting for approval.
 *
 * A sheet edit is proposed as `edit_document` with its operations in `sheetOps` (agent-document-write-tools.ts
 * queue). The resolver rebuilt the params with `ops` alone, so `sheetOps` was lost (a), and the validator held
 * every edit_document to the document tool's `ops` (b). Fix (c) guards the link to an action the call already
 * made: `existing_action_id` is kept only for this request's own pending edit.
 *
 * Covered: the validator on both kinds of edit; the resolver keeping `sheetOps`; the path with no request key
 * (no triggering message: the suggestion is made with the reply), end to end through persistence; and the guard,
 * on both sides, one condition at a time. All people and data are invented.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { persistAgentReplyWithActions, validateRegisteredProposalAction } from '../src/lib/agent-action-proposals.js';
import { closeDb } from '../src/lib/db.js';
import { createDocumentFromParams } from '../src/lib/agent-document-write-tools.js';
import { documentRoutes } from '../src/routes/documents.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Requires disposable DEFT_TEST_DATABASE_URL' };
let fx: DrivesFixture;

const sheetOps = [{ op: 'set_cells', cells: [{ cell: 'A3', raw: 'Venue' }, { cell: 'B3', raw: 1200 }] }];
const docOps = [{ op: 'append', markdown: 'An invented closing line.' }];

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('sheet-edit-proposal', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  await fx.addDriveMember(fx.workspaceDriveId, { user: fx.people.agentUser }, 'edit');
});

after(async () => {
  if (fx) {
    for (const table of ['document_suggestions', 'agent_action_approvers', 'attention_events', 'attention_items', 'agent_actions', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]).catch(() => undefined);
    }
    await fx.teardown();
  }
  await closeDb();
});

async function spreadsheet(title: string): Promise<string> {
  const prev = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  try {
    const params = {
      title, kind: 'spreadsheet', drive_id: fx.workspaceDriveId,
      columns: [{ name: 'Item', type: 'text' }, { name: 'Cost', type: 'number' }],
      initial_rows: [['Catering', 800], ['Printing', 150]],
    };
    const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
    const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
    const userId = fx.people.member;
    const scopes = ['read:workspace', 'write:workspace'];
    const { tokenId } = await issuePersonalMcpToken({ orgId: fx.orgId, userId, createdBy: userId, scopes, name: 'Defty sheet fixture' });
    try {
      const counts = () => Promise.all(['documents', 'document_spreadsheets', 'document_versions', 'document_shares',
        'agent_actions', 'job_queue', 'notifications', 'native_create_requests'].map(async table =>
        (await fx.client.query('SELECT count(*) FROM ' + table + ' WHERE org_id = $1', [fx.orgId])).rows));
      const before = await counts();
      const held = await HUMAN_TOOLS.document_create!({ ...params, idempotency_key: `r-${randomUUID()}` }, {
        org_id: fx.orgId, user_id: userId, role: 'member', scopes, token_id: tokenId, principal_kind: 'human',
      });
      assert.equal(held.isError, true);
      assert.equal(JSON.parse(held.content[0]!.text).code, 'UNKNOWN_COMPLETION');
      assert.deepEqual(await counts(), before);
    } finally {
      await fx.client.query('DELETE FROM mcp_tokens WHERE org_id = $1 AND id = $2', [fx.orgId, tokenId]);
    }
    const result = await createDocumentFromParams({ orgId: fx.orgId, creatorId: userId, params });
    assert.ok(result.ok, JSON.stringify(result));
    return result.documentId;
  } finally {
    if (prev === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prev;
  }
}

test('the validator takes a sheet edit by the sheet tool\'s contract and a document edit by its own', () => {
  const sheet = { action: 'edit_document', params: { document_id: 'invented-sheet', summary: 'Add the venue row', sheetOps } };
  assert.deepEqual(validateRegisteredProposalAction(sheet), { ok: true }, 'a sheet edit with sheetOps');
  assert.deepEqual(validateRegisteredProposalAction({ action: 'edit_document', params: { document_id: 'invented-doc', summary: 'Close it', ops: docOps } }), { ok: true }, 'a document edit with ops');
  const noSummary = validateRegisteredProposalAction({ action: 'edit_document', params: { document_id: 'invented-sheet', sheetOps } });
  assert.equal(noSummary.ok, false);
  assert.match((noSummary as { message: string }).message, /edit document draft needs summary/);
  const emptySheetOps = validateRegisteredProposalAction({ action: 'edit_document', params: { document_id: 'invented-sheet', summary: 'x', sheetOps: [] } });
  assert.equal(emptySheetOps.ok, false, 'no operations');
  const notList = validateRegisteredProposalAction({ action: 'edit_document', params: { document_id: 'invented-sheet', summary: 'x', sheetOps: 'set A3' } });
  assert.equal(notList.ok, false, 'operations that are not a list');
  const both = validateRegisteredProposalAction({ action: 'edit_document', params: { document_id: 'invented-sheet', summary: 'x', ops: docOps, sheetOps } });
  assert.equal(both.ok, false, 'never both kinds of operation');
  const neither = validateRegisteredProposalAction({ action: 'edit_document', params: { document_id: 'invented-doc', summary: 'x' } });
  assert.equal(neither.ok, false, 'a document edit still needs ops');
  assert.match((neither as { message: string }).message, /needs ops/);
});

test('with no request key, a sheet edit keeps its sheetOps through the resolver and is stored with its suggestion', opts, async () => {
  const { member, agentUser } = fx.people;
  const sheet = await spreadsheet('Invented event budget');
  const proposal = { action: 'edit_document', params: { document_id: sheet, summary: 'Add the venue row', sheetOps }, approval_tier: 'quick', agent_employee_id: null };
  const resolved = await resolvePendingActionTargets(fx.orgId, member, fx.spaces.team, [proposal], 'add a venue row', null, null);
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.actions.length, 1);
  assert.deepEqual(resolved.actions[0].params.sheetOps, sheetOps, '(a) sheetOps carried');
  assert.equal(resolved.actions[0].params.ops, undefined, 'no ops invented');
  assert.deepEqual(validateRegisteredProposalAction(resolved.actions[0]), { ok: true }, '(b) it validates');

  const saved = await persistAgentReplyWithActions({
    orgId: fx.orgId, spaceId: fx.spaces.team, userId: member, agentUserId: agentUser,
    content: 'I drafted the venue row for your approval.', metadata: {}, pendingActions: resolved.actions,
  });
  assert.equal(saved.actions.length, 1, 'one action stored');
  const [row] = saved.actions;
  assert.equal(row!.action, 'edit_document');
  assert.equal(row!.approval_status, 'pending');
  const { rows: [stored] } = await fx.client.query('SELECT params FROM agent_actions WHERE id = $1', [row!.id]);
  assert.equal(stored.params.document_id, sheet);
  assert.ok(stored.params.suggestion_id, 'its suggestion was made');
  assert.doesNotMatch(String(saved.message.content), /could not prepare/i);
});

type ClaimOverrides = Partial<{ org: string; user: string; status: string; conversation: string | null; message: string | null; action: string; document: string; agentEmployeeId: string | null }>;

test('an edit links its existing action only when that action is this request\'s own pending edit', opts, async () => {
  const { member, member2 } = fx.people;
  const sheet = await spreadsheet('Invented travel budget');
  const otherSheet = await spreadsheet('Invented other budget');
  const requestMessageId = randomUUID();
  const { rows: [employee] } = await fx.client.query('SELECT id FROM agent_employees WHERE org_id = $1 LIMIT 1', [fx.orgId]);
  assert.ok(employee, 'the fixture has an agent employee');

  async function claim(o: ClaimOverrides = {}): Promise<string> {
    const id = randomUUID();
    await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, agent_employee_id, action, params, approval_tier, approval_status, source)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'quick', $9, 'chat_edit')`, [
      id, o.org ?? fx.orgId, o.user ?? member,
      o.conversation === undefined ? fx.spaces.team : o.conversation,
      o.message === undefined ? requestMessageId : o.message,
      o.agentEmployeeId ?? null, o.action ?? 'edit_document',
      JSON.stringify({ document_id: o.document ?? sheet, summary: 'Add the hotel row' }), o.status ?? 'pending',
    ]);
    return id;
  }
  const linking = (existingId: string, agentEmployeeId: string | null = null) => ({
    action: 'edit_document', params: { document_id: sheet, summary: 'Add the hotel row', sheetOps }, approval_tier: 'quick',
    agent_employee_id: agentEmployeeId, existing_action_id: existingId,
  });
  const resolve = (action: unknown, run: { requestMessageId: string } | null = { requestMessageId }) =>
    resolvePendingActionTargets(fx.orgId, member, fx.spaces.team, [action], 'add a hotel row', null, run);

  // Its own: linked, with its sheetOps, and it validates.
  const own = await claim();
  const kept = await resolve(linking(own));
  assert.equal(kept.actions.length, 1, 'its own pending edit is linked');
  assert.equal(kept.actions[0].existing_action_id, own);
  assert.deepEqual(kept.actions[0].params.sheetOps, sheetOps);
  assert.deepEqual(validateRegisteredProposalAction(kept.actions[0]), { ok: true });

  // Each condition alone drops it, with a warning, and nothing else is changed.
  const cases: Array<[string, () => Promise<string>]> = [
    ['not pending (already approved)', () => claim({ status: 'approved' })],
    ['another workspace', () => claim({ org: fx.otherOrgId })],
    ['another person\'s', () => claim({ user: member2 })],
    ['another conversation', () => claim({ conversation: fx.spaces.other })],
    ['another request (a different triggering message)', () => claim({ message: randomUUID() })],
    ['already linked to an earlier reply (no request message)', () => claim({ message: null })],
    ['another kind of action', () => claim({ action: 'create_note' })],
    ['another document', () => claim({ document: otherSheet })],
    ['another agent', () => claim({ agentEmployeeId: employee.id })],
    ['an action that does not exist', async () => randomUUID()],
  ];
  for (const [label, make] of cases) {
    const id = await make();
    const before = await fx.client.query('SELECT id, approval_status, message_id, conversation_id FROM agent_actions WHERE id = $1', [id]);
    const dropped = await resolve(linking(id));
    assert.equal(dropped.actions.length, 0, `${label}: not linked`);
    assert.deepEqual(dropped.warnings, ['I could not attach that edit suggestion to this reply.'], `${label}: says so`);
    const afterRows = await fx.client.query('SELECT id, approval_status, message_id, conversation_id FROM agent_actions WHERE id = $1', [id]);
    assert.deepEqual(afterRows.rows, before.rows, `${label}: the action is unchanged`);
  }
  // The same agent as the claim: linked.
  const agents = await claim({ agentEmployeeId: employee.id });
  assert.equal((await resolve(linking(agents, employee.id))).actions.length, 1, 'the same agent\'s own edit is linked');
  assert.equal((await resolve(linking(agents, null))).actions.length, 0, 'Defty cannot link an agent\'s edit');
  // No request to compare with: no link.
  assert.equal((await resolve(linking(own), null)).actions.length, 0, 'without the run\'s request, nothing is linked');

  // Linked end to end: the reply carries the existing pending action and says no "could not prepare".
  const saved = await persistAgentReplyWithActions({
    orgId: fx.orgId, spaceId: fx.spaces.team, userId: member, agentUserId: fx.people.agentUser,
    content: 'The hotel row is waiting for your approval.', metadata: {}, pendingActions: kept.actions,
  });
  assert.deepEqual(saved.actions.map((action) => action.id), [own], 'the existing action is linked to the reply');
  assert.equal(saved.actions[0]!.approval_status, 'pending');
  assert.doesNotMatch(String(saved.message.content), /could not prepare/i);
});
