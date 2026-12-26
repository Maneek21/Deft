/**
 * One agent, one window (lib/agent-personal-program.ts): the program that
 * starts last gets the work, the earlier one may finish its answer, and a
 * crashed one blocks nobody for more than a minute. A pause and a removal are
 * each said as such.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-personal-program-db.test.ts
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { connect as openSocket, createServer, type Socket } from 'node:net';
import { serve } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { keyHashing } from '../src/lib/password-hashing.js';
import { Hono } from 'hono';
import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { agentChannelConnections, agentChannelEvents } from '@deft/db/schema';
import { db, type DbTransaction } from '../src/lib/db.js';
import { tellAgentAdmins } from '../src/lib/agent-daily-limit.js';
import {
  AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES, AGENT_CHANNEL_CAPABILITIES,
  AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, issueAgentChannelToken, publishAgentChannelEvent,
} from '../src/lib/agent-channel.js';
import { PERSONAL_PROGRAM_CAPABILITY, programPolls, resetPersonalProgram } from '../src/lib/agent-personal-program.js';
import { contentFreeErrorHandler } from '../src/lib/content-free-error-handler.js';
import { resolveAgentEmployeeMessageTargets } from '../src/lib/dispatch-agent-message.js';
import { PERSONAL_PROGRAM_CAPABILITY as DECLARED, runCli, type FetchLike, type SpawnLike } from '../../../packages/agent-bridge/src/index.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';

const orgId = randomUUID(), owner = randomUUID(), agent = randomUUID(), employeeId = randomUUID(), room = randomUUID();
let bearer = '';
const app = new Hono();
app.route('/channel', agentChannelRoutes);
app.onError(contentFreeErrorHandler);

before(async () => {
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${orgId}, 'One window', ${`window-${orgId}`})`);
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES
    (${owner}, ${`${owner}@test.invalid`}, 'Maya', 'human', false, true),
    (${agent}, ${`${agent}@test.invalid`}, 'Claude', 'agent', true, true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
    (${randomUUID()}, ${orgId}, ${owner}, 'owner', true), (${randomUUID()}, ${orgId}, ${agent}, 'member', true)`);
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, runtime_kind)
    VALUES (${employeeId}, ${orgId}, ${agent}, 'Claude', ${`claude-${employeeId}`}, 'custom', 'test', true, true, ${owner}, 'claude_code')`);
  await db.execute(sql`UPDATE users SET agent_employee_id = ${employeeId} WHERE id = ${agent}`);
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${room}, ${orgId}, 'room', 'public', ${owner})`);
  await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${owner}), (${randomUUID()}, ${room}, ${agent})`);
  bearer = (await issueAgentChannelToken({ orgId, employeeId, createdBy: owner, name: 'test' })).raw;
});

beforeEach(async () => {
  await db.execute(sql`UPDATE agent_employees SET is_active = true, is_deleted = false, unhealthy = false WHERE id = ${employeeId}`);
  // Start each connect with a fresh use stamp. A stamp inherited from the
  // previous test can otherwise come due during a read-only five-second hold.
  await db.execute(sql`UPDATE agent_channel_tokens SET is_active = true, revoked_at = null, last_used_at = null
    WHERE agent_employee_id = ${employeeId} AND token_prefix = ${bearer.slice(0, 18)}`);
  await db.execute(sql`DELETE FROM agent_channel_delivery_attempts WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM agent_channel_cursors WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM agent_channel_events WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM agent_channel_connections WHERE org_id = ${orgId}`);
});

after(async () => {
  for (const table of [
    'notifications', 'agent_channel_delivery_attempts', 'agent_channel_cursors', 'agent_channel_connections', 'agent_channel_tokens',
    'action_receipts', 'agent_cooperative_log', 'agent_actions', 'agent_channel_events', 'messages',
  ]) await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${room}`);
  await db.execute(sql`DELETE FROM spaces WHERE id = ${room}`);
  await db.execute(sql`UPDATE users SET agent_employee_id = null WHERE id = ${agent}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${owner}, ${agent})`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
});

/** A question from the owner that waits for the agent. */
async function ask(content: string, executor?: DbTransaction): Promise<string> {
  const messageId = randomUUID();
  await (executor ?? db).execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (${messageId}, ${orgId}, ${room}, ${owner}, ${content})`);
  const { event } = await publishAgentChannelEvent({
    executor,
    orgId, employeeId, kind: 'message.created', sourceKind: 'message', sourceId: messageId, spaceId: room, actorUserId: owner,
    payload: { content }, idempotencyKey: `message:${messageId}:employee:${employeeId}`,
  });
  assert.ok(event);
  return event.id;
}

/** One program, spoken to the way the bridge does. */
function program(workerId: string, options: { personal?: boolean } = {}) {
  const key = bearer;
  const query = (extra: Record<string, string> = {}) => new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'one-window-test', worker_id: workerId,
    capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, ...(options.personal === false ? [] : [PERSONAL_PROGRAM_CAPABILITY])].join(','),
    ...extra,
  });
  const call = async (route: string, body?: Record<string, unknown>, signal?: AbortSignal) => {
    const response = await app.request(`/channel${route}`, {
      signal,
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return {
    eventsPath: `/channel/events?${query()}`,
    connect: (adapter: string | Record<string, string> = 'one-window-test') =>
      call(`/connect?${query(typeof adapter === 'string' ? { adapter_version: adapter } : adapter)}`),
    look: (extra?: Record<string, string>, signal?: AbortSignal) => call(`/events?${query({ limit: '1', ...extra })}`, undefined, signal),
    start: (event: Record<string, any>) => call('/ack', {
      event_id: event.id, claim_token: event.claim_token, state: 'received', runtime_request_key: `req:${event.id}:${workerId}`,
    }),
    renew: (event: Record<string, any>) => call('/status', { state: 'working', event_id: event.id, claim_token: event.claim_token, worker_id: workerId }),
    reply: (event: Record<string, any>, content: string) => call('/reply', {
      event_id: event.id, claim_token: event.claim_token, content, idempotency_key: `reply:${event.id}`,
      runtime_request_key: `req:${event.id}:${workerId}`, outcome: 'completed',
    }),
    state: (program_state: string, state = 'idle') => call('/status', { state, worker_id: workerId, program_state }),
    offline: () => call('/status', { state: 'offline', worker_id: workerId }),
  };
}

const connection = async () => (await db.select().from(agentChannelConnections)
  .where(and(eq(agentChannelConnections.org_id, orgId), eq(agentChannelConnections.agent_employee_id, employeeId))))[0]!;
const leaseLeft = async (eventId: string) => {
  const [row] = await db.select({ left: sql<number>`extract(epoch from (${agentChannelEvents.lease_expires_at} - now()))::float` })
    .from(agentChannelEvents).where(eq(agentChannelEvents.id, eventId));
  return Number(row!.left);
};
const heardSecondsAgo = (seconds: number) => db.update(agentChannelConnections)
  .set({ last_seen_at: sql`clock_timestamp() - (${seconds} * interval '1 second')` }).where(eq(agentChannelConnections.org_id, orgId));

async function markOffline() {
  await heardSecondsAgo(181);
  await tellAgentAdmins(orgId, employeeId, 'offline');
  assert.equal((await connection()).status, 'disconnected');
}

const hermesQuery = { adapter_version: '0.2.1', capabilities: AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES.join(',') };
for (const state of ['disconnected', 'incompatible', 'Hermes disconnected']) {
  for (const waiting of [true, false]) {
    test(`a poll revives the ${state} connection ${waiting ? 'with' : 'without'} a waiting question`, async () => {
      const hermes = state === 'Hermes disconnected';
      const window = program('sleeping', { personal: !hermes });
      const extra = hermes ? hermesQuery : undefined;
      if (hermes) await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'hermes' WHERE id = ${employeeId}`);
      try {
        assert.equal((await window.connect(extra)).status, 200);
        const id = waiting ? await ask('while asleep') : undefined;
        if (state === 'incompatible') {
          await db.update(agentChannelConnections).set({ status: state }).where(eq(agentChannelConnections.org_id, orgId));
        } else await markOffline();
        const start = performance.now();
        const poll = await window.look(extra);
        assert.equal(poll.status, 200);
        if (!waiting) assert.ok(performance.now() - start < 2000, 'the due heartbeat must not wait five seconds');
        assert.deepEqual(poll.body.events.map((event: { id: string }) => event.id), waiting ? [id] : []);
        assert.equal((await connection()).status, 'connected');
        if (!waiting) {
          const next = await ask('after waking');
          assert.equal((await window.look(extra)).body.events[0]?.id, next);
        }
      } finally {
        if (hermes) await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'claude_code' WHERE id = ${employeeId}`);
      }
    });
  }
}

test('an offline report during a hold wins until the next new poll', async () => {
  const window = program('sleeping');
  await window.connect();
  await heardSecondsAgo(2);
  const poll = window.look();
  await waitForPolls(1);
  assert.equal((await window.offline()).status, 200);
  const offline = await connection();
  const id = await ask('after goodbye');
  const start = performance.now();
  assert.deepEqual((await poll).body.events, []);
  assert.ok(performance.now() - start < 2000);
  assert.equal(offline.status, 'disconnected');
  assert.deepEqual(await connection(), offline);
  await assertUnclaimed(id);
  assert.equal((await window.look()).body.events[0]?.id, id);
  assert.equal((await connection()).status, 'connected');
});

for (const timing of ['after', 'before']) {
  test(`a transaction notice ${timing} commit delivers the question once on the same poll`, async (t) => {
    const window = program('waiting');
    await window.connect();
    await heardSecondsAgo(2);
    const poll = window.look();
    await waitForPolls(1);
    const notify = t.mock.method(programPolls, 'notify');
    const id = await db.transaction(async tx => {
      const question = await ask('committed question', tx);
      if (timing === 'before') programPolls.notify(orgId, employeeId);
      await new Promise(resolve => setTimeout(resolve, 300));
      return question;
    });
    const committed = performance.now();
    if (timing === 'after') programPolls.notify(orgId, employeeId);
    const result = await poll;
    const elapsed = performance.now() - committed;
    t.diagnostic(`notice ${timing} commit, delivery ${Math.round(elapsed)} ms after commit`);
    assert.deepEqual(result.body.events.map((event: { id: string }) => event.id), [id]);
    assert.equal(notify.mock.calls.length, 1);
    assert.ok(elapsed < (timing === 'after' ? 800 : 2000));
    const [row] = await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.id, id));
    assert.equal(row!.delivery_count, 1);
  });
}

/** A wait whose looks the test answers one by one. */
function waitByHand(signal: AbortSignal) {
  const looks: { answer: (found: boolean) => void; fail: () => void }[] = [];
  const done = programPolls.wait({ org_id: orgId, employee_id: employeeId }, signal, () => new Promise((answer, reject) => {
    looks.push({ answer, fail: () => reject(new Error('no database')) });
  }));
  return { looks, done };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('notices during a queue check lead to one more check and do not end the hold', async () => {
  const controller = new AbortController();
  const { looks, done } = waitByHand(controller.signal);
  try {
    programPolls.notify(orgId, employeeId);
    programPolls.notify(orgId, employeeId);
    programPolls.notify(orgId, employeeId);
    await settle();
    assert.equal(looks.length, 1);
    looks[0]!.answer(false);
    await settle();
    assert.equal(looks.length, 2, 'the notices are not lost');
    looks[1]!.answer(false);
    await settle();
    assert.equal(looks.length, 2);
    assert.equal(programPolls.size, 1);
  } finally {
    controller.abort();
    assert.equal(await done, false);
  }
});

for (const ending of ['abort', 'found']) {
  test(`a wait that is ending (${ending}) starts no new check`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const controller = new AbortController();
    const { looks, done } = waitByHand(controller.signal);
    programPolls.notify(orgId, employeeId);
    if (ending === 'abort') {
      looks[0]!.answer(false);
      await settle();
      controller.abort();
    } else {
      programPolls.notify(orgId, employeeId);
      looks[0]!.answer(true);
    }
    // Ask at every step while the wait winds down.
    for (let i = 0; i < 10; i++) {
      programPolls.notify(orgId, employeeId);
      await Promise.resolve();
    }
    assert.equal(await done, ending === 'found');
    assert.equal(looks.length, 1);
    assert.equal(programPolls.size, 0);
  });
}

for (const last of ['nothing', 'a change', 'an error']) {
  test(`the end of a wait looks once more, and ${last} there ends it`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    // The beat belongs to an earlier wait, so the end of this one falls between two beats.
    const earlier = waitByHand(new AbortController().signal);
    t.mock.timers.tick(500);
    const { looks, done } = waitByHand(new AbortController().signal);
    const ended = last === 'an error' ? assert.rejects(done, /no database/) : done.then((found) => assert.equal(found, last === 'a change'));
    for (let half = 0; half < 9; half++) {
      t.mock.timers.tick(500);
      for (const wait of [earlier, { looks }]) wait.looks.at(-1)?.answer(false);
      await settle();
    }
    assert.equal(looks.length, 5);
    t.mock.timers.tick(500);
    assert.equal(looks.length, 6);
    if (last === 'an error') looks[5]!.fail(); else looks[5]!.answer(last === 'a change');
    await ended;
    earlier.looks.at(-1)!.answer(false);
    assert.equal(await earlier.done, false);
    assert.equal(programPolls.size, 0);
  });
}

for (const first of ['finds nothing', 'fails']) {
  test(`a look under way at the end of a wait that ${first} is followed by the last one`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { looks, done } = waitByHand(new AbortController().signal);
    programPolls.notify(orgId, employeeId);
    t.mock.timers.tick(5000);
    assert.equal(looks.length, 1);
    if (first === 'fails') looks[0]!.fail(); else looks[0]!.answer(false);
    await settle();
    assert.equal(looks.length, 2);
    programPolls.notify(orgId, employeeId);
    looks[1]!.answer(true);
    assert.equal(await done, true);
    assert.equal(looks.length, 2);
    assert.equal(programPolls.size, 0);
  });
}

test('a wait answers false after an abort even if a check finds something in the same tick', async () => {
  for (const order of ['found first', 'abort first']) {
    const controller = new AbortController();
    const { looks, done } = waitByHand(controller.signal);
    programPolls.notify(orgId, employeeId);
    if (order === 'abort first') controller.abort();
    looks[0]!.answer(true);
    if (order === 'found first') {
      await Promise.resolve();
      controller.abort();
    }
    assert.equal(await done, false, order);
  }
});

test('one failed check is tried again at the next beat, two in a row end the wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { looks, done } = waitByHand(new AbortController().signal);
  const ended = assert.rejects(done, /no database/);
  t.mock.timers.tick(1000);
  programPolls.notify(orgId, employeeId);
  looks[0]!.fail();
  await settle();
  programPolls.notify(orgId, employeeId);
  assert.equal(looks.length, 1, 'a notice does not hurry the second try');
  t.mock.timers.tick(1000);
  assert.equal(looks.length, 2);
  looks[1]!.answer(false);
  await settle();
  t.mock.timers.tick(1000);
  looks[2]!.fail();
  await settle();
  assert.equal(programPolls.size, 1, 'a good check in between starts the count again');
  t.mock.timers.tick(1000);
  looks[3]!.fail();
  await ended;
  assert.equal(programPolls.size, 0);
});

for (const broken of ['deadline', 'beat', 'listener']) {
  test(`a wait whose ${broken} cannot be set up leaves nothing behind`, async (t) => {
    const live = new Set<unknown>();
    for (const [start, stop] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']] as const) {
      const begin = globalThis[start] as (...args: unknown[]) => unknown, end = globalThis[stop] as (timer: unknown) => void;
      t.mock.method(globalThis, start, (...args: unknown[]) => {
        if (broken === (start === 'setTimeout' ? 'deadline' : 'beat')) throw new Error('cannot set up');
        const timer = begin(...args);
        live.add(timer);
        return timer;
      });
      t.mock.method(globalThis, stop, (timer: unknown) => { live.delete(timer); end(timer); });
    }
    const signal = new AbortController().signal;
    if (broken === 'listener') t.mock.method(signal, 'addEventListener', () => { throw new Error('cannot set up'); });
    const removed = t.mock.method(signal, 'removeEventListener');
    await assert.rejects(programPolls.wait({ org_id: orgId, employee_id: employeeId }, signal, async () => false), /cannot set up/);
    const left = [programPolls.size, live.size, removed.mock.calls.length];
    t.mock.restoreAll();
    assert.deepEqual(left, [0, 0, 1]);
  });
}

test('the first poll after connect or a long sleep answers immediately and the default rhythm waits', async (t) => {
  const window = program('cadence');
  await window.connect();
  const first = performance.now();
  assert.deepEqual((await window.look()).body.events, []);
  const elapsed = performance.now() - first;
  t.diagnostic(`first poll ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < 1000);
  await heardSecondsAgo(42);
  const slow = performance.now();
  assert.deepEqual((await window.look()).body.events, []);
  assert.ok(performance.now() - slow < 1000);
  assert.ok((await connection()).last_seen_at!.getTime() > Date.now() - 15_000);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const poll = window.look();
  await waitForPolls(1);
  const id = await ask('default');
  assert.equal((await poll).body.events[0]?.id, id);
});

