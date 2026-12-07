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
import { getModuleInstallation, getModuleRecord, upgradeModuleInstallationToManifest } from '../src/lib/module-service.js';
import { Hono } from 'hono';
import { moduleRoutes } from '../src/routes/modules.js';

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

type Fixture = Awaited<ReturnType<typeof fixture>>;
const assignment = (f: Fixture, target = 'deal_owner', extra = {}) => ({ collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'assign_to', target_field_key: target, assignee_user_id: f.ids.assigneeId, ...extra });
async function move(f: Fixture, record: any, patch: Record<string, unknown>, digest = f.digest) {
  return updateModuleRecord(f.actors.member, { record_id: record.id, patch, unset_fields: [], relations: {}, expected_revision: record.revision, expected_manifest_digest: digest });
}
async function upgrade(f: Fixture, mutate: (manifest: any) => void) {
  const installed = await getModuleInstallation(f.actors.owner, { slug: f.ids.slug });
  const manifest = structuredClone(installed.manifest);
  manifest.version = '1.1.0';
  mutate(manifest);
  return upgradeModuleInstallationToManifest(f.actors.owner, f.ids.slug, manifest, { source: 'sideloaded', expected_active_manifest_digest: f.digest });
}

for (const scenario of ['removed person', 'retyped person', 'removed date', 'retyped date', 'removed option']) {
  test(`manifest upgrade cannot poison caller update: ${scenario}`, async () => {
    const f = await fixture();
    try { await withFlag('true', async () => {
      const isDate = scenario.includes('date');
      const rule = await createModuleStatusRule(f.actors.owner, f.ids.slug, isDate
        ? { collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'set_date_today', target_field_key: 'closed_on' }
        : assignment(f));
      const born = await f.createDeal({ name: 'Fictional upgrade', stage: 'lead' });
      const upgraded = await upgrade(f, m => {
        const c = m.collections[0];
        const target = isDate ? 'closed_on' : 'deal_owner';
        if (scenario === 'removed option') c.fields.find((x: any) => x.key === 'stage').options = [{ value: 'lead', label: 'Lead' }, { value: 'lost', label: 'Lost' }];
        else if (scenario.startsWith('removed')) c.fields = c.fields.filter((x: any) => x.key !== target);
        else {
          const field = c.fields.find((x: any) => x.key === target);
          field.type = isDate ? 'number' : 'text';
          delete field.multiple;
        }
      });
      const stage = scenario === 'removed option' ? 'lost' : 'won';
      const result = await move(f, born, { stage }, upgraded.manifest_digest);
      assert.equal(result.record!.data.stage, stage);
      assert.equal(result.record!.revision, born.revision + 1);
      assert.equal(result.record!.data[isDate ? 'closed_on' : 'deal_owner'], undefined);
      assert.ok((await listModuleStatusRules(f.actors.owner, f.ids.slug)).find(x => x.id === rule.id)!.problem);
      const audit = await lastRecordAudit(f.ids.orgId, born.id);
      const outcomes = (audit!.metadata as any).status_rules;
      if (scenario === 'removed option') assert.deepEqual(outcomes ?? [], []); // The removed option cannot be a valid caller trigger.
      else assert.deepEqual(outcomes, [{ rule_id: rule.id, action: rule.action, target_field_key: rule.target_field_key, outcome: 'skipped', reason: 'rule_invalid' }]);
    }); } finally { await f.cleanup(); }
  });
}

test('caller invalid member is rejected atomically while a rule is present', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    await createModuleStatusRule(f.actors.owner, f.ids.slug, assignment(f));
    const born = await f.createDeal({ name: 'Invented invalid member', stage: 'lead' });
    const audits = await db.select().from(auditLog).where(eq(auditLog.org_id, f.ids.orgId));
    const receipts = await db.select().from(moduleMutationReceipts).where(eq(moduleMutationReceipts.org_id, f.ids.orgId));
    await assert.rejects(move(f, born, { stage: 'won', deal_owner: f.ids.outsiderId }), denied('MODULE_VALIDATION_ERROR', 400));
    const stored = await getModuleRecord(f.actors.member, born.id);
    assert.equal(stored.revision, born.revision);
    assert.deepEqual(stored.data, born.data);
    assert.equal((await db.select().from(auditLog).where(eq(auditLog.org_id, f.ids.orgId))).length, audits.length);
    assert.equal((await db.select().from(moduleMutationReceipts).where(eq(moduleMutationReceipts.org_id, f.ids.orgId))).length, receipts.length);
  }); } finally { await f.cleanup(); }
});

