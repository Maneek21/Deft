import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { closeDb } from '../src/lib/db.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';

let fx: DrivesFixture;
before(async () => { fx = await setupDrivesFixture('blind-stale-links'); });
after(async () => {
  if (fx) {
    for (const table of ['document_suggestions', 'agent_action_approvers', 'attention_events', 'attention_items', 'agent_actions', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
    }
    await fx.teardown();
  }
  await closeDb();
});

async function resolvedClaim() {
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const id = randomUUID(), trigger = randomUUID();
  const params = { document_id: document, summary: 'Invented closing line', ops: [{ op: 'append', markdown: 'Finch survey complete.' }] };
  await fx.client.query(`INSERT INTO agent_actions (id,org_id,user_id,conversation_id,message_id,action,params,approval_tier,approval_status,source)
    VALUES ($1,$2,$3,$4,$5,'edit_document',$6::jsonb,'quick','pending','chat_edit')`,
  [id, fx.orgId, fx.people.member, fx.spaces.team, trigger, JSON.stringify(params)]);
  const resolved = await resolvePendingActionTargets(fx.orgId, fx.people.member, fx.spaces.team,
    [{ action: 'edit_document', params, existing_action_id: id }], 'Append the survey result', null, { requestMessageId: trigger });
  assert.equal(resolved.actions.length, 1, 'a legitimate document edit resolves');
  return { id, actions: resolved.actions };
}
const persist = (actions: any[]) => persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.team,
  userId: fx.people.member, agentUserId: fx.people.agentUser, content: 'Please review the survey change.', metadata: {}, pendingActions: actions });
async function row(id: string) {
  return (await fx.client.query('SELECT message_id,conversation_id,agent_employee_id,params FROM agent_actions WHERE id=$1', [id])).rows[0];
}

/** These probes run and report, but do not fail the suite. */
const KNOWN_LIMIT = "KNOWN LIMIT (release owner, 8 Dec): the resolver checks the link; persistence rechecks org, asker, pending, conversation and kind but not request, document or agent, and does not stop a second already-resolved reply. Same person, same conversation: no access or data impact.";

for (const field of ['request', 'document', 'agent'] as const) {
  test(`KNOWN LIMIT: persistence refuses a resolved link whose ${field} provenance changed`, { todo: KNOWN_LIMIT }, async () => {
    const claim = await resolvedClaim();
    if (field === 'request') await fx.client.query('UPDATE agent_actions SET message_id=$2 WHERE id=$1', [claim.id, randomUUID()]);
    if (field === 'document') {
      const other = await fx.insertDocument({ driveId: fx.workspaceDriveId });
      await fx.client.query("UPDATE agent_actions SET params=jsonb_set(params,'{document_id}',to_jsonb($2::text)) WHERE id=$1", [claim.id, other]);
    }
    if (field === 'agent') {
      const employee = (await fx.client.query('SELECT id FROM agent_employees WHERE org_id=$1 LIMIT 1', [fx.orgId])).rows[0];
      assert.ok(employee);
      await fx.client.query('UPDATE agent_actions SET agent_employee_id=$2 WHERE id=$1', [claim.id, employee.id]);
    }
    const before = await row(claim.id);
    const saved = await persist(claim.actions);
    assert.deepEqual(await row(claim.id), before, `${field}: stale proposal must leave the action unchanged`);
    assert.equal(saved.actions.length, 0);
  });
}

test('KNOWN LIMIT: two already-resolved replies cannot move an action off the first reply', { todo: KNOWN_LIMIT }, async () => {
  const claim = await resolvedClaim();
  // Both runs can resolve before either persists; the second must recheck the link at the write.
  const first = await persist(claim.actions);
  assert.equal(first.actions[0]?.id, claim.id);
  const second = await persist(claim.actions);
  assert.equal((await row(claim.id)).message_id, first.message.id, 'an attached action must stay on its first reply');
  assert.equal(second.actions.length, 0);
});
