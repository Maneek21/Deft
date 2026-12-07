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

test('only workspace owners and admins can manage status rules', async () => {
  const { ids, actors, cleanup } = await fixture();
  const assign = {
    collection_key: 'deals',
    trigger_field_key: 'stage',
    to_value: 'won',
    action: 'assign_to',
    target_field_key: 'deal_owner',
    assignee_user_id: ids.assigneeId,
  };
  try {
    await withFlag('true', async () => {
      const created = await createModuleStatusRule(actors.owner, ids.slug, assign);
      assert.equal(created.assignee_name, 'Dev Assignee');
      assert.equal(created.problem, null);
      const stamped = await createModuleStatusRule(actors.admin, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'won',
        action: 'set_date_today',
        target_field_key: 'closed_on',
        only_if_empty: true,
      });
      assert.equal(stamped.only_if_empty, true);
      assert.equal((await listModuleStatusRules(actors.admin, ids.slug)).length, 2);
      assert.equal((await listModuleStatusRules(actors.owner, ids.slug, 'tickets')).length, 0);

      // Everyone else is refused, for every operation, with nothing written.
      const refused = [
        ['member', actors.member],
        ['guest', actors.guest],
        ['owner of another workspace', actors.outsider],
        ['Defty acting for the owner', deftyModuleActor({ orgId: ids.orgId, userId: ids.ownerId, role: 'owner' })],
        ['agent employee', employeeModuleActor({ orgId: ids.orgId, employeeId: ids.employeeId, trustLevel: 'autonomous', scopes: ['read:modules', 'write:modules'] })],
        ['owner over an MCP token', humanModuleActor({ orgId: ids.orgId, userId: ids.ownerId, role: 'owner', source: 'mcp', scopes: ['read:modules', 'write:modules'] })],
        // The session still says admin; the workspace says member.
        ['demoted admin', humanModuleActor({ orgId: ids.orgId, userId: ids.memberId, role: 'admin' })],
      ] as const;
      for (const [label, actor] of refused) {
        const refusal = actor === actors.outsider
          ? (error: any) => typeof error?.code === 'string' && error.status >= 400
          : denied('MODULE_ACCESS_DENIED', 403);
        await assert.rejects(listModuleStatusRules(actor, ids.slug), refusal, `${label} lists`);
        await assert.rejects(createModuleStatusRule(actor, ids.slug, assign), refusal, `${label} creates`);
        await assert.rejects(updateModuleStatusRule(actor, ids.slug, created.id, { is_enabled: false }), refusal, `${label} updates`);
        await assert.rejects(deleteModuleStatusRule(actor, ids.slug, created.id), refusal, `${label} deletes`);
      }
      const stored = await db.select().from(moduleStatusRules).where(eq(moduleStatusRules.org_id, ids.orgId));
      assert.equal(stored.length, 2);
      assert.ok(stored.every((row) => row.is_enabled && !row.is_deleted));

      // A rule can only assign an active, non-guest person of this workspace,
      // and the refusal reads the same whoever was named.
      const messages = new Set<string>();
      for (const assignee of [ids.guestId, ids.employeeUserId, ids.outsiderId, `nobody-${crypto.randomUUID()}`]) {
        await assert.rejects(
          createModuleStatusRule(actors.owner, ids.slug, { ...assign, assignee_user_id: assignee }),
          (error: any) => {
            messages.add(error?.message);
            return error?.code === 'MODULE_VALIDATION_ERROR' && error?.status === 400;
          },
        );
      }
      assert.equal(messages.size, 1);

      // The rule has to fit the app.
      const misfits = [
        { ...assign, to_value: 'archived' },
        { ...assign, trigger_field_key: 'notes' },
        { ...assign, target_field_key: 'closed_on' },
        { ...assign, collection_key: 'unknown' },
        { collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'set_date_today', target_field_key: 'deal_owner' },
      ];
      for (const misfit of misfits) {
        await assert.rejects(
          createModuleStatusRule(actors.owner, ids.slug, misfit),
          denied('MODULE_VALIDATION_ERROR', 400),
          JSON.stringify(misfit),
        );
      }
      await assert.rejects(
        createModuleStatusRule(actors.owner, ids.slug, { ...assign, action: 'set_date_today', target_field_key: 'closed_on' }),
        (error: any) => error?.name === 'ZodError',
      );
      await assert.rejects(
        createModuleStatusRule(actors.owner, ids.slug, { ...assign, org_id: ids.otherOrgId }),
        (error: any) => error?.name === 'ZodError',
      );

      // Changing and deleting.
      const edited = await updateModuleStatusRule(actors.admin, ids.slug, created.id, { to_value: 'lost' });
      assert.equal(edited.to_value, 'lost');
      await assert.rejects(
        updateModuleStatusRule(actors.admin, ids.slug, created.id, { assignee_user_id: ids.guestId }),
        denied('MODULE_VALIDATION_ERROR', 400),
      );
      await deleteModuleStatusRule(actors.owner, ids.slug, created.id);
      await assert.rejects(
        deleteModuleStatusRule(actors.owner, ids.slug, created.id),
        denied('MODULE_STATUS_RULE_NOT_FOUND', 404),
      );
      await assert.rejects(
        updateModuleStatusRule(actors.owner, ids.slug, `missing-${crypto.randomUUID()}`, { is_enabled: false }),
        denied('MODULE_STATUS_RULE_NOT_FOUND', 404),
      );
      assert.deepEqual((await listModuleStatusRules(actors.owner, ids.slug)).map((rule) => rule.id), [stamped.id]);

      // Rule changes are logged where only owners and admins browse, never on the app's own activity.
      const audits = await db.select().from(auditLog).where(and(
        eq(auditLog.org_id, ids.orgId),
        inArray(auditLog.entity_id, [created.id, stamped.id]),
      ));
      assert.deepEqual(audits.map((row) => row.action).sort(), [
        'module_status_rule.create',
        'module_status_rule.create',
        'module_status_rule.delete',
        'module_status_rule.update',
      ]);
      assert.ok(audits.every((row) => row.entity_type === 'module_status_rule'));

      // At most 20 rules for one record type.
      for (let index = 0; index < MODULE_STATUS_RULE_LIMIT; index += 1) {
        await createModuleStatusRule(actors.owner, ids.slug, {
          collection_key: 'tickets',
          trigger_field_key: 'state',
          to_value: 'closed',
          action: 'set_date_today',
          target_field_key: 'closed_on',
        });
      }
      await assert.rejects(
        createModuleStatusRule(actors.owner, ids.slug, {
          collection_key: 'tickets',
          trigger_field_key: 'state',
          to_value: 'closed',
          action: 'set_date_today',
          target_field_key: 'closed_on',
        }),
        denied('MODULE_STATUS_RULE_LIMIT', 409),
      );
    });

    // Switched off, the routes answer as if they did not exist, owners included.
    await withFlag('false', async () => {
      await assert.rejects(listModuleStatusRules(actors.owner, ids.slug), denied('MODULE_STATUS_RULES_DISABLED', 404));
      await assert.rejects(createModuleStatusRule(actors.owner, ids.slug, assign), denied('MODULE_STATUS_RULES_DISABLED', 404));
      await assert.rejects(updateModuleStatusRule(actors.owner, ids.slug, 'any', { is_enabled: false }), denied('MODULE_STATUS_RULES_DISABLED', 404));
      await assert.rejects(deleteModuleStatusRule(actors.owner, ids.slug, 'any'), denied('MODULE_STATUS_RULES_DISABLED', 404));
    });
  } finally {
    await cleanup();
  }
});

