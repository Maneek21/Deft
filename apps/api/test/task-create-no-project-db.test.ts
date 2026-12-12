import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import pg from 'pg';

import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { closeDb } from '../src/lib/db.js';
import { executeTaskCreate, taskCreate } from '../src/lib/mcp-tools/writes.js';
import type { ToolContext, ToolResult, TrustLevel } from '../src/lib/mcp-tools/types.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A task needs a project. When the workspace has none, the agent is told at
// once and nothing waits for approval: a person is never asked to approve a
// task that cannot be created.

const url = safeTestDatabaseUrl();
const skip = { skip: !url };
const s = randomUUID().slice(0, 8);
const orgId = randomUUID();
const ownerId = randomUUID();
const agentUserId = randomUUID();
const openEmployeeId = randomUUID();
const limitedEmployeeId = randomUUID();
const limitedProjectId = randomUUID();
const projectId = randomUUID();
const spaceId = randomUUID();
const apiKey = randomUUID() + randomUUID();
const NO_PROJECT = 'There is no project to put this task in yet. Ask an owner or admin to create one.';

let client: pg.Client;

function ctx(employeeId: string, trust: TrustLevel): ToolContext {
  return { org_id: orgId, employee_id: employeeId, employee_slug: `helper-${s}`, trust_level: trust };
}
const textOf = (result: ToolResult) => result.content[0]?.text ?? '';
const create = (employeeId: string, trust: TrustLevel, title = 'Order the new badges') =>
  taskCreate({ caller_employee_slug: `helper-${s}`, title }, ctx(employeeId, trust));
async function count(table: 'agent_actions' | 'tasks'): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
  return rows[0].n;
}
async function addProject(id: string, name: string, flags: { archived?: boolean; deleted?: boolean } = {}) {
  await client.query(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, orgId, name, `P${randomUUID().slice(0, 6).toUpperCase()}`, ownerId, flags.archived ?? false, flags.deleted ?? false],
  );
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Made-up studio', `made-up-studio-${s}`]);
  await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up owner',$2,'human',false), ($3,'Made-up helper',$4,'agent',true)`,
    [ownerId, `owner-${s}@example.test`, agentUserId, `helper-${s}@example.test`]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true), ($4,$2,$5,'member',true)`,
    [randomUUID(), orgId, ownerId, randomUUID(), agentUserId]);
  await client.query(`INSERT INTO spaces (id,org_id,name,type,created_by) VALUES ($1,$2,'general','channel',$3)`, [spaceId, orgId, ownerId]);
  await client.query(`INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)`, [randomUUID(), spaceId, ownerId]);
  await client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, project_ids, trust_level, max_daily_actions, created_by, is_active, is_byoa)
     VALUES ($1,$3,$4,'Open helper',$5,'project_manager','test',NULL,'conservative',50,$6,true,true),
            ($2,$3,$4,'Limited helper',$7,'project_manager','test',ARRAY[$8]::text[],'conservative',50,$6,true,true)`,
    [openEmployeeId, limitedEmployeeId, orgId, agentUserId, `open-${s}`, ownerId, `limited-${s}`, limitedProjectId],
  );
  await client.query("INSERT INTO api_keys (id,org_id,name,key_hash,key_prefix,permissions,created_by,rate_limit_per_minute) VALUES ($1,$2,'made-up key',$3,$4,ARRAY['read','write'],$5,1000)",
    [randomUUID(), orgId, await bcrypt.hash(apiKey, 4), apiKey.slice(0, 12), ownerId]);
});

after(async () => {
  await client?.end();
  await closeDb();
});

const legacyCreate = () => {
  const app = new Hono();
  app.route('/mcp', mcpServerRoutes);
  return app.request('/mcp/call', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ tool: 'deft_create_task', params: { title: 'Order the new badges', project_name: 'Operations' } }),
  });
};

test('a workspace without projects: the agent is told at once and nothing waits for approval', skip, async () => {
  for (const trust of ['conservative', 'standard', 'autonomous'] as TrustLevel[]) {
    const result = await create(openEmployeeId, trust);
    assert.equal(result.isError, true, `${trust}: ${textOf(result)}`);
    assert.equal(textOf(result), NO_PROJECT, trust);
  }
  assert.equal(await count('agent_actions'), 0);
  assert.equal(await count('tasks'), 0);
});

test('archived and deleted projects do not count as a place for the task', skip, async () => {
  await addProject(randomUUID(), 'Old archive', { archived: true });
  await addProject(randomUUID(), 'Old bin', { deleted: true });
  const result = await create(openEmployeeId, 'conservative');
  assert.equal(result.isError, true, textOf(result));
  assert.equal(textOf(result), NO_PROJECT);
  assert.equal(await count('agent_actions'), 0);
});

test('the older REST tool gives the same answer and queues nothing', skip, async () => {
  const res = await legacyCreate();
  assert.equal(res.status, 400, await res.clone().text());
  assert.equal((await res.json()).error.message, NO_PROJECT);
  assert.equal(await count('agent_actions'), 0);
});

test('Defty prepares no card and says the same thing', skip, async () => {
  for (const params of [{ title: 'Order the new badges' }, { title: 'Order the new badges', project_name: 'Operations' }]) {
    const resolved = await resolvePendingActionTargets(orgId, ownerId, spaceId, [{ action: 'create_task', params, approval_tier: 'quick' }], 'Create a task to order the new badges');
    assert.deepEqual(resolved.actions, []);
    assert.deepEqual(resolved.warnings, [NO_PROJECT]);
  }
});

test('with a project the task waits for approval, and approving it creates the task', skip, async () => {
  await addProject(projectId, 'Operations');
  const queued = await create(openEmployeeId, 'conservative');
  assert.equal(queued.isError ?? false, false, textOf(queued));
  const { rows } = await client.query(`SELECT id, approval_status FROM agent_actions WHERE org_id = $1`, [orgId]);
  assert.deepEqual(rows.map((row) => row.approval_status), ['pending']);
  await approveAction(rows[0].id, ownerId);
  assert.equal(await count('tasks'), 1);

  const legacy = await legacyCreate();
  assert.equal((await legacy.json()).status, 'pending_approval');
});

test('an agent limited to projects that are gone is told to ask for one it can use', skip, async () => {
  await addProject(limitedProjectId, 'Retired work', { archived: true });
  const before = await count('agent_actions');
  const result = await create(limitedEmployeeId, 'conservative');
  assert.equal(result.isError, true, textOf(result));
  assert.match(textOf(result), /no project this agent can add tasks to/i);
  assert.doesNotMatch(textOf(result), /Operations|Retired/);
  assert.equal(await count('agent_actions'), before);
});

test('the check at approval time stays: a project removed while the task waited is still refused', skip, async () => {
  await client.query(`UPDATE projects SET is_archived = true WHERE org_id = $1`, [orgId]);
  const tasksBefore = await count('tasks');
  const result = await executeTaskCreate({ caller_employee_slug: `helper-${s}`, title: 'Order the new badges' }, ctx(openEmployeeId, 'conservative'));
  assert.equal(result.isError, true);
  assert.match(textOf(result), /no project available in org/);
  assert.equal(await count('tasks'), tasksBefore);
});
