import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { closeDb } from '../src/lib/db.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
let fx: DrivesFixture;
const ops = [{ op: 'append', markdown: 'Invented closing line.' }];
before(async () => { fx = await setupDrivesFixture('blind-action-link'); });
after(async () => {
  if (fx) {
    for (const table of ['document_suggestions', 'agent_action_approvers', 'attention_events', 'attention_items', 'agent_actions', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
    }
    await fx.teardown();
  }
  await closeDb();
});
async function claim() {
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const id = randomUUID(), trigger = randomUUID();
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, action, params, approval_tier, approval_status, source)
    VALUES ($1,$2,$3,$4,$5,'edit_document',$6::jsonb,'quick','pending','chat_edit')`,
    [id, fx.orgId, fx.people.member, fx.spaces.team, trigger, JSON.stringify({ document_id: document, summary: 'Invented change', ops })]);
  const proposal = { action: 'edit_document', params: { document_id: document, summary: 'Invented change', ops }, existing_action_id: id };
  return { id, trigger, proposal };
}
const resolve = (proposal: unknown, trigger: string) => resolvePendingActionTargets(fx.orgId, fx.people.member, fx.spaces.team, [proposal], 'Add a closing line', null, { requestMessageId: trigger });
const persist = (actions: any[]) => persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.team, userId: fx.people.member, agentUserId: fx.people.agentUser, content: 'Review the change.', metadata: {}, pendingActions: actions });
test('DEFECT: persistence must recheck conversation provenance after the resolver returns', async () => {
  const c = await claim();
  const resolved = await resolve(c.proposal, c.trigger);
  assert.equal(resolved.actions.length, 1, 'legitimate claim initially resolves');
  await fx.client.query('UPDATE agent_actions SET conversation_id=$2 WHERE id=$1', [c.id, fx.spaces.other]);
  const { rows: before } = await fx.client.query('SELECT * FROM agent_actions WHERE id=$1', [c.id]);
  const saved = await persist(resolved.actions);
  const { rows: after } = await fx.client.query('SELECT * FROM agent_actions WHERE id=$1', [c.id]);
  assert.deepEqual(after, before, 'stale link must not move an action from another conversation');
  assert.equal(saved.actions.length, 0);
});
// The tester's probe expected a retry to link the same pending edit again. By design (R guard, orchestrator 8 Dec)
// an action already linked to a reply is never moved to a second one: the card stays on the first reply, the action
// stays pending and nothing is lost. (A real retry of a request that already has its reply is replayed by
// agent-reply's replyGuard before any link.) The probe now holds that.
test('a retry after its edit is attached does not move the pending edit to a second reply', async () => {
  const c = await claim();
  const resolved = await resolve(c.proposal, c.trigger);
  assert.equal(resolved.actions.length, 1);
  const saved = await persist(resolved.actions);
  assert.equal(saved.actions[0]?.id, c.id, 'first attempt attaches its pending action');
  const firstReply = saved.message.id;
  const retry = await resolve(c.proposal, c.trigger);
  assert.equal(retry.actions.length, 0, 'not linked a second time');
  const { rows: [row] } = await fx.client.query('SELECT approval_status, message_id FROM agent_actions WHERE id = $1', [c.id]);
  assert.deepEqual(row, { approval_status: 'pending', message_id: firstReply }, 'still pending, on its first reply');
});