test('a status rule runs inside the update that changes the status', async () => {
  const { ids, actors, digest, createDeal, cleanup } = await fixture();
  const move = (recordId: string, revision: number, patch: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    updateModuleRecord(actors.member, {
      record_id: recordId,
      patch,
      unset_fields: [],
      relations: {},
      expected_revision: revision,
      expected_manifest_digest: digest,
      ...extra,
    } as Parameters<typeof updateModuleRecord>[1]);
  try {
    const { assignRule, dateRule, timeRule } = await withFlag('true', async () => ({
      assignRule: await createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'won',
        action: 'assign_to',
        target_field_key: 'deal_owner',
        assignee_user_id: ids.assigneeId,
      }),
      dateRule: await createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'won',
        action: 'set_date_today',
        target_field_key: 'closed_on',
        only_if_empty: true,
      }),
      timeRule: await createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'won',
        action: 'set_date_today',
        target_field_key: 'closed_at',
      }),
    }));

    await withFlag('true', async () => {
      // Creating a record already in the status does not run a rule.
      const born = await createDeal({ name: 'Born won', stage: 'won' });
      assert.equal(born.data.deal_owner, undefined);
      assert.equal(born.data.closed_on, undefined);

      // The change itself: one update, one revision, three fields set.
      const deal = await createDeal({ name: 'Harbour contract', stage: 'lead' });
      const before = Date.now();
      const moved = (await move(deal.id, deal.revision, { stage: 'won' })).record!;
      assert.equal(moved.revision, deal.revision + 1);
      assert.equal(moved.data.stage, 'won');
      assert.equal(moved.data.deal_owner, ids.assigneeId);
      const today = new Set([
        calendarDayInTimezone(new Date(before), 'Pacific/Kiritimati'),
        calendarDayInTimezone(new Date(), 'Pacific/Kiritimati'),
      ]);
      assert.ok(today.has(moved.data.closed_on as string), `closed_on ${String(moved.data.closed_on)}`);
      assert.ok(Math.abs(Date.parse(moved.data.closed_at as string) - before) < 60_000);

      const audit = await lastRecordAudit(ids.orgId, deal.id);
      const metadata = audit!.metadata as Record<string, any>;
      assert.equal(audit!.actor_id, ids.memberId);
      assert.deepEqual(metadata.status_rule_fields, ['closed_at', 'closed_on', 'deal_owner']);
      assert.deepEqual(metadata.changed_fields, ['closed_at', 'closed_on', 'deal_owner', 'stage']);
      assert.deepEqual(
        metadata.status_rules.map((entry: any) => [entry.rule_id, entry.outcome]),
        [[assignRule.id, 'applied'], [dateRule.id, 'applied'], [timeRule.id, 'applied']],
      );

      // Saving the same status again, or another field, runs nothing.
      const same = (await move(deal.id, moved.revision, { stage: 'won', notes: 'Signed' })).record!;
      assert.equal(same.data.closed_at, moved.data.closed_at);
      assert.equal(((await lastRecordAudit(ids.orgId, deal.id))!.metadata as Record<string, any>).status_rules, undefined);

      // What the person sets in the same save wins; only-if-empty leaves a filled date alone.
      const kept = await createDeal({ name: 'Quay renewal', stage: 'lead', closed_on: '2020-02-02' });
      const explicit = (await move(kept.id, kept.revision, { stage: 'won', deal_owner: ids.memberId })).record!;
      assert.equal(explicit.data.deal_owner, ids.memberId);
      assert.equal(explicit.data.closed_on, '2020-02-02');
      const reasons = Object.fromEntries(
        ((await lastRecordAudit(ids.orgId, kept.id))!.metadata as Record<string, any>).status_rules
          .map((entry: any) => [entry.rule_id, entry.reason ?? entry.outcome]),
      );
      assert.deepEqual(reasons, {
        [assignRule.id]: 'explicit_value',
        [dateRule.id]: 'not_empty',
        [timeRule.id]: 'applied',
      });

      // The same request sent twice is answered once.
      const twice = await createDeal({ name: 'Pier survey', stage: 'lead' });
      const key = crypto.randomUUID();
      const first = await move(twice.id, twice.revision, { stage: 'won' }, { idempotency_key: key });
      const again = await move(twice.id, twice.revision, { stage: 'won' }, { idempotency_key: key });
      assert.equal(again.replayed, true);
      const [stored] = await db.select().from(moduleRecords).where(eq(moduleRecords.id, twice.id));
      assert.equal(stored!.revision, first.record!.revision);

      // A person who can no longer open the app is not assigned, and the save still goes through.
      await db.update(orgMembers).set({ role: 'guest' })
        .where(and(eq(orgMembers.org_id, ids.orgId), eq(orgMembers.user_id, ids.assigneeId)));
      const guestTime = await createDeal({ name: 'Dock lease', stage: 'lead' });
      const unassigned = (await move(guestTime.id, guestTime.revision, { stage: 'won' })).record!;
      assert.equal(unassigned.data.deal_owner, undefined);
      assert.equal(unassigned.data.stage, 'won');
      const skipped = ((await lastRecordAudit(ids.orgId, guestTime.id))!.metadata as Record<string, any>).status_rules
        .find((entry: any) => entry.rule_id === assignRule.id);
      assert.equal(skipped.reason, 'assignee_not_eligible');
      const [flagged] = (await listModuleStatusRules(actors.owner, ids.slug)).filter((rule) => rule.id === assignRule.id);
      assert.match(flagged!.problem ?? '', /can no longer open this app/);
      assert.equal(flagged!.assignee_name, null);
      // A rule that needs attention can still be turned off.
      await updateModuleStatusRule(actors.owner, ids.slug, assignRule.id, { is_enabled: false });
      await updateModuleStatusRule(actors.owner, ids.slug, timeRule.id, { is_enabled: false });
      const quiet = await createDeal({ name: 'Wharf audit', stage: 'lead' });
      const quietMoved = (await move(quiet.id, quiet.revision, { stage: 'won' })).record!;
      assert.equal(quietMoved.data.closed_at, undefined);
      assert.ok(typeof quietMoved.data.closed_on === 'string');
    });

    // Switched off, stored rules do nothing and nothing is deleted.
    await withFlag('false', async () => {
      const off = await createDeal({ name: 'Jetty repair', stage: 'lead' });
      const moved = (await move(off.id, off.revision, { stage: 'won' })).record!;
      assert.equal(moved.data.closed_on, undefined);
      assert.equal(((await lastRecordAudit(ids.orgId, off.id))!.metadata as Record<string, any>).status_rule_fields, undefined);
    });
    assert.equal(
      (await db.select().from(moduleStatusRules).where(eq(moduleStatusRules.org_id, ids.orgId))).length,
      3,
    );
  } finally {
    await cleanup();
  }
});

