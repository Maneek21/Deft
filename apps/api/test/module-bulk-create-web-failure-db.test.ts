import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { executeActionDirect, moduleBulkCreateParamsRunnable } from '../src/lib/agent-actions.js';
import { loadActionRequesterId } from '../src/lib/agent-action-requester.js';
import { MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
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
  const moduleSlug = `bulk-failure-${suffix}`;
  const trigger = `bulk_failure_${suffix.replaceAll('-', '')}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Bulk failure', `bulk-failure-${suffix}`]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [ownerId, 'Made-up owner', `bulk-failure-${suffix}@example.test`]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role) VALUES ($1,$2,$3,'owner')`, [randomUUID(), orgId, ownerId]);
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
  /** The web approve route, as a signed-in reviewer (the owner unless named) with a live web session. */
  const approveOnWeb = async (actionId: string, reviewer: { id: string; role: string } = { id: ownerId, role: 'owner' }) => {
    const sid = randomUUID();
    await client.query(
      `INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at) VALUES ($1, $2, $3, 'synthetic', now() + interval '1 hour')`,
      [sid, reviewer.id, orgId],
    );
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: reviewer.id, email: `bulk-failure-${suffix}@example.test`, org_id: orgId, role: reviewer.role, sid } as any);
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
    for (const table of ['web_sessions', 'attention_items', 'action_receipts', 'agent_action_approvers', 'module_mutation_receipts', 'agent_actions', 'module_record_relations', 'module_records', 'module_versions', 'module_installations', 'agent_employees', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM orgs WHERE id = $1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[ownerId, ...extraUsers]]).catch(() => undefined);
  };
  const extraUsers: string[] = [];
  /** An agent employee of this workspace, as the employee MCP tools see it. */
  const employee = async () => {
    const userId = randomUUID();
    const employeeId = randomUUID();
    const slug = `bulk-failure-employee-${suffix}`;
    extraUsers.push(userId);
    await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [userId, 'Made-up employee', `bulk-failure-employee-${suffix}@example.test`]);
    await client.query(`INSERT INTO org_members (id,org_id,user_id,role) VALUES ($1,$2,$3,'member')`, [randomUUID(), orgId, userId]);
    await client.query(`INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by)
      VALUES ($1,$2,$3,'Bulk failure employee',$4,'custom','Test bulk write','autonomous',$5)`, [employeeId, orgId, userId, slug, ownerId]);
    await agentMayChangeRecords(orgId, employeeId);
    return { userId, employeeId, slug, ctx: { org_id: orgId, employee_id: employeeId, employee_slug: slug, trust_level: 'autonomous' as const, scopes: ['write:modules'] } };
  };
  return { orgId, ownerId, input, failRow, stopFailing, approveOnWeb, serials, action, receipts, cleanup, employee };
}

test('a bulk create approved on the web that fails part-way is settled as failed, with its progress, and a resubmission finishes it', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try {
    await f.failRow('ROWB');
    const batch = f.input('partial', ['ROWA', 'ROWB', 'ROWC']);
    const proposal = await executeActionDirect('module_record_bulk_create', batch, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    assert.equal(proposal.requiresApproval, true);

    const answer = await f.approveOnWeb(proposal.actionId);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    // Failed, with the reason: no "approve again".
    assert.equal(answer.body.status, 'failed', JSON.stringify(answer.body));
    assert.equal(answer.body.retryable, undefined);
    assert.match(answer.body.error ?? '', /Bulk import stopped at row 2/);
    assert.deepEqual(await f.serials(), ['ROWA']);
    const settled = await f.action(proposal.actionId);
    assert.equal(settled.approval_status, 'approved');
    assert.notEqual(settled.executed_at, null);
    assert.match(settled.error ?? '', /Bulk import stopped at row 2/);
    // The progress is kept: what was made, and where it stopped.
    assert.equal(settled.result?.status, 'partial_failed', JSON.stringify(settled.result));
    assert.equal(settled.result?.created, 1);
    assert.equal(settled.result?.failed_index, 1);
    // The failed decision is signed.
    const signed = await f.receipts(proposal.actionId);
    assert.equal(signed.length, 1);
    assert.equal(signed[0].decision, 'approved');
    assert.match(signed[0].decision_reason ?? '', /execution failed/);

    // Approving it again does not run it again, and never answers 500.
    const again = await f.approveOnWeb(proposal.actionId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'failed');
    assert.deepEqual(await f.serials(), ['ROWA']);

    // Resubmitting the same batch starts a linked retry that needs its own approval
    // and imports only what is missing.
    await f.stopFailing();
    const retry = await executeActionDirect('module_record_bulk_create', batch, f.orgId, f.ownerId, null, 'full', { source: 'defty_capture' });
    assert.equal(retry.requiresApproval, true);
    assert.equal(retry.isRetry, true);
    assert.notEqual(retry.actionId, proposal.actionId);
    const finished = await f.approveOnWeb(retry.actionId);
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    assert.deepEqual(await f.serials(), ['ROWA', 'ROWB', 'ROWC']);
    const done = await f.action(retry.actionId);
    assert.equal(done.result?.status, 'completed');
    assert.equal(done.result?.created, 2);
    assert.equal(done.result?.replayed, 1);
  } finally {
    await f.cleanup();
    await client.end();
  }
});

