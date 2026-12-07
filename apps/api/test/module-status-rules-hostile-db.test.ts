import test from 'node:test';
import assert from 'node:assert/strict';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  agentEmployees,
  auditLog,
  crossReferences,
  db,
  moduleInstallations,
  moduleMutationReceipts,
  moduleRecords,
  moduleVersions,
  orgMembers,
  orgs,
  projects,
  tasks,
  users,
} from '@deft/db';
import { moduleStatusRules } from '@deft/db/module-status-rules';
import {
  createModuleRecord,
  deftyModuleActor,
  employeeModuleActor,
  humanModuleActor,
  installModuleFromManifest,
  updateModuleInstallation,
  updateModuleRecord,
} from '../src/lib/module-service.js';
import {
  createModuleStatusRule,
  deleteModuleStatusRule,
  listModuleStatusRules,
  updateModuleStatusRule,
} from '../src/lib/module-status-rule-service.js';
import { calendarDayInTimezone, MODULE_STATUS_RULE_LIMIT } from '../src/lib/module-status-rules.js';
import { linkModuleRecordToTask, listTaskModuleRecordLinks } from '../src/lib/module-task-links.js';

// Status rules for app records and the app rows shown on a task, against a
// real database. Every person here is made up.

const FLAG = 'DEFT_APP_STATUS_RULES_ENABLED';

function denied(code: string, status?: number) {
  return (error: any) => error?.code === code && (status === undefined || error?.status === status);
}

