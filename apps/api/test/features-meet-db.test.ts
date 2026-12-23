/**
 * Where members' own agents, schedules, webhooks, the workspace settings, links outside and email meet: what an own
 * agent does not have, what the switch and a departure stop, and changes at the same moment that never wait on each other.
 *
 * Run: pnpm --filter @deft/api test test/features-meet-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { userMail } from '@deft/db/account-mail';
import { AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES } from '../src/lib/agent-channel.js';
import { PERSONAL_PROGRAM_CAPABILITY, programPolls } from '../src/lib/agent-personal-program.js';
import { runDueSchedules } from '../src/lib/agent-schedules.js';
import { closeDb, db } from '../src/lib/db.js';
import { forgetMailPauseForTest, hostedMailDeps } from '../src/lib/hosted-mail.js';
import { sendMissedMail } from '../src/lib/missed-mail.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentScheduleRoutes } from '../src/routes/agent-schedules.js';
import { agentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { personalAgentRoutes } from '../src/routes/personal-agents.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { workspaceRoutes } from '../src/routes/workspace.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { inviteMailService } from './fixtures/invite-mail-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { HOSTED_ENV } from './fixtures/telemetry.js';

const options = { skip: !safeTestDatabaseUrl() };
const savedMail = { ...hostedMailDeps };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string, member: string;

const app = new Hono();
app.route('/mcp', mcpServerV1Routes).route('/channel', agentChannelRoutes);
app.use('/web/*', async (c, next) => {
  c.set('user' as never, { id: c.req.header('x-user')!, email: 'x@test.invalid', sid: randomUUID(), org_id: ws.orgId, role: 'owner' } as never);
  await next();
});
app.route('/web/personal', personalAgentRoutes).route('/web/agents', agentEmployeeRoutes).route('/web/schedules', agentScheduleRoutes)
  .route('/web/webhooks', agentWebhookRoutes).route('/web/members', memberRoutes).route('/web/spaces', spaceRoutes).route('/web/workspace', workspaceRoutes);

async function web(actor: string, method: string, path: string, body?: object) {
  const res = await app.request(`/web${path}`, { method, headers: { 'content-type': 'application/json', 'x-user': actor }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, any> };
}
const rows = async (query: ReturnType<typeof sql>) => (await ws.run(query)).rows as any[];

type Own = { id: string; user_id: string; mcp: string; channel: string };
async function connect(person: string, program = 'claude'): Promise<Own> {
  const made = await web(person, 'POST', '/personal', { program });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { ...made.body.agent, ...made.body.keys };
}
const timing = { repeats: 'daily', time_of_day: '09:00', timezone: 'UTC' };
const schedule = (agent: { id: string }, room: string) => ({ agent_employee_id: agent.id, space_id: room, prompt: 'List what is late', ...timing });
async function scheduled(person: string, agent: { id: string }, room: string): Promise<string> {
  const made = await web(person, 'POST', '/schedules', schedule(agent, room));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.schedule.id;
}
const ping = async (own: Own) => (await app.request('/mcp', {
  method: 'POST', headers: { authorization: `Bearer ${own.mcp}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
})).status;
const channel = async (own: Own, path: string) => {
  const query = new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'features-meet-test', worker_id: 'window', limit: '1',
    capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, PERSONAL_PROGRAM_CAPABILITY].join(','),
  });
  const res = await app.request(`/channel/${path}?${query}`, { headers: { authorization: `Bearer ${own.channel}` } });
  return { status: res.status, body: await res.json() as Record<string, any> };
};

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Features meet');
  owner = await ws.person('Olive Owner', 'owner');
  admin = await ws.person('Ada Admin', 'admin');
  member = await ws.person('Mo Member');
});
beforeEach(async () => { if (!options.skip) await db.delete(userMail); });
after(async () => {
  Object.assign(hostedMailDeps, savedMail);
  if (ws) {
    const made = await rows(sql`SELECT user_id FROM agent_employees WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
    await ws.run(sql`DELETE FROM agent_webhooks WHERE org_id = ${ws.orgId}`);
    await ws.drop();
    for (const { user_id } of made) await ws.run(sql`DELETE FROM users WHERE id = ${user_id}`);
  }
  await closeDb();
});

test('a person\'s own agent has no schedule and no webhook, whoever asks; one from before stops at its time', options, async () => {
  for (const person of [member, admin, owner]) {
    const own = await connect(person);
    const room = await ws.room('private', [owner, admin, member, own.user_id]);
    for (const actor of [owner, admin, member, own.user_id]) {
      const made = await web(actor, 'POST', '/schedules', schedule(own, room));
      assert.deepEqual([made.status, made.body.code], [404, 'NOT_FOUND']);
      assert.equal((await web(actor, 'GET', `/schedules?agent_employee_id=${own.id}`)).status, 404);
    }
    for (const actor of [owner, admin, member]) {
      assert.equal((await web(actor, 'POST', '/webhooks', { agent_employee_id: own.id, label: 'Orders' })).status, 403);
    }
    // Written by hand: no route makes one.
    const id = randomUUID();
    await ws.run(sql`INSERT INTO agent_schedules (id, org_id, agent_employee_id, owner_user_id, agent_owner_user_id, space_id, prompt, repeats, time_of_day, timezone, next_run_at, ends_at)
      VALUES (${id}, ${ws.orgId}, ${own.id}, ${person}, ${person}, ${room}, 'List what is late', 'daily', '09:00', 'UTC', now(), now() + interval '9 days')`);
    await runDueSchedules();
    assert.deepEqual(await rows(sql`SELECT status, stop_reason FROM agent_schedules WHERE id = ${id}`), [{ status: 'stopped', stop_reason: 'personal' }]);
    assert.equal((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${room}`)).length, 0);
    for (const [method, path] of [['POST', '/run'], ['POST', '/resume'], ['POST', '/keep-going'], ['PATCH', ''], ['DELETE', '']] as const) {
      assert.equal((await web(person, method, `/schedules/${id}${path}`, method === 'PATCH' ? { prompt: 'x' } : undefined)).status, 404, `${method} ${path}`);
    }
    assert.equal((await rows(sql`SELECT 1 FROM agent_webhooks WHERE agent_employee_id = ${own.id}`)).length, 0);
  }
});

test('an owner\'s ordinary Codex has their schedules beside their own one, also while own agents are off', options, async () => {
  const own = await connect(owner, 'codex');
  const codex = await ws.agent('Codex', owner, { preset: 'private' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${codex.id}`);
  const shared = await ws.agent('Helper', owner);
  const room = await ws.room('private', [owner, admin, own.user_id, codex.userId, shared.userId]);
  const id = await scheduled(owner, codex, room);
  for (const agent of [codex, own]) {
    assert.equal((await web(admin, 'POST', '/schedules', schedule(agent, room))).status, agent === own ? 404 : 403);
  }
  assert.deepEqual((await web(owner, 'GET', '/schedules/agents')).body, { agents: [{ id: codex.id, name: 'Codex' }] });
  assert.deepEqual((await web(admin, 'GET', '/schedules/agents')).body, { agents: [] });
  // What the settings pages read.
  for (const actor of [owner, admin, member]) {
    const list = (await web(actor, 'GET', '/agents')).body as unknown as Array<Record<string, any>>;
    for (const [agentId, can] of [[own.id, false], [codex.id, true], [shared.id, true]] as const) {
      assert.equal(list.find((each) => each.id === agentId)!.can_have_schedules, can);
      assert.equal((await web(actor, 'GET', `/agents/${agentId}`)).body.can_have_schedules, can);
    }
  }
  for (const [agentId, can] of [[own.id, false], [codex.id, true], [shared.id, true]] as const) {
    assert.equal((await web(owner, 'GET', `/agents/${agentId}/developer`)).body.employee.can_have_schedules, can);
  }
  const run = async () => {
    await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() WHERE id = ${id}`);
    await runDueSchedules();
    return rows(sql`SELECT user_id FROM messages WHERE space_id = ${room}`);
  };
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: false })).status, 200);
  try {
    assert.deepEqual(await run(), [{ user_id: owner }]);
    assert.deepEqual(await rows(sql`SELECT status FROM agent_schedules WHERE id = ${id}`), [{ status: 'active' }]);
  } finally {
    await web(admin, 'PUT', '/personal/setting', { enabled: true });
  }
});

test('the switch ends a wait in an open connection at once and deletes nothing; on again everything is as before', options, async () => {
  const person = await ws.person('Sol');
  const own = await connect(person, 'codex');
  assert.equal((await channel(own, 'connect')).status, 200);
  const count = async () => rows(sql`SELECT (SELECT count(*)::int FROM agent_employees WHERE org_id = ${ws.orgId} AND NOT is_deleted) AS agents,
    (SELECT count(*)::int FROM mcp_tokens WHERE org_id = ${ws.orgId} AND revoked_at IS NULL) AS keys, (SELECT count(*)::int FROM agent_channel_tokens WHERE org_id = ${ws.orgId} AND is_active) AS channels,
    (SELECT count(*)::int FROM space_members WHERE user_id = ${own.user_id}) AS seats`);
  const had = await count();
  // A program that just connected is answered at once; one that was heard a moment ago waits.
  await ws.run(sql`UPDATE agent_channel_connections SET last_seen_at = clock_timestamp() - interval '2 seconds' WHERE org_id = ${ws.orgId}`);
  const wait = channel(own, 'events');
  for (let i = 0; i < 100 && programPolls.size === 0; i += 1) await new Promise((done) => setTimeout(done, 20));
  assert.equal(programPolls.size, 1);
  const began = performance.now();
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: false })).status, 200);
  const ended = await wait;
  assert.deepEqual([ended.status, ended.body.code], [403, 'AGENT_PAUSED']);
  assert.ok(performance.now() - began < 3000, 'not only when the wait is over');
  assert.equal(await ping(own), 403);

  // The settings page, the member list (from which the chat offers agents) and the own page agree.
  const listed = async () => {
    const people = (await web(person, 'GET', '/members')).body as unknown as Array<Record<string, any>>;
    const agent = people.find((each) => each.id === own.user_id || each.user_id === own.user_id)!;
    // The side menu and the page of all agents read this list.
    const states = await Promise.all([[person, '?expand=sidebar'], [admin, '?expand=sidebar'], [admin, '?expand=stats']].map(async ([actor, query]) =>
      ((await web(actor!, 'GET', `/agents${query}`)).body as unknown as Array<Record<string, any>>).find((each) => each.id === own.id)!.program_status.state === 'paused'));
    return [(await web(admin, 'GET', '/personal')).body.enabled, (await web(person, 'GET', '/personal')).body.enabled, agent.agent_can_invoke, ...states];
  };
  assert.deepEqual(await listed(), [false, false, false, true, true, true]);
  assert.deepEqual(await count(), had);
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  assert.deepEqual([await ping(own), (await channel(own, 'connect')).status], [200, 200]);
  assert.deepEqual(await listed(), [true, true, true, false, false, false]);
  assert.deepEqual(await count(), had);
});

for (const how of ['removed', 'made a guest'] as const) {
  test(`somebody ${how}: their own agent, its keys and their schedules stop together, or not at all`, options, async () => {
    const person = await ws.person('Lee', 'admin');
    const own = await connect(person);
    const shared = await ws.agent('Helper', owner);
    const id = await scheduled(person, shared, await ws.room('private', [person, shared.userId]));
    const go = () => how === 'removed' ? web(owner, 'DELETE', `/members/${person}`, {}) : web(owner, 'PATCH', `/members/${person}`, { role: 'guest' });
    const state = async () => [(await rows(sql`SELECT is_active FROM agent_employees WHERE id = ${own.id}`))[0].is_active, (await rows(sql`SELECT status FROM agent_schedules WHERE id = ${id}`))[0].status,
      (await rows(sql`SELECT count(*)::int AS n FROM mcp_tokens WHERE agent_employee_id = ${own.id} AND revoked_at IS NULL`))[0].n,
      (await rows(sql`SELECT count(*)::int AS n FROM agent_channel_tokens WHERE agent_employee_id = ${own.id} AND is_active`))[0].n, await ping(own)];
    await ws.run(sql.raw(`CREATE FUNCTION features_meet_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'made to fail'; END $$`));
    await ws.run(sql.raw(`CREATE TRIGGER features_meet_fails BEFORE UPDATE ON agent_schedules FOR EACH ROW WHEN (NEW.id = '${id}') EXECUTE FUNCTION features_meet_fails()`));
    try {
      assert.equal((await go()).status, 500);
      assert.deepEqual(await state(), [true, 'active', 1, 1, 200]);
    } finally {
      await ws.run(sql.raw('DROP TRIGGER features_meet_fails ON agent_schedules'));
      await ws.run(sql.raw('DROP FUNCTION features_meet_fails()'));
    }
    assert.equal((await go()).status, 200);
    assert.deepEqual((await state()).slice(0, 4), [false, 'stopped', 0, 0]);
    assert.ok((await ping(own)) >= 401);
  });
}

test('an email that got no answer is not tried again for somebody who has left meanwhile', options, async () => {
  const [gone, stays] = [await ws.person('Gil'), await ws.person('Sia')];
  for (const person of [gone, stays]) {
    await db.insert(userMail).values({ user_id: person, confirmed_email: `${person}@test.invalid`, confirmed_at: new Date(), last_used_at: new Date(Date.now() - 10 * 3_600_000) });
    const dm = await ws.room('dm', [owner, person]);
    await ws.run(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES (${randomUUID()}, ${ws.orgId}, ${dm}, ${owner}, 'Are you there?', now() - interval '5 hours')`);
  }
  const service = inviteMailService(), tries = new Map<string, number>();
  forgetMailPauseForTest();
  Object.assign(hostedMailDeps, savedMail, { env: HOSTED_ENV, triesMs: [2000, 2000], fetch: async (url: string, init: RequestInit) => {
    const { person_id: person } = JSON.parse(String(init.body)) as { person_id: string };
    tries.set(person, (tries.get(person) ?? 0) + 1);
    if (person === gone && tries.get(person) === 1) {
      assert.equal((await web(owner, 'DELETE', `/members/${gone}`, {})).status, 200);
      return new Response(null, { status: 503 });
    }
    return service.fetch(url, init);
  } });
  await sendMissedMail();
  forgetMailPauseForTest();
  await sendMissedMail();
  assert.equal(tries.get(gone), 1);
  assert.equal(tries.get(stays), 1);
  assert.deepEqual(service.personMails.map((mail) => mail.person_id), [stays]);
});

// ─── At the same moment ───────────────────────────────────────────────────

const ROUNDS = 20;
const deadlocks = async () => Number((await rows(sql`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`))[0].deadlocks);
type Work = () => Promise<{ status: number; body: unknown }>;
/** Runs two changes at once, each of them first in half of the rounds, and finds neither failed nor broken off by the database. */
async function together(name: string, round: () => Promise<{ first: Work; second: Work; allowed?: number[]; undo?: () => Promise<unknown> }>) {
  await ws.run(sql`SELECT pg_stat_force_next_flush()`);
  const before = await deadlocks();
  for (let i = 0; i < ROUNDS * 2; i += 1) {
    const { first, second, allowed = [200, 201], undo } = await round();
    const order = i % 2 ? [first, second] : [second, first];
    const answers = await Promise.all(order.map(async (work, at) => {
      if (at) await new Promise((done) => setTimeout(done, i % 5));
      return work();
    }));
    for (const answer of answers) assert.ok(allowed.includes(answer.status), `${name}: ${answer.status} ${JSON.stringify(answer.body)}`);
    await undo?.();
  }
  // A backend reports what it broke off about a second later.
  await new Promise((done) => setTimeout(done, 1100));
  await ws.run(sql`SELECT pg_stat_clear_snapshot()`);
  assert.equal(await deadlocks(), before, `${name}: no deadlock`);
}
const freeAgents = (person: string) => ws.run(sql`UPDATE agent_employees SET is_deleted = true WHERE org_id = ${ws.orgId} AND created_by = ${person} AND heartbeat_overrides ? 'personal_agent'`);

