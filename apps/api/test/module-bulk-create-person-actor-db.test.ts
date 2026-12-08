import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { executeActionDirect } from '../src/lib/agent-actions.js';
import { closeDb } from '../src/lib/db.js';
import { MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A bulk create that a person proposed with their own MCP token, and a person
// approved, runs as that person. An app's agent_access setting is for Defty
// and agent employees; it never stood between a person and their own writes.
// Every new app starts with agent_access 'none'.

const databaseUrl = safeTestDatabaseUrl();
const canRun = Boolean(databaseUrl);
after(closeDb);

function payload(result: ToolResult): any {
  return JSON.parse(result.content[0]!.text);
}

type Role = 'owner' | 'member';

async function fixture(client: pg.Client) {
  const suffix = randomUUID().slice(0, 8);
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const employeeUserId = randomUUID();
  const employeeId = randomUUID();
  const employeeSlug = `person-actor-${suffix}`;
  const moduleSlug = `person-actor-${suffix}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Person actor', `person-actor-${suffix}`]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3),($4,$5,$6),($7,$8,$9)', [
    ownerId, 'Made-up owner', `person-actor-owner-${suffix}@example.test`,
    memberId, 'Made-up member', `person-actor-member-${suffix}@example.test`,
    employeeUserId, 'Made-up employee', `person-actor-employee-${suffix}@example.test`,
  ]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role) VALUES
    ($1,$2,$3,'owner'),($4,$2,$5,'member'),($6,$2,$7,'member')`,
  [randomUUID(), orgId, ownerId, randomUUID(), memberId, randomUUID(), employeeUserId]);
  await client.query(`INSERT INTO agent_employees
    (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by)
    VALUES ($1,$2,$3,'Person actor employee',$4,'custom','Test bulk write','autonomous',$5)`,
  [employeeId, orgId, employeeUserId, employeeSlug, ownerId]);
  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installation = await installModuleFromManifest(owner, {
    schema_version: '1', id: `test.deft.${moduleSlug}`, slug: moduleSlug, version: '1.0.0', name: 'Equipment register',
    collections: [{ key: 'assets', name: 'Assets', singular_name: 'Asset',
      fields: [{ key: 'serial', label: 'Serial', type: 'text', required: true }],
      search: { title_field: 'serial', fields: ['serial'] },
      views: [{ key: 'all', name: 'All', type: 'table', fields: ['serial'] }],
    }],
  }, { source: 'sideloaded' });
  const input = (key: string, serials: string[]) => ({
    module_id: installation.module_id,
    collection_key: 'assets',
    expected_manifest_digest: installation.manifest_digest,
    rows: serials.map((serial) => ({ data: { serial: `${serial}-${suffix}` } })),
    idempotency_key: `${key}-${suffix}`,
  });
  const personalCall = async (token: string, name: string, args: Record<string, unknown>) => {
    const app = new Hono();
    app.route('/api/mcp/v1', mcpServerV1Routes);
    const response = await app.request('/api/mcp/v1/tools/call', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, arguments: args }),
    });
    return { status: response.status, body: await response.json() as ToolResult };
  };
  /** The web approve route, as the signed-in person. */
  const approveOnWeb = async (userId: string, role: Role, actionId: string) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, email: `person-actor-${role}-${suffix}@example.test`, org_id: orgId, role } as any);
      await next();
    });
    app.route('/api/agent', agentRoutes);
    const response = await app.request(`/api/agent/actions/${actionId}/approve`, { method: 'POST' });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const serials = async () => (await client.query(
    'SELECT data FROM module_records WHERE org_id = $1 AND is_deleted = false ORDER BY created_at, id', [orgId],
  )).rows.map((row) => String(row.data.serial).replace(`-${suffix}`, ''));
  const action = async (actionId: string) => (await client.query(
    'SELECT approval_status, executed_at, error, result, user_id, agent_employee_id, source FROM agent_actions WHERE id = $1', [actionId],
  )).rows[0];
  const agentAccess = async () => (await client.query(
    'SELECT agent_access FROM module_installations WHERE org_id = $1 AND slug = $2', [orgId, moduleSlug],
  )).rows[0].agent_access as string;
  const employeeCtx: ToolContext = {
    org_id: orgId, employee_id: employeeId, employee_slug: employeeSlug,
    trust_level: 'autonomous', scopes: ['write:modules'],
  };
  return { suffix, orgId, ownerId, memberId, employeeId, employeeSlug, moduleSlug, owner, input, personalCall, approveOnWeb, serials, action, agentAccess, employeeCtx };
}

async function cleanup(client: pg.Client, orgId: string) {
  // Best effort: the test database is disposable, and other tables hang off the org.
  await client.query('DELETE FROM orgs WHERE id = $1', [orgId]).catch(() => undefined);
}

