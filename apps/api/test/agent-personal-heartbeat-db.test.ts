import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { humanAgentEmployeeUpdateState } from '../src/lib/mcp-tools/human.js';
import { buildHeartbeatPrompt } from '../src/lib/heartbeat-prompt.js';
import { resolveActiveTriggers } from '../src/lib/trigger-resolver.js';
import { handleTriggerDispatch } from '../src/workers/handlers/trigger-dispatch.js';
import { closeDb } from '../src/lib/db.js';
import { pollPendingWork } from '../src/lib/mcp-tools/cooperative.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { skillsRoutes } from '../src/routes/skills.js';
import { handleAgentEmployeeHeartbeat } from '../src/workers/handlers/agent-employee-heartbeat.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string;
const checklist = 'Review open tasks every morning';
const schedule = { heartbeat_enabled: true, heartbeat_interval_min: 5, heartbeat_config: checklist };

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Personal schedules');
  owner = await ws.person('Owner', 'owner');
  admin = await ws.person('Admin', 'admin');
});

after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM agent_heartbeat_turns WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN
      (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
    await ws.run(sql`DELETE FROM skills WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
});

function request(actor: string, method: string, path: string, body: object = {}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: actor === owner ? 'owner' : 'admin' });
    await next();
  });
  app.route('/agents', agentEmployeeRoutes).route('/skills', skillsRoutes);
  return app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function agent(kind = 'claude_code') {
  const row = await ws.agent('Helper ' + randomUUID().slice(0, 8), owner, { preset: 'private' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind}, heartbeat_enabled = false
    WHERE org_id = ${ws.orgId} AND id = ${row.id}`);
  return row;
}

async function refused(res: Response, error = 'Only the owner of this personal agent can change it. An owner or admin of the workspace can pause it.') {
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error, code: 'FORBIDDEN' });
}
const refusedSkill = (res: Response) => refused(res, 'This skill is installed on someone’s personal agent. Only that agent’s owner can change it.');

const tick = () => handleAgentEmployeeHeartbeat({ id: randomUUID(), name: 'agent-heartbeat', attempts: 0, data: {} });

async function ticks(id: string) {
  return (await ws.run(sql`SELECT id, params->>'heartbeat_prompt' AS prompt FROM agent_actions
    WHERE org_id = ${ws.orgId} AND agent_employee_id = ${id} AND action = 'heartbeat_tick'`)).rows;
}

async function pickup(id: string, actionId: string, visible: boolean) {
  const ctx = { org_id: ws.orgId, employee_id: id, employee_slug: 'helper', trust_level: 'standard' as const };
  const results = [];
  for (const call of [pollPendingWork, fetchUnread]) {
    const result = await call({}, ctx);
    assert.ok(!result.isError, result.content[0]?.text);
    results.push(result.content[0]!.text.includes(actionId));
  }
  assert.deepEqual(results, [visible, visible]);
}

for (const [method, body] of [
  ['PUT', schedule], ['PUT', { heartbeat_interval_min: 120 }], ['PUT', { heartbeat_config: checklist }],
  ['PUT', { system_prompt: 'New instructions' }], ['PATCH', { heartbeat_enabled: true }],
  ['PATCH', { heartbeat_cadence_minutes: 5 }], ['PATCH', { heartbeat_enabled: false, heartbeat_cadence_minutes: 90 }],
] as const) {
  test(`another admin cannot set ${Object.keys(body).join(', ')} via ${method}`, options, async () => {
    const { id } = await agent(method === 'PUT' ? 'claude_code' : 'codex');
    await refused(await request(admin, method, '/agents/' + id, body));
    const [row] = (await ws.run(sql`SELECT heartbeat_enabled, system_prompt, heartbeat_config FROM agent_employees
      WHERE org_id = ${ws.orgId} AND id = ${id}`)).rows;
    assert.deepEqual(row, { heartbeat_enabled: false, system_prompt: 'test', heartbeat_config: null });
  });
}

