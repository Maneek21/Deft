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
import { inboxRoutes } from '../src/routes/inbox.js';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { loadActionRequesterId } from '../src/lib/agent-action-requester.js';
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
  /** A live web session of this person, as the web app's sign-in makes. */
  const webSession = async (userId: string) => {
    const sid = randomUUID();
    await client.query(
      `INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at) VALUES ($1, $2, $3, 'synthetic', now() + interval '1 hour')`,
      [sid, userId, orgId],
    );
    return sid;
  };
  /** The web approve route, as the signed-in person. */
  const approveOnWeb = async (userId: string, role: Role, actionId: string) => {
    const sid = await webSession(userId);
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, email: `person-actor-${role}-${suffix}@example.test`, org_id: orgId, role, sid } as any);
      await next();
    });
    app.route('/api/agent', agentRoutes);
    const response = await app.request(`/api/agent/actions/${actionId}/approve`, { method: 'POST' });
    return { status: response.status, body: await response.json() as Record<string, any> };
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
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  /** The person's Inbox approvals, as the web app reads them. */
  const inboxApprovals = async (userId: string, role: Role) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, email: `person-actor-${role}-${suffix}@example.test`, org_id: orgId, role } as any);
      await next();
    });
    app.route('/api/inbox', inboxRoutes);
    const response = await app.request('/api/inbox?kind=pending_approval');
    const body = await response.json() as { items?: Array<{ title: string; approval?: { action_id: string; proposer: string } }> };
    return body.items ?? [];
  };
  /** The signed receipt of a decision on an action. */
  const receipt = async (actionId: string, decision: 'approved' | 'rejected' | 'expired') => (await client.query(
    'SELECT proposer, proposer_id, approver_id, action_params_json FROM action_receipts WHERE action_id = $1 AND decision = $2', [actionId, decision],
  )).rows;
  const creators = async () => (await client.query(
    'SELECT DISTINCT created_by_actor_type, created_by_actor_id FROM module_records WHERE org_id = $1 AND is_deleted = false ORDER BY 1, 2', [orgId],
  )).rows;
  const serials = async () => (await client.query(
    'SELECT data FROM module_records WHERE org_id = $1 AND is_deleted = false ORDER BY created_at, id', [orgId],
  )).rows.map((row) => String(row.data.serial).replace(`-${suffix}`, ''));
  const action = async (actionId: string) => (await client.query(
    'SELECT * FROM agent_actions WHERE id = $1', [actionId],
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
    personalCall, approveOnWeb, rejectOnWeb, inboxApprovals, receipt, creators, serials, action, agentAccess, employeeCtx, cleanup,
  };
}