async function fixture() {
  const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const ids = {
    orgId: `rules-org-${suffix}`,
    otherOrgId: `rules-other-org-${suffix}`,
    ownerId: `rules-owner-${suffix}`,
    adminId: `rules-admin-${suffix}`,
    memberId: `rules-member-${suffix}`,
    assigneeId: `rules-assignee-${suffix}`,
    leaverId: `rules-leaver-${suffix}`,
    guestId: `rules-guest-${suffix}`,
    outsiderId: `rules-outsider-${suffix}`,
    employeeUserId: `rules-employee-user-${suffix}`,
    employeeId: `rules-employee-${suffix}`,
    projectId: `rules-project-${suffix}`,
    taskId: `rules-task-${suffix}`,
    slug: `pipeline-${crypto.randomUUID().slice(0, 8)}`,
  };
  const moduleId = `test.deft.${ids.slug}`;

  await db.insert(orgs).values([
    // UTC+14: the workspace's calendar day is usually not the server's.
    { id: ids.orgId, name: 'Status rules', slug: `rules-${suffix}`, timezone: 'Pacific/Kiritimati' },
    { id: ids.otherOrgId, name: 'Other status rules', slug: `rules-other-${suffix}` },
  ]);
  await db.insert(users).values([
    { id: ids.ownerId, email: `${ids.ownerId}@test.local`, name: 'Asha Owner' },
    { id: ids.adminId, email: `${ids.adminId}@test.local`, name: 'Bram Admin' },
    { id: ids.memberId, email: `${ids.memberId}@test.local`, name: 'Cleo Member' },
    { id: ids.assigneeId, email: `${ids.assigneeId}@test.local`, name: 'Dev Assignee' },
    { id: ids.leaverId, email: `${ids.leaverId}@test.local`, name: 'Edda Leaver' },
    { id: ids.guestId, email: `${ids.guestId}@test.local`, name: 'Finn Guest' },
    { id: ids.outsiderId, email: `${ids.outsiderId}@test.local`, name: 'Gus Outsider' },
    {
      id: ids.employeeUserId,
      email: `${ids.employeeUserId}@test.local`,
      name: 'Rules employee',
      kind: 'agent',
      is_agent: true,
      agent_employee_id: ids.employeeId,
    },
  ]);
  await db.insert(orgMembers).values([
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.ownerId, role: 'owner' },
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.adminId, role: 'admin' },
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.memberId, role: 'member' },
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.assigneeId, role: 'member' },
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.leaverId, role: 'member' },
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.guestId, role: 'guest' },
    { id: crypto.randomUUID(), org_id: ids.orgId, user_id: ids.employeeUserId, role: 'member' },
    { id: crypto.randomUUID(), org_id: ids.otherOrgId, user_id: ids.outsiderId, role: 'owner' },
  ]);
  await db.insert(agentEmployees).values({
    id: ids.employeeId,
    org_id: ids.orgId,
    user_id: ids.employeeUserId,
    name: 'Rules employee',
    slug: `rules-employee-${crypto.randomUUID().slice(0, 8)}`,
    role: 'custom',
    system_prompt: 'Test status rule policy',
    trust_level: 'autonomous',
    created_by: ids.ownerId,
  });

  const actors = {
    owner: humanModuleActor({ orgId: ids.orgId, userId: ids.ownerId, role: 'owner' }),
    admin: humanModuleActor({ orgId: ids.orgId, userId: ids.adminId, role: 'admin' }),
    member: humanModuleActor({ orgId: ids.orgId, userId: ids.memberId, role: 'member' }),
    guest: humanModuleActor({ orgId: ids.orgId, userId: ids.guestId, role: 'guest' }),
    outsider: humanModuleActor({ orgId: ids.otherOrgId, userId: ids.outsiderId, role: 'owner' }),
  };

  const installation = await installModuleFromManifest(actors.owner, {
    schema_version: '1',
    id: moduleId,
    slug: ids.slug,
    version: '1.0.0',
    name: 'Sales pipeline',
    collections: [
      {
        key: 'deals',
        name: 'Deals',
        singular_name: 'Deal',
        fields: [
          { key: 'name', label: 'Name', type: 'text', required: true },
          {
            key: 'stage',
            label: 'Stage',
            type: 'single_select',
            options: [
              { value: 'lead', label: 'Lead' },
              { value: 'won', label: 'Won' },
              { value: 'lost', label: 'Lost' },
            ],
          },
          { key: 'deal_owner', label: 'Deal owner', type: 'member' },
          { key: 'closed_on', label: 'Closed on', type: 'date' },
          { key: 'closed_at', label: 'Closed at', type: 'datetime' },
          { key: 'notes', label: 'Notes', type: 'text' },
        ],
        search: { title_field: 'name', fields: ['name'] },
        views: [
          { key: 'all', name: 'All deals', type: 'table', fields: ['name', 'stage'] },
          { key: 'board', name: 'Board', type: 'board', fields: ['name'], group_by: 'stage' },
        ],
      },
      {
        key: 'tickets',
        name: 'Tickets',
        singular_name: 'Ticket',
        fields: [
          { key: 'name', label: 'Name', type: 'text', required: true },
          {
            key: 'state',
            label: 'State',
            type: 'single_select',
            options: [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }],
          },
          { key: 'closed_on', label: 'Closed on', type: 'date' },
        ],
        search: { title_field: 'name', fields: ['name'] },
        views: [{ key: 'all', name: 'All tickets', type: 'table', fields: ['name'] }],
      },
    ],
  }, { source: 'sideloaded' });

  const digest = installation.manifest_digest;
  const createDeal = async (data: Record<string, unknown>) => (await createModuleRecord(actors.member, {
    module_id: moduleId,
    collection_key: 'deals',
    data,
    expected_manifest_digest: digest,
    idempotency_key: crypto.randomUUID(),
  })).record!;

  const cleanup = async () => {
    await db.delete(crossReferences).where(eq(crossReferences.org_id, ids.orgId));
    await db.delete(auditLog).where(eq(auditLog.org_id, ids.orgId));
    await db.delete(moduleStatusRules).where(eq(moduleStatusRules.org_id, ids.orgId));
    await db.delete(moduleMutationReceipts).where(eq(moduleMutationReceipts.org_id, ids.orgId));
    await db.delete(moduleRecords).where(eq(moduleRecords.org_id, ids.orgId));
    await db.delete(moduleVersions).where(eq(moduleVersions.org_id, ids.orgId));
    await db.delete(moduleInstallations).where(eq(moduleInstallations.org_id, ids.orgId));
    await db.delete(tasks).where(eq(tasks.org_id, ids.orgId));
    await db.delete(projects).where(eq(projects.org_id, ids.orgId));
    await db.delete(agentEmployees).where(eq(agentEmployees.id, ids.employeeId));
    await db.delete(orgMembers).where(inArray(orgMembers.org_id, [ids.orgId, ids.otherOrgId]));
    await db.delete(users).where(inArray(users.id, [
      ids.ownerId, ids.adminId, ids.memberId, ids.assigneeId, ids.leaverId, ids.guestId, ids.outsiderId,
      ids.employeeUserId,
    ]));
    await db.delete(orgs).where(inArray(orgs.id, [ids.orgId, ids.otherOrgId]));
  };

  return { ids, actors, moduleId, digest, createDeal, cleanup };
}

