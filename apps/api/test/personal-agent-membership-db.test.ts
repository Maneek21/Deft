/**
 * The workspace account behind someone's personal agent. Only the agent's
 * current owner changes its role or teams, removes it, or deletes a skill it
 * has installed, and only when they could do the same to a shared agent.
 * Everyone else, the workspace owner included, may stop it: pause it. A shared
 * agent keeps the ordinary admin rules, which every test here also checks.
 *
 *   pnpm --filter @deft/api test test/personal-agent-membership-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import type { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Agent = Awaited<ReturnType<Workspace['agent']>>;

let ws: Workspace;
let routes: Array<[string, Hono<any, any, any>]>;
let closeDb: () => Promise<void>;
let olive = '', maya = '', dana = '', omar = '';

const rows = async <T>(query: SQL) => (await ws.run(query)).rows as T[];

async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rows<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `membership-${userId}` } as never);
    await next();
  });
  for (const [at, route] of routes) app.route(`/api/${at}`, route);
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, json: (text ? JSON.parse(text) : null) as any };
}

/** An agent on its owner's own Claude Code or Codex, or one a shared runtime hands to its owner's own program. */
async function personalAgent(name: string, owner: string, kind: 'claude_code' | 'codex' | 'program' = 'codex') {
  const agent = await ws.agent(name, owner, { preset: 'workspace' });
  if (kind === 'program') {
    await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, protocol_version, status, last_seen_at, metadata)
      VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'codex', '2', 'connected', now(), '{"runtime_capabilities":["personal_program_v1"]}')`);
  } else {
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE id = ${agent.id}`);
  }
  return agent;
}
const membership = async (agent: Agent) => (await rows<{ role: string; is_active: boolean }>(
  sql`SELECT role, is_active FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${agent.userId}`))[0];
const teamRole = async (teamId: string, agent: Agent) => (await rows<{ role: string }>(
  sql`SELECT role FROM team_members WHERE team_id = ${teamId} AND user_id = ${agent.userId}`))[0]?.role ?? null;
const teamLead = async (teamId: string) => (await rows<{ lead_user_id: string | null }>(sql`SELECT lead_user_id FROM teams WHERE id = ${teamId}`))[0]!.lead_user_id;

before(async () => {
  if (options.skip) return;
  const [{ createAgentAccessWorkspace: create }, { memberRoutes }, { teamRoutes }, { skillsRoutes }, { agentEmployeeRoutes }] = await Promise.all([
    import('./fixtures/agent-access-workspace.js'), import('../src/routes/members.js'), import('../src/routes/teams.js'),
    import('../src/routes/skills.js'), import('../src/routes/agent-employees.js'),
  ]);
  ({ closeDb } = await import('../src/lib/db.js'));
  routes = [['members', memberRoutes], ['teams', teamRoutes], ['skills', skillsRoutes], ['agent-employees', agentEmployeeRoutes]];
  ws = await create('Personal agent membership');
  olive = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
  dana = await ws.person('Dana', 'admin');
  omar = await ws.person('Omar');
});
after(async () => {
  if (!ws) return;
  await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await ws.run(sql`DELETE FROM skills WHERE org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM org_member_privilege_history WHERE org_id = ${ws.orgId}`);
  await ws.drop();
  await closeDb();
});

test('only its owner changes the role of a personal agent', options, async () => {
  for (const kind of ['claude_code', 'codex', 'program'] as const) {
    const agent = await personalAgent('Robin', dana, kind);
    for (const other of [olive, maya]) {
      const refused = await as(other, 'PATCH', `/api/members/${agent.userId}`, { role: 'guest' });
      assert.equal(refused.status, 403, `${kind}: ${JSON.stringify(refused.json)}`);
      assert.equal(refused.json.code, 'FORBIDDEN');
      assert.match(refused.json.error, /^Only the owner of this personal agent can .*pause it/, 'it says what they can do instead');
      assert.deepEqual(await membership(agent), { role: 'member', is_active: true }, 'nothing changed');
    }
    assert.equal((await as(dana, 'PATCH', `/api/members/${agent.userId}`, { role: 'guest' })).status, 200, `${kind}: its owner, an admin, can`);
    assert.equal((await membership(agent))?.role, 'guest');
  }
});

test('only its owner removes a personal agent from the workspace', options, async () => {
  const agent = await personalAgent('Wren', dana);
  for (const other of [olive, maya]) {
    const refused = await as(other, 'DELETE', `/api/members/${agent.userId}`, {});
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
    assert.match(refused.json.error, /pause it/);
    assert.deepEqual(await membership(agent), { role: 'member', is_active: true }, 'nothing changed');
  }
  assert.equal((await as(maya, 'POST', `/api/agent-employees/${agent.id}/pause`, {})).status, 200, 'and pausing it, as the sentence says, works');
  const removed = await as(dana, 'DELETE', `/api/members/${agent.userId}`, {});
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal((await membership(agent))?.is_active, false);
});

