/**
 * Where members' own agents, schedules, webhooks, the workspace settings, links outside and email meet: what an own
 * agent does not have, what the switch and a departure stop, and changes at the same moment that never wait on each other.
 * Also sections, hours, project updates, sign-ins, Usage and the undo of an import: what each keeps or ends when a person
 * leaves, what no agent, key or connected AI app is told of them, and which task an undo keeps.
 *
 * Run: pnpm --filter @deft/api test test/features-meet-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { strToU8, zipSync } from 'fflate';
import { userMail } from '@deft/db/account-mail';
import { AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES } from '../src/lib/agent-channel.js';
import { PERSONAL_PROGRAM_CAPABILITY, programPolls } from '../src/lib/agent-personal-program.js';
import { runDueSchedules } from '../src/lib/agent-schedules.js';
import { closeDb, db } from '../src/lib/db.js';
import { findDocumentLink } from '../src/lib/document-outside-links.js';
import { reschedulePersonZone, rescheduleWorkspaceZone } from '../src/lib/event-reminders.js';
import { forgetMailPauseForTest, hostedMailDeps } from '../src/lib/hosted-mail.js';
import { issueEmployeeToken, issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { HUMAN_READ_TOOLS } from '../src/lib/mcp-tools/human.js';
import { READ_ONLY_TOOLS } from '../src/lib/mcp-tools/index.js';
import { sendMissedMail } from '../src/lib/missed-mail.js';
import { memberExportsSettled } from '../src/lib/member-exports.js';
import { endOtherSignIns } from '../src/lib/sign-ins.js';
import { deliverWebSend } from '../src/lib/task-rule-web-sends.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentScheduleRoutes } from '../src/routes/agent-schedules.js';
import { agentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { documentOutsideLinkRoutes } from '../src/routes/document-outside-links.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { eventRoutes } from '../src/routes/events.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberExportRoutes } from '../src/routes/member-exports.js';
import { memberRoutes } from '../src/routes/members.js';
import { personalAgentRoutes } from '../src/routes/personal-agents.js';
import { projectHealthRoutes, projectUpdateRoutes } from '../src/routes/project-updates.js';
import { spaceSectionRoutes } from '../src/routes/space-sections.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { taskImportRoutes } from '../src/routes/task-imports.js';
import { taskSignOffRoutes } from '../src/routes/task-sign-offs.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { timeRoutes } from '../src/routes/time.js';
import { usageRoutes } from '../src/routes/usage.js';
import { workflowRoutes } from '../src/routes/workflows.js';
import { workspaceRoutes } from '../src/routes/workspace.js';
import { eventReminderFireHandler } from '../src/workers/handlers/event-reminder-fire.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { inviteMailService } from './fixtures/invite-mail-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { HOSTED_ENV } from './fixtures/telemetry.js';

const options = { skip: !safeTestDatabaseUrl() };
const savedMail = { ...hostedMailDeps };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string, member: string;
/** A task of the workspace's one project. */
let shopTask: string;

const app = new Hono();
app.route('/mcp', mcpServerV1Routes).route('/channel', agentChannelRoutes);
app.use('/web/*', async (c, next) => {
  c.set('user' as never, { id: c.req.header('x-user')!, email: 'x@test.invalid', sid: randomUUID(), org_id: ws.orgId, role: 'owner' } as never);
  await next();
});
app.route('/web/personal', personalAgentRoutes).route('/web/agents', agentEmployeeRoutes).route('/web/schedules', agentScheduleRoutes)
  .route('/web/webhooks', agentWebhookRoutes).route('/web/members', memberRoutes).route('/web/spaces', spaceRoutes).route('/web/workspace', workspaceRoutes)
  .route('/web/inbox', inboxRoutes).route('/web/projects', projectUpdateRoutes).route('/web/health', projectHealthRoutes).route('/web/sections', spaceSectionRoutes)
  .route('/web/imports', taskImportRoutes).route('/web/time', timeRoutes).route('/web/usage', usageRoutes)
  .route('/web/events', eventRoutes).route('/web/tasks', taskRoutes).route('/web/tasks', taskSignOffRoutes).route('/web/rules', workflowRoutes)
  .route('/web/drives', driveRoutes).route('/web/documents/:id/outside-links', documentOutsideLinkRoutes).route('/web/documents', documentRoutes)
  .route('/web/exports', memberExportRoutes);