test('a rule keeps its row when the person it assigns leaves the workspace', async () => {
  const { ids, actors, digest, createDeal, cleanup } = await fixture();
  try {
    await withFlag('true', async () => {
      const rule = await createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'lost',
        action: 'assign_to',
        target_field_key: 'deal_owner',
        assignee_user_id: ids.leaverId,
      });
      await db.delete(orgMembers)
        .where(and(eq(orgMembers.org_id, ids.orgId), eq(orgMembers.user_id, ids.leaverId)));
      const [row] = await db.select().from(moduleStatusRules).where(eq(moduleStatusRules.id, rule.id));
      assert.equal(row!.assignee_user_id, null);
      assert.equal(row!.org_id, ids.orgId);
      assert.equal(row!.is_deleted, false);

      const [listed] = await listModuleStatusRules(actors.owner, ids.slug);
      assert.match(listed!.problem ?? '', /no longer a member/);

      // With no one left to assign it can still be turned off, and it cannot
      // be turned back on until someone is named.
      const off = await updateModuleStatusRule(actors.owner, ids.slug, rule.id, { is_enabled: false });
      assert.equal(off.is_enabled, false);
      await assert.rejects(
        updateModuleStatusRule(actors.owner, ids.slug, rule.id, { is_enabled: true }),
        denied('MODULE_VALIDATION_ERROR', 400),
      );
      await db.update(moduleStatusRules).set({ is_enabled: true }).where(eq(moduleStatusRules.id, rule.id));

      const deal = await createDeal({ name: 'Slipway bid', stage: 'lead' });
      const moved = (await updateModuleRecord(actors.member, {
        record_id: deal.id,
        patch: { stage: 'lost' },
        unset_fields: [],
        relations: {},
        expected_revision: deal.revision,
        expected_manifest_digest: digest,
      } as Parameters<typeof updateModuleRecord>[1])).record!;
      assert.equal(moved.data.stage, 'lost');
      assert.equal(moved.data.deal_owner, undefined);

      // The rule works again once an owner names someone else.
      const repaired = await updateModuleStatusRule(actors.owner, ids.slug, rule.id, { assignee_user_id: ids.assigneeId });
      assert.equal(repaired.problem, null);
    });
  } finally {
    await cleanup();
  }
});

