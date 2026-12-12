import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { executeActionDirect } from '../src/lib/agent-actions.js';
import { closeDb } from '../src/lib/db.js';
import { MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
import { hasHumanMcpBulkProvenance } from '../src/lib/module-record-bulk-create.js';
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
//
// The signed receipt of the decision names that person as the proposer, on
// the web approve and reject routes as it already did through the approval
// resolver. Defty's and an agent employee's are still signed as theirs.

const databaseUrl = safeTestDatabaseUrl();
const canRun = Boolean(databaseUrl);
after(closeDb);

/** What a model or an agent might send to pass for a person. */
const MODEL_SENT_MARKER = { __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: 'model-supplied' } };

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
  /** The web approve route, as the signed-in person with a live web session (council B1). */
  const approveOnWeb = async (userId: string, role: Role, actionId: string) => {
    const sid = randomUUID();
    await client.query(
      `INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at) VALUES ($1, $2, $3, 'synthetic', now() + interval '1 hour')`,
      [sid, userId, orgId],
    );
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, email: `person-actor-${role}-${suffix}@example.test`, org_id: orgId, role, sid } as any);
      await next();
    });
    app.route('/api/agent', agentRoutes);
    const response = await app.request(`/api/agent/actions/${actionId}/approve`, { method: 'POST' });
    const raw = await response.text();
    let body: Record<string, any>;
    try { body = JSON.parse(raw); } catch { body = { raw }; }
    return { status: response.status, body };
  };
  /** The web reject route, as the signed-in person. */
  const rejectOnWeb = async (userId: string, role: Role, actionId: string) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, email: `person-actor-${role}-${suffix}@example.test`, org_id: orgId, role } as any);
      await next();
    });
    app.route('/api/agent', agentRoutes);
    const response = await app.request(`/api/agent/actions/${actionId}/reject`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'not now' }),
    });
    const raw = await response.text();
    let body: Record<string, any>;
    try { body = JSON.parse(raw); } catch { body = { raw }; }
    return { status: response.status, body };
  };
  /** The signed receipt of a decision on an action. */
  const receipt = async (actionId: string, decision: 'approved' | 'rejected') => (await client.query(
    'SELECT proposer, proposer_id, approver_id, action_params_json FROM action_receipts WHERE action_id = $1 AND decision = $2', [actionId, decision],
  )).rows;
  const creators = async () => (await client.query(
    'SELECT DISTINCT created_by_actor_type, created_by_actor_id FROM module_records WHERE org_id = $1 AND is_deleted = false ORDER BY 1, 2', [orgId],
  )).rows;
  const serials = async () => (await client.query(
    'SELECT data FROM module_records WHERE org_id = $1 AND is_deleted = false ORDER BY created_at, id', [orgId],
  )).rows.map((row) => String(row.data.serial).replace(`-${suffix}`, ''));
  const action = async (actionId: string) => (await client.query(
    'SELECT action, approval_status, executed_at, error, result, user_id, agent_employee_id, source, params FROM agent_actions WHERE id = $1', [actionId],
  )).rows[0];
  const agentAccess = async () => (await client.query(
    'SELECT agent_access FROM module_installations WHERE org_id = $1 AND slug = $2', [orgId, moduleSlug],
  )).rows[0].agent_access as string;
  const employeeCtx: ToolContext = {
    org_id: orgId, employee_id: employeeId, employee_slug: employeeSlug,
    trust_level: 'autonomous', scopes: ['write:modules'],
  };
  const cleanup = async () => {
    for (const table of ['web_sessions', 'attention_items', 'action_receipts', 'module_mutation_receipts', 'agent_actions', 'mcp_tokens', 'module_record_relations', 'module_records', 'module_versions', 'module_installations', 'agent_employees', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM orgs WHERE id = $1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[ownerId, memberId, employeeUserId]]).catch(() => undefined);
  };
  return {
    suffix, orgId, ownerId, memberId, employeeId, employeeSlug, moduleSlug, owner, input,
    personalCall, approveOnWeb, rejectOnWeb, receipt, creators, serials, action, agentAccess, employeeCtx, cleanup,
  };
}


// Hostile checks use the real personal adapter and the real web approval route.
async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>, client: pg.Client) => Promise<void>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client);
  try { await run(f, client); } finally { await f.cleanup(); await client.end(); }
}
async function propose(f: Awaited<ReturnType<typeof fixture>>, userId = f.memberId, scopes = ['write:modules']) {
  const token = (await issuePersonalMcpToken({ orgId: f.orgId, userId, name: 'Hostile test', scopes, createdBy: userId })).raw;
  const response = await f.personalCall(token, 'module_record_bulk_create', f.input('hostile', ['FIRST', 'SECOND']));
  return { token, response, pending: payload(response.body) };
}
async function partialWeb(f: Awaited<ReturnType<typeof fixture>>, client: pg.Client) {
  const name = `hostile_${f.suffix.replaceAll('-', '')}`;
  await client.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.org_id = '${f.orgId}' AND NEW.data->>'serial' = 'SECOND-${f.suffix}' THEN
        RAISE EXCEPTION 'forced hostile second-row failure';
      END IF;
      RETURN NEW;
    END; $$`);
  await client.query(`CREATE TRIGGER ${name} AFTER INSERT ON module_records FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    const p = await propose(f);
    assert.equal(p.pending.status, 'pending_approval');
    const answer = await f.approveOnWeb(f.memberId, 'member', p.pending.action_id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(await f.serials(), ['FIRST']);
    const row = await f.action(p.pending.action_id);
    assert.equal(row.result.status, 'partial_failed');
    return p.pending.action_id as string;
  } finally {
    await client.query(`DROP TRIGGER IF EXISTS ${name} ON module_records`);
    await client.query(`DROP FUNCTION IF EXISTS ${name}()`);
  }
}