test('a bulk create left pending after its rows were scrubbed answers 409 and stays as it is', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try {
    // A row as the old web path left one: pending again, with only the history fields kept.
    const id = randomUUID();
    const scrubbed = {
      module_id: f.input('x', []).module_id, module_name: 'Equipment register', collection_key: 'assets', collection_name: 'Assets',
      expected_manifest_digest: f.input('x', []).expected_manifest_digest, row_count: 2, changed_fields: ['serial'],
      input_digest: `sha256:${'c'.repeat(64)}`, idempotency_digest: `sha256:${'d'.repeat(64)}`,
    };
    await client.query(`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, error, result)
       VALUES ($1, $2, $3, 'defty_capture', 'module_record_bulk_create', $4::jsonb, 'full', 'pending', 'Bulk import stopped at row 2: record creation failed', $5::jsonb)`,
    [id, f.orgId, f.ownerId, JSON.stringify(scrubbed), JSON.stringify({ lifecycle_state: 'failed', retryable: true })]);

    const answer = await f.approveOnWeb(id);
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.code, 'INVALID_STATE');
    assert.match(answer.body.error ?? '', /can no longer run/);
    const row = await f.action(id);
    assert.equal(row.approval_status, 'pending');
    assert.equal(row.approved_by_user_id, null);
    assert.deepEqual(await f.serials(), []);
  } finally {
    await f.cleanup();
    await client.end();
  }
});

test('a bulk create refused before it runs (an exhausted daily budget) keeps its rows, stays pending, and runs once the budget is back', { skip: !canRun }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const f = await fixture(client).catch(async (error) => { await client.end(); throw error; });
  try {
    const worker = await f.employee();
    const proposed = await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!(
      { ...f.input('budget', ['ROWA', 'ROWB']), caller_employee_slug: worker.slug }, worker.ctx,
    );
    assert.notEqual(proposed.isError, true, proposed.content[0]?.text);
    const actionId = JSON.parse(proposed.content[0]!.text).approval_id as string;
    const pending = await f.action(actionId);
    const reviewerId = await loadActionRequesterId(pending);
    const [membership] = (await client.query('SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2', [f.orgId, reviewerId])).rows;
    const reviewer = { id: reviewerId, role: membership?.role ?? 'owner' };

    // The employee has used up today's actions: the import is refused before it starts.
    await client.query('UPDATE agent_employees SET daily_action_count = max_daily_actions WHERE id = $1', [worker.employeeId]);
    const refused = await f.approveOnWeb(actionId, reviewer);
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.status, 'pending', JSON.stringify(refused.body));
    assert.equal(refused.body.retryable, true);
    const kept = await f.action(actionId);
    assert.equal(kept.approval_status, 'pending');
    assert.equal(kept.executed_at, null);
    assert.equal(moduleBulkCreateParamsRunnable(kept.params), true, 'its rows and key are kept');
    assert.deepEqual(await f.serials(), []);

    // A new day: approving it again runs it.
    await client.query('UPDATE agent_employees SET daily_action_count = 0 WHERE id = $1', [worker.employeeId]);
    const ran = await f.approveOnWeb(actionId, reviewer);
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.deepEqual(await f.serials(), ['ROWA', 'ROWB']);
    const done = await f.action(actionId);
    assert.equal(done.approval_status, 'approved');
    assert.equal(done.result?.status, 'completed');
  } finally {
    await f.cleanup();
    await client.end();
  }
});