test('a busy membership row is waited for, never read as "cannot be assigned"', async () => {
  const { ids, actors, digest, createDeal, cleanup } = await fixture();
  const win = (recordId: string, revision: number) => updateModuleRecord(actors.member, {
    record_id: recordId,
    patch: { stage: 'won' },
    unset_fields: [],
    relations: {},
    expected_revision: revision,
    expected_manifest_digest: digest,
  } as Parameters<typeof updateModuleRecord>[1]);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const membership = and(eq(orgMembers.org_id, ids.orgId), eq(orgMembers.user_id, ids.assigneeId));
  try {
    await withFlag('true', async () => {
      const assignRule = await createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'won',
        action: 'assign_to',
        target_field_key: 'deal_owner',
        assignee_user_id: ids.assigneeId,
      });

      // Someone holds the person's membership row and changes nothing (an
      // owner or admin changing an app holds their own row like this). The
      // status change waits for it and then assigns as usual.
      const busy = await createDeal({ name: 'Breakwater tender', stage: 'lead' });
      let released = 0;
      let update: ReturnType<typeof win> | undefined;
      await db.transaction(async (holder) => {
        await holder.select({ id: orgMembers.id }).from(orgMembers).where(membership).for('update');
        update = win(busy.id, busy.revision);
        await pause(400);
        released = Date.now();
      });
      const moved = await update!;
      assert.ok(Date.now() >= released, 'the update finished only after the row was free');
      assert.equal(moved.record!.data.deal_owner, ids.assigneeId);

      // Someone removes the person from full membership while the status
      // change is on its way: the change sees the result, assigns no one and
      // is saved.
      const leaving = await createDeal({ name: 'Mooring refit', stage: 'lead' });
      let second: ReturnType<typeof win> | undefined;
      await db.transaction(async (holder) => {
        await holder.update(orgMembers).set({ role: 'guest' }).where(membership);
        second = win(leaving.id, leaving.revision);
        await pause(400);
      });
      const afterLeaving = await second!;
      assert.equal(afterLeaving.record!.data.stage, 'won');
      assert.equal(afterLeaving.record!.data.deal_owner, undefined);
      const skipped = ((await lastRecordAudit(ids.orgId, leaving.id))!.metadata as Record<string, any>).status_rules
        .find((entry: any) => entry.rule_id === assignRule.id);
      assert.equal(skipped.reason, 'assignee_not_eligible');
      await db.update(orgMembers).set({ role: 'member' }).where(membership);

      // A rule that appeared after an update took its locks names a row the
      // update did not lock in order. Free: it is locked and used. Busy: the
      // update asks to start over, and only on its last run goes on without
      // assigning.
      const installation = await getModuleInstallation(actors.owner, { slug: ids.slug });
      const late = (lastAttempt: boolean) => db.transaction((tx) => applyModuleStatusRulesForUpdate(tx, {
        orgId: ids.orgId,
        installationId: installation.id,
        collectionKey: 'deals',
        manifest: installation.manifest,
        before: { name: 'Slip repair', stage: 'lead' },
        merged: { name: 'Slip repair', stage: 'won' },
        explicitFields: new Set(['stage']),
        lockedAssignees: new Set<string>(),
        lastAttempt,
      }));
      assert.equal((await late(false))!.data.deal_owner, ids.assigneeId);
      await db.transaction(async (holder) => {
        await holder.select({ id: orgMembers.id }).from(orgMembers).where(membership).for('update');
        await assert.rejects(late(false), (error: any) => error instanceof ModuleStatusRuleRetry);
        const last = await late(true);
        assert.equal(last!.data.deal_owner, undefined);
        assert.deepEqual(last!.outcomes.map((entry) => entry.reason), ['assignee_not_eligible']);
      });

      // Only a change that could fire the rule waits for its assignee. With
      // the row held: a move to another value goes straight through, and a
      // caller who may not write to the app is refused straight away, before
      // any rule or membership row is read.
      const inTime = <T>(attempt: Promise<T>) => Promise.race([
        attempt,
        pause(5000).then((): T => { throw new Error('waited on a membership row it had no reason to touch'); }),
      ]);
      const change = (actor: Parameters<typeof updateModuleRecord>[0], recordId: string, revision: number, stage: string) =>
        updateModuleRecord(actor, {
          record_id: recordId,
          patch: { stage },
          unset_fields: [],
          relations: {},
          expected_revision: revision,
          expected_manifest_digest: digest,
        } as Parameters<typeof updateModuleRecord>[1]);
      const other = await createDeal({ name: 'Harbour survey', stage: 'lead' });
      await db.transaction(async (holder) => {
        await holder.select({ id: orgMembers.id }).from(orgMembers).where(membership).for('update');
        const lost = await inTime(change(actors.member, other.id, other.revision, 'lost'));
        assert.equal(lost.record!.data.stage, 'lost');
        assert.equal(lost.record!.data.deal_owner, undefined);
        await assert.rejects(
          inTime(change(actors.guest, other.id, lost.record!.revision, 'won')),
          denied('MODULE_ACCESS_DENIED', 403),
        );
      });
      await updateModuleInstallation(actors.owner, ids.slug, { enabled: false });
      await db.transaction(async (holder) => {
        await holder.select({ id: orgMembers.id }).from(orgMembers).where(membership).for('update');
        const [row] = await holder.select({ revision: moduleRecords.revision }).from(moduleRecords).where(eq(moduleRecords.id, other.id));
        await assert.rejects(
          inTime(change(actors.member, other.id, row!.revision, 'won')),
          denied('MODULE_DISABLED', 409),
        );
      });
      const [untouched] = await db.select({ data: moduleRecords.data }).from(moduleRecords).where(eq(moduleRecords.id, other.id));
      assert.equal((untouched!.data as Record<string, unknown>).stage, 'lost');
    });
  } finally {
    await cleanup();
  }
});

