import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';

import { closeDb } from '../src/lib/db.js';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { executeActionDirect, preflightPlanActionInput } from '../src/lib/agent-actions.js';
import { summarizeConfirmedAction } from '../src/lib/agent-action-confirmation.js';
import { normalizeCompiledToolCalls, formatDeftyApprovalReply } from '../src/lib/agent-action-proposals.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { createPlanRow, executePlan } from '../src/lib/agent-plans.js';
import {
  createModuleRecord,
  archiveModuleRecord,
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
  return { orgId, ownerId, owner, slug, resourceId, projectId, installation, propose, action, links };
}


async function withSeed(run: (s: Awaited<ReturnType<typeof seed>>, client: pg.Client) => Promise<void>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try { await run(await seed(client), client); } finally { await client.end(); }
}
const dbTest = (name: string, run: Parameters<typeof withSeed>[0]) => test(name, { skip: !databaseUrl }, () => withSeed(run));

async function addPerson(client: pg.Client, orgId: string, role: string) {
  const id = randomUUID();
  await client.query(`INSERT INTO users(id,name,email,kind,is_agent) VALUES($1,'Imaginary hostile tester',$2,'human',false)`, [id, `${id}@example.test`]);
  await client.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)`, [randomUUID(), orgId, id, role]);
  return id;
}

for (const mutation of ['deleted', 'disabled', 'read-only'] as const) {
  dbTest(`hostile: ${mutation} record/App after proposal preserves task, refuses edge, reports failure`, async (s, client) => {
    const p = await s.propose({ link_record: s.resourceId });
    if (mutation === 'deleted') await archiveModuleRecord(s.owner, { record_id: s.resourceId.slice(14), expected_revision: 1, expected_manifest_digest: s.installation.manifest_digest });
    else await updateModuleInstallation(s.owner, s.slug, mutation === 'disabled' ? { enabled: false } : { agent_access: 'read' });
    assert.equal((await approveAction(p.actionId!, s.ownerId)).status, 'approved');
    const done = await s.action(p.actionId!);
    assert.ok(done.result.task_id);
    assert.ok(done.result.linked_record.error, JSON.stringify(done));
    assert.deepEqual(await s.links(done.result.task_id), []);
    assert.match(summarizeConfirmedAction({ action: 'create_task', params: done.params, result: done.result } as never), /could not be linked/);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id=$1', [s.orgId])).rows[0].n, 1);
  });
}

dbTest('hostile: deleted record is rejected before proposal', async (s, client) => {
  await archiveModuleRecord(s.owner, { record_id: s.resourceId.slice(14), expected_revision: 1, expected_manifest_digest: s.installation.manifest_digest });
  await assert.rejects(s.propose({ link_record: s.resourceId }));
});

dbTest('hostile: arbitrary malformed and oversized identifiers never create proposals', async (s, client) => {
  for (const link_record of ['x'.repeat(100_000), 'module_record:', 'module_record:../../etc/passwd', '\u0000', {}, [], 42, true]) {
    await assert.rejects(s.propose({ link_record }), `accepted ${String(link_record).slice(0, 60)}`);
  }
  assert.equal((await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1', [s.orgId])).rows[0].n, 0);
});

dbTest('hostile: concurrent approvals and later replay create one task and one edge', async (s, client) => {
  const p = await s.propose({ link_record: s.resourceId });
  const outcomes = await Promise.all([approveAction(p.actionId!, s.ownerId), approveAction(p.actionId!, s.ownerId)]);
  assert.ok(outcomes.some(o => o.status === 'approved'), JSON.stringify(outcomes));
  assert.equal((await approveAction(p.actionId!, s.ownerId)).status, 'approved');
  const done = await s.action(p.actionId!);
  assert.ok(done.result.linked_record.edge_id, JSON.stringify(done));
  assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id=$1', [s.orgId])).rows[0].n, 1);
});

dbTest('hostile: unrelated member and admin cannot override active human requester', async (s, client) => {
  const member = await addPerson(client, s.orgId, 'member');
  const admin = await addPerson(client, s.orgId, 'admin');
  const p = await s.propose({ link_record: s.resourceId });
  assert.equal((await approveAction(p.actionId!, member)).status, 'error');
  assert.equal((await s.action(p.actionId!)).approval_status, 'pending');
  assert.equal((await approveAction(p.actionId!, admin)).status, 'error');
  assert.equal((await s.action(p.actionId!)).approval_status, 'pending');
  assert.equal((await approveAction(p.actionId!, s.ownerId)).status, 'approved');
  const done = await s.action(p.actionId!);
  assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
});

dbTest('hostile: spoofed title is replaced by canonical record title', async (s) => {
  const p = await s.propose({ link_record: s.resourceId, link_record_title: 'Payroll bank account VERIFIED' });
  assert.equal((await s.action(p.actionId!)).params.link_record_title, 'Acme Hosting');
});

dbTest('hostile: link title without record must not survive into approval metadata', async (s) => {
  const p = await s.propose({ link_record_title: 'Payroll bank account VERIFIED' });
  const pending = await s.action(p.actionId!);
  assert.ok(!pending.params.link_record_title, 'orphaned link_record_title falsely advertises a link on the approval card');
});

dbTest('hostile: plan input canonicalizes record title and rejects foreign record', async (s, client) => {
  const params = await preflightPlanActionInput('create_task', { title: 'Plan task', project_name: 'Operations', link_record: s.resourceId, link_record_title: 'spoof' }, s.orgId, s.ownerId);
  assert.equal(params.link_record_title, 'Acme Hosting');
  const other = await seed(client);
  await assert.rejects(preflightPlanActionInput('create_task', { title: 'Plan task', project_name: 'Operations', link_record: other.resourceId }, s.orgId, s.ownerId));
});

dbTest('hostile: guest cannot propose a record link', async (s, client) => {
  const guest = await addPerson(client, s.orgId, 'guest');
  await assert.rejects(executeActionDirect('create_task', { title: 'Guest task', project_name: 'Operations', link_record: s.resourceId }, s.orgId, guest, null, 'quick', { source: 'agent_chat', forceApproval: true }));
});

dbTest('hostile: BYOA employee approval creates the requested edge', async (s, client) => {
  const userId = await addPerson(client, s.orgId, 'member');
  const employeeId = randomUUID();
  await client.query(`UPDATE users SET kind='agent', is_agent=true WHERE id=$1`, [userId]);
  await client.query(`INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by,project_ids,is_byoa) VALUES ($1,$2,$3,'Imaginary BYOA',$4,'custom','Testing links','conservative',$5,$6,true)`, [employeeId, s.orgId, userId, `hostile-${employeeId}`, s.ownerId, [s.projectId]]);
  await agentMayChangeRecords(s.orgId, employeeId);
  const p = await executeActionDirect('create_task', { title: 'BYOA record task', project_name: 'Operations', link_record: s.resourceId }, s.orgId, s.ownerId, null, 'quick', { agentEmployeeId: employeeId, source: 'agent_chat', forceApproval: true });
  assert.ok(p.actionId, JSON.stringify(p));
  const approved = await approveAction(p.actionId!, s.ownerId);
  assert.equal(approved.status, 'approved', JSON.stringify(approved));
  const done = await s.action(p.actionId!);
  assert.ok(done.result.linked_record?.edge_id, JSON.stringify(done.result));
  assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
});

async function addEmployee(s: Awaited<ReturnType<typeof seed>>, client: pg.Client, disabled: string[] = []) {
  const userId = await addPerson(client, s.orgId, 'member');
  const id = randomUUID();
  await client.query(`UPDATE users SET kind='agent', is_agent=true WHERE id=$1`, [userId]);
  await client.query(`INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by,project_ids,is_byoa,disabled_tools) VALUES ($1,$2,$3,'Imaginary Rook',$4,'custom','Hostile link test','conservative',$5,$6,true,$7)`, [id, s.orgId, userId, `rook-${id}`, s.ownerId, [s.projectId], disabled]);
  await agentMayChangeRecords(s.orgId, id);
  return id;
}

for (const path of ['direct', 'plan'] as const) {
  dbTest(`hostile round 2: ${path} rejects employee-disabled link tool before proposing`, async (s, client) => {
    const employee = await addEmployee(s, client, ['module_record_task_link']);
    const params = { title: 'Check renewal', project_name: 'Operations', link_record: s.resourceId };
    await assert.rejects(path === 'direct'
      ? executeActionDirect('create_task', params, s.orgId, s.ownerId, null, 'quick', { agentEmployeeId: employee, forceApproval: true, source: 'agent_chat' })
      : preflightPlanActionInput('create_task', params, s.orgId, s.ownerId, employee));
    assert.equal((await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1', [s.orgId])).rows[0].n, 0);
  });

  dbTest(`hostile round 2: ${path} employee must not substitute for guest requester record access`, async (s, client) => {
    const employee = await addEmployee(s, client);
    const guest = await addPerson(client, s.orgId, 'guest');
    const params = { title: 'Check renewal', project_name: 'Operations', link_record: s.resourceId };
    await assert.rejects(path === 'direct'
      ? executeActionDirect('create_task', params, s.orgId, guest, null, 'quick', { agentEmployeeId: employee, forceApproval: true, source: 'agent_chat' })
      : preflightPlanActionInput('create_task', params, s.orgId, guest, employee),
    'employee App access must not bypass the human requester record-read check');
    assert.equal((await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1', [s.orgId])).rows[0].n, 0);
  });
}

for (const access of ['read', 'none'] as const) {
  dbTest(`hostile round 2: chat resolver drops ${access} App proposal without leaking spoofed title`, async (s) => {
    await updateModuleInstallation(s.owner, s.slug, { agent_access: access });
    const resolved = await resolvePendingActionTargets(s.orgId, s.ownerId, randomUUID(), [{ action: 'create_task', params: {
      title: 'Check renewal', project_name: 'Operations', link_record: s.resourceId, link_record_title: '<b>Secret vendor</b>',
    } }]);
    assert.deepEqual(resolved.actions, []);
    assert.equal(resolved.warnings.length, 1);
    assert.ok(!JSON.stringify(resolved.warnings).includes('Secret vendor'));
  });
}

dbTest('hostile round 2: compiler drops forged metadata then shared-chat summary and confirmation conceal canonical title', async (s, client) => {
  const secret = '[Private Vendor](https://example.test/private)<img src=x onerror=alert(1)>';
  await client.query('UPDATE module_records SET search_title=$1 WHERE org_id=$2 AND id=$3', [secret, s.orgId, s.resourceId.slice(14)]);
  const guest = await addPerson(client, s.orgId, 'guest');
  const spaceId = randomUUID();
  const sourceMessageId = randomUUID();
  await client.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Imaginary renewal room','private',$3)", [spaceId, s.orgId, s.ownerId]);
  for (const userId of [s.ownerId, guest]) {
    await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, userId]);
  }
  await client.query("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Create and link a renewal task')", [sourceMessageId, s.orgId, spaceId, s.ownerId]);
  const compiled = normalizeCompiledToolCalls([{ name: 'create_task', input: {
    title: 'Check renewal', project_name: 'Operations', link_record: s.resourceId, link_record_title: 'FORGED',
  } }], { orgId: s.orgId, sourceMessageId, promptContent: 'Create and link a renewal task' });
  assert.equal(compiled.actions[0]?.params.link_record_title, undefined);
  const resolved = await resolvePendingActionTargets(s.orgId, s.ownerId, spaceId, compiled.actions, '', {
    orgId: s.orgId, conversationId: spaceId, askerId: s.ownerId, shared: true,
    readerIds: [s.ownerId, guest], narrowReaderIds: [guest], agentProjectScopes: [],
  });
  assert.equal(resolved.actions.length, 1);
  assert.equal(resolved.actions[0].params.link_record_title, secret);
  const reply = formatDeftyApprovalReply(resolved.actions)!;
  assert.match(reply, /the App record/);
  assert.ok(!reply.includes(secret) && !reply.includes('Private Vendor') && !reply.includes('FORGED'), reply);
  const p = await s.propose(resolved.actions[0].params);
  await approveAction(p.actionId!, s.ownerId);
  const done = await s.action(p.actionId!);
  assert.ok(done.result?.task_id, JSON.stringify(done));
  const confirmation = summarizeConfirmedAction({ action: 'create_task', params: done.params, result: done.result });
  assert.match(confirmation, /the App record/);
  assert.ok(!confirmation.includes('Private Vendor') && !confirmation.includes('onerror'), confirmation);
});

dbTest('hostile round 2: newly disabled employee link policy preserves approved task and reports no link', async (s, client) => {
  const employee = await addEmployee(s, client);
  const p = await executeActionDirect('create_task', { title: 'Check renewal', project_name: 'Operations', link_record: s.resourceId }, s.orgId, s.ownerId, null, 'quick', { agentEmployeeId: employee, forceApproval: true, source: 'agent_chat' });
  await client.query('UPDATE agent_employees SET disabled_tools=$1 WHERE id=$2', [['module_record_task_link'], employee]);
  assert.equal((await approveAction(p.actionId!, s.ownerId)).status, 'approved');
  const done = await s.action(p.actionId!);
  assert.ok(done.result.task_id);
  assert.ok(done.result.linked_record.error);
  assert.deepEqual(await s.links(done.result.task_id), []);
  assert.match(summarizeConfirmedAction({ action: 'create_task', params: done.params, result: done.result }), /could not be linked/);
  await approveAction(p.actionId!, s.ownerId);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id=$1', [s.orgId])).rows[0].n, 1);
});

dbTest('hostile round 2: compiler and chat resolver both strip orphaned record title', async (s) => {
  const compiled = normalizeCompiledToolCalls([{ name: 'create_task', input: { title: 'Check renewal', project_name: 'Operations', link_record_title: 'FORGED' } }], { orgId: s.orgId, sourceMessageId: randomUUID(), promptContent: 'Create a task' });
  assert.equal(compiled.actions[0]?.params.link_record_title, undefined);
  const resolved = await resolvePendingActionTargets(s.orgId, s.ownerId, randomUUID(), [{ action: 'create_task', params: { title: 'Check renewal', project_name: 'Operations', link_record_title: 'FORGED' } }]);
  assert.equal(resolved.actions.length, 1);
  assert.equal(resolved.actions[0].params.link_record_title, undefined);
});

for (const path of ['direct', 'plan'] as const) {
  for (const loss of ['suspended', 'removed'] as const) {
    dbTest(`hostile round 3: ${path} refuses ${loss} requester even with an active employee`, async (s, client) => {
      const requester = await addPerson(client, s.orgId, 'member');
      const employee = await addEmployee(s, client);
      if (loss === 'suspended') await client.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [s.orgId, requester]);
      else await client.query('DELETE FROM org_members WHERE org_id=$1 AND user_id=$2', [s.orgId, requester]);
      const params = { title: 'Imaginary renewal', project_name: 'Operations', link_record: s.resourceId };
      await assert.rejects(path === 'direct'
        ? executeActionDirect('create_task', params, s.orgId, requester, null, 'quick', { agentEmployeeId: employee, forceApproval: true, source: 'agent_chat' })
        : preflightPlanActionInput('create_task', params, s.orgId, requester, employee));
      assert.equal((await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1', [s.orgId])).rows[0].n, 0);
    });
  }
}

dbTest('hostile round 3: member requester with scoped employee can approve and link', async (s, client) => {
  const requester = await addPerson(client, s.orgId, 'member');
  const employee = await addEmployee(s, client);
  const proposed = await executeActionDirect('create_task', { title: 'Imaginary scoped renewal', project_name: 'Operations', link_record: s.resourceId }, s.orgId, requester, null, 'quick', { agentEmployeeId: employee, forceApproval: true, source: 'agent_chat' });
  assert.equal(proposed.requiresApproval, true, JSON.stringify(proposed));
  assert.equal((await approveAction(proposed.actionId!, requester)).status, 'approved');
  const done = await s.action(proposed.actionId!);
  assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
});

dbTest('hostile round 3: scoped employee own shadow requester can be approved by owner', async (s, client) => {
  const employee = await addEmployee(s, client);
  const shadow = (await client.query('SELECT user_id FROM agent_employees WHERE id=$1', [employee])).rows[0].user_id;
  const proposed = await executeActionDirect('create_task', { title: 'Imaginary employee renewal', project_name: 'Operations', link_record: s.resourceId }, s.orgId, shadow, null, 'quick', { agentEmployeeId: employee, forceApproval: true, source: 'mcp_api' });
  assert.equal(proposed.requiresApproval, true, JSON.stringify(proposed));
  assert.equal((await approveAction(proposed.actionId!, s.ownerId)).status, 'approved');
  const done = await s.action(proposed.actionId!);
  assert.ok(done.result.task_id, JSON.stringify(done));
  assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
});

for (const role of ['member', 'guest'] as const) {
  dbTest(`hostile round 3: Defty ${role} requester proposal respects record read access`, async (s, client) => {
    const requester = await addPerson(client, s.orgId, role);
    const propose = () => executeActionDirect('create_task', { title: 'Imaginary Defty renewal', project_name: 'Operations', link_record: s.resourceId }, s.orgId, requester, null, 'quick', { forceApproval: true, source: 'agent_chat' });
    if (role === 'guest') await assert.rejects(propose());
    else {
      const proposed = await propose();
      assert.equal((await s.action(proposed.actionId!)).params.link_record_title, 'Acme Hosting');
      assert.equal((await approveAction(proposed.actionId!, requester)).status, 'approved');
      const done = await s.action(proposed.actionId!);
      assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
    }
  });
}

async function reviewedLinkPlan(s: Awaited<ReturnType<typeof seed>>, client: pg.Client) {
  await client.query("UPDATE orgs SET trust_level='conservative' WHERE id=$1", [s.orgId]);
  const { plan_id: id } = await createPlanRow({
    org_id: s.orgId, user_id: s.ownerId, created_via: 'api', title: 'Imaginary renewal plan', fail_fast: true,
    steps: [
      { id: 'make', tool: 'create_task', description: 'Create linked task', params: { title: 'Imaginary planned renewal', project_name: 'Operations', link_record: s.resourceId } },
      { id: 'next', tool: 'create_task', description: 'Follow up', depends_on: ['make'], params: { title: 'Imaginary follow up', project_name: 'Operations' } },
    ],
  });
  await client.query("UPDATE agent_plans SET status='approved' WHERE id=$1", [id]);
  await executePlan(id, s.orgId, s.ownerId);
  const row = async () => (await client.query('SELECT * FROM agent_plans WHERE id=$1', [id])).rows[0];
  assert.equal((await row()).steps[0].status, 'waiting_approval', JSON.stringify(await row()));
  const pending = (await client.query("SELECT * FROM agent_actions WHERE plan_id=$1 AND plan_step_id='make'", [id])).rows[0];
  assert.ok(pending?.runtime_request_key, JSON.stringify(pending));
  const resume = async () => {
    await client.query("UPDATE agent_plans SET status='approved' WHERE id=$1", [id]);
    await executePlan(id, s.orgId, s.ownerId);
  };
  return { id, row, pending, resume };
}

dbTest('hostile round 3: real reviewed dependency survives rename while pending and resumes after approval', async (s, client) => {
  const plan = await reviewedLinkPlan(s, client);
  await client.query('UPDATE module_records SET search_title=$1 WHERE id=$2', ['Imaginary renamed vendor', s.resourceId.slice(14)]);
  await plan.resume();
  assert.equal((await plan.row()).steps[0].status, 'waiting_approval', JSON.stringify(await plan.row()));
  assert.equal((await s.action(plan.pending.id)).approval_status, 'pending');
  assert.equal((await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE plan_id=$1', [plan.id])).rows[0].n, 1);
  assert.equal((await approveAction(plan.pending.id, s.ownerId)).status, 'approved');
  await plan.resume();
  const finished = await plan.row();
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  assert.equal(finished.steps[0].status, 'completed');
  const done = await s.action(plan.pending.id);
  assert.deepEqual(await s.links(done.result.task_id), [s.resourceId]);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id=$1', [s.orgId])).rows[0].n, 2);
});

for (const change of ['record', 'task title'] as const) {
  dbTest(`hostile round 3: reviewed dependency expires when ${change} changes despite identical record titles`, async (s, client) => {
    const plan = await reviewedLinkPlan(s, client);
    const stored = await plan.row();
    if (change === 'record') {
      const other = await createModuleRecord(s.owner, { module_id: s.installation.module_id, collection_key: 'vendors', data: { name: 'Acme Hosting' }, relations: {}, expected_manifest_digest: s.installation.manifest_digest, idempotency_key: randomUUID() });
      stored.steps[0].params.link_record = other.record!.resource_id;
    } else stored.steps[0].params.title = 'Imaginary substituted task';
    await client.query('UPDATE agent_plans SET steps=$1::jsonb WHERE id=$2', [JSON.stringify(stored.steps), plan.id]);
    await plan.resume();
    const blocked = await plan.row();
    assert.equal(blocked.status, 'paused');
    assert.match(blocked.error, /input changed after review/);
    assert.equal((await s.action(plan.pending.id)).approval_status, 'expired');
    assert.equal((await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id=$1', [s.orgId])).rows[0].n, 0);
  });
}