async function web(actor: string, method: string, path: string, body?: object, headers: Record<string, string> = {}) {
  const res = await app.request(`/web${path}`, { method, headers: { 'content-type': 'application/json', 'x-user': actor, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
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
  shopTask = await ws.task(owner);
});
beforeEach(async () => { if (!options.skip) await db.delete(userMail); });
after(async () => {
  Object.assign(hostedMailDeps, savedMail);
  if (ws) await memberExportsSettled();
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
    await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() - interval '10 seconds' WHERE id = ${id}`);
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

// ─── Sections, hours, project updates, sign-ins, Usage, imports ───────────

const today = () => new Date().toISOString().slice(0, 10);
const logHours = (person: string, task: string, minutes: number, note: string | null = null) =>
  web(person, 'POST', `/time/tasks/${task}?tz=UTC`, { day: today(), minutes, note }, { 'Idempotency-Key': randomUUID() });
const hoursOf = (person: string, scope: 'mine' | 'everyone') => web(person, 'GET', `/time?scope=${scope}&from=${today()}&to=${today()}`);
const say = (person: string, project: string, note = '') => web(person, 'POST', `/projects/${project}/updates`, { health: 'at_risk', note });
async function signIn(person: string) {
  const id = randomUUID();
  await ws.run(sql`INSERT INTO web_sessions (id, org_id, user_id, refresh_token_hash, expires_at) VALUES (${id}, ${ws.orgId}, ${person}, ${`h-${id}`}, now() + interval '7 days')`);
  return id;
}
const live = async (person: string) => (await rows(sql`SELECT count(*)::int AS n FROM web_sessions WHERE user_id = ${person} AND revoked_at IS NULL`))[0].n;
async function call(key: string, name: string, args: object = {}) {
  const res = await app.request('/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.text();
}

for (const how of ['removed', 'made a guest'] as const) {
  test(`somebody ${how}: sections, hours, project updates and sign-ins each do what is theirs`, options, async () => {
    const person = await ws.person('Wim Writer');
    const [kept, left] = [await ws.room('private', [owner, person]), await ws.room('public', [owner])];
    const task = shopTask;
    await ws.run(sql`UPDATE projects SET lead_id = ${person} WHERE id = ${ws.projectId}`);
    const section = (await web(person, 'POST', '/sections', { name: 'Mine', space_id: kept })).body.section;
    assert.ok(section.id);
    assert.equal((await logHours(person, task, 45, 'Drafted')).status, 201);
    const update = await say(person, ws.projectId, '<p>Late</p>');
    assert.equal(update.status, 201, JSON.stringify(update.body));
    await signIn(person);
    const places = async () => (await rows(sql`SELECT count(*)::int AS n FROM space_section_channels WHERE user_id = ${person}`))[0].n;
    assert.equal(await places(), 1);

    const gone = how === 'removed';
    assert.equal((gone ? await web(owner, 'DELETE', `/members/${person}`, {}) : await web(owner, 'PATCH', `/members/${person}`, { role: 'guest' })).status, 200);
    // A channel they are no longer in leaves their section; a guest keeps both.
    assert.equal(await places(), gone ? 0 : 1);
    if (!gone) assert.equal((await web(person, 'PUT', `/sections/channels/${left}`, { section_id: section.id })).status, 404);
    assert.equal(await live(person), gone ? 0 : 1);
    // Their hours and what they wrote stay for those who saw them; they add nothing more.
    const all = (await hoursOf(owner, 'everyone')).body;
    assert.ok(all.entries.some((entry: any) => entry.person.name === 'Wim Writer' && entry.minutes === 45 && entry.note === 'Drafted'));
    assert.equal((await hoursOf(person, 'mine')).status, 404);
    assert.equal((await logHours(person, task, 5)).status, 404);
    assert.ok([403, 404].includes((await say(person, ws.projectId)).status));
    const shown = (await web(owner, 'GET', `/projects/${ws.projectId}/updates`)).body.updates.find((row: any) => row.id === update.body.update.id);
    assert.deepEqual([shown.author_name, shown.health, shown.can_delete], ['Wim Writer', 'at_risk', true]);
    // Either way they lead the project no more, so they do not read its mark.
    assert.equal((await web(person, 'GET', '/health')).body.projects.length, 0);
    await ws.run(sql`UPDATE projects SET lead_id = NULL WHERE id = ${ws.projectId}`);
  });
}

test('no agent, own agent or connected AI app is told of hours, sections or sign-ins by any tool that reads', options, async () => {
  const person = await ws.person('Hana Hours');
  const room = await ws.room('private', [person]);
  const task = await ws.task(person);
  assert.equal((await web(person, 'POST', '/sections', { name: 'Zebra section', space_id: room })).status, 201);
  assert.equal((await logHours(person, task, 77, 'Quokka hours')).status, 201);
  await signIn(person);
  const own = await connect(person);
  const shared = await issueEmployeeToken(ws.orgId, (await ws.agent('Reader', person)).id);
  const personal = (await issuePersonalMcpToken({ orgId: ws.orgId, userId: person, roleAtConsent: 'member', name: 'App', scopes: ['read:workspace', 'read:private_spaces', 'read:dms'] as never, createdBy: person })).raw;
  const args = { task_identifier: task, task_id: task, id: task, project_id: ws.projectId, space_id: room, query: 'Quokka', user_id: person, thread_id: task };
  let asked = 0;
  for (const [key, tools] of [[own.mcp, Object.keys(READ_ONLY_TOOLS)], [shared, Object.keys(READ_ONLY_TOOLS)], [personal, [...HUMAN_READ_TOOLS]]] as const) {
    for (const name of tools) {
      const wanted = await call(key, name, args);
      for (const secret of ['Zebra section', 'Quokka hours', 'signed_in_at']) assert.ok(!wanted.includes(secret), `${name}: ${secret}`);
      assert.doesNotMatch(wanted, /"(?:my_minutes|total_minutes|minutes|section_id|sign_ins)\\?"/, name);
      asked += 1;
    }
  }
  assert.ok(asked > 40, String(asked));
  assert.match(await call(own.mcp, 'task_detail', { task_identifier: task }), /Pick a name/, 'the task itself is read');
});

test('a mention in a project update waits in the inbox with the mentions, and counts for the late email while the project can be opened', options, async () => {
  const guest = await ws.person('Gia Guest', 'guest'), named = await ws.person('Nia Named');
  const room = await ws.room('private', [owner, guest]);
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${ws.projectId}, ${room})`);
  assert.equal((await say(owner, ws.projectId, `<p>[[deft:person:${guest}]] and [[deft:person:${named}]]</p>`)).status, 201);
  for (const person of [guest, named]) {
    const tab = async (kind: string) => (await web(person, 'GET', `/inbox?kind=${kind}`)).body.items as any[];
    assert.match(JSON.stringify(await tab('mention')), /mentioned you in an update on Shop/);
    assert.doesNotMatch(JSON.stringify(await tab('task_assigned')), /mentioned you in an update/);
    await db.insert(userMail).values({ user_id: person, confirmed_email: `${person}@test.invalid`, confirmed_at: new Date(), last_used_at: new Date(Date.now() - 10 * 3_600_000) });
    await ws.run(sql`UPDATE notifications SET created_at = now() - interval '5 hours' WHERE user_id = ${person}`);
  }
  // The guest loses the project, and with it the notice.
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${ws.projectId}`);
  const service = inviteMailService();
  forgetMailPauseForTest();
  Object.assign(hostedMailDeps, savedMail, { env: HOSTED_ENV, fetch: service.fetch });
  await sendMissedMail();
  assert.deepEqual(service.personMails.map((mail) => [mail.person_id, mail.unread_count, mail.mention_count]), [[named, 0, 1]]);
  assert.doesNotMatch(JSON.stringify((await web(guest, 'GET', '/inbox?kind=mention')).body), /update on Shop/);
});

test('Usage counts what an agent does for a schedule or a webhook, not the work that waits for it', options, async () => {
  const agent = await ws.agent('Clerk', owner);
  const room = await ws.room('private', [owner, agent.userId]);
  const key = await issueEmployeeToken(ws.orgId, agent.id);
  const counts = async (who = owner) => ((await web(who, 'GET', '/usage')).body.agents as any[]).find((row) => row.id === agent.id)!;
  assert.equal((await counts()).last_7_days.actions, 0);
  const id = await scheduled(owner, agent, room);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() - interval '10 seconds' WHERE id = ${id}`);
  await runDueSchedules();
  assert.ok((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${room}`)).length > 0, 'the schedule asked');
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, source, params, approval_tier, approval_status)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.userId}, ${agent.id}, 'trigger_dispatch', 'trigger', '{}', 'auto', 'pending')`);
  assert.equal((await counts()).last_7_days.actions, 0, 'work that waits is not an action');
  const sent = await call(key, 'send_message', { target: { space_id: room }, content: 'Done' });
  assert.doesNotMatch(sent, /"isError":true/, sent);
  assert.equal((await counts()).last_7_days.actions, 1);
  assert.equal((await counts()).today.actions, 1);
  // Of a member's own agent an admin and the owner see today's count only.
  await freeAgents(member);
  const own = await connect(member);
  for (const who of [owner, admin]) {
    const row = ((await web(who, 'GET', '/usage')).body.agents as any[]).find((each) => each.id === own.id)!;
    assert.deepEqual([row.personal, row.last_7_days, row.last_30_days], [true, null, null]);
  }
  assert.equal((await web(member, 'GET', '/usage')).status, 403);
  await freeAgents(member);
});

test('undoing an import keeps a task with hours or one a project update names, and deletes the rest', options, async () => {
  const form = (digest?: string) => {
    const body = new FormData();
    body.set('file', new File(['Title\nWorked on\nNamed\nNamed once\nLeft alone\n'], 'tasks.csv', { type: 'text/csv' }));
    body.set('options', JSON.stringify({ project_id: ws.projectId }));
    if (digest) body.set('digest', digest);
    return body;
  };
  const send = async (path: string, body: FormData) => (await app.request(`/web/imports${path}`, { method: 'POST', body, headers: { 'x-user': member, 'Idempotency-Key': randomUUID() } })).json() as Promise<any>;
  const { import: made } = await send('', form((await send('/check', form())).digest));
  const tasks = Object.fromEntries((await rows(sql`SELECT id, title FROM tasks WHERE org_id = ${ws.orgId} AND is_deleted = false`)).map((row) => [row.title, row.id]));
  assert.equal((await logHours(member, tasks['Worked on'], 30)).status, 201);
  const chip = `<p><span data-deft-ref-kind="task" data-deft-ref-id="${tasks.Named}">@Task</span> is late</p>`;
  assert.equal((await say(owner, ws.projectId, chip)).status, 201);
  const once = await say(owner, ws.projectId, `<p>[[deft:task:${tasks['Named once']}]]</p>`);
  assert.equal((await web(owner, 'DELETE', `/projects/${ws.projectId}/updates/${once.body.update.id}`)).status, 200);
  const undone = await web(member, 'POST', `/imports/${made.id}/undo`);
  assert.deepEqual([undone.status, undone.body.import?.undone?.removed, undone.body.import?.undone?.kept], [200, 2, 2], JSON.stringify(undone.body));
  assert.deepEqual(undone.body.import?.undone?.kept_tasks?.map((t: { title: string }) => t.title).sort(), ['Named', 'Worked on']);
  const names = (await rows(sql`SELECT title FROM tasks WHERE id = ANY(${sql.param(Object.values(tasks))}::text[]) AND is_deleted = false`)).map((row) => row.title);
  assert.deepEqual(names.filter((name) => name !== 'Pick a name').sort(), ['Named', 'Worked on']);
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
    assert.ok(answers.some((answer) => answer.status < 300), `${name}: one of them is done`);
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
    await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() - interval '10 seconds' WHERE id = ${id}`);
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

for (const what of ['posts a project update', 'corrects a project update', 'writes down hours', 'sorts a channel into a section', 'signs out everywhere else'] as const) {
  test(`somebody ${what} and is removed at once`, options, () => together(what, async () => {
    const person = await ws.person('Uma', 'admin');
    const task = shopTask, room = await ws.room('private', [person, owner]);
    await ws.run(sql`UPDATE projects SET lead_id = ${person} WHERE id = ${ws.projectId}`);
    const session = await signIn(person);
    await signIn(person);
    const earlier = what === 'corrects a project update' ? (await say(person, ws.projectId, '<p>One</p>')).body.update.id : null;
    const work: Work = what === 'posts a project update' ? () => say(person, ws.projectId, '<p>Late</p>')
      : what === 'corrects a project update' ? () => web(person, 'PATCH', `/projects/${ws.projectId}/updates/${earlier}`, { health: 'off_track', note: '<p>Two</p>' })
        : what === 'writes down hours' ? () => logHours(person, task, 15)
          : what === 'sorts a channel into a section' ? () => web(person, 'POST', '/sections', { name: 'Mine', space_id: room })
            : async () => ({ status: await endOtherSignIns({ id: person, org_id: ws.orgId, sid: session }, null) === 'signed_out' ? 401 : 200, body: null });
    return {
      first: work, second: () => web(owner, 'DELETE', `/members/${person}`, { replacement_user_id: owner }), allowed: [200, 201, 401, 403, 404],
      undo: async () => {
        assert.equal(await live(person), 0);
        assert.equal((await rows(sql`SELECT 1 FROM space_section_channels WHERE user_id = ${person}`)).length, 0);
      },
    };
  }));
}

// ─── Events, sign-offs, task rules, links and imports ─────────────────────

const HOUR = 3_600_000;
/** An event of `organizer` two days from now, every day, with `invited` on it. */
async function meeting(organizer: string, invited: string[], extra: object = {}): Promise<string> {
  const start = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR);
  const made = await web(organizer, 'POST', '/events', {
    title: 'Planning', start: start.toISOString(), end: new Date(start.getTime() + HOUR).toISOString(), repeat: { frequency: 'daily', timezone: 'UTC' },
    metadata: { attendees: invited.map((id) => ({ email: `${id}@test.invalid` })) }, ...extra,
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.id;
}
const reply = (person: string, event: string, response = 'accepted') => web(person, 'POST', `/events/${event}/reply`, { response });
const remind = (person: string, event: string, minutes: number | null) => web(person, 'PUT', `/events/${event}/reminder`, { minutes_before: minutes });
const reminder = async (person: string, event: string) => (await rows(sql`SELECT id, remind_at FROM event_reminders WHERE user_id = ${person} AND event_id = ${event}`))[0] as { id: string; remind_at: string } | undefined;
/** A reminder of theirs that is due now, and the worker's delivery of it. */
async function dueReminder(person: string, event: string): Promise<Work> {
  assert.equal((await remind(person, event, 10)).status, 200);
  const { id } = (await reminder(person, event))!;
  const at = new Date(Date.now() - 1_000);
  // The event starts in nine minutes, so that its reminder is due.
  await ws.run(sql`UPDATE events SET timestamp = ${new Date(at.getTime() + 10 * 60_000).toISOString()} WHERE id = ${event}`);
  await ws.run(sql`UPDATE event_reminders SET remind_at = ${at.toISOString()}, event_start = ${new Date(at.getTime() + 10 * 60_000).toISOString()} WHERE id = ${id}`);
  return async () => { await eventReminderFireHandler({ data: { eventReminderId: id, remindAt: at.toISOString() } } as never); return { status: 200, body: null }; };
}
const remove = (person: string): Work => () => web(owner, 'DELETE', `/members/${person}`, { replacement_user_id: owner });
const guest = (person: string): Work => () => web(owner, 'PATCH', `/members/${person}`, { role: 'guest' });
const zoneOf = (person: string, zone: string): Work => async () => {
  await db.transaction(async (tx) => { await tx.execute(sql`UPDATE users SET timezone = ${zone} WHERE id = ${person}`); await reschedulePersonZone(person, tx); });
  return { status: 200, body: null };
};

const calendarPairs: Record<string, (people: { organizer: string; person: string }) => Promise<{ first: Work; second: Work }>> = {
  'an event is answered and moved': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    await remind(person, event, 10);
    return { first: () => reply(person, event), second: () => web(organizer, 'PATCH', `/events/${event}`, { title: 'Moved', start: new Date(Date.now() + 90 * HOUR).toISOString(), end: new Date(Date.now() + 91 * HOUR).toISOString(), all_dates: true }) };
  },
  'an event is answered and deleted': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    await remind(person, event, 10);
    return { first: () => reply(person, event), second: () => web(organizer, 'DELETE', `/events/${event}?all_dates=true`) };
  },
  'an event is answered while the person is removed': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: () => reply(person, event), second: remove(person) };
  },
  'an event is answered while its organizer is removed': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: () => reply(person, event), second: remove(organizer) };
  },
  'two people answer an event': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person, member]);
    return { first: () => reply(person, event), second: () => reply(member, event, 'declined') };
  },
  'a reminder is set while the event is moved': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: () => remind(person, event, 30), second: () => web(organizer, 'PATCH', `/events/${event}`, { title: 'Moved', all_dates: true }) };
  },
  'a reminder is set while the person is removed': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: () => remind(person, event, 30), second: remove(person) };
  },
  'a reminder is sent while the event is deleted': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: await dueReminder(person, event), second: () => web(organizer, 'DELETE', `/events/${event}?all_dates=true`) };
  },
  'a reminder is sent while the event is answered': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: await dueReminder(person, event), second: () => reply(person, event) };
  },
  'a reminder is sent while the person is removed': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]);
    return { first: await dueReminder(person, event), second: remove(person) };
  },
  'a time zone changes while a reminder is sent': async ({ organizer, person }) => {
    const event = await meeting(organizer, [person]), day = await meeting(organizer, [person], { metadata: { all_day: true, attendees: [{ email: `${person}@test.invalid` }] } });
    await remind(person, day, 60);
    return { first: zoneOf(person, 'Asia/Tokyo'), second: await dueReminder(person, event) };
  },
  'a time zone changes while the event is moved': async ({ organizer, person }) => {
    const start = `${new Date(Date.now() + 72 * HOUR).toISOString().slice(0, 10)}T00:00:00.000Z`;
    const day = await meeting(organizer, [person], { start, end: new Date(Date.parse(start) + 24 * HOUR).toISOString(), metadata: { all_day: true, attendees: [{ email: `${person}@test.invalid` }] } });
    for (const one of [organizer, person]) await remind(one, day, 60);
    return { first: zoneOf(person, 'Asia/Tokyo'), second: () => web(organizer, 'PATCH', `/events/${day}`, { title: 'Moved', all_dates: true }) };
  },
  'the zone of the workspace changes while a person changes theirs': async ({ organizer, person }) => {
    const start = `${new Date(Date.now() + 72 * HOUR).toISOString().slice(0, 10)}T00:00:00.000Z`;
    for (let i = 0; i < 3; i += 1) {
      const day = await meeting(organizer, [person], { start, end: new Date(Date.parse(start) + 24 * HOUR).toISOString(), metadata: { all_day: true, attendees: [{ email: `${person}@test.invalid` }] } });
      for (const one of [organizer, person]) await remind(one, day, 60);
    }
    return { first: zoneOf(person, 'Asia/Tokyo'), second: async () => { await rescheduleWorkspaceZone(ws.orgId, 2); return { status: 200, body: null }; } };
  },
};
for (const [what, pair] of Object.entries(calendarPairs)) {
  test(`${what} at once`, options, () => together(what, async () => ({
    ...await pair({ organizer: await ws.person('Orla', 'admin'), person: await ws.person('Nia', 'admin') }), allowed: [200, 201, 204, 403, 404],
  })));
}

/** A rule on every status change that comments, tells the owner and, with `sends`, has a web address. */
async function rule(savedBy: string, sends = false): Promise<string> {
  const made = await web(savedBy, 'POST', '/rules', { name: 'On a move', trigger_type: 'task.status_changed', trigger_config: {}, action_type: 'composite',
    action_config: { actions: [{ kind: 'add_comment', template: 'Moved' }, { kind: 'notify', user_id: owner }] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  if (sends) await ws.run(sql`UPDATE workflow_rule_settings SET web_url = 'https://hooks.example.invalid/x', web_secret_encrypted = 'x' WHERE rule_id = ${made.body.id}`);
  return made.body.id;
}
/** The waiting run of a rule, as the worker delivers it. */
async function run(id: string, task: string, actor: string): Promise<Work> {
  const deliver = () => handleWorkflowExecute({ id: randomUUID(), data: { workflow_id: id, task_id: task, actor_user_id: actor, org_id: ws.orgId,
      event: { id: randomUUID(), kind: 'task.status_changed', at: new Date().toISOString(), status: 'in_progress' } }, org_id: ws.orgId } as never);
  // One that fails is delivered again, as the queue does.
  return async () => { await deliver().catch(deliver); return { status: 200, body: null }; };
}
/** A message of the rule whose tries are used up: its delivery ends it and counts it. */
async function lastTry(id: string, task: string): Promise<Work> {
  const send = randomUUID();
  await ws.run(sql`INSERT INTO workflow_web_sends (id, org_id, rule_id, task_id, event_id, kind, event_at, task_status, attempts)
    VALUES (${send}, ${ws.orgId}, ${id}, ${task}, ${randomUUID()}, 'task.status_changed', now(), 'todo', 5)`);
  return async () => { await deliverWebSend(ws.orgId, send); return { status: 200, body: null }; };
}
const move = (person: string, task: string): Work => () => web(person, 'PATCH', `/tasks/${task}`, { status: 'in_progress', title: 'Pick a better name' });
const ask = (from: string, task: string, person: string) => web(from, 'POST', `/tasks/${task}/sign-offs`, { person_id: person });
const waitingSignOff = async (task: string) => (await rows(sql`SELECT id, version FROM task_sign_offs WHERE task_id = ${task} AND status = 'waiting'`))[0] as { id: string; version: string };
const answer = (person: string, task: string, asked: { id: string; version: string }): Work => () => web(person, 'POST', `/tasks/${task}/sign-offs/${asked.id}/answer`, { answer: 'signed_off', version: asked.version });

const taskPairs: Record<string, (people: { person: string; other: string }) => Promise<{ first: Work; second: Work }>> = {
  'a task with a rule is moved while its person is removed': async ({ person, other }) => {
    const [mine, further] = [await ws.task(other, { assigneeId: person }), await ws.task(other, { assigneeId: person })];
    await rule(other);
    return { first: move(other, further), second: async () => (await Promise.all([remove(person)(), move(other, mine)()])).find((one) => one.status !== 200) ?? { status: 200, body: null } };
  },
  'a task of a project with a linked room is moved while who made the room is removed': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: person }), room = await ws.room('private', [person, other, owner]);
    await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${ws.projectId}, ${room})`);
    await rule(other);
    return { first: move(other, task), second: remove(person) };
  },
  'a rule runs while its task is moved': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: person });
    return { first: await run(await rule(other), task, other), second: move(other, task) };
  },
  'a rule runs while who saved it is removed': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: person });
    return { first: await run(await rule(person, true), task, other), second: remove(person) };
  },
  'a rule runs while it is deleted': async ({ person, other }) => {
    const task = await ws.task(other), id = await rule(person, true);
    return { first: await run(id, task, other), second: () => web(owner, 'DELETE', `/rules/${id}`) };
  },
  'a message of a rule ends while the rule is deleted': async ({ person, other }) => {
    const task = await ws.task(other), id = await rule(person, true);
    return { first: await lastTry(id, task), second: () => web(owner, 'DELETE', `/rules/${id}`) };
  },
  'a message of a rule ends while the rule is saved': async ({ person, other }) => {
    const task = await ws.task(other), id = await rule(person, true);
    return { first: await lastTry(id, task), second: () => web(owner, 'PATCH', `/rules/${id}`, { name: 'Again', is_active: false }) };
  },
  'a sign-off is asked for while the person is removed': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: person });
    return { first: () => ask(other, task, person), second: remove(person) };
  },
  'a sign-off is asked for while the task is moved': async ({ person, other }) => {
    const task = await ws.task(other);
    return { first: () => ask(other, task, person), second: move(person, task) };
  },
  'a sign-off is taken back while who asked is removed': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: other });
    assert.equal((await ask(other, task, person)).status, 201);
    const { id } = await waitingSignOff(task);
    return { first: () => web(other, 'POST', `/tasks/${task}/sign-offs/${id}/take-back`), second: remove(other) };
  },
  'somebody moves their task and is removed': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: person });
    await rule(other);
    return { first: move(person, task), second: remove(person) };
  },
  'somebody moves several tasks and is removed': async ({ person, other }) => {
    const all = [await ws.task(other, { assigneeId: person }), await ws.task(other, { assigneeId: person })];
    await rule(other);
    return { first: () => web(person, 'PATCH', '/tasks/bulk', { task_ids: all, updates: { status: 'in_progress' } }), second: remove(person) };
  },
  'a sign-off is answered while the task is moved': async ({ person, other }) => {
    const task = await ws.task(other);
    await rule(other);
    assert.equal((await ask(other, task, person)).status, 201);
    return { first: answer(person, task, await waitingSignOff(task)), second: move(other, task) };
  },
  'a sign-off is answered while who asked is removed': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: other });
    assert.equal((await ask(other, task, person)).status, 201);
    return { first: answer(person, task, await waitingSignOff(task)), second: remove(other) };
  },
  'a sign-off is answered while the person becomes a guest': async ({ person, other }) => {
    const task = await ws.task(other, { assigneeId: person });
    assert.equal((await ask(other, task, person)).status, 201);
    return { first: answer(person, task, await waitingSignOff(task)), second: guest(person) };
  },
};
for (const [what, pair] of Object.entries(taskPairs)) {
  test(`${what} at once`, options, () => together(what, async () => ({
    ...await pair({ person: await ws.person('Tia', 'admin'), other: await ws.person('Ugo', 'admin') }), allowed: [200, 201, 400, 403, 404, 409],
    undo: async () => {
      await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${ws.projectId}`);
      await ws.run(sql`DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = ${ws.orgId})`);
      await ws.run(sql`DELETE FROM workflow_rules WHERE org_id = ${ws.orgId}`);
    },
  })));
}

/** A zip of two Markdown files into the drive. */
const importZip = (person: string, drive: string): Work => async () => {
  const zip = zipSync({ 'One.md': strToU8(`# ${randomUUID()}`), 'Plans/Two.md': strToU8('Two') });
  const res = await app.request(`/web/documents/import?${new URLSearchParams({ filename: 'Handbook.zip', drive_id: drive })}`, {
    method: 'POST', headers: { 'x-user': person, 'content-type': 'application/octet-stream', 'content-length': String(zip.byteLength) }, body: new Uint8Array(zip),
  });
  return { status: res.status, body: await res.json() };
};
/** Makes a link to the document's copy, as the dialog does after its preview. */
async function link(person: string, document: string): Promise<Work> {
  const seen = await web(person, 'POST', `/documents/${document}/outside-links/preview`);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  return () => web(person, 'POST', `/documents/${document}/outside-links`, { days: 7, fingerprint: seen.body.fingerprint });
}

const documentPairs: Record<string, (person: string, at: { driveId: string; documentId: string }) => Promise<{ first: Work; second: Work }>> = {
  'a zip is imported while the person is removed': async (person, { driveId }) => ({ first: importZip(person, driveId), second: remove(person) }),
  'a zip is imported while the person becomes a guest': async (person, { driveId }) => ({ first: importZip(person, driveId), second: guest(person) }),
  'a zip is imported while the drive is deleted': async (person, { driveId }) => ({ first: importZip(person, driveId), second: () => web(owner, 'DELETE', `/drives/${driveId}`) }),
  'a zip is imported while another document is made': async (person, { driveId }) => ({ first: importZip(person, driveId), second: () => web(owner, 'POST', '/documents', { drive_id: driveId, title: 'Notes' }) }),
  'a document gets a link while the person is removed': async (person, { documentId }) => ({ first: await link(person, documentId), second: remove(person) }),
  'a document gets a link while the person becomes a guest': async (person, { documentId }) => ({ first: await link(person, documentId), second: guest(person) }),
  'a download is asked for while the person is removed': async (person) => ({ first: () => web(person, 'POST', '/exports'), second: remove(person) }),
  'a download is asked for while the person becomes a guest': async (person) => ({ first: () => web(person, 'POST', '/exports'), second: guest(person) }),
};
for (const [what, pair] of Object.entries(documentPairs)) {
  test(`${what} at once`, options, () => together(what, async () => {
    const person = await ws.person('Vic', 'member');
    return { ...await pair(person, await ws.commentedDocument(owner, [owner, person])), allowed: [200, 201, 202, 204, 403, 404, 409] };
  }));
}

for (const how of ['removed', 'made a guest'] as const) {
  test(`somebody ${how}: what they were asked, set and saved ends, what they answered stays, and what they shared ${how === 'removed' ? 'stays' : 'ends'}`, options, async () => {
    const person = await ws.person('Lea', 'admin'), task = await ws.task(owner);
    assert.equal((await ask(owner, task, person)).status, 201);
    const asked = await waitingSignOff(task);
    const event = await meeting(owner, [person]);
    assert.equal((await reply(person, event)).status, 200);
    const send = await dueReminder(person, event);
    const id = await rule(person, true), waiting = randomUUID();
    await ws.run(sql`INSERT INTO workflow_web_sends (id, org_id, rule_id, task_id, event_id, kind, event_at, task_status) VALUES (${waiting}, ${ws.orgId}, ${id}, ${task}, ${randomUUID()}, 'task.status_changed', now(), 'todo')`);
    const { documentId } = await ws.commentedDocument(owner, [owner, person]);
    const made = await (await link(person, documentId))();
    const token = (made.body as { path: string }).path.split(/[/#]/).at(-1)!;
    assert.ok(await findDocumentLink(token));
    assert.equal((await web(person, 'POST', '/exports')).status, 202);

    assert.equal((await (how === 'removed' ? remove(person) : guest(person))()).status, 200);
    await memberExportsSettled();

    // The request stays, says that they cannot answer, and somebody else can be asked.
    const { requests, can_ask } = (await web(owner, 'GET', `/tasks/${task}/sign-offs`)).body;
    assert.deepEqual([requests[0].status, requests[0].person_unavailable, can_ask], ['waiting', true, true]);
    assert.ok([403, 404, 409].includes((await answer(person, task, asked)()).status));
    // No reminder comes, and none is kept.
    await send();
    assert.equal(await reminder(person, event), undefined);
    assert.equal((await rows(sql`SELECT 1 FROM notifications WHERE user_id = ${person} AND type = 'reminder'`)).length, 0);
    // The rule sends nothing for them, neither what waited nor something new.
    await deliverWebSend(ws.orgId, waiting);
    assert.deepEqual(await rows(sql`SELECT status, reason FROM workflow_web_sends WHERE id = ${waiting}`), [{ status: 'stopped', reason: 'saver' }]);
    await (await run(id, task, owner))();
    assert.equal((await rows(sql`SELECT 1 FROM workflow_web_sends WHERE rule_id = ${id} AND id <> ${waiting}`)).length, 0);
    assert.equal((await rows(sql`SELECT web_pause_reason AS why FROM workflow_rule_settings WHERE rule_id = ${id}`))[0].why, 'saver');
    // A link to a copy outlives its maker when they leave, and ends when they become a guest.
    assert.equal(await findDocumentLink(token) !== null, how === 'removed');
    assert.equal((await rows(sql`SELECT 1 FROM member_exports WHERE user_id = ${person} AND status <> 'deleted'`)).length, 0);
    const [{ attendees }] = await rows(sql`SELECT metadata->'attendees' AS attendees FROM events WHERE id = ${event}`);
    assert.equal(attendees.find((one: { email: string }) => one.email === `${person}@test.invalid`).responseStatus, 'accepted');
    await ws.run(sql`DELETE FROM workflow_runs WHERE rule_id = ${id}`);
  });
}
