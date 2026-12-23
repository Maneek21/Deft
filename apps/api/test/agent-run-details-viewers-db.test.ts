/**
 * An agent's reply is checked for everyone viewing its room together
 * (agentRunDetailViewers, lib/agent-message-run-details.ts). Each viewer must
 * get exactly what the check for them alone gave.
 *
 * In random workspaces with fixed seeds, replies of every shape (answers,
 * drafts, tool results, results of an action, replies an action hangs on) are
 * asked about for every person of every role and an agent, and compared with
 * the copy of the one-viewer check, as made and again after people left rooms,
 * were deactivated or became guests, the agent was paused, and messages, tasks
 * and documents were deleted. A viewer with no role in the workspace gets
 * nothing, whoever they are. The live event is compared with
 * what a read gives each viewer, document citations included.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-run-details-viewers-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { agentActions, messages } from '@deft/db/schema';
import { currentAgentActionSourceAuthoritySql } from '../src/lib/agent-channel-authority.js';
import { agentRunDetailAudience, agentRunDetailViewers, emitMessageToSpaceViewers, projectMessagesForViewer } from '../src/lib/agent-message-run-details.js';
import { closeDb, db } from '../src/lib/db.js';
import { createAccessWorld, type AccessWorld } from './fixtures/access-world.js';
import { agentRunDetailAudience as audienceOfOne } from './fixtures/run-detail-audience-reference.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let client: pg.Client;

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
});
after(async () => { await client?.end(); await closeDb(); });

/** Agent messages of every shape, some with an action hanging on them. */
async function giveReplies(world: AccessWorld) {
  const { org, agent, people, actions, documents, random: { chance, pick } } = world;
  const run = { agent_blocks: [{ type: 'text', text: 'Here.' }, { type: 'tool_use', id: 'toolu_1', name: 'wiki_read', input: { slug: 'crates' } }] };
  const cites = () => ({ citations: [{ type: 'document', id: pick(documents).id, title: 'as stored' }, { type: 'document', id: pick(documents).id, title: 'as stored' }] });
  const shapes: Array<() => { user: string; metadata: Record<string, unknown> }> = [
    () => ({ user: agent, metadata: { is_agent_reply: true, reply_to_message_id: pick(world.messages).id, ...run, ...cites() } }),
    () => ({ user: agent, metadata: { is_agent_reply: true, ...run, defty_pending: { kind: 'action_draft', request_message_id: pick(world.messages).id, draft: { actions: [] } } } }),
    () => ({ user: agent, metadata: { is_agent_reply: true, reply_to_message_id: randomUUID(), ...run } }),
    () => ({ user: pick(people), metadata: { kind: 'tool_result', hidden: true, agent_blocks: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' }] } }),
    () => ({ user: pick([...people, agent]), metadata: { ...run, approval_execution_result_for_action_id: pick(actions).id, reply_to_message_id: pick(world.messages).id } }),
    () => ({ user: agent, metadata: { ...run, agent_action_id: pick(actions).id, approval_rejection_result_for_action_id: pick(actions).id } }),
    () => ({ user: agent, metadata: { ...run, agent_action_id: 7 } }),
    () => ({ user: agent, metadata: { is_agent_reply: true, agent_blocks: [{ type: 'text', text: 'Nothing to hide.' }] } }),
  ];
  const rows = Array.from({ length: 32 }, (_, at) => {
    const { user, metadata } = shapes[at % shapes.length]!();
    return { id: randomUUID(), org_id: org, space_id: pick(world.rooms).id, user_id: user, content: 'Here.', metadata };
  });
  await world.insert('messages', rows);
  for (const [at, action] of actions.entries()) {
    if (at % 4 !== 3) await client.query('UPDATE agent_actions SET message_id=$2 WHERE id=$1', [action.id, pick(rows.slice(0, 16)).id]);
    if (chance(0.3)) await client.query("UPDATE agent_actions SET params=params || jsonb_build_object('note_id', $2::text) WHERE id=$1", [action.id, pick(documents).id]);
  }
  const ids = new Set(rows.map((row) => row.id));
  return (await db.select().from(messages).where(eq(messages.org_id, org))).filter((row) => ids.has(row.id));
}

for (const seed of [20261223, 11, 909]) {
  test(`viewers asked for together get what each got alone (seed ${seed})`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const world = await createAccessWorld(client, seed);
    try {
      const replies = await giveReplies(world);
      const tally = new Map<string, { shown: number; withheld: number }>();
      const compare = async (when: string) => {
        const viewers = [...world.people.map((id) => ({ id, org_id: world.org, role: world.roleOf.get(id)! as string | null })),
          { id: world.agent, org_id: world.org, role: 'member' }];
        // A stranger, and everyone here as if their membership had ended.
        const withoutRole = [randomUUID(), ...world.people, world.agent].map((id) => ({ id, org_id: world.org, role: null }));
        for (const viewer of withoutRole) assert.deepEqual([...await agentRunDetailAudience(viewer, replies)], [], `${when}: a viewer without a role`);
        const alone = new Map<string, Set<string>>();
        for (const viewer of viewers) {
          const audience = await audienceOfOne(viewer, replies);
          alone.set(viewer.id, audience);
          assert.deepEqual([...await agentRunDetailAudience(viewer, replies)].sort(), [...audience].sort(), `${when}: a page read by ${viewer.role}`);
        }
        for (const [at, reply] of replies.entries()) {
          assert.deepEqual([...await agentRunDetailViewers(withoutRole, reply)], [], `${when}: viewers without a role`);
          const together = await agentRunDetailViewers(viewers, reply);
          for (const viewer of viewers) {
            const label = `${when}: reply ${at} (${JSON.stringify(reply.metadata)}) for ${viewer.role}`;
            assert.equal(together.has(viewer.id), alone.get(viewer.id)!.has(reply.id), label);
            const count = tally.get(String(viewer.role)) ?? { shown: 0, withheld: 0 };
            count[together.has(viewer.id) ? 'shown' : 'withheld'] += 1;
            tally.set(String(viewer.role), count);
          }
          // One message on its own answers as a page does.
          if (at % 24 === 0) for (const viewer of viewers) assert.equal((await audienceOfOne(viewer, [reply])).has(reply.id), together.has(viewer.id));
        }
      };
      await compare('as made');

      // The live event: each socket gets what a read gives its user.
      const { rows } = await client.query('SELECT user_id, role FROM org_members WHERE org_id=$1', [world.org]);
      let cited = 0;
      const withCitations = replies.filter((reply) => 'citations' in (reply.metadata as object)).slice(0, 4);
      for (const reply of [...withCitations, ...replies.slice(0, 3)]) {
        const sent = new Map<string, any>();
        const sockets = rows.map((member) => ({ rooms: new Set([`org-user:${world.org}:${member.user_id}`]), emit: (_event: string, payload: unknown) => { sent.set(member.user_id, payload); return true; } }));
        const io = { to: () => ({ emit: (_event: string, payload: unknown) => { for (const member of rows) sent.set(member.user_id, payload); return true; } }), in: () => ({ fetchSockets: async () => sockets }) };
        await emitMessageToSpaceViewers(io as never, { orgId: world.org, spaceId: reply.space_id, event: 'message:new', message: reply });
        for (const member of rows) {
          const [read] = await projectMessagesForViewer({ id: member.user_id, org_id: world.org, role: member.role }, [reply]);
          assert.deepEqual(sent.get(member.user_id)?.metadata, read!.metadata, `the live event for a ${member.role}`);
          if ((read!.metadata as { citations?: unknown[] }).citations?.length) cited += 1;
        }
      }
      assert.ok(cited > 0, 'some viewer sees a cited document');

      await world.loseAccess();
      await compare('after losing access');
      for (const role of ['owner', 'admin', 'member', 'guest']) {
        const count = tally.get(role)!;
        assert.ok(count.shown > 0 && count.withheld > 0, `${role}: ${JSON.stringify(count)}`);
      }
      t.diagnostic(JSON.stringify(Object.fromEntries(tally)));
    } finally { await world.remove(); }
  });
}

test('an action proposed in a public room is read by its workspace: not by a person outside it, or no longer in it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const world = await createAccessWorld(client, 5);
  const stranger = randomUUID();
  try {
    const room = world.rooms.find((one) => one.type === 'public')!;
    const member = world.people.find((id) => world.roleOf.get(id) === 'member')!;
    const guest = world.people.find((id) => world.roleOf.get(id) === 'guest')!;
    const [message, action] = [randomUUID(), randomUUID()];
    await world.insert('users', [{ id: stranger, email: `${stranger}@example.test`, name: 'Stranger', kind: 'human', is_agent: false }]);
    await world.insert('messages', [{ id: message, org_id: world.org, space_id: room.id, user_id: world.people[0], content: 'hello' }]);
    await world.insert('agent_actions', [{ id: action, org_id: world.org, user_id: world.people[0], action: 'create_task', approval_tier: 'quick', approval_status: 'pending',
      source: 'mcp', agent_employee_id: world.employee, message_id: message, params: { title: 'Count crates' } }]);
    await client.query('DELETE FROM space_members WHERE space_id=$1', [room.id]);
    const reads = async (userId: string) => (await db.select({ id: agentActions.id }).from(agentActions)
      .where(and(eq(agentActions.id, action), currentAgentActionSourceAuthoritySql('agent_actions', sql`${userId}`)))).length === 1;
    assert.deepEqual(await Promise.all([member, guest, stranger, randomUUID()].map(reads)), [true, false, false, false]);
    assert.equal(await reads(world.agent), true, 'an agent reads every public room');
    await client.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=ANY($2::text[])', [world.org, [member, world.agent]]);
    assert.deepEqual(await Promise.all([member, world.agent].map(reads)), [false, true]);
    // A seat in the room still reads it.
    await world.insert('space_members', [{ id: randomUUID(), space_id: room.id, user_id: guest }]);
    assert.equal(await reads(guest), true);
  } finally {
    await world.remove();
    await client.query('DELETE FROM users WHERE id=$1', [stranger]);
  }
});
