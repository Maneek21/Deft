/**
 * An agent asks for work every second, and mostly nothing waits. Planning the
 * claim takes the database far longer than running it, so an ask first looks
 * for any row the claim could take. The look only skips work: what an agent
 * may be handed is still decided by the claim.
 *
 * Run: pnpm --filter @deft/api test test/agent-channel-idle-ask-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getAgentChannelPrincipal, listPendingChannelEvents } from '../src/lib/agent-channel.js';
import { closeDb, db, type DbTransaction } from '../src/lib/db.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, member: string, room: string, agent: string;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Idle asks');
  owner = await ws.person('Owner', 'owner');
  member = await ws.person('Member');
  const row = await ws.agent('Desk', owner);
  agent = row.id;
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${agent}`);
  room = await ws.room('private', [owner, member, row.userId]);
});

after(async () => {
  if (ws) await ws.drop();
  await closeDb();
});

async function waiting(actor: string, message: string, kind = 'message.created', source = 'message') {
  const id = randomUUID();
  // The cursor is read back in whole milliseconds.
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id,
    space_id, actor_user_id, idempotency_key, payload, created_at) VALUES (${id}, ${ws.orgId}, ${agent}, ${kind},
    ${source}, ${message}, ${room}, ${actor}, ${id}, '{}', date_trunc('milliseconds', now()))`);
  return id;
}

/** One ask as the agent, with what it returned and whether the claim was run. */
async function ask(more: Partial<Parameters<typeof listPendingChannelEvents>[0]> = {}) {
  const principal = await getAgentChannelPrincipal(agent, ws.orgId);
  assert.ok(principal);
  const dialect = new PgDialect();
  let claimed = false;
  const events = await db.transaction((tx) => {
    const watched = new Proxy(tx, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== 'execute') return typeof value === 'function' ? value.bind(target) : value;
        return (query: SQL) => {
          if (dialect.sqlToQuery(query).sql.includes('claimable')) claimed = true;
          return target.execute(query);
        };
      },
    }) as DbTransaction;
    return listPendingChannelEvents({ principal, workerId: 'desk', executor: watched, ...more });
  });
  return { ids: events.map((event) => event.id), claimed };
}

test('an ask runs the claim only when a row could be taken', options, async () => {
  assert.deepEqual(await ask(), { ids: [], claimed: false }, 'nothing was ever sent');

  const event = await waiting(owner, await ws.say(room, owner));
  assert.deepEqual(await ask({ onlyKind: 'certification.challenge' }), { ids: [], claimed: false }, 'another kind was asked for');
  assert.deepEqual(await ask(), { ids: [event], claimed: true }, 'a new event is handed out');
  assert.deepEqual(await ask(), { ids: [], claimed: false }, 'its lease is held');

  await ws.run(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 second' WHERE id = ${event}`);
  assert.deepEqual(await ask({ afterEventId: event }), { ids: [], claimed: false }, 'nothing newer than the cursor');
  assert.deepEqual(await ask(), { ids: [event], claimed: true }, 'an expired lease is handed out again');

  await ws.run(sql`UPDATE agent_channel_events SET status = 'completed', claim_owner = NULL, claim_token = NULL,
    claimed_at = NULL, lease_expires_at = NULL WHERE id = ${event}`);
  assert.deepEqual(await ask(), { ids: [], claimed: false }, 'finished work does not wait');
});

test('a row the rules refuse is still refused by the claim', options, async () => {
  const refused = await waiting(member, await ws.say(room, member));
  assert.deepEqual(await ask(), { ids: [], claimed: true }, 'only the owner may send a personal agent work');
  const { rows } = await ws.run(sql`SELECT status, delivery_count FROM agent_channel_events WHERE id = ${refused}`);
  assert.deepEqual(rows[0], { status: 'pending', delivery_count: 0 });
});

test('the look misses no row the claim would hand out', options, async () => {
  await ws.run(sql`DELETE FROM agent_channel_events WHERE org_id = ${ws.orgId}`);
  const event = await waiting(owner, await ws.say(room, owner));
  assert.deepEqual(await ask({ adapterMode: 'autonomous_platform' }), { ids: [event], claimed: true }, 'an autonomous adapter');
  await ws.run(sql`UPDATE agent_channel_events SET lease_expires_at = NULL WHERE id = ${event}`);
  assert.deepEqual(await ask(), { ids: [event], claimed: true }, 'a claim without an end');

  // At its daily limit an agent is handed only the check of its connection.
  await ws.run(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 second' WHERE id = ${event}`);
  await ws.run(sql`UPDATE agent_employees SET max_daily_actions = 0 WHERE id = ${agent}`);
  const check = await waiting(owner, await ws.say(room, owner), 'certification.challenge', 'certification');
  assert.deepEqual(await ask(), { ids: [check], claimed: true });
});