test('saving a rule waits for its assignee before it takes the app, not after', async () => {
  const { ids, actors, cleanup } = await fixture();
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const adminRow = and(eq(orgMembers.org_id, ids.orgId), eq(orgMembers.user_id, ids.adminId));
  try {
    await withFlag('true', async () => {
      const installation = await getModuleInstallation(actors.owner, { slug: ids.slug });
      // An admin who is changing an app holds their own membership row and
      // then takes the app. While the admin holds the row, the owner saves a
      // rule that names them. The save must wait for the row with the app
      // still free; holding the app while it waits is a deadlock with the admin.
      const whileAdminHoldsOwnRow = async <T>(save: () => Promise<T>): Promise<T> => {
        let saving: Promise<T> | undefined;
        let settled = false;
        await db.transaction(async (admin) => {
          await admin.select({ id: orgMembers.id }).from(orgMembers).where(adminRow).for('update');
          saving = save();
          saving.then(() => { settled = true; }, () => { settled = true; });
          await pause(400);
          assert.equal(settled, false, 'the save waited for the assignee');
          await admin.execute(sql`select id from module_installations where id = ${installation.id} for update nowait`);
        });
        return saving!;
      };

      const created = await whileAdminHoldsOwnRow(() => createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'won',
        action: 'assign_to',
        target_field_key: 'deal_owner',
        assignee_user_id: ids.adminId,
      }));
      assert.equal(created.assignee_user_id, ids.adminId);

      // The same when an existing rule is pointed at them.
      const other = await createModuleStatusRule(actors.owner, ids.slug, {
        collection_key: 'deals',
        trigger_field_key: 'stage',
        to_value: 'lost',
        action: 'assign_to',
        target_field_key: 'deal_owner',
        assignee_user_id: ids.assigneeId,
      });
      const changed = await whileAdminHoldsOwnRow(() => updateModuleStatusRule(actors.owner, ids.slug, other.id, {
        assignee_user_id: ids.adminId,
      }));
      assert.equal(changed.assignee_user_id, ids.adminId);

      // Someone who is not an owner or admin is refused without waiting on
      // the person they named.
      await db.transaction(async (admin) => {
        await admin.select({ id: orgMembers.id }).from(orgMembers).where(adminRow).for('update');
        const staleAdmin = humanModuleActor({ orgId: ids.orgId, userId: ids.memberId, role: 'admin' });
        await assert.rejects(
          Promise.race([
            updateModuleStatusRule(staleAdmin, ids.slug, other.id, { assignee_user_id: ids.adminId }),
            pause(5000).then(() => { throw new Error('a refused caller waited on the assignee'); }),
          ]),
          denied('MODULE_ACCESS_DENIED', 403),
        );
      });
    });
  } finally {
    await cleanup();
  }
});