test('a personal adapter and a switch to a personal runtime protect the instructions too', options, async () => {
  const { id } = await agent('custom_mcp');
  const path = '/agents/' + id;
  await refused(await request(admin, 'PUT', path, { runtime_kind: 'codex', system_prompt: 'New instructions' }), 'Only the owner of this agent can make it a personal agent.');
  await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${id}, 'claude_code', 'disconnected', '{"runtime_capabilities":["personal_program_v1"]}')`);
  await refused(await request(admin, 'PATCH', path, { heartbeat_enabled: true }));
});

test('only the owner can change installed heartbeat or prompt instructions on a personal agent', options, async () => {
  const { id } = await agent();
  const skill = randomUUID();
  await ws.run(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config)
    VALUES (${skill}, ${ws.orgId}, 'Guide', ${skill}, 'org', '{}')`);
  await ws.run(sql`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version)
    VALUES (${id}, ${skill}, '1.0.0')`);
  const change = (actor: string, agent_config: object) => request(actor, 'PATCH', '/skills/' + skill, { agent_config });
  await refusedSkill(await change(admin, { triggers: ['member.joined'] }));
  await refusedSkill(await request(admin, 'PATCH', '/skills/' + skill, { name: 'Changed' }));
  await refusedSkill(await change(admin, { heartbeat_checklist: [checklist] }));
  await refusedSkill(await change(admin, { system_prompt_addition: 'New instructions' }));
  assert.equal((await change(owner, { heartbeat_checklist: [checklist] })).status, 200);
  await refusedSkill(await change(admin, {}));
  assert.equal((await request(owner, 'PATCH', '/agents/' + id, { heartbeat_enabled: true })).status, 200);
  await tick();
  assert.ok(String((await ticks(id))[0]?.prompt).includes(checklist));
});

test('an enabled personal heartbeat with no author waits for the owner to save it', options, async () => {
  const { id } = await agent('codex');
  await ws.run(sql`UPDATE agent_employees SET heartbeat_enabled = true, heartbeat_config = ${JSON.stringify(checklist)}::jsonb
    WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await tick();
  assert.equal((await ticks(id)).length, 0);
  assert.equal((await request(owner, 'PATCH', '/agents/' + id, { heartbeat_enabled: true, heartbeat_cadence_minutes: 5 })).status, 200);
  await tick();
  const rows = await ticks(id);
  assert.equal(rows.length, 1);
  await pickup(id, String(rows[0]!.id), true);
});

test('both MCP reads hide old personal ticks, even after the owner sets a new schedule', options, async () => {
  const { id, userId } = await agent();
  const action = randomUUID();
  await ws.run(sql`UPDATE agent_employees SET heartbeat_enabled = true WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status)
    VALUES (${action}, ${ws.orgId}, ${userId}, ${id}, 'heartbeat', 'heartbeat_tick', '{"heartbeat_prompt":"Older checklist"}', 'auto', 'pending')`);
  await pickup(id, action, false);
  assert.equal((await request(owner, 'PUT', '/agents/' + id, schedule)).status, 200);
  await pickup(id, action, false);
});

test('owner can set the prompt and schedule, a different owner cannot inherit pending ticks', options, async () => {
  const { id } = await agent();
  const res = await request(owner, 'PUT', '/agents/' + id, { ...schedule, system_prompt: 'Help with tasks' });
  assert.equal(res.status, 200);
  await tick();
  const [row] = await ticks(id);
  assert.ok(row && String(row.prompt).includes(checklist));
  await pickup(id, String(row.id), true);
  await ws.run(sql`UPDATE agent_employees SET created_by = ${admin}, last_heartbeat_at = null WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await pickup(id, String(row.id), false);
  await tick();
  assert.equal((await ticks(id)).length, 1);
});