test('personal create, update and archive replay only their original mutation under current access', async () => {
  assert.ok(databaseUrl, 'Personal mutation persistence requires a disposable test database');
  const client = new pg.Client({connectionString:databaseUrl});
  await client.connect();
  const f = await fixture(client).catch(async error => { await client.end(); throw error; });
  try {
    const {orgId, ownerId, owner, moduleSlug, suffix} = f;
    const {raw} = await issuePersonalMcpToken({orgId,userId:ownerId,createdBy:ownerId,
      name:'Personal record repeat',scopes:['write:modules']});
    const {module_id,collection_key,expected_manifest_digest} = f.input('repeat',[]);
    const snapshot = async () => ({
      rows:(await client.query(
        'SELECT id, installation_id, revision, is_deleted, deleted_at, data, updated_at FROM module_records WHERE org_id=$1 ORDER BY id',
        [orgId])).rows,
      receipts:(await client.query(
        "SELECT * FROM module_mutation_receipts WHERE org_id=$1 AND actor_type='human' AND actor_id=$2 ORDER BY result_revision",
        [orgId,ownerId])).rows,
      history:(await client.query(
        "SELECT id, action, entity_id FROM audit_log WHERE org_id=$1 AND actor_type='human' AND actor_id=$2 AND entity_type='module_record' ORDER BY id",
        [orgId,ownerId])).rows,
    });
    assert.deepEqual(await snapshot(),{rows:[],receipts:[],history:[]});
    async function repeat(operation:'create'|'update'|'archive', input:Record<string,unknown>,
      changed:Record<string,unknown>, revision:number) {
      const name = 'module_record_' + operation;
      const call = (args:Record<string,unknown>) => f.personalCall(raw,name,args);
      const first = await call(input);
      assert.equal(first.status,200);
      assert.equal(first.body.isError,false,first.body.content[0]?.text);
      const result = payload(first.body);
      assert.equal(result.replayed,false);
      assert.equal(result.revision,revision);
      assert.equal(result.archived,operation === 'archive');
      assert.equal(result.manifest_digest,expected_manifest_digest);
      assert.equal(result.module_id,module_id);
      assert.equal(result.collection_key,collection_key);
      assert.deepEqual(result.changed_fields,operation === 'archive' ? [] : ['serial']);
      const saved = await snapshot();
      assert.deepEqual([saved.rows.length,saved.receipts.length,saved.history.length],[1,revision,revision]);
      const row = saved.rows[0];
      assert.equal(row.id,result.record_id);
      assert.equal(row.installation_id,result.installation_id);
      assert.equal(row.revision,revision);
      assert.equal(row.is_deleted,result.archived);
      assert.equal(row.deleted_at !== null,result.archived);
      assert.equal(row.data.serial,(revision === 1 ? 'FIRST-' : 'SECOND-') + suffix);
      const receipt = saved.receipts.at(-1);
      assert.equal(receipt.operation,operation);
      assert.equal(receipt.record_id,row.id);
      assert.equal(receipt.installation_id,row.installation_id);
      assert.equal(receipt.result_revision,revision);
      assert.equal(receipt.result_archived,result.archived);
      assert.deepEqual(receipt.changed_fields,result.changed_fields);
      assert.equal(saved.history.filter(item => item.action === 'module_record.' + operation &&
        item.entity_id === result.resource_id).length,1);
      const second = await call(input);
      assert.equal(second.status,200);
      assert.equal(second.body.isError,false,second.body.content[0]?.text);
      assert.equal(payload(second.body).replayed,true);
      assert.deepEqual(payload(second.body),{...result,replayed:true});
      assert.deepEqual(await snapshot(),saved);
      const conflict = await call({...input,...changed});
      assert.equal(conflict.body.isError,true);
      assert.equal(payload(conflict.body).code,'MODULE_IDEMPOTENCY_CONFLICT');
      assert.deepEqual(await snapshot(),saved);
      return result;
    }
    const created = await repeat('create',{module_id,collection_key,expected_manifest_digest,
      data:{serial:'FIRST-' + suffix},idempotency_key:'create-' + suffix},{data:{serial:'different'}},1);
    const target = {record_id:created.record_id,expected_manifest_digest};
    const updated = await repeat('update',{...target,expected_revision:created.revision,
      patch:{serial:'SECOND-' + suffix},idempotency_key:'update-' + suffix},{patch:{serial:'different'}},2);
    assert.equal(updated.resource_id,created.resource_id);
    const archive = {...target,expected_revision:updated.revision,idempotency_key:'archive-' + suffix};
    const archived = await repeat('archive',archive,{expected_revision:created.revision},3);
    assert.equal(archived.resource_id,created.resource_id);
    const beforeLoss = await snapshot();
    await updateModuleInstallation(owner,moduleSlug,{enabled:false});
    const denied = await f.personalCall(raw,'module_record_archive',archive);
    assert.equal(denied.body.isError,true);
    assert.ok(!JSON.stringify(denied.body).includes(archived.resource_id));
    assert.doesNotMatch(JSON.stringify(denied.body),/changed_fields|SECOND-|replayed/);
    assert.deepEqual(await snapshot(),beforeLoss);
  } finally {
    try { await f.cleanup(); } finally { await client.end(); }
  }
});

