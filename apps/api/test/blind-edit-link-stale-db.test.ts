import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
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
type ReplyHooks = Pick<Parameters<typeof persistAgentReplyWithActions>[0], 'beforeCommit' | 'replyGuard'>;
const persist = (actions: any[], hooks: ReplyHooks = {}) => persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.team,
  userId: fx.people.member, agentUserId: fx.people.agentUser, content: 'Please review the survey change.', metadata: {}, pendingActions: actions, ...hooks });
async function row(id: string) {
  return (await fx.client.query('SELECT message_id,conversation_id,agent_employee_id,params FROM agent_actions WHERE id=$1', [id])).rows[0];
}

for (const field of ['request', 'document', 'agent'] as const) {
  test(`persistence refuses a resolved link whose ${field} provenance changed`, async () => {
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

test('two already-resolved replies cannot move an action off the first reply', async () => {
  const claim = await resolvedClaim();
  // Both runs can resolve before either persists; the second must recheck the link at the write.
  const first = await persist(claim.actions);
  assert.equal(first.actions[0]?.id, claim.id);
  const second = await persist(claim.actions);
  assert.equal((await row(claim.id)).message_id, first.message.id, 'an attached action must stay on its first reply');
  assert.equal(second.actions.length, 0);
});

test('overlapping replies link the resolved edit to the first reply exactly once', async () => {
  const claim = await resolvedClaim();
  let second: ReturnType<typeof persist> | undefined;
  try {
    const first = await persist(claim.actions, {
      async beforeCommit(tx) {
        const firstPid = Number((await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
        let secondPid: number | undefined;
        second = persist(claim.actions, {
          async replyGuard(other) {
            secondPid = Number((await other.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
            return null;
          },
        });
        void second.catch(() => {});
        // Hold the first link until the second UPDATE has reached the same row.
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (secondPid !== undefined) {
            const observed = await fx.client.query(
              "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND $2 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%update%agent_actions%'",
              [secondPid, firstPid]);
            if (observed.rows.length) return;
          }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('The second link update did not wait for the first');
      },
    });
    assert.ok(second);
    const later = await second;
    assert.deepEqual(first.actions.map(action => action.id), [claim.id]);
    assert.notEqual(later.message.id, first.message.id);
    assert.equal(later.actions.length, 0);
    assert.equal((await row(claim.id)).message_id, first.message.id);
  } finally {
    if (second) await Promise.allSettled([second]);
  }
});
