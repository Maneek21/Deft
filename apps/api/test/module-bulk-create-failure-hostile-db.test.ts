import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { executeActionDirect, proposeHumanModuleBulkCreate } from '../src/lib/agent-actions.js';
import { humanApprovalApprove, humanApprovalReject } from '../src/lib/mcp-tools/human.js';
import { closeDb } from '../src/lib/db.js';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import { agentRoutes } from '../src/routes/agent.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';

// A bulk create approved on the web that fails part-way is settled as
// approved and failed, with its progress kept, as the approval resolver
// already settles it. It is never reopened as pending after its rows were
// scrubbed: that offered "approve again" on an action that could not run, and
// approving it again answered 500. Resubmitting the same batch starts the
// linked retry, which imports only the rows still missing.

const databaseUrl = safeTestDatabaseUrl();
const canRun = Boolean(databaseUrl);
after(closeDb);

async function fixture(client: pg.Client) {
  const suffix = randomUUID().slice(0, 8);
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const reviewerId = randomUUID();
  const moduleSlug = `bulk-failure-${suffix}`;
  const trigger = `bulk_failure_${suffix.replaceAll('-', '')}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Bulk failure', `bulk-failure-${suffix}`]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [ownerId, 'Made-up owner', `bulk-failure-${suffix}@example.test`]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role) VALUES ($1,$2,$3,'owner')`, [randomUUID(), orgId, ownerId]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [reviewerId, 'Fictional second reviewer', reviewerId + '@example.test']);
  await client.query("INSERT INTO org_members (id,org_id,user_id,role) VALUES ($1,$2,$3,'admin')", [randomUUID(), orgId, reviewerId]);
  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installation = await installModuleFromManifest(owner, {
    schema_version: '1', id: `test.deft.${moduleSlug}`, slug: moduleSlug, version: '1.0.0', name: 'Equipment register',
    collections: [{ key: 'assets', name: 'Assets', singular_name: 'Asset',
      fields: [{ key: 'serial', label: 'Serial', type: 'text', required: true }],
      search: { title_field: 'serial', fields: ['serial'] },
      views: [{ key: 'all', name: 'All', type: 'table', fields: ['serial'] }],
    }],
  }, { source: 'sideloaded' });
  await updateModuleInstallation(owner, moduleSlug, { agent_access: 'write' });
  const input = (key: string, serials: string[]) => ({
    module_id: installation.module_id,
    collection_key: 'assets',
    expected_manifest_digest: installation.manifest_digest,
    rows: serials.map((serial) => ({ data: { serial: `${serial}-${suffix}` } })),
    idempotency_key: `${key}-${suffix}`,
  });
  /** A trigger that fails one row's insert, so a batch stops part-way. */
  const failRow = async (serial: string) => {
    await client.query(`CREATE FUNCTION ${trigger}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.org_id = '${orgId}' AND NEW.data->>'serial' = '${serial}-${suffix}' THEN
          RAISE EXCEPTION 'forced row failure';
        END IF;
        RETURN NEW;
      END;
    $$`);
    await client.query(`CREATE TRIGGER ${trigger} AFTER INSERT ON module_records FOR EACH ROW EXECUTE FUNCTION ${trigger}_fn()`);
  };
  const stopFailing = async () => {
    await client.query(`DROP TRIGGER IF EXISTS ${trigger} ON module_records`);
    await client.query(`DROP FUNCTION IF EXISTS ${trigger}_fn()`);
  };
  /** The web approve route, as the signed-in owner with a live web session. */
  const approveOnWeb = async (actionId: string) => {
    const sid = randomUUID();
    await client.query(
      `INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at) VALUES ($1, $2, $3, 'synthetic', now() + interval '1 hour')`,
      [sid, ownerId, orgId],
    );
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: ownerId, email: `bulk-failure-${suffix}@example.test`, org_id: orgId, role: 'owner', sid } as any);
      await next();
    });
    app.route('/api/agent', agentRoutes);
    const response = await app.request(`/api/agent/actions/${actionId}/approve`, { method: 'POST' });
    const raw = await response.text();
    let body: Record<string, any>;
    try { body = JSON.parse(raw); } catch { body = { raw }; }
    return { status: response.status, body };
  };
  const serials = async () => (await client.query(
    'SELECT data FROM module_records WHERE org_id = $1 AND is_deleted = false ORDER BY created_at, id', [orgId],
  )).rows.map((row) => String(row.data.serial).replace(`-${suffix}`, ''));
  const action = async (actionId: string) => (await client.query('SELECT * FROM agent_actions WHERE id = $1', [actionId])).rows[0];
  const receipts = async (actionId: string) => (await client.query(
    'SELECT decision, decision_reason, result_json FROM action_receipts WHERE action_id = $1 ORDER BY created_at', [actionId],
  )).rows;
  const cleanup = async () => {
    await stopFailing().catch(() => undefined);
    for (const table of ['web_sessions', 'attention_items', 'action_receipts', 'agent_action_approvers', 'module_mutation_receipts', 'agent_actions', 'module_record_relations', 'module_records', 'module_versions', 'module_installations', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM orgs WHERE id = $1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id = $1', [ownerId]).catch(() => undefined);
  };
  return { orgId, ownerId, reviewerId, owner, moduleSlug, input, failRow, stopFailing, approveOnWeb, serials, action, receipts, cleanup };
}


async function runFixture(body: (f: Awaited<ReturnType<typeof fixture>>, client: pg.Client) => Promise<void>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try { await body(f, client); } finally { await f.cleanup(); await client.end(); }
}

test('hostile: one-row failure and repeated retry each settle once with zero progress', { skip: !canRun }, async () => {
  await runFixture(async (f) => {
    await f.failRow('ONLY');
    const batch = f.input('single', ['ONLY']);
    const propose = () => executeActionDirect('module_record_bulk_create', batch, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    let prior: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const p = await propose();
      assert.equal(p.requiresApproval, true);
      if (prior) { assert.notEqual(p.actionId, prior); assert.equal(p.isRetry, true); }
      const a = await f.approveOnWeb(p.actionId);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.equal(a.body.status, 'failed', JSON.stringify(a.body));
      const row = await f.action(p.actionId);
      assert.equal(row.approval_status, 'approved');
      assert.equal(row.result.status, 'partial_failed');
      assert.equal(row.result.created, 0);
      assert.equal(row.result.replayed, 0);
      assert.equal(row.result.failed_index, 0);
      assert.deepEqual(row.result.resource_ids, []);
      assert.equal((await f.approveOnWeb(p.actionId)).body.status, 'failed');
      assert.equal((await f.receipts(p.actionId)).length, 1);
      prior = p.actionId;
    }
    await f.stopFailing();
    const p = await propose();
    assert.equal(p.isRetry, true);
    assert.equal((await f.approveOnWeb(p.actionId)).status, 200);
    assert.deepEqual(await f.serials(), ['ONLY']);
  });
});

test('hostile: simultaneous approvals failing on last row preserve ids and one receipt', { skip: !canRun }, async () => {
  await runFixture(async (f, client) => {
    await f.failRow('LAST');
    const batch = f.input('concurrent', ['FIRST', 'MIDDLE', 'LAST']);
    const p = await executeActionDirect('module_record_bulk_create', batch, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    await client.query("INSERT INTO attention_items (id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title) VALUES ($1,$2,$3,'approval','needs_you',$4,'agent_action',$4,'Review fictional import')",
      [randomUUID(), f.orgId, f.ownerId, p.actionId]);
    const answers = await Promise.all([f.approveOnWeb(p.actionId), f.approveOnWeb(p.actionId)]);
    for (const a of answers) assert.ok([200, 202, 409].includes(a.status), JSON.stringify(a));
    const row = await f.action(p.actionId);
    assert.equal(row.approval_status, 'approved');
    assert.equal(row.result.created, 2);
    assert.equal(row.result.failed_index, 2);
    assert.equal(row.result.resource_ids.length, 2);
    assert.equal(new Set(row.result.resource_ids).size, 2);
    assert.deepEqual(await f.serials(), ['FIRST', 'MIDDLE']);
    assert.equal((await f.receipts(p.actionId)).length, 1);
    const attention = (await client.query("SELECT state,resolution FROM attention_items WHERE org_id=$1 AND source_type='agent_action' AND source_id=$2", [f.orgId, p.actionId])).rows;
    assert.ok(attention.length > 0);
    for (const item of attention) { assert.equal(item.state, 'resolved'); assert.equal(item.resolution, 'failed'); }
    const different = await executeActionDirect('module_record_bulk_create', { ...batch, rows: [batch.rows[0]] }, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' }).catch((error) => ({ error: error.message }));
    assert.match(different.error ?? '', /different batch/);
  });
});

test('hostile: personal MCP row-one failure returns failed and linked retry imports once', { skip: !canRun }, async () => {
  await runFixture(async (f) => {
    await f.failRow('FIRST');
    const batch = f.input('personal', ['FIRST', 'SECOND']);
    const propose = () => proposeHumanModuleBulkCreate({ input: batch, orgId: f.orgId, userId: f.ownerId, clientId: 'hostile-personal-client' });
    const p = await propose();
    const ctx = { org_id: f.orgId, user_id: f.ownerId, role: 'owner' as const, scopes: ['read:workspace', 'write:workspace', 'read:modules', 'write:modules'], token_id: 'hostile-token' };
    // A person's own import is approved in Deft, not over MCP: the MCP approval
    // is refused and leaves it pending, with nothing imported.
    const overMcp = await humanApprovalApprove({ action_id: p.actionId }, ctx);
    assert.equal(overMcp.isError, true, JSON.stringify(overMcp));
    assert.match(overMcp.content[0]?.text ?? '', /Approve this bulk import in Deft/);
    assert.equal((await f.action(p.actionId)).approval_status, 'pending');
    assert.deepEqual(await f.serials(), []);
    const answer = await f.approveOnWeb(p.actionId);
    const body = answer.body;
    assert.equal(body.status, 'failed', JSON.stringify(body));
    assert.equal((await f.action(p.actionId)).result?.failed_index, 0);
    const beforeReject = await f.action(p.actionId);
    const rejectedAfterFailure = await humanApprovalReject({ action_id: p.actionId, reason: 'Too late to reject this decision' }, ctx);
    assert.notEqual(rejectedAfterFailure.isError, true, JSON.stringify(rejectedAfterFailure));
    const afterReject = await f.action(p.actionId);
    assert.equal(afterReject.approval_status, 'approved');
    assert.deepEqual(afterReject.result, beforeReject.result);
    assert.equal(afterReject.error, beforeReject.error);
    assert.equal((await f.receipts(p.actionId)).length, 1);
    await f.stopFailing();
    const retry = await propose();
    assert.equal(retry.requiresApproval, true, JSON.stringify(retry));
    assert.equal(retry.isRetry, true);
    const otherReviewer = await humanApprovalApprove({ action_id: retry.actionId }, { ...ctx, user_id: f.reviewerId, role: 'admin' });
    assert.equal(otherReviewer.isError, true);
    assert.match(otherReviewer.content[0]?.text ?? '', /Approval not found/);
    const approved = await f.approveOnWeb(retry.actionId);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const retryRow = await f.action(retry.actionId);
    assert.equal(retryRow.approved_by_user_id, f.ownerId);
    assert.equal(retryRow.result.status, 'completed');
    assert.deepEqual(await f.serials(), ['FIRST', 'SECOND']);
  });
});

test('hostile: employee budget refusal before any row keeps the batch pending; approving it again imports once, and a resubmission never imports twice', { skip: !canRun }, async () => {
  await runFixture(async (f, client) => {
    const employeeId = randomUUID();
    const agentUser = randomUUID();
    try {
      await client.query("INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Fictional Import Agent',$2,'agent',true)", [agentUser, agentUser + '@example.test']);
      await client.query("INSERT INTO org_members (id,org_id,user_id,role) VALUES ($1,$2,$3,'member')", [randomUUID(), f.orgId, agentUser]);
      await client.query("INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,max_daily_actions,created_by,is_active,is_byoa) VALUES ($1,$2,$3,'Fictional Import Agent',$4,'project_manager','test','conservative',50,$5,true,true)", [employeeId, f.orgId, agentUser, 'hostile-' + employeeId, f.ownerId]);
      await agentMayChangeRecords(f.orgId, employeeId);
      const batch = f.input('budget', ['FIRST']);
      const propose = () => executeActionDirect('module_record_bulk_create', batch, f.orgId, agentUser, null, 'full', { source: 'mcp', agentEmployeeId: employeeId });
      const p = await propose();
      assert.equal(p.requiresApproval, true);
      await client.query('UPDATE agent_employees SET daily_action_count = max_daily_actions WHERE id = $1', [employeeId]);
      // The approved design (#735): a refusal before the import starts leaves
      // the same action pending and retryable, with its rows kept.
      const answer = await f.approveOnWeb(p.actionId);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal(answer.body.status, 'pending', JSON.stringify(answer.body));
      assert.equal(answer.body.retryable, true, JSON.stringify(answer.body));
      const row = await f.action(p.actionId);
      assert.equal(row.approval_status, 'pending');
      assert.equal(row.executed_at, null);
      assert.deepEqual(await f.serials(), []);
      await client.query('UPDATE agent_employees SET daily_action_count = 0 WHERE id = $1', [employeeId]);
      // A resubmission of the same batch while it is pending must not lead to a second import.
      const again = await propose();
      assert.equal(again.requiresApproval, true, JSON.stringify(again));
      assert.equal(again.actionId, p.actionId, 'a resubmission while pending finds the same action');
      const ran = await f.approveOnWeb(p.actionId);
      assert.equal(ran.status, 200, JSON.stringify(ran.body));
      assert.equal((await f.action(p.actionId)).approval_status, 'approved');
      assert.deepEqual(await f.serials(), ['FIRST'], 'the batch is imported exactly once');
    } finally {
      await client.query('DELETE FROM agent_actions WHERE org_id = $1 AND agent_employee_id = $2', [f.orgId, employeeId]).catch(() => undefined);
      await client.query('DELETE FROM agent_employees WHERE id = $1', [employeeId]).catch(() => undefined);
      await client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [f.orgId, agentUser]).catch(() => undefined);
      await client.query('DELETE FROM users WHERE id = $1', [agentUser]).catch(() => undefined);
    }
  });
});

test('hostile: scrubbed pending bulk is refused over MCP but remains rejectable', { skip: !canRun }, async () => {
  await runFixture(async (f, client) => {
    const id = randomUUID();
    const input = f.input('legacy', []);
    const params = { module_id: input.module_id, collection_key: 'assets', expected_manifest_digest: input.expected_manifest_digest,
      row_count: 1, input_digest: 'sha256:' + 'c'.repeat(64), idempotency_digest: 'sha256:' + 'd'.repeat(64) };
    await client.query("INSERT INTO agent_actions (id,org_id,user_id,source,action,params,approval_tier,approval_status) VALUES ($1,$2,$3,'defty_capture','module_record_bulk_create',$4::jsonb,'full','pending')",
      [id, f.orgId, f.ownerId, JSON.stringify(params)]);
    const ctx = { org_id: f.orgId, user_id: f.ownerId, role: 'owner' as const, scopes: ['read:workspace', 'write:workspace', 'read:modules', 'write:modules'], token_id: 'hostile-legacy-token' };
    const approve = await humanApprovalApprove({ action_id: id }, ctx);
    assert.equal(approve.isError, true);
    assert.match(approve.content[0]?.text ?? '', /INVALID_STATE/);
    assert.equal((await f.action(id)).approval_status, 'pending');
    assert.equal((await f.receipts(id)).length, 0);
    const reject = await humanApprovalReject({ action_id: id, reason: 'Discard unusable historical proposal' }, ctx);
    assert.notEqual(reject.isError, true, JSON.stringify(reject));
    assert.equal((await f.action(id)).approval_status, 'rejected');
    assert.equal((await f.receipts(id)).length, 1);
    assert.deepEqual(await f.serials(), []);
  });
});

test('hostile: retry that fails later reports replayed rows and links a third approval', { skip: !canRun }, async () => {
  await runFixture(async (f) => {
    const batch = f.input('chain', ['FIRST', 'SECOND', 'THIRD']);
    const propose = () => executeActionDirect('module_record_bulk_create', batch, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    await f.failRow('SECOND');
    const first = await propose();
    assert.equal((await f.approveOnWeb(first.actionId)).body.status, 'failed');
    const firstState = await f.action(first.actionId);
    await f.stopFailing();
    await f.failRow('THIRD');
    const second = await propose();
    assert.equal(second.isRetry, true);
    assert.equal((await f.approveOnWeb(second.actionId)).body.status, 'failed');
    const secondState = await f.action(second.actionId);
    assert.equal(secondState.params.__deft_bulk_retry_of_action_id, first.actionId);
    assert.equal(secondState.result.status, 'partial_failed');
    assert.equal(secondState.result.created, 1);
    assert.equal(secondState.result.replayed, 1);
    assert.equal(secondState.result.failed_index, 2);
    assert.equal(secondState.result.resource_ids.length, 2);
    await f.stopFailing();
    const third = await propose();
    assert.equal(third.requiresApproval, true);
    assert.equal(third.isRetry, true);
    assert.equal((await f.action(third.actionId)).params.__deft_bulk_retry_of_action_id, second.actionId);
    assert.equal((await f.approveOnWeb(third.actionId)).status, 200);
    const done = await f.action(third.actionId);
    assert.equal(done.result.created, 1);
    assert.equal(done.result.replayed, 2);
    assert.equal(done.result.status, 'completed');
    assert.deepEqual((await f.action(first.actionId)).result, firstState.result);
    assert.deepEqual((await f.action(second.actionId)).result, secondState.result);
    for (const p of [first, second, third]) assert.equal((await f.receipts(p.actionId)).length, 1);
    assert.deepEqual(await f.serials(), ['FIRST', 'SECOND', 'THIRD']);
  });
});