test('the program and Deft use the same word for it', () => {
  assert.equal(DECLARED, PERSONAL_PROGRAM_CAPABILITY);
});

test('an idle personal poll waits five seconds, a probe and an older bridge answer immediately', async (t) => {
  const window = program('quiet');
  await window.connect();
  await heardSecondsAgo(2);
  const start = performance.now();
  assert.deepEqual((await window.look()).body.events, []);
  const elapsed = performance.now() - start;
  t.diagnostic(`idle poll ${Math.round(elapsed)} ms`);
  assert.ok(elapsed >= 4900 && elapsed < 6000, `idle poll ${elapsed} ms`);
  const probe = performance.now();
  assert.deepEqual((await window.look({ kind: 'certification.challenge' })).body.events, []);
  assert.ok(performance.now() - probe < 1000);
  await window.offline();
  const old = program('old', { personal: false });
  const adapter_version = '@deft/agent-bridge/0.1.0';
  await old.connect(adapter_version);
  const startOld = performance.now();
  assert.deepEqual((await old.look({ adapter_version })).body.events, []);
  assert.ok(performance.now() - startOld < 1000);
});

test('two waiting polls deliver one new question once', async (t) => {
  const window = program('waiting');
  await window.connect();
  await heardSecondsAgo(2);
  const polls = [window.look(), window.look()];
  await waitForPolls(2);
  const start = performance.now();
  const id = await ask('one question');
  const results = await Promise.all(polls);
  const elapsed = performance.now() - start;
  t.diagnostic(`publish and deliver ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < 1500);
  assert.deepEqual(results.flatMap(result => result.body.events.map((event: { id: string }) => event.id)), [id]);
  const [row] = await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.id, id));
  assert.equal(row!.delivery_count, 1);
});

async function waitForPolls(count: number) {
  for (let i = 0; i < 200 && programPolls.size !== count; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(programPolls.size, count);
}

async function assertUnclaimed(id: string) {
  const [row] = await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.id, id));
  assert.deepEqual([row!.status, row!.claim_token, row!.delivery_count], ['pending', null, 0]);
}

for (const [change, status, code] of [
  ['revoked key', 401, 'UNAUTHORIZED'],
  ['changed bearer hash', 401, 'UNAUTHORIZED'],
  ['takeover', 409, 'AGENT_STARTED_ELSEWHERE'],
  ['access reset', 409, 'AGENT_ACCESS_CHANGED'],
  ['paused employee', 403, 'AGENT_PAUSED'],
  ['removed employee', 401, 'AGENT_REMOVED'],
  ['lost owner membership', 200, undefined],
  ['unhealthy employee', 403, 'AGENT_UNHEALTHY'],
  ['lost room access', 200, undefined],
] as const) {
  test(`a held poll rechecks authority after ${change}`, async () => {
    const window = program('current');
    await window.connect();
    await heardSecondsAgo(2);
    const id = await ask('still allowed?');
    await db.execute(sql`UPDATE agent_channel_events SET status = 'delivered', claim_owner = 'current',
      claim_token = ${randomUUID()}, claimed_at = now(), lease_expires_at = now() + interval '1 minute' WHERE id = ${id}`);
    const poll = window.look();
    await waitForPolls(1);
    const key = await db.execute<{ token_hash: string }>(sql`SELECT token_hash FROM agent_channel_tokens WHERE agent_employee_id = ${employeeId} AND is_active`);
    try {
      switch (change) {
        case 'revoked key':
          await db.execute(sql`UPDATE agent_channel_tokens SET revoked_at = now() WHERE agent_employee_id = ${employeeId}`);
          break;
        case 'changed bearer hash':
          await db.execute(sql`UPDATE agent_channel_tokens SET token_hash = 'replaced' WHERE agent_employee_id = ${employeeId} AND is_active`);
          break;
        case 'takeover': await program('other').connect(); break;
        case 'access reset': await db.transaction(tx => resetPersonalProgram(tx, { org_id: orgId, employee_id: employeeId })); break;
        case 'paused employee': await db.execute(sql`UPDATE agent_employees SET is_active = false WHERE id = ${employeeId}`); break;
        case 'removed employee': await db.execute(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${employeeId}`); break;
        case 'lost owner membership': await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${orgId} AND user_id = ${owner}`); break;
        case 'unhealthy employee': await db.execute(sql`UPDATE agent_employees SET unhealthy = true WHERE id = ${employeeId}`); break;
        case 'lost room access':
          await db.execute(sql`UPDATE spaces SET type = 'private' WHERE id = ${room}`);
          await db.execute(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${agent}`);
          break;
      }
      await db.execute(sql`UPDATE agent_channel_events SET status = 'pending', claim_owner = null,
        claim_token = null, claimed_at = null, lease_expires_at = null WHERE id = ${id}`);
      const result = await poll;
      assert.deepEqual([result.status, result.body.code, result.body.events ?? []], [status, code, []]);
      await assertUnclaimed(id);
    } finally {
      if (change === 'lost owner membership') await db.execute(sql`UPDATE org_members SET is_active = true WHERE org_id = ${orgId} AND user_id = ${owner}`);
      if (change === 'changed bearer hash') await db.execute(sql`UPDATE agent_channel_tokens SET token_hash = ${key.rows[0]!.token_hash} WHERE agent_employee_id = ${employeeId} AND is_active`);
      if (change === 'lost room access') {
        await db.execute(sql`UPDATE spaces SET type = 'public' WHERE id = ${room}`);
        await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${agent})`);
      }
    }
  });
}

test('a caller closing its HTTP connection releases its place and leaves the question pending', async (t) => {
  const window = program('gone');
  await window.connect();
  await heardSecondsAgo(2);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const controller = new AbortController();
  const poll = fetch(`http://127.0.0.1:${address.port}${window.eventsPath}`, {
    headers: { authorization: `Bearer ${bearer}` }, signal: controller.signal,
  });
  await waitForPolls(1);
  controller.abort();
  await assert.rejects(poll, { name: 'AbortError' });
  await waitForPolls(0);
  await assertUnclaimed(await ask('after disconnect'));
});