test('owning an agent gives no right a person would not have over a shared agent', options, async () => {
  const agent = await personalAgent('Finch', omar);
  assert.equal((await as(omar, 'PATCH', `/api/members/${agent.userId}`, { role: 'guest' })).status, 403, 'a member manages no memberships');
  assert.equal((await as(omar, 'DELETE', `/api/members/${agent.userId}`, {})).status, 403);
  // An agent that is or was an admin is the workspace owner’s alone, and a personal one its own owner’s: nobody is both here.
  const senior = await personalAgent('Heron', dana);
  await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${senior.userId}`);
  for (const other of [olive, maya, dana]) {
    assert.equal((await as(other, 'PATCH', `/api/members/${senior.userId}`, { role: 'member' })).status, 403);
  }
  assert.equal((await membership(senior))?.role, 'admin');
});

test('a personal agent whose owner left is taken over or paused, not changed', options, async () => {
  const former = await ws.person('Former', 'admin');
  const agent = await personalAgent('Lark', former);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb WHERE id = ${agent.id}`);
  for (const [method, body] of [['PATCH', { role: 'guest' }], ['DELETE', {}]] as const) {
    const refused = await as(olive, method, `/api/members/${agent.userId}`, body);
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
    assert.match(refused.json.error, /take it over/i);
  }
  assert.deepEqual(await membership(agent), { role: 'member', is_active: true });
});

test('a shared agent keeps the ordinary rules: an admin changes and removes it', options, async () => {
  const agent = await ws.agent('Scout', dana, { preset: 'private' });
  assert.equal((await as(maya, 'PATCH', `/api/members/${agent.userId}`, { role: 'guest' })).status, 200);
  assert.equal((await membership(agent))?.role, 'guest');
  assert.equal((await as(maya, 'DELETE', `/api/members/${agent.userId}`, {})).status, 200);
  assert.equal((await membership(agent))?.is_active, false);
  const person = await ws.person('Pat');
  assert.equal((await as(maya, 'PATCH', `/api/members/${person}`, { role: 'guest' })).status, 200, 'and a person is unchanged');
});

test('removing someone never hands their work to another person’s agent', options, async () => {
  const leaver = await ws.person('Leaver');
  const taskId = await ws.task(olive, { assigneeId: leaver });
  const robin = await personalAgent('Robin', dana);
  const refused = await as(maya, 'DELETE', `/api/members/${leaver}`, { replacement_user_id: robin.userId, personal_drive: 'freeze' });
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(refused.json.error, 'Only the owner of this personal agent can give it the work of someone who leaves. Choose someone else.');
  assert.equal((await rows<{ is_active: boolean }>(sql`SELECT is_active FROM org_members WHERE user_id = ${leaver}`))[0]!.is_active, true, 'the removal did not happen');
  assert.equal((await rows<{ assignee_id: string }>(sql`SELECT assignee_id FROM tasks WHERE id = ${taskId}`))[0]!.assignee_id, leaver);

  assert.equal((await as(dana, 'DELETE', `/api/members/${leaver}`, { replacement_user_id: robin.userId, personal_drive: 'freeze' })).status, 200, 'their own agent may take the work');
  assert.equal((await rows<{ assignee_id: string }>(sql`SELECT assignee_id FROM tasks WHERE id = ${taskId}`))[0]!.assignee_id, robin.userId);

  const second = await ws.person('Second');
  const scout = await ws.agent('Scout', dana);
  assert.equal((await as(maya, 'DELETE', `/api/members/${second}`, { replacement_user_id: scout.userId, personal_drive: 'freeze' })).status, 200, 'a shared agent may');
});