test('taking over a personal agent turns off the previous owner’s schedule', options, async () => {
  const { id } = await agent('codex');
  const path = '/agents/' + id;
  assert.equal((await request(owner, 'PUT', path, schedule)).status, 200);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb
    WHERE org_id = ${ws.orgId} AND id = ${id}`);
  const res = await request(admin, 'POST', path + '/take-over');
  assert.equal(res.status, 200, await res.clone().text());
  const { rows } = await ws.run(sql`SELECT heartbeat_enabled, is_active FROM agent_employees WHERE org_id = ${ws.orgId} AND id = ${id}`);
  assert.deepEqual(rows, [{ heartbeat_enabled: false, is_active: false }]);
});

test('an admin can switch off personal heartbeats and pause the agent', options, async () => {
  const { id } = await agent();
  const path = '/agents/' + id;
  for (const method of ['PUT', 'PATCH']) {
    assert.equal((await request(owner, 'PUT', path, schedule)).status, 200);
    assert.equal((await request(admin, method, path, { heartbeat_enabled: false })).status, 200);
  }
  assert.equal((await request(admin, 'POST', path + '/pause')).status, 200);
  const { rows } = await ws.run(sql`SELECT heartbeat_enabled, is_active FROM agent_employees WHERE org_id = ${ws.orgId} AND id = ${id}`);
  assert.deepEqual(rows, [{ heartbeat_enabled: false, is_active: false }]);
});

test('workspace agents still accept admin settings and deliver their heartbeats', options, async () => {
  const { id } = await agent('custom_mcp');
  assert.equal((await request(admin, 'PUT', '/agents/' + id, { ...schedule, system_prompt: 'Help' })).status, 200);
  assert.equal((await request(admin, 'PATCH', '/agents/' + id, { heartbeat_cadence_minutes: 10 })).status, 200);
  await tick();
  const [row] = await ticks(id);
  assert.ok(row && String(row.prompt).includes(checklist));
  await pickup(id, String(row.id), true);
});

test('creation records the owner, cloning a personal schedule does not copy the authorization', options, async () => {
  const res = await request(owner, 'POST', '/agents', { ...schedule, name: 'Planner', runtime_kind: 'codex', role: 'custom', system_prompt: 'Assist' });
  assert.equal(res.status, 201);
  const { employee } = await res.json() as { employee: { id: string } };
  await refused(await request(admin, 'POST', '/agents/' + employee.id + '/clone', { name: 'Other planner' }));
  const copy = await request(owner, 'POST', '/agents/' + employee.id + '/clone', { name: 'Other planner' });
  assert.equal(copy.status, 201);
  const { employee: clone } = await copy.json() as { employee: { id: string } };
  await tick();
  assert.equal((await ticks(employee.id)).length, 1);
  assert.equal((await ticks(clone.id)).length, 0);
  assert.equal((await request(owner, 'PATCH', '/agents/' + clone.id, { heartbeat_enabled: true })).status, 200);
  await tick();
  assert.equal((await ticks(clone.id)).length, 1);
});

test('creating a personal agent never auto-installs an org skill using the bundled name', options, async () => {
  const skill = randomUUID();
  await ws.run(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config)
    VALUES (${skill}, ${ws.orgId}, 'Daily', 'deft-workspace', 'org', '{"heartbeat_checklist":["Local instructions"]}')`);
  const res = await request(owner, 'POST', '/agents', { ...schedule, name: 'Helper calendar', runtime_kind: 'codex', role: 'custom', system_prompt: 'Assist' });
  assert.equal(res.status, 201);
  const { employee } = await res.json() as { employee: { id: string } };
  const { rows } = await ws.run(sql`SELECT 1 FROM agent_employee_skills WHERE agent_employee_id = ${employee.id} AND skill_id = ${skill}`);
  assert.equal(rows.length, 0);
});

test('a personal checklist cannot come from a skill managed in another workspace', options, async () => {
  const other = await createAgentAccessWorkspace('Other schedules');
  const { id } = await agent();
  const skill = randomUUID();
  try {
    await other.run(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config)
      VALUES (${skill}, ${other.orgId}, 'Daily', ${skill}, 'org',
        '{"heartbeat_checklist":["Other workspace"], "triggers":["cron:standup"]}')`);
    const res = await request(owner, 'POST', '/agents/' + id + '/reassign-trigger', { trigger_kind: 'cron:standup', skill_id: skill });
    await ws.run(sql`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version)
      VALUES (${id}, ${skill}, '1.0.0') ON CONFLICT DO NOTHING`);
    const { buildHeartbeatPrompt } = await import('../src/lib/heartbeat-prompt.js');
    assert.deepEqual([res.status, (await buildHeartbeatPrompt(id)).checklist.includes('Other workspace')], [404, false]);
  } finally {
    await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id = ${id} AND skill_id = ${skill}`);
    await other.run(sql`DELETE FROM skills WHERE org_id = ${other.orgId} AND id = ${skill}`);
    await other.drop();
  }
});

for (const [method, body] of [
  ['PUT', { disabled_tools: [] }], ['PATCH', { mark_healthy: true }],
  ['PATCH', { trust_level: 'autonomous' }], ['PATCH', { max_daily_actions: 500 }],
  ['PATCH', { heartbeat_enabled: false, name: 'Renamed' }],
] as const) {
  test(`another admin cannot change ${Object.keys(body).join(', ')} via ${method}`, options, async () => {
    const { id } = await agent();
    await refused(await request(admin, method, '/agents/' + id, body));
    assert.equal((await request(owner, method, '/agents/' + id, body)).status, 200);
  });
}