async function withFlag<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const before = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env[FLAG]; else process.env[FLAG] = before;
  }
}

async function lastRecordAudit(orgId: string, recordId: string) {
  const [row] = await db
    .select()
    .from(auditLog)
    .where(and(
      eq(auditLog.org_id, orgId),
      eq(auditLog.entity_type, 'module_record'),
      eq(auditLog.entity_id, `module_record:${recordId}`),
      eq(auditLog.action, 'module_record.update'),
    ))
    .orderBy(desc(auditLog.created_at))
    .limit(1);
  return row;
}

import { Hono } from 'hono';
import { moduleRoutes } from '../src/routes/modules.js';
import { auditRoutes } from '../src/routes/audit.js';

function http(ids: Awaited<ReturnType<typeof fixture>>['ids'], id: string, role: string, orgId = ids.orgId) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id, org_id: orgId, role, email: `${id}@test.local`, name: 'Invented Tester' });
    await next();
  });
  app.route('/api/modules', moduleRoutes);
  app.route('/api/audit', auditRoutes);
  return app;
}
const stamp = { collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'set_date_today', target_field_key: 'closed_on' };
const assignInput = (assignee: string) => ({ ...stamp, action: 'assign_to', target_field_key: 'deal_owner', assignee_user_id: assignee });
const json = (method: string, body?: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

test('HTTP rule routes refuse members, guests, forged admin sessions and agent identities', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const rule = await createModuleStatusRule(f.actors.owner, f.ids.slug, stamp);
    for (const [id, role] of [[f.ids.memberId, 'member'], [f.ids.guestId, 'guest'], [f.ids.memberId, 'admin'], [f.ids.employeeUserId, 'owner']]) {
      const app = http(f.ids, id!, role!);
      for (const [suffix, init] of [['', json('GET')], ['', json('POST', stamp)], [`/${rule.id}`, json('PATCH', { is_enabled: false })], [`/${rule.id}`, json('DELETE')]] as const) {
        const response = await app.request(`/api/modules/${f.ids.slug}/status-rules${suffix}`, init);
        assert.equal(response.status, 403, `${id} ${init.method}: ${await response.text()}`);
      }
    }
    assert.equal((await listModuleStatusRules(f.actors.owner, f.ids.slug))[0]!.is_enabled, true);
  }); } finally { await f.cleanup(); }
});

test('switch off returns 404 for all four HTTP routes and exposes no stored content in capabilities', async () => {
  const f = await fixture();
  try {
    const rule = await withFlag('true', () => createModuleStatusRule(f.actors.owner, f.ids.slug, stamp));
    await withFlag('false', async () => {
      for (const [id, role] of [[f.ids.ownerId, 'owner'], [f.ids.memberId, 'member'], [f.ids.guestId, 'guest']]) {
        const app = http(f.ids, id!, role!);
        for (const [suffix, init] of [['', json('GET')], ['', json('POST', stamp)], [`/${rule.id}`, json('PATCH', { is_enabled: false })], [`/${rule.id}`, json('DELETE')]] as const) {
          const response = await app.request(`/api/modules/${f.ids.slug}/status-rules${suffix}`, init);
          assert.equal(response.status, 404);
          assert.ok(!(await response.text()).includes(rule.id));
        }
        const capabilities = await app.request('/api/modules/capabilities');
        assert.deepEqual(await capabilities.json(), { status_rules_enabled: false });
      }
    });
  } finally { await f.cleanup(); }
});