async function waitForBlockedPoll(tx: DbTransaction) {
  for (let i = 0; i < 100; i++) {
    const waiting = await tx.execute(sql`SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
    if (waiting.rows.length) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('the poll did not reach the lock');
}

for (const step of ['claim', 'heartbeat']) {
  test(`a held poll respects an offline report committed while its ${step} waits for a lock`, async () => {
    const window = program('closing');
    await window.connect();
    await heardSecondsAgo(2);
    const poll = window.look();
    await waitForPolls(1);
    if (step === 'heartbeat') await heardSecondsAgo(16);
    let id: string | undefined;
    const offline = await db.transaction(async tx => {
      // Like /status, hold the program lock until the offline write commits.
      await tx.execute(sql`SELECT id FROM users WHERE id = ${agent} FOR NO KEY UPDATE`);
      const [row] = await tx.update(agentChannelConnections).set({ status: 'disconnected' })
        .where(eq(agentChannelConnections.org_id, orgId)).returning();
      if (step === 'claim') id = await ask('closing');
      else programPolls.notify(orgId, employeeId);
      await waitForBlockedPoll(tx);
      return row;
    });
    assert.deepEqual((await poll).body.events, []);
    assert.deepEqual(await connection(), offline);
    if (id) await assertUnclaimed(id);
  });
}

test('disconnect while the program lock is busy does not consume a delivery', async () => {
  const window = program('lock');
  await window.connect();
  await heardSecondsAgo(2);
  const controller = new AbortController();
  const poll = window.look({}, controller.signal);
  await waitForPolls(1);
  let id = '';
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${agent} FOR NO KEY UPDATE`);
    id = await ask('lock race');
    await waitForBlockedPoll(tx);
    controller.abort();
  });
  await poll;
  await assertUnclaimed(id);
});