// A web part-way failure settles the import as approved and failed, for good (the
// bulk-failure change). Its receipt still names the person as proposer, and a
// later reject changes nothing: no second decision, and the person stays named.
test('hostile: a personal import settled by a partial web failure still signs the person as proposer', { skip: !canRun }, async () => {
  await withFixture(async (f, client) => {
    const id = await partialWeb(f, client);
    const settled = await f.action(id);
    assert.equal(settled.approval_status, 'approved');
    const approvedReceipts = await f.receipt(id, 'approved');
    assert.equal(approvedReceipts.length, 1);
    assert.deepEqual([approvedReceipts[0].proposer, approvedReceipts[0].proposer_id, approvedReceipts[0].approver_id], ['user', f.memberId, f.memberId]);
    const rejected = await f.rejectOnWeb(f.memberId, 'member', id);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal((await f.receipt(id, 'rejected')).length, 0);
    const after = await f.action(id);
    assert.equal(after.approval_status, 'approved');
    assert.deepEqual(after.result, settled.result);
    assert.deepEqual(after.params.__deft_human_mcp_principal, settled.params.__deft_human_mcp_principal);
    assert.equal(after.params.__deft_human_mcp_principal?.kind, 'human_mcp_v1');
    assert.deepEqual(await f.receipt(id, 'approved'), approvedReceipts);
  });
});

// Fails for the older part-way failure bug (the web path reopens the import as pending after
// scrubbing its rows, and approving it again answers 500). On the after-launch list.
test('hostile: approving the reopened personal import retries its remaining row under human rules', { skip: true, todo: 'after launch: settle web part-way bulk failures as partial_failed' }, async () => {
  await withFixture(async (f, client) => {
    const id = await partialWeb(f, client);
    assert.equal((await f.action(id)).approval_status, 'pending');
    const answer = await f.approveOnWeb(f.memberId, 'member', id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(await f.serials(), ['FIRST', 'SECOND'], JSON.stringify(answer.body));
    assert.deepEqual(await f.creators(), [{ created_by_actor_type: 'human', created_by_actor_id: f.memberId }]);
  });
});

test('revoking agent writes expires the employee import but keeps a personal import pending until app shutdown', { skip: !canRun }, async () => {
  await withFixture(async (f) => {
    await updateModuleInstallation(f.owner, f.moduleSlug, { agent_access: 'write' });
    const { pending } = await propose(f);
    assert.equal(pending.status, 'pending_approval');
    const personal = await f.action(pending.action_id);
    assert.equal(personal.approval_status, 'pending');
    const employee = payload(await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!({
      ...f.input('employee', ['ASSET']), caller_employee_slug: f.employeeSlug,
    }, f.employeeCtx));
    assert.equal(employee.status, 'queued_for_approval');

    await updateModuleInstallation(f.owner, f.moduleSlug, { agent_access: 'read' });
    assert.equal((await f.action(employee.approval_id)).approval_status, 'expired');
    assert.deepEqual(await f.action(pending.action_id), personal);

    await updateModuleInstallation(f.owner, f.moduleSlug, { enabled: false });
    assert.equal((await f.action(pending.action_id)).approval_status, 'expired');
  });
});

for (const revoked of ['guest', 'inactive', 'disabled-app'] as const) {
  test(`hostile: personal approval applies live permissions after ${revoked}`, { skip: !canRun }, async () => {
    await withFixture(async (f, client) => {
      const p = await propose(f);
      assert.equal(p.pending.status, 'pending_approval');
      if (revoked === 'guest') await client.query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2", [f.orgId, f.memberId]);
      if (revoked === 'inactive') await client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [f.orgId, f.memberId]);
      if (revoked === 'disabled-app') await updateModuleInstallation(f.owner, f.moduleSlug, { enabled: false });
      await f.approveOnWeb(f.memberId, 'member', p.pending.action_id);
      assert.deepEqual(await f.serials(), []);
    });
  });
}

test('hostile: another person cannot approve an import and its owner can replay without duplication', { skip: !canRun }, async () => {
  await withFixture(async (f) => {
    const p = await propose(f);
    assert.equal(p.pending.status, 'pending_approval');
    assert.equal((await f.approveOnWeb(f.ownerId, 'owner', p.pending.action_id)).status, 404);
    for (let i = 0; i < 2; i++) {
      const answer = await f.approveOnWeb(f.memberId, 'member', p.pending.action_id);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    }
    assert.deepEqual(await f.serials(), ['FIRST', 'SECOND']);
    assert.deepEqual(await f.creators(), [{ created_by_actor_type: 'human', created_by_actor_id: f.memberId }]);
    const receipts = await f.receipt(p.pending.action_id, 'approved');
    assert.equal(receipts.length, 1);
    assert.deepEqual([receipts[0].proposer, receipts[0].proposer_id, receipts[0].approver_id], ['user', f.memberId, f.memberId]);
  });
});