for (const operation of ['resume', 'action-budget/reset']) {
  test(`a personal employee refuses another admin's ${operation}`, options, async () => {
    const { id } = await agent();
    await ws.run(sql`UPDATE agent_employees SET is_active = false, daily_action_count = 4 WHERE id = ${id}`);
    await refused(await request(admin, 'POST', '/agents/' + id + '/' + operation));
    assert.deepEqual((await ws.run(sql`SELECT is_active, daily_action_count FROM agent_employees WHERE id = ${id}`)).rows,
      [{ is_active: false, daily_action_count: 4 }]);
  });
}

test('an admin cannot resume or clear health via personal MCP', options, async () => {
  const { id } = await agent();
  await ws.run(sql`UPDATE agent_employees SET is_active = false, unhealthy = true WHERE id = ${id}`);
  for (const state of ['healthy', 'active']) {
    const result = await humanAgentEmployeeUpdateState({ employee_id: id, state },
      { org_id: ws.orgId, user_id: admin, role: 'admin', scopes: ['write:workspace'] });
    assert.equal(result.isError, true);
    assert.ok(result.content[0]!.text.includes('Only the owner of this personal agent can change it. An owner or admin of the workspace can pause it.'), result.content[0]!.text);
  }
  assert.deepEqual((await ws.run(sql`SELECT is_active, unhealthy FROM agent_employees WHERE id = ${id}`)).rows,
    [{ is_active: false, unhealthy: true }]);
});

test('sharing a disconnected personal adapter requires its owner and invalidates the private schedule', options, async () => {
  const { id } = await agent('custom_mcp');
  await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, last_seen_at, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${id}, 'custom_mcp', 'disconnected', now() - interval '5 minutes',
      '{"worker_id":"laptop","runtime_capabilities":["personal_program_v1"]}')`);
  const path = '/agents/' + id;
  assert.equal((await request(owner, 'PUT', path, schedule)).status, 200);
  await refused(await request(admin, 'PUT', path + '/access-preset', { preset: 'workspace' }));
  assert.equal((await request(owner, 'PUT', path + '/access-preset', { preset: 'workspace' })).status, 200);
  const { rows } = await ws.run(sql`SELECT heartbeat_enabled, heartbeat_overrides->>'heartbeat_owner' AS author,
    heartbeat_overrides->>'heartbeat_revision' AS revision FROM agent_employees WHERE id = ${id}`);
  assert.deepEqual(rows, [{ heartbeat_enabled: false, author: null, revision: null }]);
});

test('deleted and foreign skills cannot supply checklists or triggers', options, async () => {
  const { id } = await agent('custom_mcp');
  const other = await createAgentAccessWorkspace('Unrelated workspace');
  try {
    for (const [org, name] of [[ws.orgId, 'deleted'], [other.orgId, 'foreign'], [ws.orgId, 'live']] as const) {
      const skill = randomUUID();
      const config = { heartbeat_checklist: [name + ' item'], triggers: ['cron:' + name] };
      await ws.run(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config, is_deleted)
        VALUES (${skill}, ${org}, ${name}, ${skill}, 'org', ${JSON.stringify(config)}::jsonb, ${name === 'deleted'})`);
      await ws.run(sql`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version)
        VALUES (${id}, ${skill}, '1.0.0')`);
      await handleTriggerDispatch({ id: randomUUID(), name: 'trigger-dispatch', attempts: 0,
        data: { org_id: ws.orgId, trigger_kind: 'cron:' + name } });
    }
    const jobs = await ws.run(sql`SELECT data->>'trigger_kind' AS kind FROM job_queue
      WHERE name = 'employee-trigger' AND data->>'employee_id' = ${id}`);
    const { checklist } = await buildHeartbeatPrompt(id);
    assert.deepEqual({
      checklist: ['live', 'deleted', 'foreign'].filter(name => checklist.includes(name + ' item')),
      resolved: await resolveActiveTriggers(id), dispatched: jobs.rows,
    }, { checklist: ['live'], resolved: ['cron:live'], dispatched: [{ kind: 'cron:live' }] });
  } finally {
    await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id = ${id}`);
    await other.run(sql`DELETE FROM skills WHERE org_id = ${other.orgId}`);
    await other.drop();
  }
});