test('plain member record audit keeps field keys but never rule ids, assignee ids or rule definitions', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const rule = await createModuleStatusRule(f.actors.owner, f.ids.slug, assignInput(f.ids.assigneeId));
    const record = await f.createDeal({ name: 'Invented secret contract', stage: 'lead' });
    await updateModuleRecord(f.actors.member, { record_id: record.id, patch: { stage: 'won' }, unset_fields: [], relations: {}, expected_revision: record.revision, expected_manifest_digest: f.digest });
    const app = http(f.ids, f.ids.memberId, 'member');
    const response = await app.request(`/api/audit?entity_type=module_record&entity_id=module_record:${record.id}`);
    assert.equal(response.status, 200);
    const rows = await response.json() as any[];
    assert.ok(rows.some(r => r.metadata?.status_rule_fields?.includes('deal_owner')));
    const body = JSON.stringify(rows);
    for (const secret of [rule.id, f.ids.assigneeId, 'assignee_user_id', 'trigger_field_key']) assert.ok(!body.includes(secret), secret);
    assert.equal((await app.request('/api/audit')).status, 403);
    assert.equal((await app.request(`/api/audit?entity_type=module_status_rule&entity_id=${rule.id}`)).status, 403);
  }); } finally { await f.cleanup(); }
});

test('a rule whose assignee membership was deleted can still be disabled', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const rule = await createModuleStatusRule(f.actors.owner, f.ids.slug, assignInput(f.ids.leaverId));
    await db.delete(orgMembers).where(and(eq(orgMembers.org_id, f.ids.orgId), eq(orgMembers.user_id, f.ids.leaverId)));
    const [stored] = await db.select().from(moduleStatusRules).where(eq(moduleStatusRules.id, rule.id));
    assert.equal(stored!.assignee_user_id, null);
    assert.equal(stored!.org_id, f.ids.orgId);
    const response = await http(f.ids, f.ids.ownerId, 'owner').request(`/api/modules/${f.ids.slug}/status-rules/${rule.id}`, json('PATCH', { is_enabled: false }));
    assert.equal(response.status, 200, await response.text());
    assert.equal((await listModuleStatusRules(f.actors.owner, f.ids.slug))[0]!.is_enabled, false);
  }); } finally { await f.cleanup(); }
});

test('deactivation blocks new assignments and runtime assignment without failing the status update', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    await createModuleStatusRule(f.actors.owner, f.ids.slug, assignInput(f.ids.assigneeId));
    await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, f.ids.orgId), eq(orgMembers.user_id, f.ids.assigneeId)));
    await assert.rejects(createModuleStatusRule(f.actors.owner, f.ids.slug, assignInput(f.ids.assigneeId)), denied('MODULE_VALIDATION_ERROR', 400));
    const record = await f.createDeal({ name: 'Fictional deactivation case', stage: 'lead' });
    const result = await updateModuleRecord(f.actors.member, { record_id: record.id, patch: { stage: 'won' }, unset_fields: [], relations: {}, expected_revision: record.revision, expected_manifest_digest: f.digest });
    assert.equal(result.record!.data.stage, 'won');
    assert.equal(result.record!.data.deal_owner, undefined);
  }); } finally { await f.cleanup(); }
});

test('cross-workspace slug and rule ids never list, mutate or fire in the other tenant', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const foreign = await createModuleStatusRule(f.actors.owner, f.ids.slug, stamp);
    const installed = await installModuleFromManifest(f.actors.outsider, {
      schema_version: '1', id: f.moduleId, slug: f.ids.slug, version: '1.0.0', name: 'Other workspace copy',
      collections: [{ key: 'deals', name: 'Deals', fields: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'stage', label: 'Stage', type: 'single_select', options: [{ value: 'lead', label: 'Lead' }, { value: 'won', label: 'Won' }] },
        { key: 'closed_on', label: 'Closed on', type: 'date' },
      ], search: { title_field: 'name', fields: ['name'] }, views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }] }],
    }, { source: 'sideloaded' });
    try {
      assert.deepEqual(await listModuleStatusRules(f.actors.outsider, f.ids.slug), []);
      await assert.rejects(updateModuleStatusRule(f.actors.outsider, f.ids.slug, foreign.id, { is_enabled: false }), denied('MODULE_STATUS_RULE_NOT_FOUND', 404));
      await assert.rejects(deleteModuleStatusRule(f.actors.outsider, f.ids.slug, foreign.id), denied('MODULE_STATUS_RULE_NOT_FOUND', 404));
      const born = (await createModuleRecord(f.actors.outsider, { module_id: f.moduleId, collection_key: 'deals', data: { name: 'Other tenant', stage: 'lead' }, expected_manifest_digest: installed.manifest_digest, idempotency_key: crypto.randomUUID() })).record!;
      const moved = await updateModuleRecord(f.actors.outsider, { record_id: born.id, patch: { stage: 'won' }, unset_fields: [], relations: {}, expected_revision: born.revision, expected_manifest_digest: installed.manifest_digest });
      assert.equal(moved.record!.data.closed_on, undefined);
    } finally {
      for (const table of [auditLog, moduleMutationReceipts, moduleRecords, moduleVersions, moduleInstallations]) await db.delete(table).where(eq(table.org_id, f.ids.otherOrgId));
    }
  }); } finally { await f.cleanup(); }
});