for (const role of ['owner', 'member'] as const) {
  test(`a bulk create a ${role} proposed by MCP and approved on the web makes the records in an app with agent access off`, { skip: !canRun }, async () => {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    let orgId: string | null = null;
    try {
      const f = await fixture(client);
      orgId = f.orgId;
      const userId = role === 'owner' ? f.ownerId : f.memberId;
      // The default for a new app; nobody has turned agent access on.
      assert.equal(await f.agentAccess(), 'none');
      const token = (await issuePersonalMcpToken({
        orgId: f.orgId, userId, name: 'Person actor MCP', scopes: ['write:modules'], createdBy: userId,
      })).raw;

      // The person's own single create works in this app.
      const single = await f.personalCall(token, 'module_record_create', {
        module_id: f.input('single', []).module_id,
        collection_key: 'assets',
        expected_manifest_digest: f.input('single', []).expected_manifest_digest,
        data: { serial: `SINGLE-${f.suffix}` },
        idempotency_key: `single-${f.suffix}`,
      });
      assert.equal(single.body.isError, false, single.body.content[0]?.text);
      assert.deepEqual(await f.serials(), ['SINGLE']);

      // Their bulk create waits for approval, and makes nothing yet.
      const proposal = await f.personalCall(token, 'module_record_bulk_create', f.input('bulk', ['ROW1', 'ROW2']));
      assert.equal(proposal.body.isError, false, proposal.body.content[0]?.text);
      const pending = payload(proposal.body);
      assert.equal(pending.status, 'pending_approval');
      assert.deepEqual(await f.serials(), ['SINGLE']);
      const stored = await f.action(pending.action_id);
      assert.deepEqual([stored.user_id, stored.agent_employee_id, stored.source], [userId, null, 'mcp']);

      // The same person approves it with their own sign-in.
      const approved = await f.approveOnWeb(userId, role, pending.action_id);
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.notEqual(approved.body.status, 'pending', JSON.stringify(approved.body));
      assert.equal(approved.body.error, undefined, JSON.stringify(approved.body));
      assert.deepEqual(await f.serials(), ['SINGLE', 'ROW1', 'ROW2']);
      const done = await f.action(pending.action_id);
      assert.equal(done.approval_status, 'approved');
      assert.notEqual(done.executed_at, null);
      assert.equal(done.error, null);
      assert.equal(done.result.status, 'completed');
      assert.equal(done.result.created, 2);
      // The records are the person's: created by them.
      const creators = await client.query(
        'SELECT DISTINCT created_by_actor_type, created_by_actor_id FROM module_records WHERE org_id = $1 AND is_deleted = false', [f.orgId],
      );
      assert.deepEqual(creators.rows, [{ created_by_actor_type: 'human', created_by_actor_id: userId }]);
      // Agent access is still off: approving a person's import did not open the app to agents.
      assert.equal(await f.agentAccess(), 'none');
    } finally {
      if (orgId) await cleanup(client, orgId);
      await client.end();
    }
  });
}

test('agent access still decides Defty\'s and an agent employee\'s bulk creates, whoever approves them', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let orgId: string | null = null;
  try {
    const f = await fixture(client);
    orgId = f.orgId;
    assert.equal(await f.agentAccess(), 'none');

    // With agent access off, neither can even propose one.
    await assert.rejects(
      () => executeActionDirect('module_record_bulk_create', f.input('defty-off', ['DEFTY']), f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' }),
      /Agent access is not turned on for this app/,
    );
    const employeeOff = await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!(
      { ...f.input('employee-off', ['EMPLOYEE']), caller_employee_slug: f.employeeSlug }, f.employeeCtx,
    );
    assert.equal(employeeOff.isError, true);
    assert.match(employeeOff.content[0]!.text, /Agent access is not turned on for this app/);
    // A model cannot make itself a person by sending the marker.
    await assert.rejects(
      () => executeActionDirect('module_record_bulk_create', {
        ...f.input('defty-spoof', ['SPOOF']),
        __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: 'model-supplied' },
      }, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' }),
      /Agent access is not turned on for this app/,
    );
    assert.equal((await client.query('SELECT count(*)::int AS count FROM agent_actions WHERE org_id = $1', [f.orgId])).rows[0].count, 0);

    // Proposed while agents could write, approved by a person after agent access was turned off: still refused.
    await updateModuleInstallation(f.owner, f.moduleSlug, { agent_access: 'write' });
    const defty = await executeActionDirect('module_record_bulk_create', f.input('defty-queued', ['DEFTY']), f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    assert.equal(defty.requiresApproval, true);
    const employee = payload(await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!(
      { ...f.input('employee-queued', ['EMPLOYEE']), caller_employee_slug: f.employeeSlug }, f.employeeCtx,
    ));
    assert.equal(employee.status, 'queued_for_approval');
    await updateModuleInstallation(f.owner, f.moduleSlug, { agent_access: 'none' });
    for (const actionId of [defty.actionId, employee.approval_id as string]) {
      const answer = await f.approveOnWeb(f.ownerId, 'owner', actionId);
      assert.notEqual(answer.body.status, 'approved', JSON.stringify(answer.body));
      const row = await f.action(actionId);
      assert.notEqual(row.result?.status, 'completed', JSON.stringify(row));
    }
    assert.deepEqual(await f.serials(), []);
  } finally {
    if (orgId) await cleanup(client, orgId);
    await client.end();
  }
});