test('only its owner puts a personal agent in a team or changes its role there', options, async () => {
  const robin = await personalAgent('Robin', dana), scout = await ws.agent('Scout', dana);
  const teamId = await ws.team([]);
  const refuse = async (actor: string, method: string, path: string, body: unknown) => {
    const refused = await as(actor, method, path, body);
    assert.equal(refused.status, 403, `${method} ${path}: ${JSON.stringify(refused.json)}`);
    assert.equal(refused.json.code, 'FORBIDDEN');
    assert.match(refused.json.error, /^Only the owner of this personal agent can .*team/);
  };
  for (const other of [olive, maya]) {
    await refuse(other, 'POST', `/api/teams/${teamId}/members`, { user_id: robin.userId, role: 'member' });
    await refuse(other, 'PATCH', `/api/teams/${teamId}`, { lead_user_id: robin.userId });
    for (const body of [{ member_ids: [omar, robin.userId] }, { lead_user_id: robin.userId }]) {
      const name = `Refused ${randomUUID().slice(0, 8)}`;
      await refuse(other, 'POST', '/api/teams', { name, ...body });
      assert.equal((await rows(sql`SELECT 1 FROM teams WHERE org_id = ${ws.orgId} AND name = ${name}`)).length, 0, 'no half-made team');
    }
  }
  assert.equal(await teamRole(teamId, robin), null);
  assert.equal(await teamLead(teamId), null);

  assert.equal((await as(dana, 'POST', `/api/teams/${teamId}/members`, { user_id: robin.userId, role: 'viewer' })).status, 201);
  await refuse(maya, 'PATCH', `/api/teams/${teamId}/members/${robin.userId}`, { role: 'lead' });
  await refuse(maya, 'POST', `/api/teams/${teamId}/members`, { user_id: robin.userId, role: 'lead' });
  assert.equal(await teamRole(teamId, robin), 'viewer');
  assert.equal((await as(dana, 'PATCH', `/api/teams/${teamId}/members/${robin.userId}`, { role: 'member' })).status, 200);
  assert.equal((await as(maya, 'DELETE', `/api/teams/${teamId}/members/${robin.userId}`)).status, 200, 'a team may always let it go: that only takes access away');
  assert.equal(await teamRole(teamId, robin), null);
  assert.equal((await as(dana, 'POST', '/api/teams', { name: `Mine ${randomUUID().slice(0, 8)}`, member_ids: [robin.userId] })).status, 201);

  assert.equal((await as(maya, 'POST', `/api/teams/${teamId}/members`, { user_id: scout.userId, role: 'member' })).status, 201, 'a shared agent joins as before');
  assert.equal((await as(maya, 'PATCH', `/api/teams/${teamId}/members/${scout.userId}`, { role: 'lead' })).status, 200);
  assert.equal((await as(maya, 'PATCH', `/api/teams/${teamId}`, { lead_user_id: omar })).status, 200, 'and so does a person');
});

test('a skill installed on a personal agent is changed and deleted only by that agent’s owner', options, async () => {
  const skill = async (...installedOn: Agent[]) => {
    const id = randomUUID();
    await ws.run(sql`INSERT INTO skills (id, name, slug, source, org_id, agent_config) VALUES (${id}, 'Weekly report', ${`weekly-${id}`}, 'org', ${ws.orgId}, '{}'::jsonb)`);
    for (const agent of installedOn) {
      await ws.run(sql`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version) VALUES (${agent.id}, ${id}, '1.0.0')`);
    }
    return id;
  };
  const deleted = async (id: string) => (await rows<{ is_deleted: boolean }>(sql`SELECT is_deleted FROM skills WHERE id = ${id}`))[0]!.is_deleted;
  const robin = await personalAgent('Robin', omar), scout = await ws.agent('Scout', dana);

  const installed = await skill(scout, robin);
  const attempts = [['DELETE', undefined, 'delete'], ['PATCH', { name: 'Renamed' }, 'change'], ['PATCH', { agent_config: { triggers: ['member.joined'] } }, 'change']] as const;
  for (const other of [olive, maya, dana]) {
    for (const [method, body, act] of attempts) {
      const refused = await as(other, method, `/api/skills/${installed}`, body);
      assert.equal(refused.status, 403, JSON.stringify(refused.json));
      assert.deepEqual(refused.json, { error: `This skill is installed on someone’s personal agent. Only that agent’s owner can ${act} it.`, code: 'FORBIDDEN' });
    }
    assert.equal(await deleted(installed), false);
  }
  const orphan = await personalAgent('Lark', omar), held = await skill(orphan);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb WHERE id = ${orphan.id}`);
  for (const [method, body] of attempts) {
    const refused = await as(maya, method, `/api/skills/${held}`, body);
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.deepEqual(refused.json, { error: 'This skill is installed on an agent whose owner has left. An owner or admin of the workspace has to take that agent over first.', code: 'OWNER_LEFT' });
  }
  assert.equal((await as(omar, 'PATCH', `/api/skills/${installed}`, { name: 'Monthly report' })).status, 200, 'its owner, an ordinary member, can');
  await ws.run(sql`UPDATE agent_employees SET is_active = false WHERE id = ${robin.id}`);
  assert.equal((await as(maya, 'DELETE', `/api/skills/${installed}`)).status, 403, 'a paused agent keeps its skills');
  assert.equal((await as(omar, 'DELETE', `/api/skills/${installed}`)).status, 200, 'its owner, an ordinary member, can');
  assert.equal(await deleted(installed), true);

  for (const [what, id] of [['on no agent', await skill()], ['on a shared agent', await skill(scout)]] as const) {
    assert.equal((await as(omar, 'DELETE', `/api/skills/${id}`)).status, 200, `a skill ${what} is deleted as before`);
    assert.equal(await deleted(id), true);
  }
  const senior = await ws.agent('Heron', dana);
  await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${senior.userId}`);
  assert.equal((await as(omar, 'DELETE', `/api/skills/${await skill(senior)}`)).status, 200, 'on a shared agent that is an admin too');
  const former = await personalAgent('Lark', omar);
  const left = await skill(former);
  await ws.run(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${former.id}`);
  assert.equal((await as(maya, 'DELETE', `/api/skills/${left}`)).status, 200, 'a deleted agent holds nothing back');
  const guest = await ws.person('Gus', 'guest');
  assert.equal((await as(guest, 'DELETE', `/api/skills/${await skill()}`)).status, 403);
});