test('a change without a publish signal is found on the next queue check', async (t) => {
  const window = program('retry');
  await window.connect();
  const id = await ask('leased');
  await window.look();
  await heardSecondsAgo(2);
  const poll = window.look();
  await waitForPolls(1);
  const start = performance.now();
  await db.execute(sql`UPDATE agent_channel_events SET lease_expires_at = now() WHERE id = ${id}`);
  assert.equal((await poll).body.events[0]?.id, id);
  const elapsed = performance.now() - start;
  t.diagnostic(`retry in ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < 2000);
});

test('at capacity the ordinary one-read idle path answers immediately', async (t) => {
  const window = program('full');
  await window.connect();
  await heardSecondsAgo(2);
  const controllers = Array.from({ length: programPolls.limit }, () => new AbortController());
  const holds = controllers.map(controller => programPolls.wait(
    { org_id: orgId, employee_id: employeeId }, controller.signal, async () => false,
  ));
  try {
    assert.equal(programPolls.size, programPolls.limit);
    const query = t.mock.method(pg.Client.prototype, 'query');
    const start = performance.now();
    assert.deepEqual((await window.look()).body.events, []);
    assert.ok(performance.now() - start < 1000);
    assert.equal(query.mock.calls.length, 1);
  } finally {
    controllers.forEach(controller => controller.abort());
    await Promise.all(holds);
  }
  assert.equal(programPolls.size, 0);
});

test('the heartbeat does not wait for another long poll when it comes due mid-hold', async () => {
  const window = program('pulse');
  await window.connect();
  await heardSecondsAgo(2);
  const poll = window.look();
  await waitForPolls(1);
  await heardSecondsAgo(16);
  const start = performance.now();
  assert.deepEqual((await poll).body.events, []);
  assert.ok(performance.now() - start < 2000);
  assert.ok((await connection()).last_seen_at!.getTime() > Date.now() - 15_000);
});

test('Hermes polls return the same idle answer without writing until the heartbeat is due', async (t) => {
  const window = program('hermes', { personal: false });
  const extra = hermesQuery;
  await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'hermes' WHERE id = ${employeeId}`);
  try {
    await window.connect(extra);
    const query = t.mock.method(pg.Client.prototype, 'query');
    const start = performance.now();
    const idle = await window.look(extra);
    const commands = query.mock.calls.map(call => {
      const statement = call.arguments[0] as string | { text: string };
      return typeof statement === 'string' ? statement : statement.text;
    });
    query.mock.restore();
    assert.ok(performance.now() - start < 1000);
    assert.deepEqual(idle.body, {
      ok: true, protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, capabilities: AGENT_CHANNEL_CAPABILITIES,
      adapter_mode: 'autonomous_platform', cursor: null, events: [],
    });
    assert.equal(commands.length, 1);
    assert.ok(commands.every(statement => /^select\b/i.test(statement.trim()) && !/\bfor (no key )?update\b/i.test(statement)));
    await heardSecondsAgo(20);
    assert.deepEqual((await window.look(extra)).body, idle.body);
    assert.ok((await connection()).last_seen_at!.getTime() > Date.now() - 15_000);
    const id = await ask('a real question');
    assert.equal((await window.look(extra)).body.events[0]?.id, id);
  } finally {
    await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'claude_code' WHERE id = ${employeeId}`);
  }
});

test('a warm idle check reads current authority without locking or writing', async (t) => {
  const window = program('idle');
  await window.connect();
  await heardSecondsAgo(2);
  const query = t.mock.method(pg.Client.prototype, 'query');
  const idle = await window.look();
  const commands = query.mock.calls.map(call => {
    const statement = call.arguments[0] as string | { text: string };
    return typeof statement === 'string' ? statement : statement.text;
  });
  query.mock.restore();
  assert.deepEqual([idle.status, idle.body.events], [200, []]);
  // One read at entry and one a second while it waits. A fifth can start just as the wait ends.
  assert.ok(commands.length >= 4 && commands.length <= 1 + 5, `${commands.length} statements`);
  assert.ok(commands.every(statement => /^select\b/i.test(statement.trim()) && !/\bfor (no key )?update\b/i.test(statement)));
  await heardSecondsAgo(20);
  const slow = performance.now();
  assert.equal((await window.look()).status, 200);
  assert.ok(performance.now() - slow < 1000, 'a slow caller does not wait another five seconds after a due heartbeat');
  assert.ok(await connection().then(row => row.last_seen_at!.getTime() > Date.now() - 15_000));
});

/** Another agent with its own key, in this workspace or in one of its own. */
async function withSecondAgent(
  ownWorkspace: boolean,
  run: (second: { orgId: string; employeeId: string; window: ReturnType<typeof program>; ask: (content: string) => Promise<string> }) => Promise<void>,
) {
  const id = randomUUID(), user = randomUUID(), org = ownWorkspace ? randomUUID() : orgId;
  if (ownWorkspace) {
    await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${org}, 'Other workspace', ${`window-${org}`})`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${org}, ${owner}, 'owner', true)`);
  }
  const space = ownWorkspace ? randomUUID() : room;
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified)
    VALUES (${user}, ${`${user}@test.invalid`}, 'Codex', 'agent', true, true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${org}, ${user}, 'member', true)`);
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, runtime_kind)
    VALUES (${id}, ${org}, ${user}, 'Codex', ${`codex-${id}`}, 'custom', 'test', true, true, ${owner}, 'codex')`);
  if (ownWorkspace) {
    await db.execute(sql`UPDATE users SET agent_employee_id = ${id} WHERE id = ${user}`);
    await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${space}, ${org}, 'room', 'public', ${owner})`);
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${space}, ${owner}), (${randomUUID()}, ${space}, ${user})`);
  }
  const first = bearer;
  try {
    bearer = (await issueAgentChannelToken({ orgId: org, employeeId: id, createdBy: owner, employeeName: 'Codex' })).raw;
    const window = program('two');
    bearer = first;
    await window.connect();
    await db.execute(sql`UPDATE agent_channel_connections SET last_seen_at = clock_timestamp() - interval '2 seconds' WHERE agent_employee_id = ${id}`);
    await run({ orgId: org, employeeId: id, window, ask: async (content) => {
      const messageId = randomUUID();
      await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (${messageId}, ${org}, ${space}, ${owner}, ${content})`);
      const { event } = await publishAgentChannelEvent({
        orgId: org, employeeId: id, kind: 'message.created', sourceKind: 'message', sourceId: messageId, spaceId: space, actorUserId: owner,
        payload: { content }, idempotencyKey: `message:${messageId}:employee:${id}`,
      });
      return event!.id;
    } });
  } finally {
    bearer = first;
    for (const table of ['agent_channel_delivery_attempts', 'agent_channel_cursors', 'agent_channel_connections', 'agent_channel_tokens', 'agent_channel_events']) {
      await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE agent_employee_id = ${id}`);
    }
    await db.execute(sql`UPDATE users SET agent_employee_id = null WHERE id = ${user}`);
    if (ownWorkspace) {
      await db.execute(sql`DELETE FROM messages WHERE org_id = ${org}`);
      await db.execute(sql`DELETE FROM space_members WHERE space_id = ${space}`);
      await db.execute(sql`DELETE FROM spaces WHERE id = ${space}`);
    }
    await db.execute(sql`DELETE FROM agent_employees WHERE id = ${id}`);
    await db.execute(sql`DELETE FROM org_members WHERE user_id = ${user} OR (org_id = ${org} AND org_id <> ${orgId})`);
    await db.execute(sql`DELETE FROM users WHERE id = ${user}`);
    if (ownWorkspace) await db.execute(sql`DELETE FROM orgs WHERE id = ${org}`);
  }
}

for (const ownWorkspace of [false, true]) {
  test(`waiting agents in ${ownWorkspace ? 'two workspaces' : 'one workspace'} share one check a second, and each gets only its own question`, async (t) => {
    await withSecondAgent(ownWorkspace, async (second) => {
      const one = program('one');
      await one.connect();
      await heardSecondsAgo(2);
      // A new connection sets itself up first, and that is not part of a look.
      await Promise.all([db.execute(sql`SELECT pg_sleep(0.05)`), db.execute(sql`SELECT pg_sleep(0.05)`)]);
      const query = t.mock.method(pg.Client.prototype, 'query');
      const polls = [one.look(), second.window.look()];
      await waitForPolls(2);
      const entry = query.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 2500));
      const checks = query.mock.calls.length - entry;
      query.mock.restore();
      assert.equal(entry, 2);
      assert.equal(checks, 2);
      const id = await ask('for the first agent');
      assert.equal((await polls[0]!).body.events[0]?.id, id);
      assert.equal(programPolls.size, 1, 'the second agent still waits');
      if (ownWorkspace) {
        const other = await second.ask('for the second agent');
        assert.deepEqual((await polls[1]!).body.events.map((event: { id: string }) => event.id), [other]);
      } else assert.deepEqual((await polls[1]!).body.events, []);
    });
  });
}

for (const failures of [1, 2]) {
  test(`when the shared check fails ${failures === 1 ? 'once, nobody gets an error and work is still found' : 'twice in a row, the waits end with an error'}`, async (t) => {
    await withSecondAgent(true, async (second) => {
      const one = program('one');
      await one.connect();
      await heardSecondsAgo(2);
      const log = t.mock.method(console, 'error', () => {});
      const polls = [one.look(), second.window.look()];
      await waitForPolls(2);
      const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
      let failed = 0;
      const query = t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
        if (failed >= failures) return original.apply(this, args);
        failed++;
        const error = new Error('connection lost');
        const callback = args.at(-1);
        if (typeof callback === 'function') return void setImmediate(callback as (error: Error) => void, error);
        return Promise.reject(error);
      });
      for (let i = 0; i < 300 && failed < failures; i++) await new Promise(resolve => setTimeout(resolve, 10));
      await new Promise(resolve => setTimeout(resolve, 100));
      const lines = log.mock.calls.map(call => call.arguments).filter(line => String(line[0]).startsWith('[agent-channel] shared queue check failed'));
      log.mock.restore();
      query.mock.restore();
      assert.equal(failed, failures);
      assert.deepEqual(lines, Array.from({ length: failures }, () => ['[agent-channel] shared queue check failed']));
      if (failures === 2) {
        assert.deepEqual((await Promise.all(polls)).map(result => result.status), [500, 500]);
        assert.equal(programPolls.size, 0);
        return;
      }
      assert.equal(programPolls.size, 2);
      const ids = [await ask('after the failure'), await second.ask('for the other one')];
      const results = await Promise.all(polls);
      assert.deepEqual(results.map(result => [result.status, result.body.events[0]?.id]), ids.map(id => [200, id]));
    });
  });
}

for (const [change, status, code] of [
  ['revoked key', 401, 'UNAUTHORIZED'], ['paused agent', 403, 'AGENT_PAUSED'], ['takeover', 409, 'AGENT_STARTED_ELSEWHERE'],
] as const) {
  test(`a wait with nothing to do ends within two seconds of a ${change}`, async () => {
    const window = program('ending');
    await window.connect();
    await heardSecondsAgo(2);
    const poll = window.look();
    await waitForPolls(1);
    const start = performance.now();
    if (change === 'takeover') await program('other').connect();
    else if (change === 'paused agent') await db.execute(sql`UPDATE agent_employees SET is_active = false WHERE id = ${employeeId}`);
    else await db.execute(sql`UPDATE agent_channel_tokens SET revoked_at = now() WHERE agent_employee_id = ${employeeId}`);
    const result = await poll;
    assert.deepEqual([result.status, result.body.code], [status, code]);
    assert.ok(performance.now() - start < 2000);
  });
}

test('a waiting program hears that an older one is running without waiting for the next poll', async () => {
  const window = program('newer');
  await window.connect();
  await heardSecondsAgo(2);
  const poll = window.look();
  await waitForPolls(1);
  const adapter_version = '@deft/agent-bridge/0.1.0';
  assert.equal((await program('older', { personal: false }).look({ adapter_version })).status, 409);
  assert.equal((await poll).body.older_program_running, true);
});

test('a question that arrives just after a connection died reaches the next poll at once', async (t) => {
  const window = program('network change');
  await window.connect();
  await heardSecondsAgo(2);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  // The proxy loses the program's side and never tells the server.
  const sockets: Socket[] = [];
  const proxy = createServer(client => {
    const upstream = openSocket((server.address() as { port: number }).port, '127.0.0.1');
    sockets.push(upstream);
    client.on('data', data => upstream.write(data));
    client.on('error', () => {});
    upstream.on('error', () => {});
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    sockets.forEach(socket => socket.destroy());
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => server.close(resolve))]);
  });
  const client = openSocket((proxy.address() as { port: number }).port, '127.0.0.1');
  await once(client, 'connect');
  const start = performance.now();
  client.write(`GET ${window.eventsPath} HTTP/1.1\r\nHost: deft\r\nAuthorization: Bearer ${bearer}\r\n\r\n`);
  await waitForPolls(1);
  client.destroy();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(programPolls.size, 1, 'the server has not noticed');
  // It may keep waiting for as long as an idle poll does, and no longer.
  await new Promise(resolve => setTimeout(resolve, 5500 - (performance.now() - start)));
  assert.equal(programPolls.size, 0);
  const id = await ask('sent after the connection died');
  await new Promise(resolve => setTimeout(resolve, 200));
  await assertUnclaimed(id);
  const again = performance.now();
  assert.equal((await window.look()).body.events[0]?.id, id);
  assert.ok(performance.now() - again < 1000);
});

test('a remembered key still has to match the submitted key and the active row', async () => {
  const window = program('key');
  await window.connect();
  const original = bearer;
  bearer = original.slice(0, -1) + (original.endsWith('a') ? 'b' : 'a');
  const wrong = program('wrong');
  bearer = original;
  assert.equal((await wrong.look()).status, 401);
  assert.equal((await wrong.look()).status, 401);
  assert.equal((await window.look()).status, 200);
  const row = await db.execute(sql`SELECT id, token_hash FROM agent_channel_tokens WHERE agent_employee_id = ${employeeId} AND is_active`);
  const { id, token_hash } = row.rows[0] as { id: string; token_hash: string };
  try {
    await db.execute(sql`UPDATE agent_channel_tokens SET token_hash = 'replaced' WHERE id = ${id}`);
    assert.equal((await window.look()).status, 401);
    await db.execute(sql`UPDATE agent_channel_tokens SET token_hash = ${token_hash}, revoked_at = now() WHERE id = ${id}`);
    assert.equal((await window.look()).status, 401);
  } finally {
    await db.execute(sql`UPDATE agent_channel_tokens SET token_hash = ${token_hash}, revoked_at = null WHERE id = ${id}`);
  }
});

test('a key withdrawn while it is compared gets no answer and shows no sign of life', async (t) => {
  const window = program('key');
  await window.connect();
  await heardSecondsAgo(60);
  // The same key under another hash is not remembered: it is compared again.
  await db.execute(sql`UPDATE agent_channel_tokens SET token_hash = ${await bcrypt.hash(bearer, 4)}
    WHERE agent_employee_id = ${employeeId} AND is_active`);
  const compare = bcrypt.compare.bind(bcrypt) as (key: string, hash: string) => Promise<boolean>;
  const compared = t.mock.method(keyHashing, 'compare', async (key: string, hash: string) => {
    const same = await compare(key, hash);
    await db.execute(sql`UPDATE agent_channel_tokens SET is_active = false, revoked_at = now() WHERE agent_employee_id = ${employeeId}`);
    return same;
  });
  assert.equal((await window.look()).status, 401);
  assert.ok(compared.mock.calls.length > 0);
  assert.ok(Date.now() - new Date((await connection()).last_seen_at!).getTime() > 50_000, 'not heard from');
});

test('a wrong key with a known prefix is compared once per request and refused as before', async (t) => {
  const window = program('key');
  await window.connect();
  const original = bearer;
  bearer = original.slice(0, -1) + (original.endsWith('a') ? 'b' : 'a');
  const wrong = program('wrong');
  bearer = original;
  const compare = t.mock.method(keyHashing, 'compare');
  const refusal = { status: 401, body: { error: 'Invalid channel bearer token', code: 'UNAUTHORIZED' } };
  assert.deepEqual(await wrong.look(), refusal);
  assert.equal(compare.mock.calls.length, 1);
  assert.deepEqual(await wrong.look(), refusal);
  assert.equal(compare.mock.calls.length, 2, 'nothing is remembered for the next request');
  // The key of a removed agent is looked for among the ended ones too.
  await db.execute(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${employeeId}`);
  assert.deepEqual(await wrong.look(), refusal);
  assert.equal(compare.mock.calls.length, 3);
});