for (const role of ['owner', 'member'] as const) {
  test(`a bulk create a ${role} proposed by MCP and approved on the web makes the records in an app with agent access off`, { skip: !canRun }, async () => {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
    try {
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
      assert.equal(hasHumanMcpBulkProvenance(stored), true);
      // The Inbox names it as the person's, not Defty's.
      const listed = (await f.inboxApprovals(userId, role)).find((item) => item.approval?.action_id === pending.action_id);
      assert.equal(listed?.approval?.proposer, 'user', JSON.stringify(listed));
      assert.match(listed?.title ?? '', /^Workspace user proposes:/);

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
      assert.deepEqual(await f.creators(), [{ created_by_actor_type: 'human', created_by_actor_id: userId }]);
      // The signed receipt names the person as the proposer, and carries neither their rows nor their client.
      const approvedReceipts = await f.receipt(pending.action_id, 'approved');
      assert.equal(approvedReceipts.length, 1);
      assert.deepEqual(
        [approvedReceipts[0].proposer, approvedReceipts[0].proposer_id, approvedReceipts[0].approver_id],
        ['user', userId, userId],
      );
      assert.doesNotMatch(JSON.stringify(approvedReceipts[0].action_params_json), /ROW1|ROW2|client_id|personal-token/);

      // One they reject on the web is signed as theirs too, and makes nothing.
      const second = payload((await f.personalCall(token, 'module_record_bulk_create', f.input('rejected', ['NEVER']))).body);
      assert.equal(second.status, 'pending_approval');
      const rejected = await f.rejectOnWeb(userId, role, second.action_id);
      assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
      const rejectedReceipts = await f.receipt(second.action_id, 'rejected');
      assert.equal(rejectedReceipts.length, 1);
      assert.deepEqual(
        [rejectedReceipts[0].proposer, rejectedReceipts[0].proposer_id, rejectedReceipts[0].approver_id],
        ['user', userId, userId],
      );
      // The rejected row still names the person whose import it was, and keeps none of its rows.
      const rejectedRow = await f.action(second.action_id);
      assert.equal(rejectedRow.params.__deft_human_mcp_principal?.kind, 'human_mcp_v1');
      assert.deepEqual(Object.keys(rejectedRow.params.__deft_human_mcp_principal).sort(), ['client_id', 'kind']);
      assert.equal(rejectedRow.params.__deft_human_mcp_principal.client_id, stored.params.__deft_human_mcp_principal.client_id);
      assert.doesNotMatch(JSON.stringify(rejectedRow.params), /NEVER/);
      assert.deepEqual(await f.serials(), ['SINGLE', 'ROW1', 'ROW2']);
      // Agent access is still off: approving a person's import did not open the app to agents.
      assert.equal(await f.agentAccess(), 'none');
    } finally {
      await f.cleanup();
      await client.end();
    }
  });
}

test('agent access still decides Defty\'s and an agent employee\'s bulk creates, whoever approves them', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try {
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
    const deftyAnswer = await f.approveOnWeb(f.ownerId, 'owner', defty.actionId);
    assert.notEqual(deftyAnswer.body.status, 'approved', JSON.stringify(deftyAnswer.body));
    const employeeRow = await f.action(employee.approval_id);
    const employeeReviewer = await loadActionRequesterId(employeeRow);
    // Turning agent access off closed the employee's pending proposal; its reviewer cannot revive it.
    assert.equal(employeeRow.approval_status, 'expired');
    assert.match(employeeRow.error ?? '', /Write access to this app was turned off before this action was reviewed/);
    const employeeAnswer = await approveAction(employee.approval_id, employeeReviewer);
    assert.notEqual(employeeAnswer.status, 'approved', JSON.stringify(employeeAnswer));
    for (const actionId of [defty.actionId, employee.approval_id as string]) {
      const row = await f.action(actionId);
      // Neither is a person's row, so neither can run as a person.
      assert.equal(hasHumanMcpBulkProvenance(row), false);
      assert.notEqual(row.result?.status, 'completed', JSON.stringify(row));
    }
    assert.deepEqual(await f.serials(), []);
  } finally {
    await f.cleanup();
    await client.end();
  }
});