test('a task shows a linked app record, with its status, only to people who can open the app', async () => {
  const { ids, actors, createDeal, cleanup } = await fixture();
  const secretTitle = `CONFIDENTIAL-DEAL-${crypto.randomUUID()}`;
  try {
    await db.insert(projects).values({
      id: ids.projectId,
      org_id: ids.orgId,
      name: 'Operations',
      prefix: `SR${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
      lead_id: ids.ownerId,
    });
    // The guest is the task's assignee, so the guest can open the task.
    await db.insert(tasks).values({
      id: ids.taskId,
      org_id: ids.orgId,
      project_id: ids.projectId,
      number: 1,
      title: 'Follow up',
      status: 'todo',
      priority: 'p1',
      created_by: ids.ownerId,
      assignee_id: ids.guestId,
    });
    const deal = await createDeal({ name: secretTitle, stage: 'won' });
    const plain = await createDeal({ name: 'No stage yet' });
    await linkModuleRecordToTask(actors.member, ids.taskId, deal.resource_id);
    await linkModuleRecordToTask(actors.member, ids.taskId, plain.resource_id);

    const rows = await listTaskModuleRecordLinks(actors.member, ids.taskId);
    assert.deepEqual(rows.map((row) => [row.title, row.status]), [
      [secretTitle, { field_name: 'Stage', value: 'won', label: 'Won' }],
      ['No stage yet', null],
    ]);

    // A guest who can open the task gets no app rows: not the title, not the status, not a count.
    await assert.rejects(
      listTaskModuleRecordLinks(actors.guest, ids.taskId),
      (error: any) => error?.code === 'MODULE_ACCESS_DENIED'
        && !JSON.stringify({ message: error.message, details: error.details ?? null }).includes(secretTitle),
    );

    // Defty and an agent employee, while the app is closed to agents.
    const defty = deftyModuleActor({ orgId: ids.orgId, userId: ids.memberId, role: 'member' });
    const employee = employeeModuleActor({
      orgId: ids.orgId,
      employeeId: ids.employeeId,
      trustLevel: 'autonomous',
      scopes: ['read:modules', 'read:tasks'],
    });
    assert.deepEqual(await listTaskModuleRecordLinks(defty, ids.taskId), []);
    assert.deepEqual(await listTaskModuleRecordLinks(employee, ids.taskId), []);
    await updateModuleInstallation(actors.owner, ids.slug, { agent_access: 'read' });
    assert.equal((await listTaskModuleRecordLinks(defty, ids.taskId)).length, 2);

    // A disabled app disappears from the task for everyone, owners included.
    await updateModuleInstallation(actors.owner, ids.slug, { enabled: false });
    for (const actor of [actors.owner, actors.member, defty]) {
      assert.deepEqual(await listTaskModuleRecordLinks(actor, ids.taskId), []);
    }
  } finally {
    await cleanup();
  }
});
