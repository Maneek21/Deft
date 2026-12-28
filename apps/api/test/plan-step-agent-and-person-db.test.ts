/** A step of a plan that is given to an agent sees what the agent and the plan's maker may both see. */
import './fixtures/app-run-enabled-env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { humanModuleActor, installModuleFromManifest, createModuleRecord, updateModuleInstallation } from '../src/lib/module-service.js';
import { linkModuleRecordToTask } from '../src/lib/module-task-links.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { personMayGiveAgentWork } from '../src/lib/person-behind-agent.js';
import { shutdownAppRunRuntime } from '../src/lib/app-run-runtime.js';
import { databaseCompleteAppRunTestKeyringFixture } from './fixtures/app-run-test-keyrings.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const databaseUrl = safeTestDatabaseUrl();
after(async () => { await shutdownAppRunRuntime(); await closeDb(); });

test('an agent working on a plan reads apps for the person who made it, and for itself at its own work', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const [orgId, ownerId, memberId, agentUser, employeeId, projectId] = Array.from({ length: 6 }, () => randomUUID());
  const [openTask, agentsTask, sharedTask, runId, snapshotId] = Array.from({ length: 5 }, () => randomUUID());
  const slug = `kit-${randomUUID().slice(0, 8)}`;
  try {
    await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$1,$1)', [orgId]);
    for (const [id, role] of [[ownerId, 'owner'], [memberId, 'member'], [agentUser, 'member']]) {
      await client.query('INSERT INTO users (id,name,email) VALUES ($1,$1,$2)', [id, `${id}@example.test`]);
      await client.query('INSERT INTO org_members (id,org_id,user_id,role) VALUES ($1,$2,$3,$4)', [randomUUID(), orgId, id, role]);
    }
    await client.query("INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by) VALUES ($1,$2,$3,'Keeper',$4,'custom','Keep the kit','conservative',$5)",
      [employeeId, orgId, agentUser, `keeper-${slug}`, ownerId]);
    const before = await client.query<{ runtime_kind: string; is_byoa: boolean }>('SELECT runtime_kind, is_byoa FROM agent_employees WHERE id=$1', [employeeId]);
    await client.query('UPDATE agent_employees SET heartbeat_overrides=$2 WHERE id=$1', [employeeId, { access_policy: { preset: 'private' } }]);
    for (const [person, may] of [[agentUser, true], [ownerId, true], [memberId, false]] as const) {
      assert.equal(await personMayGiveAgentWork(orgId, person, employeeId), may, 'a private agent plans its own work and works for its owner');
    }
    await client.query("UPDATE agent_employees SET heartbeat_overrides='{}' WHERE id=$1", [employeeId]);
    await client.query('INSERT INTO projects (id,org_id,name,prefix,lead_id) VALUES ($1,$2,$1,$3,$4)', [projectId, orgId, `KT${slug.slice(4, 9).toUpperCase()}`, ownerId]);
    const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
    const installation = await installModuleFromManifest(owner, {
      schema_version: '1', id: `test.${slug}`, slug, version: '1.0.0', name: 'Kit',
      collections: [{ key: 'items', name: 'Items', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
        search: { title_field: 'name', fields: ['name'] }, views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }] }],
    }, { source: 'sideloaded' });
    await updateModuleInstallation(owner, slug, { agent_access: 'read' });
    const { record } = await createModuleRecord(owner, { module_id: installation.module_id, collection_key: 'items', data: { name: 'Tripod' },
      expected_manifest_digest: installation.manifest_digest, idempotency_key: randomUUID() });
    assert.ok(record);
    const restricted = (...people: string[]) => ({ visibility: 'restricted', visible_user_ids: people });
    for (const [index, [id, metadata]] of ([
      [openTask, {}], [agentsTask, restricted(ownerId, agentUser)], [sharedTask, restricted(ownerId, agentUser, memberId)],
    ] as const).entries()) {
      await client.query('INSERT INTO tasks (id,org_id,project_id,number,title,created_by,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id, orgId, projectId, index + 1, `Task ${id}`, ownerId, metadata]);
      await linkModuleRecordToTask(owner, id, record.resource_id);
    }
    const call = (tool: string, input: Record<string, unknown>, person: string) => executeToolCall(tool, input, orgId, person, undefined, employeeId);
    const linked = async (person: string) => {
      const answer = await call('module_record_task_links', { resource_id: record.resource_id }, person);
      return { ids: new Set((answer.result.tasks as Array<{ task_id: string }>).map((task) => task.task_id)), text: JSON.stringify(answer) };
    };
    assert.deepEqual((await linked(agentUser)).ids, new Set([openTask, agentsTask, sharedTask]), 'the agent at its own work');
    const forMember = await linked(memberId);
    assert.deepEqual(forMember.ids, new Set([openTask, sharedTask]), 'the agent on a plan of a member');
    assert.ok(!forMember.text.includes(agentsTask));
    assert.equal((await call('module_record_get', { record_id: record.id }, memberId)).result.record.id, record.id, 'records have no rule per person');

    // Somebody who left the workspace, and Defty's own row as the agent of a plan.
    for (const tool of ['module_list', 'module_record_get', 'module_record_task_links']) {
      assert.equal((await call(tool, { record_id: record.id, resource_id: record.resource_id }, randomUUID())).result.code, 'NOT_AVAILABLE_TO_GUESTS', tool);
    }
    await client.query("UPDATE agent_employees SET slug='defty-system', runtime_kind='defty_system', is_byoa=false WHERE id=$1", [employeeId]);
    assert.deepEqual((await linked(memberId)).ids, new Set([openTask, sharedTask]), 'Defty shows what the person may open, not what names Defty');
    assert.deepEqual((await linked(ownerId)).ids, new Set([openTask, agentsTask, sharedTask]));
    await client.query("UPDATE agent_employees SET slug=$2, runtime_kind=$3, is_byoa=$4 WHERE id=$1", [employeeId, `keeper-${slug}`, before.rows[0]!.runtime_kind, before.rows[0]!.is_byoa]);

    for (const [tool, input] of [
      ['app_runtime_action_list', {}], ['app_runtime_action_get', { runtime_binding_id: randomUUID() }],
      ['app_action_batch_get', { batch_id: randomUUID() }], ['app_action_batch_cancel', { batch_id: randomUUID() }],
      ['app_runtime_action_request', { runtime_binding_id: randomUUID(), idempotency_key: 'one', input: {} }],
    ] as const) {
      assert.equal((await call(tool, input, memberId)).result.code, 'APP_RUN_ACCESS_DENIED', tool);
    }
    assert.notEqual((await call('app_runtime_action_list', {}, agentUser)).result.code, 'APP_RUN_ACCESS_DENIED');

    await client.query(`INSERT INTO capability_provider_snapshots (id, org_id, provider_kind, provider_instance_id, adapter_contract_version, snapshot_digest, safe_snapshot, captured_at)
      VALUES ($1, $2, 'mcp', 'connection', 'deft.capability.v1', $3, '{}', now())`, [snapshotId, orgId, `sha256:${'1'.repeat(64)}`]);
    await client.query(`INSERT INTO app_runs (id, org_id, contract_version, origin_kind, initiating_actor_type, initiating_actor_id,
        execution_actor_type, execution_actor_id, provider_kind, provider_instance_id, operation_name, provider_snapshot_id,
        state, risk_class, review_requirement, review_scope, retry_class, retention_class, idempotency_key_version,
        idempotency_fingerprint, input_fingerprint_key_version, input_fingerprint, authorization_snapshot, safe_preview,
        root_run_id, input_expires_at, result_expires_at, idempotency_expires_at, attempt_limit)
      VALUES ($1, $2, 'deft.app_run.v1', 'core', 'agent_employee', $3, 'agent_employee', $3, 'mcp', 'connection',
        'review', $4, 'pending_approval', 'external_write', 'always', 'per_invocation', 'idempotent_with_key',
        'standard', 'v1', $5, 'v1', $6, '{}', '{}', $1,
        now() + interval '5 minutes', now() + interval '10 minutes', now() + interval '1 day', 1)`,
    [runId, orgId, employeeId, snapshotId, `hmac-sha256:${'1'.repeat(64)}`, `hmac-sha256:${'2'.repeat(64)}`]);
    // The runtime starts only with every key the stored rows name, this one and those of earlier test files.
    const keyrings = await databaseCompleteAppRunTestKeyringFixture('plan-step');
    process.env.DEFT_APP_RUN_KEYRINGS = keyrings.environment;
    keyrings.keys.destroy();
    assert.equal((await call('app_run_get', { run_id: runId }, agentUser)).result.run.id, runId, 'a run of its own');
    await assert.rejects(call('app_run_get', { run_id: runId }, memberId), 'a run the member may not see');
  } finally {
    await client.query('BEGIN');
    await client.query("SELECT set_config('deft.app_run_maintenance', 'on', true)");
    for (const table of ['app_runs', 'capability_provider_snapshots']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await client.query('COMMIT');
    for (const table of ['cross_references', 'audit_log', 'module_record_relations', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'tasks', 'projects', 'agent_employees', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[ownerId, memberId, agentUser]]);
    await client.end();
  }
});