test('nothing Defty, an agent employee or a model sends makes a bulk create a person\'s, and Defty\'s is still signed as Defty\'s', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try {
    await updateModuleInstallation(f.owner, f.moduleSlug, { agent_access: 'write' });

    // Defty sends the marker: it is stripped before the row is stored.
    const defty = await executeActionDirect('module_record_bulk_create', { ...f.input('defty', ['DEFTY']), ...MODEL_SENT_MARKER }, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    assert.equal(defty.requiresApproval, true);
    const deftyRow = await f.action(defty.actionId);
    assert.equal(deftyRow.params.__deft_human_mcp_principal, undefined);
    assert.equal(hasHumanMcpBulkProvenance(deftyRow), false);
    // The same through the 'mcp' source without the personal adapter's own client id.
    const viaMcp = await executeActionDirect('module_record_bulk_create', { ...f.input('via-mcp', ['VIAMCP']), ...MODEL_SENT_MARKER }, f.orgId, f.ownerId, null, 'full', { source: 'mcp' });
    assert.equal(viaMcp.requiresApproval, true);
    const viaMcpRow = await f.action(viaMcp.actionId);
    assert.equal(viaMcpRow.params.__deft_human_mcp_principal, undefined);
    assert.equal(hasHumanMcpBulkProvenance(viaMcpRow), false);
    // An agent employee sends it: the tool refuses the unknown key and stores nothing.
    const employeeSpoof = await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!(
      { ...f.input('employee-spoof', ['SPOOF']), caller_employee_slug: f.employeeSlug, ...MODEL_SENT_MARKER }, f.employeeCtx,
    );
    assert.equal(employeeSpoof.isError, true);
    assert.match(employeeSpoof.content[0]!.text, /Unrecognized key/);
    assert.equal((await client.query(
      'SELECT count(*)::int AS count FROM agent_actions WHERE org_id = $1 AND agent_employee_id = $2', [f.orgId, f.employeeId],
    )).rows[0].count, 0);
    // Its ordinary proposal is stored as the employee's row.
    const employeeCall = await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!(
      { ...f.input('employee', ['EMPLOYEE']), caller_employee_slug: f.employeeSlug }, f.employeeCtx,
    );
    assert.equal(employeeCall.isError ?? false, false, employeeCall.content[0]?.text);
    const employeeRow = await f.action(payload(employeeCall).approval_id);
    assert.equal(employeeRow.agent_employee_id, f.employeeId);
    assert.equal(employeeRow.params.__deft_human_mcp_principal, undefined);
    assert.equal(hasHumanMcpBulkProvenance(employeeRow), false);
    // The check itself: every part of a person's row is needed.
    const person = { action: 'module_record_bulk_create', source: 'mcp', agent_employee_id: null, params: { ...MODEL_SENT_MARKER } };
    assert.equal(hasHumanMcpBulkProvenance(person), true);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, agent_employee_id: f.employeeId }), false);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, source: 'defty_capture' }), false);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, source: null }), false);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, action: 'module_record_create' }), false);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, params: {} }), false);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, params: { __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: '' } } }), false);
    assert.equal(hasHumanMcpBulkProvenance({ ...person, params: { __deft_human_mcp_principal: { kind: 'other', client_id: 'x' } } }), false);

    // Defty's approved import runs as Defty and is signed as Defty's.
    const deftyAnswer = await f.approveOnWeb(f.ownerId, 'owner', defty.actionId);
    assert.equal(deftyAnswer.status, 200, JSON.stringify(deftyAnswer.body));
    assert.deepEqual(await f.serials(), ['DEFTY']);
    assert.deepEqual((await f.creators()).map((row) => row.created_by_actor_type), ['defty']);
    const [deftyReceipt] = await f.receipt(defty.actionId, 'approved');
    assert.deepEqual([deftyReceipt.proposer, deftyReceipt.proposer_id, deftyReceipt.approver_id], ['defty', f.ownerId, f.ownerId]);
    assert.equal((await f.action(defty.actionId)).params.__deft_human_mcp_principal, undefined);

    // One a person rejects on the web stays nobody's by name: without the marker its source proves neither Defty nor a person.
    assert.equal((await f.rejectOnWeb(f.ownerId, 'owner', viaMcp.actionId)).status, 200);
    const [rejectedReceipt] = await f.receipt(viaMcp.actionId, 'rejected');
    assert.deepEqual([rejectedReceipt.proposer, rejectedReceipt.proposer_id], ['unknown', f.ownerId]);
    assert.deepEqual(await f.serials(), ['DEFTY']);
  } finally {
    await f.cleanup();
    await client.end();
  }
});