test('two keys with the same prefix both work', async () => {
  await withSecondAgent(true, async (second) => {
    const original = bearer;
    const twin = original.slice(0, 18) + randomUUID().replaceAll('-', '');
    await db.execute(sql`UPDATE agent_channel_tokens SET token_prefix = ${twin.slice(0, 18)}, token_hash = ${await bcrypt.hash(twin, 4)}
      WHERE agent_employee_id = ${second.employeeId}`);
    bearer = twin;
    const other = program('two');
    bearer = original;
    const window = program('one');
    assert.equal((await window.connect()).status, 200);
    assert.equal((await other.connect()).status, 200);
    for (const look of [window.look, other.look]) assert.deepEqual([(await look()).status, (await look()).body.events], [200, []]);
    const ids = [await ask('for the first key'), await second.ask('for the second key')];
    assert.deepEqual([(await window.look()).body.events[0]?.id, (await other.look()).body.events[0]?.id], ids);
  });
});

test('a second start takes over at once, and the first finishes its answer without holding up the next', async () => {
  const first = program('first'), second = program('second');
  assert.equal((await first.connect()).body.replaced, null);
  const one = await ask('one');
  const claimed = (await first.look()).body.events[0];
  assert.equal(claimed.id, one);
  assert.equal((await first.start(claimed)).status, 200);
  const two = await ask('two');

  const started = await second.connect();
  assert.equal(started.status, 200);
  assert.equal(started.body.replaced.worker_id, 'first');
  assert.ok(Math.abs(Date.parse(started.body.replaced.since) - Date.now()) < 60_000);

  // The first is still at work: the next question waits for it, and is not taken and then refused for two minutes.
  const waiting = await second.look();
  assert.deepEqual([waiting.status, waiting.body.events], [200, []]);
  const renewed = await first.renew(claimed);
  assert.equal(renewed.status, 200);
  assert.ok(renewed.body.lease_ms > 0 && renewed.body.lease_ms <= 45_001);
  const left = await leaseLeft(one);
  assert.ok(left > 0 && left <= 45, `a replaced window renewed for ${left} seconds`);
  assert.equal((await connection()).metadata!.worker_id, 'second', 'and does not take the connection back');
  const refused = await first.look();
  assert.deepEqual([refused.status, refused.body.code, refused.body.worker_id], [409, 'AGENT_STARTED_ELSEWHERE', 'second']);
  assert.equal((await first.reply(claimed, 'The answer.')).status, 200);

  const next = (await second.look()).body.events[0];
  assert.equal(next.id, two);
  assert.equal((await second.start(next)).status, 200);
  await first.offline();
  assert.equal((await connection()).status, 'connected', 'the one that was replaced does not report the agent as gone');
});