test('an admin renames the workspace and connects their own agent at once', options, () => together('settings and connect', async () => {
  // The keys are made before the agent's transaction starts, so the names go on changing until it is over.
  let connected = false;
  const rename = () => web(admin, 'PATCH', '/workspace', { name: `Name ${randomUUID().slice(0, 8)}` });
  return {
    first: async () => {
      let last = await rename();
      while (!connected && last.status === 200) last = (await Promise.all([rename(), rename()])).find((answer) => answer.status !== 200) ?? last;
      return last;
    },
    second: async () => { try { return await web(admin, 'POST', '/personal', { program: 'codex' }); } finally { connected = true; } },
    undo: () => freeAgents(admin),
  };
}));

test('an admin renames the workspace and turns the switch at once', options, async () => {
  let on = false;
  await together('settings and switch', async () => {
    on = !on;
    return { first: () => web(admin, 'PATCH', '/workspace', { name: `Name ${randomUUID().slice(0, 8)}` }), second: () => web(admin, 'PUT', '/personal/setting', { enabled: !on }) };
  });
  await web(admin, 'PUT', '/personal/setting', { enabled: true });
});

test('an admin renames the workspace and is removed at once', options, () => together('settings and removal', async () => {
  const person = await ws.person('Rae', 'admin');
  return {
    first: () => web(person, 'PATCH', '/workspace', { name: `Name ${randomUUID().slice(0, 8)}` }), second: () => web(owner, 'DELETE', `/members/${person}`, {}),
    allowed: [200, 403],
  };
}));