test('multi-person targets append once and respect only_if_empty through real updates', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const upgraded = await upgrade(f, m => { m.collections[0].fields.find((x: any) => x.key === 'deal_owner').multiple = true; });
    const rule = await createModuleStatusRule(f.actors.owner, f.ids.slug, assignment(f));
    async function born(value: string[]) {
      return (await createModuleRecord(f.actors.member, { module_id: f.moduleId, collection_key: 'deals', data: { name: 'Imaginary reviewers', stage: 'lead', deal_owner: value }, expected_manifest_digest: upgraded.manifest_digest, idempotency_key: crypto.randomUUID() })).record!;
    }
    let r = (await move(f, await born([f.ids.memberId]), { stage: 'won' }, upgraded.manifest_digest)).record!;
    assert.deepEqual(r.data.deal_owner, [f.ids.memberId, f.ids.assigneeId]);
    r = (await move(f, r, { stage: 'lead' }, upgraded.manifest_digest)).record!;
    r = (await move(f, r, { stage: 'won' }, upgraded.manifest_digest)).record!;
    assert.deepEqual(r.data.deal_owner, [f.ids.memberId, f.ids.assigneeId]);
    await updateModuleStatusRule(f.actors.owner, f.ids.slug, rule.id, { only_if_empty: true });
    assert.deepEqual((await move(f, await born([f.ids.memberId]), { stage: 'won' }, upgraded.manifest_digest)).record!.data.deal_owner, [f.ids.memberId]);
    assert.deepEqual((await move(f, await born([]), { stage: 'won' }, upgraded.manifest_digest)).record!.data.deal_owner, [f.ids.assigneeId]);
  }); } finally { await f.cleanup(); }
});

test('date and datetime use different representations when the workspace day differs from UTC', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const now = new Date();
    const zone = now.getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
    await db.update(orgs).set({ timezone: zone }).where(eq(orgs.id, f.ids.orgId));
    const expectedDay = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    assert.notEqual(expectedDay, now.toISOString().slice(0, 10));
    for (const target of ['closed_on', 'closed_at']) await createModuleStatusRule(f.actors.owner, f.ids.slug, { collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'set_date_today', target_field_key: target });
    const before = Date.now();
    const r = (await move(f, await f.createDeal({ name: 'Fictional timezone', stage: 'lead' }), { stage: 'won' })).record!;
    assert.equal(r.data.closed_on, expectedDay);
    assert.match(String(r.data.closed_at), /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(Date.parse(String(r.data.closed_at)) >= before && Date.parse(String(r.data.closed_at)) <= Date.now());
  }); } finally { await f.cleanup(); }
});

test('database creation order decides competing rule writes on repeated updates', async () => {
  const f = await fixture();
  try { await withFlag('true', async () => {
    const first = await createModuleStatusRule(f.actors.owner, f.ids.slug, assignment(f));
    const second = await createModuleStatusRule(f.actors.owner, f.ids.slug, assignment(f, 'deal_owner', { assignee_user_id: f.ids.ownerId }));
    assert.ok(first.created_at < second.created_at);
    for (let i = 0; i < 5; i++) {
      const born = await f.createDeal({ name: `Fictional order ${i}`, stage: 'lead' });
      const r = (await move(f, born, { stage: 'won' })).record!;
      assert.equal(r.data.deal_owner, f.ids.assigneeId);
      assert.deepEqual(((await lastRecordAudit(f.ids.orgId, born.id))!.metadata as any).status_rules.map((x: any) => [x.rule_id, x.reason ?? x.outcome]), [[first.id, 'applied'], [second.id, 'set_by_earlier_rule']]);
    }
  }); } finally { await f.cleanup(); }
});

test('capabilities returns only a boolean to every signed-in workspace role with flag on and off', async () => {
  const f = await fixture();
  try {
    for (const enabled of [true, false]) await withFlag(String(enabled), async () => {
      for (const [id, role] of [[f.ids.ownerId, 'owner'], [f.ids.adminId, 'admin'], [f.ids.memberId, 'member'], [f.ids.guestId, 'guest']]) {
        const app = new Hono();
        app.use('*', async (c, next) => { c.set('user', { id, org_id: f.ids.orgId, role }); await next(); });
        app.route('/api/modules', moduleRoutes);
        const response = await app.request('/api/modules/capabilities');
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status_rules_enabled: enabled });
      }
    });
  } finally { await f.cleanup(); }
});