for (const transition of ['new key', 'older program']) {
  test(`${transition} releases the unfinished question immediately and only the new window can answer`, async () => {
    const rotating = transition === 'new key';
    const first = program('first', { personal: rotating });
    const version = rotating ? 'one-window-test' : '@deft/agent-bridge/0.1.0';
    await first.connect(version);
    const id = await ask('one');
    const claimed = (await first.look({ adapter_version: version, lease_ms: '600000' })).body.events[0];
    assert.equal((await first.start(claimed)).status, 200);
    assert.ok(await leaseLeft(id) > 100);
    if (rotating) {
      const settings = new Hono();
      settings.use('*', async (c, next) => {
        c.set('user', { id: owner, org_id: orgId, role: 'owner' } as any);
        await next();
      });
      settings.route('/agents', agentEmployeeRoutes);
      const changed = await settings.request(`/agents/${employeeId}/regenerate-channel-token`, { method: 'POST' });
      assert.equal(changed.status, 200);
      bearer = (await changed.json() as { channel_key: string }).channel_key;
      assert.ok(await leaseLeft(id) <= 0);
    }
    const next = program('next');
    assert.equal((await next.connect()).status, 200);
    const q2 = await ask('two');
    const again = (await next.look()).body.events[0];
    assert.equal(again?.id, id);
    assert.notEqual(again.claim_token, claimed.claim_token);
    assert.equal((await first.renew(claimed)).status, rotating ? 401 : 409);
    assert.equal((await first.reply(claimed, 'Late.')).status, rotating ? 401 : 409);
    assert.equal((await next.start(again)).status, 200);
    assert.equal((await next.reply(again, 'Once.')).status, 200);
    assert.equal((await next.look()).body.events[0]?.id, q2);
  });
}

test('after a crash the next start waits less than a minute, and not at all once the crash is a minute old', async () => {
  const crashed = program('crashed');
  await crashed.connect();
  const question = await ask('one');
  await crashed.start((await crashed.look()).body.events[0]);
  assert.ok(await leaseLeft(question) > 100);

  const soon = program('soon');
  assert.equal((await soon.connect()).body.replaced.worker_id, 'crashed');
  assert.ok(await leaseLeft(question) <= 45);

  await db.update(agentChannelEvents).set({ claim_owner: 'soon', lease_expires_at: new Date(Date.now() + 110_000) }).where(eq(agentChannelEvents.id, question));
  await heardSecondsAgo(60);
  const later = program('later');
  assert.equal((await later.connect()).body.replaced, null, 'nothing runs there any more');
  const again = (await later.look()).body.events[0];
  assert.equal(again?.id, question);
  assert.equal((await later.start(again)).status, 200);
});

test('late acknowledgements and answers neither revive a stopped window nor hold work for minutes', async () => {
  const first = program('one'), next = program('two');
  await first.connect();
  const id = await ask('a question');
  const claimed = (await first.look()).body.events[0];
  await next.connect();
  await next.offline();
  const received = await first.start(claimed);
  assert.equal(received.status, 200);
  assert.equal(received.body.lease_ms, 45_000);
  assert.equal((await connection()).status, 'disconnected');
  assert.ok(await leaseLeft(id) <= 45);
  assert.equal((await first.renew(claimed)).status, 200);
  assert.equal((await connection()).status, 'disconnected');
  assert.equal((await first.reply(claimed, 'Done.')).status, 200);
  assert.equal((await connection()).status, 'disconnected');
});

