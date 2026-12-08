import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { executeActionDirect } from '../src/lib/agent-actions.js';
import { closeDb } from '../src/lib/db.js';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import { agentRoutes } from '../src/routes/agent.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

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
  return { orgId, ownerId, input, failRow, stopFailing, approveOnWeb, serials, action, receipts, cleanup };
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