test('a person\'s web-approved import that fails part-way stays theirs', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  const trigger = `person_actor_fail_${f.suffix.replaceAll('-', '')}`;
  try {
    // A fixture trigger fails the second row only.
    await client.query(`CREATE FUNCTION ${trigger}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.org_id = '${f.orgId}' AND NEW.data->>'serial' = 'ROWB-${f.suffix}' THEN
          RAISE EXCEPTION 'forced second-row failure';
        END IF;
        RETURN NEW;
      END;
    $$`);
    await client.query(`CREATE TRIGGER ${trigger} AFTER INSERT ON module_records FOR EACH ROW EXECUTE FUNCTION ${trigger}_fn()`);
    const token = (await issuePersonalMcpToken({
      orgId: f.orgId, userId: f.ownerId, name: 'Person actor MCP', scopes: ['write:modules'], createdBy: f.ownerId,
    })).raw;
    const pending = payload((await f.personalCall(token, 'module_record_bulk_create', f.input('partial', ['ROWA', 'ROWB']))).body);
    assert.equal(pending.status, 'pending_approval');
    const answer = await f.approveOnWeb(f.ownerId, 'owner', pending.action_id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(await f.serials(), ['ROWA']);
    const row = await f.action(pending.action_id);
    assert.match(row.error ?? '', /Bulk import stopped at row 2/);
    // Still the person's: the marker survives on the row, so lists and receipts name them.
    assert.equal(hasHumanMcpBulkProvenance(row), true, JSON.stringify(row.params));
  } finally {
    await client.query(`DROP TRIGGER IF EXISTS ${trigger} ON module_records`).catch(() => undefined);
    await client.query(`DROP FUNCTION IF EXISTS ${trigger}_fn()`).catch(() => undefined);
    await f.cleanup();
    await client.end();
  }
});

// Older than this change, on the after-launch list: the web path reopens a
// part-way failure as pending after the rows were scrubbed, so approving it
// again has nothing to import and a resubmission cannot start a linked retry
// (the resolver path settles it as partial_failed instead).
test('a person\'s pending import closed by turning the app off stays theirs', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try {
    const token = (await issuePersonalMcpToken({
      orgId: f.orgId, userId: f.memberId, name: 'Person actor MCP', scopes: ['write:modules'], createdBy: f.memberId,
    })).raw;
    const pending = payload((await f.personalCall(token, 'module_record_bulk_create', f.input('closed', ['CLOSED-ROW']))).body);
    assert.equal(pending.status, 'pending_approval');

    await updateModuleInstallation(f.owner, f.moduleSlug, { enabled: false });

    const row = await f.action(pending.action_id);
    assert.equal(row.approval_status, 'expired');
    // It still names the person whose import it was, and keeps none of its rows.
    assert.equal(hasHumanMcpBulkProvenance(row), true);
    assert.deepEqual(Object.keys(row.params.__deft_human_mcp_principal).sort(), ['client_id', 'kind']);
    assert.doesNotMatch(JSON.stringify(row.params), /CLOSED-ROW/);
    // The signed receipt names the person, not Defty, and carries neither their rows nor their client.
    const expired = await f.receipt(pending.action_id, 'expired');
    assert.equal(expired.length, 1);
    assert.deepEqual([expired[0].proposer, expired[0].proposer_id], ['user', f.memberId]);
    assert.doesNotMatch(JSON.stringify(expired[0].action_params_json), /CLOSED-ROW|client_id|personal-token/);
    assert.deepEqual(await f.serials(), []);
  } finally {
    await f.cleanup();
    await client.end();
  }
});

test('a part-way failure approved on the web can be finished by a resubmission', { todo: 'after launch: settle web part-way bulk failures as partial_failed', skip: true }, () => undefined);