test('agent status changes apply once with agent attribution; explicit date clears win', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    await updateModuleInstallation(f.actors.owner, f.ids.slug, { agent_access: 'write' });
    await createModuleStatusRule(f.actors.owner, f.ids.slug, stamp);
    const actor = deftyModuleActor({ orgId: f.ids.orgId, userId: f.ids.memberId, role: 'member' });
    const record = await f.createDeal({ name: 'Imaginary agent update', stage: 'lead' });
    const key = crypto.randomUUID();
    const request = { record_id: record.id, patch: { stage: 'won' }, unset_fields: [], relations: {}, expected_revision: record.revision, expected_manifest_digest: f.digest, idempotency_key: key };
    const first = await updateModuleRecord(actor, request);
    assert.equal(first.record!.revision, record.revision + 1);
    assert.match(String(first.record!.data.closed_on), /^\d{4}-\d{2}-\d{2}$/);
    const replay = await updateModuleRecord(actor, request);
    assert.equal(replay.replayed, true);
    const events = await db.select().from(auditLog).where(and(eq(auditLog.org_id, f.ids.orgId), eq(auditLog.entity_id, `module_record:${record.id}`), eq(auditLog.action, 'module_record.update')));
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor_type, 'defty');
    assert.equal(events[0]!.actor_id, f.ids.memberId);
    const clear = await f.createDeal({ name: 'Imaginary clear', stage: 'lead', closed_on: '2020-01-01' });
    const changed = await updateModuleRecord(actor, { ...request, record_id: clear.id, expected_revision: clear.revision, unset_fields: ['closed_on'], idempotency_key: crypto.randomUUID() });
    assert.equal(changed.record!.data.closed_on, undefined);
    assert.equal(changed.record!.data.stage, 'won');
  }); } finally { await f.cleanup(); }
});

test('deleted rules release their quota and do not fire; disabled rules also remain quiet', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const rules = [];
    for (let n = 0; n < 20; n++) rules.push(await createModuleStatusRule(f.actors.owner, f.ids.slug, stamp));
    await assert.rejects(createModuleStatusRule(f.actors.owner, f.ids.slug, stamp), denied('MODULE_STATUS_RULE_LIMIT', 409));
    await deleteModuleStatusRule(f.actors.owner, f.ids.slug, rules[0]!.id);
    const replacement = await createModuleStatusRule(f.actors.owner, f.ids.slug, { ...stamp, is_enabled: false });
    assert.equal((await listModuleStatusRules(f.actors.owner, f.ids.slug)).length, 20);
    for (const rule of rules.slice(1)) await deleteModuleStatusRule(f.actors.owner, f.ids.slug, rule.id);
    const record = await f.createDeal({ name: 'Imaginary quiet rules', stage: 'lead' });
    const moved = await updateModuleRecord(f.actors.member, { record_id: record.id, patch: { stage: 'won' }, unset_fields: [], relations: {}, expected_revision: record.revision, expected_manifest_digest: f.digest });
    assert.equal(moved.record!.data.closed_on, undefined);
    assert.deepEqual((await listModuleStatusRules(f.actors.owner, f.ids.slug)).map(r => r.id), [replacement.id]);
  }); } finally { await f.cleanup(); }
});