test('somebody connects their own agent and is removed at once', options, () => together('connect and removal', async () => {
  const person = await ws.person('Pia');
  return {
    first: () => web(person, 'POST', '/personal', { program: 'claude' }), second: () => web(owner, 'DELETE', `/members/${person}`, {}), allowed: [200, 201, 403],
    undo: async () => assert.equal((await rows(sql`SELECT 1 FROM agent_employees WHERE created_by = ${person} AND is_active`)).length, 0, 'none is left running'),
  };
}));

test('two people with schedules on each other\'s agents leave at once', options, () => together('two departures', async () => {
  const people = [await ws.person('Ana', 'admin'), await ws.person('Ben', 'admin')];
  const agents = [await ws.agent('Left', people[0]!), await ws.agent('Right', people[1]!)];
  const ids: string[] = [];
  // Each also has one on a Codex that answers only them.
  for (const person of people) {
    const codex = await ws.agent('Codex', person, { preset: 'private' });
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${codex.id}`);
    ids.push(await scheduled(person, codex, await ws.room('private', [person, codex.userId])));
  }
  for (const [at, agent] of agents.entries()) {
    const other = people[1 - at]!, room = await ws.room('private', [people[0]!, people[1]!, agent.userId]);
    for (let i = 0; i < 3; i += 1) ids.push(await scheduled(other, agent, room));
  }
  return {
    first: () => web(owner, 'DELETE', `/members/${people[0]}`, {}), second: () => web(owner, 'DELETE', `/members/${people[1]}`, {}),
    undo: async () => assert.deepEqual(await rows(sql`SELECT DISTINCT status FROM agent_schedules WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`), [{ status: 'stopped' }]),
  };
}));

for (const what of ['its person is removed', 'its person becomes a guest', 'its person leaves the room', 'its agent is deleted', 'its agent is paused'] as const) {
  test(`a schedule runs while ${what}`, options, () => together(what, async () => {
    const person = await ws.person('Kai', 'admin'), agent = await ws.agent('Runner', owner);
    const room = await ws.room('private', [person, owner, agent.userId]);
    const id = await scheduled(person, agent, room);
    await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() WHERE id = ${id}`);
    const run: Work = async () => {
      const said = console.error;
      let failed = false;
      console.error = (...all: unknown[]) => { failed ||= String(all[0]).includes('[agent-schedules]'); said(...all); };
      try { await runDueSchedules(); } finally { console.error = said; }
      return { status: failed ? 500 : 200, body: null };
    };
    const change: Work = what === 'its person is removed' ? () => web(owner, 'DELETE', `/members/${person}`, {})
      : what === 'its person becomes a guest' ? () => web(owner, 'PATCH', `/members/${person}`, { role: 'guest' })
        : what === 'its person leaves the room' ? () => web(person, 'DELETE', `/spaces/${room}/members/me`)
          : what === 'its agent is deleted' ? () => web(owner, 'DELETE', `/agents/${agent.id}`) : () => web(owner, 'POST', `/agents/${agent.id}/pause`);
    return { first: run, second: change };
  }));
}