test('a third window also bounds a lease held by the first', async () => {
  const first = program('one');
  await first.connect();
  const id = await ask('a question');
  await first.start((await first.look()).body.events[0]);
  await program('two').connect();
  // A long renewal written by an earlier release with its clock ahead.
  await db.update(agentChannelEvents).set({
    lease_expires_at: sql`now() + interval '5 minutes'`,
    updated_at: sql`now() + interval '3 minutes'`,
  }).where(eq(agentChannelEvents.id, id));
  await program('three').connect();
  const left = await leaseLeft(id);
  assert.ok(left > 0 && left <= 45, `seconds left: ${left}`);
});

test('the database clock decides how long a crashed window still holds a question', async (t) => {
  const first = program('one');
  await first.connect();
  const id = await ask('a question');
  await first.start((await first.look()).body.events[0]);
  await heardSecondsAgo(30);
  const ahead = Date.now() + 120_000;
  t.mock.method(Date, 'now', () => ahead);
  const next = await program('two').connect();
  assert.equal(next.body.replaced?.worker_id, 'one');
  const left = await leaseLeft(id);
  assert.ok(left > 0 && left <= 15, `seconds left: ${left}`);
});

test('simultaneous starts agree which window gets the work', async () => {
  const a = program('a'), b = program('b');
  // Both starts arrive while an existing connection is locked. Once it is
  // released, only one may have seen it as the idle window.
  const prior = program('previous');
  await prior.connect();
  await prior.offline();
  let starts!: ReturnType<typeof a.connect>[];
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM agent_channel_connections WHERE org_id = ${orgId} AND agent_employee_id = ${employeeId} FOR UPDATE`);
    starts = [a.connect(), b.connect()];
    for (let i = 0; i < 200; i++) {
      await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
      const blocked = await tx.execute(sql`WITH waiting AS (
        SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
      ) SELECT pid FROM waiting UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))`);
      if (blocked.rows.length === 2) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('Both starts did not reach the locked handoff');
  });
  const replies = await Promise.all(starts);
  const winner = (await connection()).metadata!.worker_id;
  assert.deepEqual(replies.map(s => s.body.replaced?.worker_id ?? null), winner === 'a' ? ['b', null] : [null, 'a']);
  const refused = await (winner === 'a' ? b : a).look();
  assert.deepEqual([refused.status, refused.body.worker_id], [409, winner]);
});

test('the first window can finish after the second exits without announcing a new connection', async () => {
  const first = program('one'), second = program('two');
  await first.connect();
  await ask('a question');
  const event = (await first.look()).body.events[0];
  await first.start(event);
  await second.connect();
  await second.offline();
  assert.equal((await first.reply(event, 'Done.')).status, 200);
  assert.equal((await connection()).status, 'disconnected');
});

test('a channel worker keeps a distinct name and never takes over a manual lease', async () => {
  const manual = `mcp-manual:${employeeId}`;
  const window = program(manual);
  const started = await window.connect();
  assert.equal(started.body.connection.metadata.worker_id, `channel:${manual}`);
  const id = await ask('manual work');
  assert.equal((await window.look()).body.events[0].claim_owner, `channel:${manual}`);
  await db.update(agentChannelEvents).set({ claim_owner: manual, lease_expires_at: sql`now() + interval '2 minutes'` }).where(eq(agentChannelEvents.id, id));
  await window.offline();
  assert.equal((await connection()).status, 'disconnected');
  await program('next').connect();
  assert.ok(await leaseLeft(id) > 60);
  const second = await ask('a different question');
  assert.equal((await program('next').look()).body.events[0]?.id, second);
  assert.ok(await leaseLeft(id) > 60);
});

test('the current program reports sign-in and installation changes with its heartbeat', async () => {
  const missing = program('missing');
  await missing.connect();
  await missing.offline();
  assert.equal((await program('retry').state('not_installed', 'offline')).status, 200);
  assert.equal((await connection()).metadata!.program_state, 'not_installed');
  const window = program('one');
  await window.connect();
  for (const state of ['signed_out', 'not_installed', 'ready']) {
    assert.equal((await window.state(state)).status, 200);
    assert.equal((await connection()).metadata!.program_state, state);
  }
  assert.equal((await window.state('unexpected')).status, 400);
  await program('two').connect();
  const replaced = await window.state('signed_out');
  assert.deepEqual([replaced.status, replaced.body.code, replaced.body.worker_id], [409, 'AGENT_STARTED_ELSEWHERE', 'two']);
  assert.notEqual((await connection()).metadata!.program_state, 'signed_out');
});

test('a window waking after an Access reset cannot announce itself or look like an older bridge', async () => {
  const window = program('sleeping');
  await window.connect('@deft/agent-bridge/0.2.0');
  await heardSecondsAgo(60);
  await db.transaction(tx => resetPersonalProgram(tx, { org_id: orgId, employee_id: employeeId }));
  for (const wake of [await window.look(), await window.state('signed_out')]) {
    assert.deepEqual([wake.status, wake.body.code], [409, 'AGENT_ACCESS_CHANGED']);
  }
  const stopped = await connection();
  assert.equal(stopped.status, 'disconnected');
  assert.equal(stopped.metadata.adapter_version, undefined);
  assert.equal(stopped.metadata.older_program_running, undefined);
  const started = await program('new').connect();
  assert.equal(started.status, 200);
  assert.equal(started.body.older_program_running, undefined);
  assert.equal((await program('new').look()).status, 200);
});

test('a stop after repeated errors takes precedence over a pause', async () => {
  const window = program('one');
  await db.execute(sql`UPDATE agent_employees SET unhealthy = true WHERE id = ${employeeId}`);
  for (const active of [true, false]) {
    await db.execute(sql`UPDATE agent_employees SET is_active = ${active} WHERE id = ${employeeId}`);
    for (const answer of [await window.connect(), await window.look()]) {
      assert.deepEqual([answer.status, answer.body.code], [403, 'AGENT_UNHEALTHY']);
      assert.equal(answer.body.error, 'Deft stopped Claude after repeated errors. An owner or admin can restart it on its Usage page.');
    }
  }
});

test('an older program polling after a new start warns the new window and gets no work', async () => {
  const current = program('current');
  await current.connect();
  assert.equal((await current.look()).body.older_program_running, undefined);
  const id = await ask('one');
  const old = program('old', { personal: false });
  assert.equal((await old.look({ adapter_version: '@deft/agent-bridge/0.1.0' })).status, 409);
  const polled = await current.look();
  assert.equal(polled.body.older_program_running, true);
  assert.equal(polled.body.events[0]?.id, id);
});

test('a recent connection from an older bridge is reported to the new one', async () => {
  const old = program('old', { personal: false });
  await old.connect('@deft/agent-bridge/0.1.0');
  assert.equal((await program('new').connect()).body.older_program_running, true);
  assert.equal((await old.connect('@deft/agent-bridge/0.1.0')).status, 409);
  assert.equal((await program('new').look()).body.older_program_running, true);
  await program('new').offline();
  await old.connect('@deft/agent-bridge/0.1.0');
  await heardSecondsAgo(60);
  assert.notEqual((await program('again').connect()).body.older_program_running, true);
});

test('a clean stop shows at once, and the next start is not told that it still runs', async () => {
  const window = program('window');
  await window.connect();
  assert.equal((await window.offline()).status, 200);
  assert.equal((await connection()).status, 'disconnected');
  assert.equal((await program('again').connect()).body.replaced, null);
  assert.equal((await connection()).status, 'connected');
});

test('a wider setting does not send anyone else\'s question to a person\'s own program', async () => {
  const other = randomUUID();
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${other}, ${`${other}@test.invalid`}, 'Noor', 'human', false, true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${orgId}, ${other}, 'member', true)`);
  await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${other})`);
  await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"workspace"}}'::jsonb WHERE id = ${employeeId}`);
  const asked = async (actorUserId: string) => (await resolveAgentEmployeeMessageTargets({
    orgId, spaceId: room, actorUserId, content: '@Claude hello', mentionedUserIds: [agent],
  })).employeeIds;
  try {
    assert.deepEqual(await asked(other), [], 'before the first connection');
    await program('theirs', { personal: false }).connect();
    assert.deepEqual(await asked(other), [], 'a different adapter cannot widen a personal runtime');
    const window = program('window');
    await window.connect();
    assert.deepEqual([await asked(other), await asked(owner)], [[], [employeeId]]);
    await window.offline();
    assert.deepEqual(await asked(other), [], 'nor while it is closed: it would be refused after the next start');
  } finally {
    await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = null WHERE id = ${employeeId}`);
    await db.execute(sql`DELETE FROM space_members WHERE user_id = ${other}`);
    await db.execute(sql`DELETE FROM org_members WHERE user_id = ${other}`);
    await db.execute(sql`DELETE FROM users WHERE id = ${other}`);
  }
});

test('other runtimes and the connection check are left as they were', async () => {
  const one = program('one', { personal: false }), two = program('two', { personal: false });
  assert.equal('replaced' in (await one.connect()).body, false);
  await two.connect();
  assert.equal((await one.look()).status, 200);
  assert.equal((await two.look()).status, 200);

  const window = program('window');
  await window.connect();
  assert.equal((await program('probe').look({ kind: 'certification.challenge' })).status, 200, 'the check never starts the program, so it does not end it');
  assert.equal((await window.look()).status, 200);
});

test('paused, removed and a key that never was one are three different answers', async () => {
  const window = program('window');
  await window.connect();
  await db.execute(sql`UPDATE agent_employees SET is_active = false WHERE id = ${employeeId}`);
  for (const answer of [await window.look(), await window.connect()]) {
    assert.deepEqual([answer.status, answer.body.code, answer.body.error], [403, 'AGENT_PAUSED', 'This agent is paused in Deft.']);
  }
  await db.execute(sql`UPDATE agent_employees SET is_active = true WHERE id = ${employeeId}`);
  assert.equal((await window.look()).status, 200, 'the same key works after Resume');

  await db.execute(sql`UPDATE agent_employees SET is_active = false, is_deleted = true WHERE id = ${employeeId}`);
  await db.execute(sql`UPDATE agent_channel_tokens SET is_active = false, revoked_at = now() WHERE agent_employee_id = ${employeeId}`);
  for (const answer of [await window.look(), await window.connect()]) {
    assert.deepEqual([answer.status, answer.body.code, answer.body.error], [401, 'AGENT_REMOVED', 'This agent was removed from Deft.']);
  }
  const held = bearer;
  bearer = `${held.slice(0, 18)}${'x'.repeat(held.length - 18)}`;
  const guess = await program('window').look();
  bearer = held;
  assert.deepEqual([guess.status, guess.body.code], [401, 'UNAUTHORIZED'], 'a guess learns nothing');

  // A key that a new setup code replaced belongs to an agent that is still there.
  await db.execute(sql`UPDATE agent_employees SET is_active = true, is_deleted = false, unhealthy = false WHERE id = ${employeeId}`);
  assert.deepEqual([(await window.look()).status, (await window.look()).body.code], [401, 'UNAUTHORIZED']);
});

test('two real windows: the second takes over, both questions are answered once', async (t) => {
  const homeDir = mkdtempSync(path.join(tmpdir(), 'deft-home-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const waiting: Array<() => void> = [];
  const spawnImpl: SpawnLike = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, kill: () => true,
    });
    waiting.push(() => { child.stdout.end('Done.'); setImmediate(() => { child.exitCode = 0; child.emit('close', 0); }); });
    return child as unknown as ReturnType<SpawnLike>;
  };
  const fetchImpl: FetchLike = async (input, init) => app.request(String(input).replace('http://localhost', ''), init);
  const open = () => {
    const lines: string[] = [], closed = new AbortController();
    t.after(() => closed.abort());
    const done = runCli(['--claude-code'], {
      DEFT_CHANNEL_URL: 'http://localhost/channel', DEFT_CHANNEL_TOKEN: bearer, DEFT_POLL_INTERVAL_MS: '25',
    }, { stdout: (line) => lines.push(line), stderr: (line) => lines.push(line), fetchImpl, spawnImpl, signal: closed.signal, homeDir });
    return { lines, done, stop: () => closed.abort() };
  };
  const until = async (what: string, ready: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 400; i += 1) {
      if (await ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`never happened: ${what}`);
  };
  const answers = async () => Number(((await db.execute(sql`SELECT count(*)::int AS n FROM messages WHERE org_id = ${orgId} AND user_id = ${agent} AND content LIKE '%Done.%'`)) as any).rows?.[0]?.n ?? 0);

  const before = await answers();
  const first = open();
  await until('the first window runs', () => first.lines.some((line) => line.includes('is running')));
  await ask('one');
  await until('it works', () => waiting.length === 1);
  await ask('two');
  const second = open();
  await until('the second window runs', () => second.lines.some((line) => line.includes('is running')));
  assert.ok(second.lines.some((line) => line.startsWith('Your agent was already running in another window on this computer')));
  waiting.shift()!();
  assert.equal(await first.done, 0);
  await until('the second question starts', () => waiting.length === 1);
  waiting.shift()!();
  await until('both answers', async () => await answers() === before + 2);
  assert.equal([...first.lines, ...second.lines].some((line) => line.includes('[deft-agent-bridge]')), false, [...first.lines, ...second.lines].join('\n'));
  second.stop();
  assert.equal(await second.done, 0);
  assert.equal((await connection()).status, 'disconnected');
});

test('shutdown drains held polls and admits no more', async () => {
  const window = program('stopping');
  await window.connect();
  await heardSecondsAgo(2);
  const polls = [window.look(), window.look()];
  await waitForPolls(2);
  // A program that keeps asking on one open connection, as the bridge does.
  const http = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await once(http, 'listening');
  const address = `http://127.0.0.1:${(http.address() as { port: number }).port}${window.eventsPath}`;
  const overHttp = fetch(address, { headers: { authorization: `Bearer ${bearer}` } });
  await waitForPolls(3);
  let checking!: () => void;
  const inFlight = new Promise<void>(resolve => { checking = resolve; });
  let release!: () => void;
  const slowRead = new Promise<boolean>(resolve => { release = () => resolve(false); });
  const blocked = programPolls.wait({ org_id: orgId, employee_id: employeeId }, new AbortController().signal, () => {
    checking();
    return slowRead;
  });
  await inFlight;
  const byHand = waitByHand(new AbortController().signal);
  programPolls.notify(orgId, employeeId);
  const start = performance.now();
  byHand.looks[0]!.answer(true);
  await Promise.resolve();
  programPolls.stop();
  programPolls.notify(orgId, employeeId);
  assert.equal(await byHand.done, false, 'stopping wins over a find in the same tick');
  assert.equal(byHand.looks.length, 1);
  await blocked;
  release();
  const id = await ask('while stopping');
  for (const result of await Promise.all(polls)) assert.deepEqual(result.body.events, []);
  assert.equal(programPolls.size, 0);
  await assertUnclaimed(id);
  assert.equal(await programPolls.wait({ org_id: orgId, employee_id: employeeId }, new AbortController().signal, async () => false), false);
  assert.ok(performance.now() - start < 1000);
  // The answer also ends its connection. Otherwise the next poll arrives on it, and the server never finishes closing.
  const response = await overHttp;
  assert.deepEqual((await response.json() as { events: unknown[] }).events, []);
  assert.equal(response.headers.get('connection'), 'close');
  await new Promise<void>((resolve, reject) => { http.close(error => error ? reject(error) : resolve()); });
});
