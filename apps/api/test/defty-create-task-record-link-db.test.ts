import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';

import { closeDb } from '../src/lib/db.js';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { summarizeConfirmedAction } from '../src/lib/agent-action-confirmation.js';
import { normalizeCompiledToolCalls } from '../src/lib/agent-action-proposals.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import {
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  updateModuleInstallation,
} from '../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';

// Defty in chat proposes its writes; it does not run again after the approval,
// so it could never link a task it was creating (the task has no id until
// then). create_task's link_record links the new task to an app record in the
// same approval, with the same checks as module_record_task_link.

const databaseUrl = safeTestDatabaseUrl();
after(closeDb);

async function seed(client: pg.Client) {
  const suffix = randomUUID().slice(0, 8);
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const projectId = randomUUID();
  const slug = `vendor-tracker-${suffix}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Made-up vendors', `made-up-vendors-${suffix}`]);
  await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up owner',$2,'human',false)`, [ownerId, `owner-${suffix}@example.test`]);
  await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)`, [randomUUID(), orgId, ownerId]);
  await client.query(`INSERT INTO projects (id,org_id,name,prefix,lead_id) VALUES ($1,$2,'Operations',$3,$4)`, [projectId, orgId, `OP${suffix.toUpperCase()}`, ownerId]);
  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installation = await installModuleFromManifest(owner, {
    schema_version: '1', id: `test.deft.${slug}`, slug, version: '1.0.0', name: 'Vendor tracker',
    collections: [{
      key: 'vendors', name: 'Vendors', singular_name: 'Vendor',
      fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
      search: { title_field: 'name', fields: ['name'] },
      views: [{ key: 'all', name: 'All vendors', type: 'table', fields: ['name'] }],
    }],
  }, { source: 'sideloaded' });
  await updateModuleInstallation(owner, slug, { agent_access: 'write' });
  const created = await createModuleRecord(owner, {
    module_id: installation.module_id, collection_key: 'vendors', data: { name: 'Acme Hosting' }, relations: {},
    expected_manifest_digest: installation.manifest_digest, idempotency_key: `seed-${suffix}`,
  });
  const resourceId = created.record!.resource_id;
  const propose = (params: Record<string, unknown>) => executeActionDirect('create_task', {
    title: 'Call Acme Hosting about the renewal', project_name: 'Operations', ...params,
  }, orgId, ownerId, null, 'quick', { source: 'agent_chat', forceApproval: true });
  const action = async (id: string) => (await client.query('SELECT params, result, approval_status FROM agent_actions WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0];
  const links = async (taskId: string) => (await client.query(
    `SELECT source_id FROM cross_references WHERE org_id = $1 AND source_type = 'module_record' AND target_type = 'task' AND target_id = $2`,
    [orgId, taskId],
  )).rows.map((row) => row.source_id as string);
  return { orgId, ownerId, owner, slug, resourceId, propose, action, links };
}

test('Defty proposes a task for an app record; one approval creates it and links it', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const s = await seed(client);
    const proposed = await s.propose({ link_record: s.resourceId });
    assert.equal(proposed.requiresApproval, true, JSON.stringify(proposed));
    const pending = await s.action(proposed.actionId!);
    assert.equal(pending.params.link_record, s.resourceId);
    assert.equal(pending.params.link_record_title, 'Acme Hosting');

    const approved = await approveAction(proposed.actionId!, s.ownerId);
    assert.equal(approved.status, 'approved', JSON.stringify(approved));
    const done = await s.action(proposed.actionId!);
    assert.ok(done.result.linked_record.edge_id, JSON.stringify(done.result));
    assert.equal(done.result.linked_record.error, undefined);
    assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
    assert.match(summarizeConfirmedAction({ action: 'create_task', params: done.params, result: done.result } as never),
      /^Created OP\w+-1: Call Acme Hosting about the renewal\. Linked to the App record\.$/);
  } finally {
    await client.end();
  }
});

test('without link_record, create_task is unchanged and links nothing', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const s = await seed(client);
    const proposed = await s.propose({});
    await approveAction(proposed.actionId!, s.ownerId);
    const done = await s.action(proposed.actionId!);
    assert.equal(done.result.linked_record, undefined);
    assert.deepEqual(await s.links(done.result.task_id), []);
  } finally {
    await client.end();
  }
});

test('a record Defty may not see is refused before anything is proposed', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const s = await seed(client);
    const other = await seed(client);
    // Another workspace's record, a made-up id, an App Defty may only read
    // (linking needs write), and an App closed to Defty.
    await assert.rejects(s.propose({ link_record: other.resourceId }));
    await assert.rejects(s.propose({ link_record: `module_record:${randomUUID()}` }));
    await assert.rejects(s.propose({ link_record: 'not-a-resource-id' }));
    await updateModuleInstallation(s.owner, s.slug, { agent_access: 'read' });
    await assert.rejects(s.propose({ link_record: s.resourceId }));
    await updateModuleInstallation(s.owner, s.slug, { agent_access: 'none' });
    await assert.rejects(s.propose({ link_record: s.resourceId }));
    const count = (await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE org_id = $1', [s.orgId])).rows[0].n;
    assert.equal(count, 0);
  } finally {
    await client.end();
  }
});

test('if the App is closed to Defty before approval, the task is still created and says it was not linked', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const s = await seed(client);
    const proposed = await s.propose({ link_record: s.resourceId });
    await updateModuleInstallation(s.owner, s.slug, { agent_access: 'none' });
    const approved = await approveAction(proposed.actionId!, s.ownerId);
    assert.equal(approved.status, 'approved', JSON.stringify(approved));
    const done = await s.action(proposed.actionId!);
    assert.ok(done.result.task_id);
    assert.ok(done.result.linked_record.error);
    assert.equal(done.result.linked_record.edge_id, undefined);
    assert.deepEqual(await s.links(done.result.task_id), []);
    assert.match(summarizeConfirmedAction({ action: 'create_task', params: done.params, result: done.result } as never),
      /It could not be linked to the App record; link it from the record\.$/);
  } finally {
    await client.end();
  }
});

test('Defty chat: the proposal keeps link_record from the model or the compiler, and a bad record drops it with a warning', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const s = await seed(client);
    const compiled = normalizeCompiledToolCalls([{ name: 'create_task', input: {
      title: 'Call Acme Hosting about the renewal', project_name: 'Operations', link_record: s.resourceId,
    } }], { orgId: s.orgId, promptContent: 'Create a task and link it to Acme Hosting', sourceMessageId: randomUUID() });
    assert.equal(compiled.actions[0]?.params.link_record, s.resourceId);

    const bareId = s.resourceId.slice('module_record:'.length);
    const resolved = await resolvePendingActionTargets(s.orgId, s.ownerId, randomUUID(), [
      { action: 'create_task', params: { title: 'Call Acme Hosting', project_name: 'Operations', link_record: bareId } },
      { action: 'create_task', params: { title: 'Call someone else', project_name: 'Operations', link_record: `module_record:${randomUUID()}` } },
    ]);
    assert.equal(resolved.actions.length, 1);
    assert.equal(resolved.actions[0].params.link_record, s.resourceId);
    assert.equal(resolved.actions[0].params.link_record_title, 'Acme Hosting');
    assert.deepEqual(resolved.warnings, ['I could not link that task to the app record: it was not found, or you cannot link tasks to it.']);
  } finally {
    await client.end();
  }
});

test('an agent employee proposes a linked task as its own user; its access never stands in for a guest requester', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const s = await seed(client);
    const agentUserId = randomUUID();
    const employeeId = randomUUID();
    await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up agent',$2,'agent',true)`, [agentUserId, `agent-${agentUserId}@example.test`]);
    await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'member',true)`, [randomUUID(), s.orgId, agentUserId]);
    await client.query(`INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by,is_byoa)
      VALUES ($1,$2,$3,'Made-up agent',$4,'custom','Made-up agent for this test.','conservative',$5,true)`, [employeeId, s.orgId, agentUserId, `agent-${employeeId}`, s.ownerId]);
    await agentMayChangeRecords(s.orgId, employeeId);
    const params = { title: 'Call Acme Hosting about the renewal', project_name: 'Operations', link_record: s.resourceId };
    // The MCP path: the employee's proposal carries its own (shadow) user.
    const proposed = await executeActionDirect('create_task', { ...params }, s.orgId, agentUserId, null, 'quick', { agentEmployeeId: employeeId, source: 'mcp_api', forceApproval: true });
    assert.equal(proposed.requiresApproval, true, JSON.stringify(proposed));
    assert.equal((await s.action(proposed.actionId!)).params.link_record_title, 'Acme Hosting');
    // A guest requester is refused, whoever proposes.
    const guestId = randomUUID();
    await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up guest',$2,'human',false)`, [guestId, `guest-${guestId}@example.test`]);
    await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'guest',true)`, [randomUUID(), s.orgId, guestId]);
    await assert.rejects(executeActionDirect('create_task', { ...params }, s.orgId, guestId, null, 'quick', { agentEmployeeId: employeeId, source: 'agent_chat', forceApproval: true }));
  } finally {
    await client.end();
  }
});
