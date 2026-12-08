import test from 'node:test';
import assert from 'node:assert/strict';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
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
  getModuleInstallation,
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
import {
  applyModuleStatusRulesForUpdate,
  calendarDayInTimezone,
  MODULE_STATUS_RULE_LIMIT,
  ModuleStatusRuleRetry,
} from '../src/lib/module-status-rules.js';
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
            key: 'stage',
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

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
test('a record type with no rules does not wait on another record type assignee', async () => {
  const f = await fixture();
  try {
    await withFlag('true', async () => {
      await createModuleStatusRule(f.actors.owner, f.ids.slug, {
        collection_key:'deals', trigger_field_key:'stage', to_value:'won', action:'assign_to',
        target_field_key:'deal_owner', assignee_user_id:f.ids.assigneeId,
      });
      const ticket = (await createModuleRecord(f.actors.member, {
        module_id:f.moduleId, collection_key:'tickets', data:{name:'No rules',stage:'open'},
        expected_manifest_digest:f.digest, idempotency_key:crypto.randomUUID(),
      })).record!;
      let update: ReturnType<typeof updateModuleRecord> | undefined;
      let settled = false;
      let completedWhileLocked = false;
      let blockedQueries: unknown[] = [];
      await db.transaction(async holder => {
        await holder.select().from(orgMembers).where(and(eq(orgMembers.org_id,f.ids.orgId),eq(orgMembers.user_id,f.ids.assigneeId))).for('update');
        update = updateModuleRecord(f.actors.member, {
          record_id:ticket.id, patch:{stage:'closed'}, unset_fields:[], relations:{},
          expected_revision:ticket.revision, expected_manifest_digest:f.digest,
        });
        update.then(()=>{settled=true;},()=>{settled=true;});
        await pause(800);
        const blocked = await holder.execute(sql`select query from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid)) and query like '%org_members%'`);
        blockedQueries = blocked.rows;
        completedWhileLocked=settled;
      });
      const result = await update!;
      assert.equal(result.record!.data.stage,'closed');
      assert.deepEqual(blockedQueries, [], 'a tickets update is blocked on the unrelated deals assignee; PostgreSQL confirms the lock wait');
      assert.equal(completedWhileLocked,true,'unrelated ticket update waited for a deals-only assignee membership lock');
    });
  } finally {await f.cleanup();}
});


