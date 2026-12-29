/**
 * Compact persistent work records and portable takeover unit tests.
 *
 * Pure zero-DB tests exercising the work record service, live permission
 * re-verification, fail-closed access checks, external operation
 * reconciliation, MCP tool handlers, and REST endpoints against an
 * in-memory store.
 */
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
  WORK_RECORD_TOOL_SCHEMAS,
  WorkRecordError,
  canEmployeeSeeWorkRecordAnchor,
  canUserReconcileWorkRecord,
  canUserSeeWorkRecordAnchor,
  deriveWorkRecordRowId,
  getWorkRecord,
  getWorkRecordTool,
  listWorkRecords,
  projectWorkRecordForViewer,
  reconcileWorkRecordExternalOp,
  takeoverWorkRecord,
  upsertWorkRecord,
  upsertWorkRecordTool,
  verifyWorkRecordSourceAccess,
  type ResolvedEmployeeOwner,
  type ResolvedHumanOwner,
  type StoredWorkRecordRow,
  type WorkRecordDeps,
  type WorkRecordSource,
} from '../src/lib/agent-work-records.js';
import {
  authorizeExternalDecision,
  createExternalDecisionProposal,
  createInMemoryExternalDecisionStore,
  reportExternalDecisionOutcome,
  type ExternalDecisionDeps,
} from '../src/lib/external-decisions.js';
import { createWorkRecordRoutes } from '../src/routes/work-records.js';
import { canUserInvokeAgent, readAgentAccessPolicy } from '../src/lib/agent-access-policy.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';

const USER_ALICE = 'user-alice-owner';
const USER_BOB = 'user-bob-member';
const USER_CAROL = 'user-carol-admin';
const USER_OUTSIDER = 'user-outsider-beta';

const EMP_A = 'emp-alpha-primary';
const EMP_A_USER = 'user-agent-alpha-primary';
const EMP_B = 'emp-alpha-backup';
const EMP_B_USER = 'user-agent-alpha-backup';
const EMP_PRIVATE = 'emp-alpha-alice-private';
const EMP_PRIVATE_USER = 'user-agent-alpha-private';
const EMP_POSTING_ONLY = 'emp-alpha-posting-only';
const EMP_POSTING_ONLY_USER = 'user-agent-alpha-posting-only';
const EMP_BETA = 'emp-beta-primary';
const EMP_BETA_USER = 'user-agent-beta-primary';

type TestHarness = {
  rows: Map<string, StoredWorkRecordRow>;
  humans: Map<string, ResolvedHumanOwner>;
  employees: Map<string, ResolvedEmployeeOwner>;
  taskAccess: Map<string, Set<string>>;
  documentAccess: Map<string, Set<string>>;
  spaceAccess: Map<string, Set<string>>;
  driveFileAccess: Map<string, Set<string>>;
  threadAccess: Map<string, Set<string>>;
  throwOnSourceIds: Set<string>;
  nowMs: number;
  idCounter: number;
  deps: WorkRecordDeps;
};

function keyOf(orgId: string, id: string): string {
  return `${orgId}::${id}`;
}

function createHarness(): TestHarness {
  const harness: TestHarness = {
    rows: new Map(),
    humans: new Map(),
    employees: new Map(),
    taskAccess: new Map(),
    documentAccess: new Map(),
    spaceAccess: new Map(),
    driveFileAccess: new Map(),
    threadAccess: new Map(),
    throwOnSourceIds: new Set(),
    nowMs: Date.parse('2026-12-18T16:00:00.000Z'),
    idCounter: 0,
    deps: {},
  };

  harness.humans.set(keyOf(ORG_A, USER_ALICE), {
    userId: USER_ALICE,
    label: 'Alice Owner',
    role: 'owner',
    isActive: true,
  });
  harness.humans.set(keyOf(ORG_A, USER_BOB), {
    userId: USER_BOB,
    label: 'Bob Member',
    role: 'member',
    isActive: true,
  });
  harness.humans.set(keyOf(ORG_A, USER_CAROL), {
    userId: USER_CAROL,
    label: 'Carol Admin',
    role: 'admin',
    isActive: true,
  });
  harness.humans.set(keyOf(ORG_B, USER_OUTSIDER), {
    userId: USER_OUTSIDER,
    label: 'Beta User',
    role: 'owner',
    isActive: true,
  });

  harness.employees.set(keyOf(ORG_A, EMP_A), {
    employeeId: EMP_A,
    userId: EMP_A_USER,
    label: 'Primary Worker',
    createdBy: USER_ALICE,
    heartbeatOverrides: { access_policy: { preset: 'workspace' } },
    projectIds: ['proj-1'],
    spaceIds: ['space-shared'],
    disabledTools: [],
    isActive: true,
    isDeleted: false,
  });
  harness.employees.set(keyOf(ORG_A, EMP_B), {
    employeeId: EMP_B,
    userId: EMP_B_USER,
    label: 'Backup Worker',
    createdBy: USER_ALICE,
    heartbeatOverrides: { access_policy: { preset: 'workspace' } },
    projectIds: ['proj-1'],
    spaceIds: ['space-shared'],
    disabledTools: [],
    isActive: true,
    isDeleted: false,
  });
  harness.employees.set(keyOf(ORG_A, EMP_PRIVATE), {
    employeeId: EMP_PRIVATE,
    userId: EMP_PRIVATE_USER,
    label: 'Alice Private Assistant',
    createdBy: USER_ALICE,
    heartbeatOverrides: { access_policy: { preset: 'private', allowed_user_ids: [] } },
    projectIds: ['proj-1'],
    spaceIds: ['space-shared'],
    disabledTools: [],
    isActive: true,
    isDeleted: false,
  });
  harness.employees.set(keyOf(ORG_A, EMP_POSTING_ONLY), {
    employeeId: EMP_POSTING_ONLY,
    userId: EMP_POSTING_ONLY_USER,
    label: 'Announcement Bot',
    createdBy: USER_ALICE,
    heartbeatOverrides: { access_policy: { preset: 'workspace' } },
    projectIds: null,
    spaceIds: ['space-shared'],
    disabledTools: [POST_MESSAGES_ONLY_MARKER],
    isActive: true,
    isDeleted: false,
  });
  harness.employees.set(keyOf(ORG_B, EMP_BETA), {
    employeeId: EMP_BETA,
    userId: EMP_BETA_USER,
    label: 'Beta Worker',
    createdBy: USER_OUTSIDER,
    heartbeatOverrides: { access_policy: { preset: 'workspace' } },
    projectIds: null,
    spaceIds: null,
    disabledTools: [],
    isActive: true,
    isDeleted: false,
  });

  // Default access grants for ORG_A
  harness.taskAccess.set(
    keyOf(ORG_A, 'task-1'),
    new Set([EMP_A_USER, EMP_B_USER, EMP_PRIVATE_USER, USER_ALICE, USER_BOB, USER_CAROL]),
  );
  harness.taskAccess.set(
    keyOf(ORG_A, 'task-restricted'),
    new Set([EMP_A_USER, USER_ALICE]),
  );
  harness.documentAccess.set(
    keyOf(ORG_A, 'doc-shared'),
    new Set([EMP_A_USER, EMP_B_USER, EMP_PRIVATE_USER, USER_ALICE, USER_BOB, USER_CAROL]),
  );
  harness.documentAccess.set(
    keyOf(ORG_A, 'doc-secret'),
    new Set([EMP_A_USER, USER_ALICE]),
  );
  harness.spaceAccess.set(
    keyOf(ORG_A, 'space-shared'),
    new Set([EMP_A_USER, EMP_B_USER, EMP_PRIVATE_USER, USER_ALICE, USER_BOB, USER_CAROL]),
  );
  harness.spaceAccess.set(
    keyOf(ORG_A, 'space-exec'),
    new Set([EMP_A_USER, USER_ALICE]),
  );
  harness.driveFileAccess.set(
    keyOf(ORG_A, 'file-public'),
    new Set([EMP_A_USER, EMP_B_USER, USER_ALICE, USER_BOB, USER_CAROL]),
  );
  harness.driveFileAccess.set(
    keyOf(ORG_A, 'file-private'),
    new Set([EMP_A_USER, USER_ALICE]),
  );
  harness.threadAccess.set(
    keyOf(ORG_A, 'thread-1'),
    new Set([EMP_A_USER, EMP_B_USER, USER_ALICE, USER_BOB, USER_CAROL]),
  );

  // Access grants for ORG_B
  harness.taskAccess.set(keyOf(ORG_B, 'task-beta-1'), new Set([EMP_BETA_USER, USER_OUTSIDER]));

  harness.deps = {
    now: () => {
      harness.nowMs += 1000;
      return new Date(harness.nowMs);
    },
    generateId: () => {
      harness.idCounter += 1;
      return `wr-id-${harness.idCounter}`;
    },
    findRecordRow: async (orgId, workRecordId) => {
      const row = harness.rows.get(keyOf(orgId, workRecordId));
      return row ? structuredClone(row) : null;
    },
    listRecordRows: async (orgId) => {
      const result: StoredWorkRecordRow[] = [];
      for (const row of harness.rows.values()) {
        if (row.orgId === orgId) result.push(structuredClone(row));
      }
      return result;
    },
    insertRecordRow: async (row) => {
      for (const existing of harness.rows.values()) {
        if (existing.rowId === row.rowId) return false;
      }
      harness.rows.set(keyOf(row.orgId, row.record.work_record_id), structuredClone(row));
      return true;
    },
    updateRecordRow: async (row, expectedVersion, expectedOwner) => {
      const mapKey = keyOf(row.orgId, row.record.work_record_id);
      const existing = harness.rows.get(mapKey);
      if (!existing || existing.record.version !== expectedVersion) return false;
      if (expectedOwner?.ownerKind !== undefined && existing.record.owner_kind !== expectedOwner.ownerKind) {
        return false;
      }
      if (expectedOwner?.ownerId !== undefined && existing.record.owner_id !== expectedOwner.ownerId) {
        return false;
      }
      harness.rows.set(mapKey, structuredClone(row));
      return true;
    },
    findHumanMember: async (orgId, userId) => {
      return harness.humans.get(keyOf(orgId, userId)) ?? null;
    },
    findEmployee: async (orgId, employeeId) => {
      return harness.employees.get(keyOf(orgId, employeeId)) ?? null;
    },
    canActorInvokeEmployee: async (_orgId, employee, actorUserId) => {
      const policy = readAgentAccessPolicy(employee);
      return canUserInvokeAgent({
        policy,
        ownerUserId: employee.created_by ?? '',
        actorUserId,
      });
    },
    checkTaskAccess: async ({ orgId, userId, taskId }) => {
      if (harness.throwOnSourceIds.has(taskId)) {
        throw new Error('simulated task access lookup failure');
      }
      return harness.taskAccess.get(keyOf(orgId, taskId))?.has(userId) ?? false;
    },
    checkDocumentAccess: async ({ orgId, userId, documentId }) => {
      if (harness.throwOnSourceIds.has(documentId)) {
        throw new Error('simulated document access lookup failure');
      }
      return harness.documentAccess.get(keyOf(orgId, documentId))?.has(userId) ?? false;
    },
    checkSpaceAccess: async ({ orgId, userId, spaceId }) => {
      if (harness.throwOnSourceIds.has(spaceId)) {
        throw new Error('simulated space access lookup failure');
      }
      return harness.spaceAccess.get(keyOf(orgId, spaceId))?.has(userId) ?? false;
    },
    checkDriveFileAccess: async ({ orgId, userId, driveFileId }) => {
      if (harness.throwOnSourceIds.has(driveFileId)) {
        throw new Error('simulated drive file access lookup failure');
      }
      return harness.driveFileAccess.get(keyOf(orgId, driveFileId))?.has(userId) ?? false;
    },
    checkThreadAccess: async ({ orgId, userId, threadId }) => {
      if (harness.throwOnSourceIds.has(threadId)) {
        throw new Error('simulated thread access lookup failure');
      }
      return harness.threadAccess.get(keyOf(orgId, threadId))?.has(userId) ?? false;
    },
  };

  return harness;
}

function buildAuthedApp(
  deps: WorkRecordDeps,
  getUser: () => { id: string; org_id: string; role?: string } | null,
  externalDecisionDeps?: ExternalDecisionDeps,
): Hono {
  const app = new Hono();
  app.use('/api/work-records/*', async (c, next) => {
    const user = getUser();
    if (user) {
      c.set('user', {
        id: user.id,
        email: `${user.id}@example.test`,
        org_id: user.org_id,
        sid: 'session-test',
        role: user.role as 'owner' | 'admin' | 'member' | 'guest' | undefined,
      });
    }
    await next();
  });
  app.route('/api/work-records', createWorkRecordRoutes(deps, externalDecisionDeps));
  return app;
}

describe('Compact persistent work records', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = createHarness();
  });

  test('creates, merges sources/outputs, and never silently drops unresolved external ops on upsert', async () => {
    const created = await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-release-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Prepare release notes and send customer email',
        owner_kind: 'employee',
        owner_id: EMP_A,
        owner_label: 'Primary Worker',
        permitted_sources: [
          { kind: 'task', id: 'task-1', label: 'Release task' },
          { kind: 'document', id: 'doc-shared', revision: 3, label: 'Release spec' },
        ],
        outputs: [
          { kind: 'document_draft', id: 'draft-1', revision: 1, summary: 'Initial notes' },
        ],
        unresolved_external_ops: [
          {
            op_id: 'op-email-1',
            external_system: 'email',
            operation: 'send_release_announcement',
            target_ref: 'customers@acme.test',
            audience_hash: 'sha256:aud-123',
            state: 'submitted_unconfirmed',
            idempotency_key: 'email:release-1:v1',
            detail: 'SMTP connection timed out after DATA',
          },
        ],
      },
      h.deps,
    );

    assert.equal(created.created, true);
    assert.equal(created.record.version, 1);
    assert.equal(created.record.status, 'waiting_external');
    assert.equal(created.requires_external_reconciliation, true);
    assert.equal(created.record.unresolved_external_ops.length, 1);

    // Subsequent update omits unresolved_external_ops (and sends empty array) and adds a new output + duplicate source.
    const updated = await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-release-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Prepare release notes and verify email delivery',
        owner_kind: 'employee',
        owner_id: EMP_A,
        permitted_sources: [
          { kind: 'document', id: 'doc-shared', revision: 4, label: 'Release spec v4' },
          { kind: 'space', id: 'space-shared', label: 'Engineering' },
        ],
        outputs: [
          { kind: 'document_draft', id: 'draft-1', revision: 1, summary: 'Initial notes refined' },
          { kind: 'document_draft', id: 'draft-1', revision: 2, summary: 'Second draft' },
        ],
        unresolved_external_ops: [],
      },
      h.deps,
    );

    assert.equal(updated.created, false);
    assert.equal(updated.record.version, 2);
    assert.equal(updated.requires_external_reconciliation, true);
    assert.equal(updated.record.permitted_sources.length, 3);
    const mergedDoc = updated.record.permitted_sources.find((s) => s.id === 'doc-shared');
    assert.equal(mergedDoc?.revision, 4);
    assert.equal(updated.record.outputs.length, 2);
    // Unresolved op is preserved verbatim and never dropped.
    assert.equal(updated.record.unresolved_external_ops.length, 1);
    assert.equal(updated.record.unresolved_external_ops[0]?.op_id, 'op-email-1');
    assert.equal(updated.record.unresolved_external_ops[0]?.state, 'submitted_unconfirmed');
  });

  test('lists work records with filters and enforces org isolation', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-a-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Task work with pending PR',
        owner_kind: 'employee',
        owner_id: EMP_A,
        unresolved_external_ops: [
          {
            op_id: 'op-pr-1',
            external_system: 'github',
            operation: 'merge_pull_request',
            target_ref: 'acme/app#42',
            commit_sha: 'abc1234',
            state: 'uncertain',
            idempotency_key: 'gh:merge:42',
          },
        ],
      },
      h.deps,
    );

    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-a-2',
        anchor_kind: 'document',
        anchor_id: 'doc-shared',
        goal: 'Clean doc review',
        owner_kind: 'employee',
        owner_id: EMP_B,
      },
      h.deps,
    );

    await upsertWorkRecord(
      {
        org_id: ORG_B,
        work_record_id: 'rec-b-1',
        anchor_kind: 'task',
        anchor_id: 'task-beta-1',
        goal: 'Other workspace task',
        owner_kind: 'employee',
        owner_id: EMP_BETA,
      },
      h.deps,
    );

    const orgAAll = await listWorkRecords(ORG_A, undefined, h.deps);
    assert.deepEqual(
      orgAAll.map((r) => r.work_record_id).sort(),
      ['rec-a-1', 'rec-a-2'],
    );

    const unresolvedOnly = await listWorkRecords(
      ORG_A,
      { has_unresolved_external_ops: true },
      h.deps,
    );
    assert.deepEqual(unresolvedOnly.map((r) => r.work_record_id), ['rec-a-1']);

    const byAnchor = await listWorkRecords(
      ORG_A,
      { anchor_kind: 'document', anchor_id: 'doc-shared' },
      h.deps,
    );
    assert.deepEqual(byAnchor.map((r) => r.work_record_id), ['rec-a-2']);

    assert.equal(await getWorkRecord(ORG_A, 'rec-b-1', h.deps), null);
  });
});

describe('Portable takeover & live source permission re-verification', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = createHarness();
  });

  test('employee-to-employee takeover strips revoked sources, records revoked_source_ids, and preserves unresolved external ops', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-handoff-emp',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Ship quarterly report and open PR',
        owner_kind: 'employee',
        owner_id: EMP_A,
        permitted_sources: [
          { kind: 'task', id: 'task-1', label: 'Public task' },
          { kind: 'task', id: 'task-restricted', label: 'Restricted task' },
          { kind: 'document', id: 'doc-shared', label: 'Shared doc' },
          { kind: 'document', id: 'doc-secret', label: 'Executive memo' },
          { kind: 'space', id: 'space-shared', label: 'Team channel' },
          { kind: 'space', id: 'space-exec', label: 'Exec channel' },
          { kind: 'drive_file', id: 'file-public', label: 'Public deck' },
          { kind: 'drive_file', id: 'file-private', label: 'Private sheet' },
        ],
        unresolved_external_ops: [
          {
            op_id: 'op-pr-merge',
            external_system: 'github',
            operation: 'merge_pull_request',
            target_ref: 'acme/core#99',
            commit_sha: 'deadbeef',
            state: 'submitted_unconfirmed',
            idempotency_key: 'gh:merge:99:deadbeef',
            detail: 'Timed out waiting for GitHub 200',
          },
        ],
      },
      h.deps,
    );

    const handoff = await takeoverWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-handoff-emp',
        next_owner_kind: 'employee',
        next_owner_id: EMP_B,
        initiated_by_user_id: USER_ALICE,
        reason: 'Primary worker host went offline',
      },
      h.deps,
    );

    assert.equal(handoff.record.owner_kind, 'employee');
    assert.equal(handoff.record.owner_id, EMP_B);
    assert.equal(handoff.record.version, 2);
    assert.equal(handoff.requires_external_reconciliation, true);
    assert.equal(handoff.record.status, 'waiting_external');

    // Only sources Employee B can currently access survive into permitted_sources.
    assert.deepEqual(
      handoff.permitted_sources.map((s) => s.id).sort(),
      ['doc-shared', 'file-public', 'space-shared', 'task-1'],
    );
    assert.deepEqual(
      handoff.record.permitted_sources.map((s) => s.id).sort(),
      ['doc-shared', 'file-public', 'space-shared', 'task-1'],
    );
    assert.deepEqual(
      handoff.revoked_sources.map((s) => s.id).sort(),
      ['doc-secret', 'file-private', 'space-exec', 'task-restricted'],
    );

    // Handoff history tracks revoked source ids and carried external ops.
    assert.equal(handoff.record.handoff_history.length, 1);
    const entry = handoff.record.handoff_history[0]!;
    assert.equal(entry.from_owner_kind, 'employee');
    assert.equal(entry.from_owner_id, EMP_A);
    assert.equal(entry.to_owner_kind, 'employee');
    assert.equal(entry.to_owner_id, EMP_B);
    assert.equal(entry.initiated_by_user_id, USER_ALICE);
    assert.equal(entry.unresolved_ops_carried, 1);
    assert.deepEqual(
      [...entry.revoked_source_ids].sort(),
      ['doc-secret', 'file-private', 'space-exec', 'task-restricted'],
    );

    // Unresolved external op is preserved verbatim so Backup Worker reconciles before retrying.
    assert.equal(handoff.record.unresolved_external_ops.length, 1);
    assert.equal(handoff.record.unresolved_external_ops[0]?.idempotency_key, 'gh:merge:99:deadbeef');

    // Stored backing row updated its FK employee reference to the new active employee.
    const stored = h.rows.get(keyOf(ORG_A, 'rec-handoff-emp'));
    assert.equal(stored?.logEmployeeId, EMP_B);
  });

  test('employee-to-human takeover strips revoked sources for the human operator and keeps FK bound to employee row', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-handoff-human',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Send vendor update email',
        owner_kind: 'employee',
        owner_id: EMP_A,
        permitted_sources: [
          { kind: 'task', id: 'task-1' },
          { kind: 'document', id: 'doc-shared' },
          { kind: 'document', id: 'doc-secret' },
          { kind: 'space', id: 'space-exec' },
        ],
        unresolved_external_ops: [
          {
            op_id: 'op-email-vendor',
            external_system: 'email',
            operation: 'send_email',
            target_ref: 'vendor@partner.test',
            state: 'uncertain',
            idempotency_key: 'email:vendor:2026-12-18',
          },
        ],
      },
      h.deps,
    );

    const handoff = await takeoverWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-handoff-human',
        next_owner_kind: 'human',
        next_owner_id: USER_BOB,
        initiated_by_user_id: USER_BOB,
        reason: 'Taking over manually to verify email status',
      },
      h.deps,
    );

    assert.equal(handoff.record.owner_kind, 'human');
    assert.equal(handoff.record.owner_id, USER_BOB);
    assert.equal(handoff.record.owner_label, 'Bob Member');
    assert.equal(handoff.requires_external_reconciliation, true);
    assert.deepEqual(
      handoff.permitted_sources.map((s) => s.id).sort(),
      ['doc-shared', 'task-1'],
    );
    assert.deepEqual(
      handoff.revoked_sources.map((s) => s.id).sort(),
      ['doc-secret', 'space-exec'],
    );
    assert.deepEqual(
      [...handoff.record.handoff_history[0]!.revoked_source_ids].sort(),
      ['doc-secret', 'space-exec'],
    );

    // Backing log row stays bound to EMP_A so the employee_id FK is never broken.
    const stored = h.rows.get(keyOf(ORG_A, 'rec-handoff-human'));
    assert.equal(stored?.logEmployeeId, EMP_A);
  });

  test('source-check lookup exception fails closed and strips the source', async () => {
    h.throwOnSourceIds.add('doc-shared');

    const sources: WorkRecordSource[] = [
      { kind: 'task', id: 'task-1' },
      { kind: 'document', id: 'doc-shared' },
    ];

    const verified = await verifyWorkRecordSourceAccess(
      ORG_A,
      'employee',
      EMP_B,
      sources,
      h.deps,
    );

    assert.deepEqual(verified.permittedSources.map((s) => s.id), ['task-1']);
    assert.deepEqual(verified.revokedSources.map((s) => s.id), ['doc-shared']);
  });

  test('non-owner teammate cannot hand off work onto someone else private employee (invoke_not_allowed)', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-private-target',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Continue build verification',
        owner_kind: 'employee',
        owner_id: EMP_A,
      },
      h.deps,
    );

    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_A,
            work_record_id: 'rec-private-target',
            next_owner_kind: 'employee',
            next_owner_id: EMP_PRIVATE,
            initiated_by_user_id: USER_BOB,
          },
          h.deps,
        ),
      (err: unknown) => {
        assert.ok(err instanceof WorkRecordError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'invoke_not_allowed');
        return true;
      },
    );

    // Owner Alice CAN hand off onto her own private employee.
    const allowed = await takeoverWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-private-target',
        next_owner_kind: 'employee',
        next_owner_id: EMP_PRIVATE,
        initiated_by_user_id: USER_ALICE,
      },
      h.deps,
    );
    assert.equal(allowed.record.owner_id, EMP_PRIVATE);
    assert.equal(allowed.record.status, 'handed_off');
  });

  test('only an owner, an admin or someone who may use the agent that holds the work may take it over', async () => {
    const hold = (id: string, owner_kind: 'employee' | 'human', owner_id: string) => upsertWorkRecord({
      org_id: ORG_A, work_record_id: id, anchor_kind: 'task', anchor_id: 'task-1', goal: 'Prepare the launch notes', owner_kind, owner_id,
    }, h.deps);
    const take = (id: string, by: string, to: { kind: 'employee' | 'human'; id: string } = { kind: 'human', id: by }, deps = h.deps) => takeoverWorkRecord({
      org_id: ORG_A, work_record_id: id, next_owner_kind: to.kind, next_owner_id: to.id, initiated_by_user_id: by,
    }, deps);
    const refused = (err: unknown) => err instanceof WorkRecordError && err.status === 403 && err.code === 'takeover_not_allowed';

    // Bob sees the task but may not use Alice's private assistant.
    await hold('rec-held-private', 'employee', EMP_PRIVATE);
    await assert.rejects(() => take('rec-held-private', USER_BOB), refused);
    await assert.rejects(() => take('rec-held-private', USER_BOB, { kind: 'employee', id: EMP_A }), refused);
    // Not when the check itself fails, and not once he has left the workspace.
    await hold('rec-held-shared', 'employee', EMP_A);
    await assert.rejects(() => take('rec-held-shared', USER_BOB, undefined, { ...h.deps, canActorInvokeEmployee: async () => { throw new Error('down'); } }), refused);
    h.humans.get(keyOf(ORG_A, USER_BOB))!.isActive = false;
    await assert.rejects(() => take('rec-held-shared', USER_BOB, { kind: 'employee', id: EMP_B }), refused);
    h.humans.get(keyOf(ORG_A, USER_BOB))!.isActive = true;
    for (const id of ['rec-held-private', 'rec-held-shared']) {
      assert.equal((await getWorkRecord(ORG_A, id, h.deps))?.version, 1, `${id}: nothing changed`);
    }

    // He may use the shared agent; an admin may take over from any.
    assert.equal((await take('rec-held-shared', USER_BOB)).record.owner_id, USER_BOB);
    assert.equal((await take('rec-held-private', USER_CAROL)).record.owner_id, USER_CAROL);

    // Work a person holds is handed on by them or an admin, nobody else.
    await assert.rejects(() => take('rec-held-private', USER_BOB), (err) => refused(err)
      && (err as Error).message === 'Only the person working on this, an owner or an admin can pass it on');
    assert.equal((await take('rec-held-shared', USER_BOB, { kind: 'employee', id: EMP_A })).record.owner_id, EMP_A);
    assert.equal((await take('rec-held-private', USER_ALICE)).record.owner_id, USER_ALICE);
  });

  test('a guest acts only on work they hold themselves', async () => {
    const hold = (id: string, owner_kind: 'employee' | 'human', owner_id: string) => upsertWorkRecord({
      org_id: ORG_A, work_record_id: id, anchor_kind: 'task', anchor_id: 'task-1', goal: 'Prepare the launch notes', owner_kind, owner_id, log_employee_id: EMP_A,
    }, h.deps);
    const bob = h.humans.get(keyOf(ORG_A, USER_BOB))!;
    const role = bob.role;
    for (const [id, kind, holder] of [['rec-guest-agent', 'employee', EMP_A], ['rec-guest-own', 'human', USER_BOB]] as const) {
      await hold(id, kind, holder);
      const own = kind === 'human';
      for (const as of ['guest', 'member'] as const) {
        const { allowed } = await canUserReconcileWorkRecord(ORG_A, { id: USER_BOB, role: as }, { owner_kind: kind, owner_id: holder }, h.deps);
        assert.equal(allowed, own || as === 'member', `${id} as ${as}`);
      }
    }
    bob.role = 'guest';
    const take = (id: string) => takeoverWorkRecord({
      org_id: ORG_A, work_record_id: id, next_owner_kind: 'employee', next_owner_id: EMP_B, initiated_by_user_id: USER_BOB,
    }, h.deps);
    await assert.rejects(() => take('rec-guest-agent'), (err: unknown) => err instanceof WorkRecordError && err.code === 'takeover_not_allowed'
      && err.message === 'Guests can pass on only work they hold themselves');
    assert.equal((await getWorkRecord(ORG_A, 'rec-guest-agent', h.deps))?.version, 1);
    assert.equal((await take('rec-guest-own')).record.owner_id, EMP_B);
    bob.role = role;
  });

  test('two people taking over the same work at once: one gets it, the other is told it changed', async () => {
    await upsertWorkRecord({
      org_id: ORG_A, work_record_id: 'rec-two-at-once', anchor_kind: 'task', anchor_id: 'task-1', goal: 'Answer the vendor', owner_kind: 'employee', owner_id: EMP_A,
    }, h.deps);
    const results = await Promise.allSettled([USER_BOB, USER_CAROL].map((id) => takeoverWorkRecord({
      org_id: ORG_A, work_record_id: 'rec-two-at-once', next_owner_kind: 'human', next_owner_id: id, initiated_by_user_id: id,
    }, h.deps)));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const lost = results.find((result) => result.status === 'rejected');
    assert.equal((lost?.reason as WorkRecordError).code, 'version_conflict');
    assert.equal((await getWorkRecord(ORG_A, 'rec-two-at-once', h.deps))?.version, 2);
  });

  test('POST /:id/takeover refuses someone who may not use the agent that holds the work', async () => {
    await upsertWorkRecord({
      org_id: ORG_A, work_record_id: 'rec-route', anchor_kind: 'task', anchor_id: 'task-1', goal: 'Answer the vendor', owner_kind: 'employee', owner_id: EMP_PRIVATE,
    }, h.deps);
    const takeOver = (id: string, role: 'member' | 'admin') => buildAuthedApp(h.deps, () => ({ id, org_id: ORG_A, role }))
      .request('/api/work-records/rec-route/takeover', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ next_owner_kind: 'human', next_owner_id: id }),
      });
    const refused = await takeOver(USER_BOB, 'member');
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'You can take over work only from an agent you may use', code: 'takeover_not_allowed' });
    assert.equal((await takeOver(USER_CAROL, 'admin')).status, 200);
  });

  test('rejects posting-only employee as takeover target', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-posting-only-target',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Follow up with team',
        owner_kind: 'employee',
        owner_id: EMP_A,
      },
      h.deps,
    );

    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_A,
            work_record_id: 'rec-posting-only-target',
            next_owner_kind: 'employee',
            next_owner_id: EMP_POSTING_ONLY,
            initiated_by_user_id: USER_ALICE,
          },
          h.deps,
        ),
      (err: unknown) => {
        assert.ok(err instanceof WorkRecordError);
        assert.equal(err.status, 404);
        assert.equal(err.code, 'target_owner_not_found');
        return true;
      },
    );
  });
});

describe('External operation reconciliation', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = createHarness();
  });

  test('settles uncertain external op idempotently and flips requires_external_reconciliation to false', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-reconcile-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Send invoice email',
        owner_kind: 'employee',
        owner_id: EMP_A,
        unresolved_external_ops: [
          {
            op_id: 'op-inv-1',
            external_system: 'email',
            operation: 'send_invoice',
            target_ref: 'billing@customer.test',
            state: 'uncertain',
            idempotency_key: 'invoice:2026-12:cust-7',
          },
        ],
      },
      h.deps,
    );

    const first = await reconcileWorkRecordExternalOp(
      {
        org_id: ORG_A,
        work_record_id: 'rec-reconcile-1',
        op_id_or_key: 'invoice:2026-12:cust-7',
        state: 'resolved',
        external_id: 'smtp-msg-9981',
        detail: 'Confirmed delivered in sent folder',
      },
      h.deps,
    );

    assert.equal(first.idempotent_replay, false);
    assert.equal(first.requires_external_reconciliation, false);
    assert.equal(first.op.state, 'resolved');
    assert.equal(first.op.external_id, 'smtp-msg-9981');
    assert.equal(first.record.status, 'active');
    assert.equal(first.record.version, 2);

    // Repeating the same reconciliation is idempotent and does not bump version.
    const replay = await reconcileWorkRecordExternalOp(
      {
        org_id: ORG_A,
        work_record_id: 'rec-reconcile-1',
        op_id_or_key: 'op-inv-1',
        state: 'resolved',
        external_id: 'smtp-msg-9981',
        detail: 'Confirmed delivered in sent folder',
      },
      h.deps,
    );

    assert.equal(replay.idempotent_replay, true);
    assert.equal(replay.requires_external_reconciliation, false);
    assert.equal(replay.record.version, 2);

    // Conflicting transition after resolution is rejected.
    await assert.rejects(
      () =>
        reconcileWorkRecordExternalOp(
          {
            org_id: ORG_A,
            work_record_id: 'rec-reconcile-1',
            op_id_or_key: 'op-inv-1',
            state: 'cancelled',
          },
          h.deps,
        ),
      (err: unknown) => {
        assert.ok(err instanceof WorkRecordError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'external_op_already_settled');
        return true;
      },
    );
  });
});

describe('MCP tool handlers', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = createHarness();
  });

  test('upsertWorkRecordTool and getWorkRecordTool enforce live source permissions and export schemas', async () => {
    assert.equal(WORK_RECORD_TOOL_SCHEMAS.length, 2);
    assert.deepEqual(
      WORK_RECORD_TOOL_SCHEMAS.map((s) => s.name),
      ['work_record_upsert', 'work_record_get'],
    );

    const ctxA: ToolContext = {
      org_id: ORG_A,
      employee_id: EMP_A,
      employee_slug: 'primary-worker',
      trust_level: 'standard',
    };
    const ctxB: ToolContext = {
      org_id: ORG_A,
      employee_id: EMP_B,
      employee_slug: 'backup-worker',
      trust_level: 'standard',
    };

    const upsertRes = await upsertWorkRecordTool(
      {
        work_record_id: 'rec-mcp-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Sync roadmap updates',
        permitted_sources: [
          { kind: 'task', id: 'task-1' },
          { kind: 'document', id: 'doc-secret' },
        ],
        unresolved_external_ops: [
          {
            op_id: 'op-sync-1',
            external_system: 'linear',
            operation: 'update_issue',
            target_ref: 'ENG-101',
            state: 'submitted_unconfirmed',
            idempotency_key: 'linear:ENG-101:v2',
          },
        ],
      },
      ctxA,
      h.deps,
    );
    assert.equal(upsertRes.isError, false);

    // Backup worker reads the record via MCP; doc-secret is stripped live.
    const getRes = await getWorkRecordTool(
      { work_record_id: 'rec-mcp-1' },
      ctxB,
      h.deps,
    );
    assert.equal(getRes.isError, false);
    const parsed = JSON.parse(getRes.content[0]!.text) as {
      work_record: {
        permitted_sources: WorkRecordSource[];
        handoff_history: Array<{ revoked_source_ids: string[]; revoked_source_count?: number }>;
      };
      revoked_source_count: number;
      revoked_source_ids?: unknown;
      requires_external_reconciliation: boolean;
    };
    assert.deepEqual(parsed.work_record.permitted_sources.map((s) => s.id), ['task-1']);
    assert.equal(parsed.revoked_source_count, 1);
    assert.equal('revoked_source_ids' in parsed, false);
    assert.equal(parsed.requires_external_reconciliation, true);

    // Backup worker cannot directly overwrite Primary Worker's record without takeover.
    const deniedOverwrite = await upsertWorkRecordTool(
      {
        work_record_id: 'rec-mcp-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Hijack record',
      },
      ctxB,
      h.deps,
    );
    assert.equal(deniedOverwrite.isError, true);
  });
});

describe('REST work-records routes', () => {
  let h: TestHarness;
  let currentUser: { id: string; org_id: string; role?: string } | null;
  let app: Hono;

  beforeEach(async () => {
    h = createHarness();
    currentUser = { id: USER_BOB, org_id: ORG_A, role: 'member' };
    app = buildAuthedApp(h.deps, () => currentUser);

    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-http-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Deploy release and notify customers',
        owner_kind: 'employee',
        owner_id: EMP_A,
        permitted_sources: [
          { kind: 'task', id: 'task-1' },
          { kind: 'document', id: 'doc-shared' },
          { kind: 'document', id: 'doc-secret' },
        ],
        unresolved_external_ops: [
          {
            op_id: 'op-http-email',
            external_system: 'email',
            operation: 'send_email',
            target_ref: 'ops@acme.test',
            state: 'submitted_unconfirmed',
            idempotency_key: 'email:ops:1',
          },
        ],
      },
      h.deps,
    );

    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-http-restricted',
        anchor_kind: 'task',
        anchor_id: 'task-restricted',
        goal: 'Confidential executive audit',
        owner_kind: 'employee',
        owner_id: EMP_A,
      },
      h.deps,
    );

    await upsertWorkRecord(
      {
        org_id: ORG_B,
        work_record_id: 'rec-http-beta',
        anchor_kind: 'task',
        anchor_id: 'task-beta-1',
        goal: 'Beta workspace work',
        owner_kind: 'employee',
        owner_id: EMP_BETA,
      },
      h.deps,
    );
  });

  test('GET / and GET /:id filter by org, anchor visibility, and live caller permissions', async () => {
    // Unauthenticated -> 401
    currentUser = null;
    const unauth = await app.request('/api/work-records');
    assert.equal(unauth.status, 401);

    // Bob (member in ORG_A) sees rec-http-1 without doc-secret, and never sees rec-http-restricted or ORG_B records.
    currentUser = { id: USER_BOB, org_id: ORG_A, role: 'member' };
    const listRes = await app.request('/api/work-records?has_unresolved_external_ops=true');
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      work_records: Array<{
        work_record_id: string;
        permitted_sources: WorkRecordSource[];
        requires_external_reconciliation: boolean;
      }>;
    };
    assert.deepEqual(listBody.work_records.map((r) => r.work_record_id), ['rec-http-1']);
    assert.deepEqual(
      listBody.work_records[0]!.permitted_sources.map((s) => s.id).sort(),
      ['doc-shared', 'task-1'],
    );
    assert.equal(listBody.work_records[0]!.requires_external_reconciliation, true);

    // Invalid query parameter -> 400
    const badQuery = await app.request('/api/work-records?status=unknown_status');
    assert.equal(badQuery.status, 400);

    // GET /:id for accessible record
    const getOk = await app.request('/api/work-records/rec-http-1');
    assert.equal(getOk.status, 200);
    const getBody = (await getOk.json()) as {
      work_record: { permitted_sources: WorkRecordSource[] };
      requires_external_reconciliation: boolean;
      unresolved_external_op_count: number;
    };
    assert.equal(getBody.requires_external_reconciliation, true);
    assert.equal(getBody.unresolved_external_op_count, 1);
    assert.deepEqual(
      getBody.work_record.permitted_sources.map((s) => s.id).sort(),
      ['doc-shared', 'task-1'],
    );

    // GET /:id for inaccessible anchor or other org -> 404
    const hiddenAnchor = await app.request('/api/work-records/rec-http-restricted');
    assert.equal(hiddenAnchor.status, 404);

    const otherOrg = await app.request('/api/work-records/rec-http-beta');
    assert.equal(otherOrg.status, 404);
  });

  test('POST /:id/takeover enforces validation, role checks, private-agent ACL, and live source stripping', async () => {
    currentUser = { id: USER_BOB, org_id: ORG_A, role: 'member' };

    // Invalid body -> 400
    const badBody = await app.request('/api/work-records/rec-http-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ next_owner_kind: 'invalid' }),
    });
    assert.equal(badBody.status, 400);

    // Non-admin member cannot assign human takeover to someone else -> 403
    const assignOther = await app.request('/api/work-records/rec-http-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ next_owner_kind: 'human', next_owner_id: USER_ALICE }),
    });
    assert.equal(assignOther.status, 403);
    assert.equal(((await assignOther.json()) as { code: string }).code, 'FORBIDDEN');

    // Non-owner member cannot hand off onto Alice's private agent -> 403 invoke_not_allowed
    const privateAgentAttempt = await app.request('/api/work-records/rec-http-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ next_owner_kind: 'employee', next_owner_id: EMP_PRIVATE }),
    });
    assert.equal(privateAgentAttempt.status, 403);
    assert.equal(
      ((await privateAgentAttempt.json()) as { code: string }).code,
      'invoke_not_allowed',
    );

    // Member CAN take over to self; doc-secret is stripped and unresolved external op is preserved.
    const selfTakeover = await app.request('/api/work-records/rec-http-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        next_owner_kind: 'human',
        next_owner_id: USER_BOB,
        reason: 'Taking over manually',
      }),
    });
    assert.equal(selfTakeover.status, 200);
    const body = (await selfTakeover.json()) as {
      work_record: { owner_kind: string; owner_id: string; permitted_sources: WorkRecordSource[] };
      permitted_sources: WorkRecordSource[];
      revoked_source_count: number;
      revoked_sources?: unknown;
      requires_external_reconciliation: boolean;
    };
    assert.equal(body.work_record.owner_kind, 'human');
    assert.equal(body.work_record.owner_id, USER_BOB);
    assert.deepEqual(body.permitted_sources.map((s) => s.id).sort(), ['doc-shared', 'task-1']);
    assert.deepEqual(body.work_record.permitted_sources.map((s) => s.id).sort(), ['doc-shared', 'task-1']);
    assert.equal(body.revoked_source_count, 1);
    assert.equal(body.revoked_sources, undefined);
    assert.equal(body.requires_external_reconciliation, true);

    // Admin Carol CAN assign takeover to another org member (Alice).
    currentUser = { id: USER_CAROL, org_id: ORG_A, role: 'admin' };
    const adminReassign = await app.request('/api/work-records/rec-http-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ next_owner_kind: 'human', next_owner_id: USER_ALICE }),
    });
    assert.equal(adminReassign.status, 200);
    assert.equal(
      ((await adminReassign.json()) as { work_record: { owner_id: string } }).work_record.owner_id,
      USER_ALICE,
    );
  });

  test('POST /:id/external-ops/:opId/reconcile enforces authority, validates input, and settles ops', async () => {
    // Move record to Alice's private employee first.
    currentUser = { id: USER_ALICE, org_id: ORG_A, role: 'owner' };
    const handoffToPrivate = await app.request('/api/work-records/rec-http-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ next_owner_kind: 'employee', next_owner_id: EMP_PRIVATE }),
    });
    assert.equal(handoffToPrivate.status, 200);

    // Bob cannot reconcile an external op owned by Alice's private agent -> 403 invoke_not_allowed
    currentUser = { id: USER_BOB, org_id: ORG_A, role: 'member' };
    const deniedReconcile = await app.request(
      '/api/work-records/rec-http-1/external-ops/op-http-email/reconcile',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'resolved', external_id: 'msg-1' }),
      },
    );
    assert.equal(deniedReconcile.status, 403);
    assert.equal(
      ((await deniedReconcile.json()) as { code: string }).code,
      'invoke_not_allowed',
    );

    // Invalid body -> 400
    currentUser = { id: USER_ALICE, org_id: ORG_A, role: 'owner' };
    const invalidReconcile = await app.request(
      '/api/work-records/rec-http-1/external-ops/op-http-email/reconcile',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'uncertain' }),
      },
    );
    assert.equal(invalidReconcile.status, 400);

    // Alice reconciles successfully -> requires_external_reconciliation flips to false.
    const okReconcile = await app.request(
      '/api/work-records/rec-http-1/external-ops/op-http-email/reconcile',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          state: 'resolved',
          external_id: 'mail-id-42',
          detail: 'Verified sent by provider webhook',
        }),
      },
    );
    assert.equal(okReconcile.status, 200);
    const reconcileBody = (await okReconcile.json()) as {
      op: { state: string; external_id: string };
      idempotent_replay: boolean;
      requires_external_reconciliation: boolean;
    };
    assert.equal(reconcileBody.op.state, 'resolved');
    assert.equal(reconcileBody.op.external_id, 'mail-id-42');
    assert.equal(reconcileBody.idempotent_replay, false);
    assert.equal(reconcileBody.requires_external_reconciliation, false);

    // Cross-org reconcile -> 404
    const crossOrg = await app.request(
      '/api/work-records/rec-http-beta/external-ops/op-any/reconcile',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'cancelled' }),
      },
    );
    assert.equal(crossOrg.status, 404);
  });
});

describe('work record security and correctness regressions', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = createHarness();
  });

  test('B3: takeover/reconcile responses project to caller permissions, omit revoked source metadata, and upsertWorkRecordTool strips newly revoked stored sources', async () => {
    // Grant EMP_B access to doc-secret (wider than Bob!), while leaving doc-only-a exclusive to EMP_A.
    h.documentAccess.get(keyOf(ORG_A, 'doc-secret'))!.add(EMP_B_USER);
    h.documentAccess.set(keyOf(ORG_A, 'doc-only-a'), new Set([EMP_A_USER, USER_ALICE]));

    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-b3-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Coordinate confidential launch',
        owner_kind: 'employee',
        owner_id: EMP_A,
        permitted_sources: [
          { kind: 'task', id: 'task-1', label: 'Public launch task', revision: 1 },
          { kind: 'document', id: 'doc-secret', label: 'Confidential M&A Plan', revision: 7 },
          { kind: 'document', id: 'doc-only-a', label: 'Board-Only Compensation Memo', revision: 3 },
        ],
        unresolved_external_ops: [
          {
            op_id: 'op-b3-1',
            external_system: 'email',
            operation: 'send_update',
            target_ref: 'partners@acme.test',
            state: 'submitted_unconfirmed',
            idempotency_key: 'email:b3:1',
          },
        ],
      },
      h.deps,
    );

    // Direct projectWorkRecordForViewer strips inaccessible sources for Bob.
    const rawRec = await getWorkRecord(ORG_A, 'rec-b3-1', h.deps);
    assert.ok(rawRec);
    const projectedForBob = await projectWorkRecordForViewer(ORG_A, 'human', USER_BOB, rawRec, h.deps);
    assert.deepEqual(projectedForBob.permitted_sources.map((s) => s.id), ['task-1']);

    let currentUser: { id: string; org_id: string; role?: string } | null = {
      id: USER_BOB,
      org_id: ORG_A,
      role: 'member',
    };
    const app = buildAuthedApp(h.deps, () => currentUser);

    // Bob hands off EMP_A -> EMP_B (who HAS wider access to doc-secret, while losing doc-only-a).
    const takeoverRes = await app.request('/api/work-records/rec-b3-1/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        next_owner_kind: 'employee',
        next_owner_id: EMP_B,
        reason: 'Switching to backup worker',
      }),
    });
    assert.equal(takeoverRes.status, 200);
    const takeoverText = await takeoverRes.text();
    const takeoverBody = JSON.parse(takeoverText) as {
      work_record: { permitted_sources: WorkRecordSource[] };
      permitted_sources: WorkRecordSource[];
      revoked_source_count: number;
      revoked_sources?: unknown;
    };

    // Response is projected to initiator Bob (ONLY task-1), NOT recipient EMP_B's wider doc-secret!
    assert.deepEqual(takeoverBody.work_record.permitted_sources.map((s) => s.id), ['task-1']);
    assert.deepEqual(takeoverBody.permitted_sources.map((s) => s.id), ['task-1']);
    // Revoked source metadata (labels/revisions) AND raw revoked_source_ids are omitted from viewer projections.
    assert.equal(takeoverBody.revoked_source_count, 1);
    assert.equal('revoked_sources' in takeoverBody, false);
    assert.equal(takeoverText.includes('Confidential M&A Plan'), false);
    assert.equal(takeoverText.includes('Board-Only Compensation Memo'), false);
    assert.equal(takeoverText.includes('doc-only-a'), false);
    const projectedHistory = (takeoverBody.work_record as {
      handoff_history?: Array<{ revoked_source_ids: string[]; revoked_source_count?: number }>;
    }).handoff_history;
    assert.deepEqual(projectedHistory?.[0]?.revoked_source_ids, []);
    assert.equal(projectedHistory?.[0]?.revoked_source_count, 1);

    // Internally, stored record retains EMP_B's permitted_sources (including doc-secret) and audit revoked_source_ids.
    const storedAfterTakeover = await getWorkRecord(ORG_A, 'rec-b3-1', h.deps);
    assert.deepEqual(
      storedAfterTakeover?.permitted_sources.map((s) => s.id).sort(),
      ['doc-secret', 'task-1'],
    );
    assert.deepEqual(storedAfterTakeover?.handoff_history[0]?.revoked_source_ids, ['doc-only-a']);

    // Reconcile as Bob projects returned work_record to Bob's permissions (doc-secret stripped from response).
    const reconcileRes = await app.request('/api/work-records/rec-b3-1/external-ops/op-b3-1/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'resolved', external_id: 'smtp-b3' }),
    });
    assert.equal(reconcileRes.status, 200);
    const reconcileText = await reconcileRes.text();
    const reconcileBody = JSON.parse(reconcileText) as {
      work_record: { permitted_sources: WorkRecordSource[] };
    };
    assert.deepEqual(reconcileBody.work_record.permitted_sources.map((s) => s.id), ['task-1']);
    assert.equal(reconcileText.includes('Confidential M&A Plan'), false);

    // Now revoke EMP_B's live access to doc-secret and call upsertWorkRecordTool without passing permitted_sources.
    h.documentAccess.get(keyOf(ORG_A, 'doc-secret'))!.delete(EMP_B_USER);
    const ctxB: ToolContext = {
      org_id: ORG_A,
      employee_id: EMP_B,
      employee_slug: 'backup-worker',
      trust_level: 'standard',
    };
    const upsertRes = await upsertWorkRecordTool(
      {
        work_record_id: 'rec-b3-1',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Continue after doc-secret revocation',
      },
      ctxB,
      h.deps,
    );
    assert.equal(upsertRes.isError, false);
    const upsertBody = JSON.parse(upsertRes.content[0]!.text) as {
      work_record: { permitted_sources: WorkRecordSource[] };
    };
    assert.deepEqual(upsertBody.work_record.permitted_sources.map((s) => s.id), ['task-1']);

    // Persisted row in storage ALSO has doc-secret stripped.
    const storedAfterUpsert = await getWorkRecord(ORG_A, 'rec-b3-1', h.deps);
    assert.deepEqual(storedAfterUpsert?.permitted_sources.map((s) => s.id), ['task-1']);
  });

  test('M1: enforces live anchor visibility for owners, rejects takeover to recipients lacking anchor access, and blocks re-anchoring to inaccessible targets', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-m1-human',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Owned by Bob on task-1',
        owner_kind: 'human',
        owner_id: USER_BOB,
        log_employee_id: EMP_A,
      },
      h.deps,
    );

    // Revoke Bob's access to task-1 even though Bob IS the current human owner.
    h.taskAccess.get(keyOf(ORG_A, 'task-1'))!.delete(USER_BOB);
    const humanRecord = (await getWorkRecord(ORG_A, 'rec-m1-human', h.deps))!;
    assert.equal(await canUserSeeWorkRecordAnchor(ORG_A, USER_BOB, humanRecord, h.deps), false);

    const app = buildAuthedApp(h.deps, () => ({ id: USER_BOB, org_id: ORG_A, role: 'member' }));
    const deniedGet = await app.request('/api/work-records/rec-m1-human');
    assert.equal(deniedGet.status, 404);

    // Bob cannot update the record once anchor access is lost.
    await assert.rejects(
      () =>
        upsertWorkRecord(
          {
            org_id: ORG_A,
            work_record_id: 'rec-m1-human',
            anchor_kind: 'task',
            anchor_id: 'task-1',
            goal: 'Should fail after anchor revocation',
            owner_kind: 'human',
            owner_id: USER_BOB,
          },
          h.deps,
        ),
      (err: unknown) => {
        assert.ok(err instanceof WorkRecordError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'anchor_access_denied');
        return true;
      },
    );

    // Employee owner who loses anchor access is denied read and MCP update.
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-m1-emp',
        anchor_kind: 'task',
        anchor_id: 'task-restricted',
        goal: 'Restricted executive task',
        owner_kind: 'employee',
        owner_id: EMP_A,
      },
      h.deps,
    );

    // Takeover to recipient lacking anchor access (EMP_B or USER_BOB cannot see task-restricted) -> 403 recipient_anchor_access_denied.
    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_A,
            work_record_id: 'rec-m1-emp',
            next_owner_kind: 'employee',
            next_owner_id: EMP_B,
            initiated_by_user_id: USER_ALICE,
          },
          h.deps,
        ),
      (err: unknown) => {
        assert.ok(err instanceof WorkRecordError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'recipient_anchor_access_denied');
        return true;
      },
    );

    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_A,
            work_record_id: 'rec-m1-emp',
            next_owner_kind: 'human',
            next_owner_id: USER_BOB,
            initiated_by_user_id: USER_ALICE,
          },
          h.deps,
        ),
      (err: unknown) => {
        assert.ok(err instanceof WorkRecordError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'recipient_anchor_access_denied');
        return true;
      },
    );

    // MCP upsert cannot re-anchor an accessible record to an inaccessible document/task.
    const ctxB: ToolContext = {
      org_id: ORG_A,
      employee_id: EMP_B,
      employee_slug: 'backup-worker',
      trust_level: 'standard',
    };
    const createOk = await upsertWorkRecordTool(
      {
        work_record_id: 'rec-m1-reanchor',
        anchor_kind: 'document',
        anchor_id: 'doc-shared',
        goal: 'Start on shared doc',
      },
      ctxB,
      h.deps,
    );
    assert.equal(createOk.isError, false);

    const deniedReanchor = await upsertWorkRecordTool(
      {
        work_record_id: 'rec-m1-reanchor',
        anchor_kind: 'document',
        anchor_id: 'doc-secret',
        goal: 'Try re-anchoring to secret doc',
      },
      ctxB,
      h.deps,
    );
    assert.equal(deniedReanchor.isError, true);

    // Revoke EMP_A's access to task-restricted -> EMP_A (even as owner) is denied read & update.
    h.taskAccess.get(keyOf(ORG_A, 'task-restricted'))!.delete(EMP_A_USER);
    const empRecord = (await getWorkRecord(ORG_A, 'rec-m1-emp', h.deps))!;
    assert.equal(await canEmployeeSeeWorkRecordAnchor(ORG_A, EMP_A, empRecord, h.deps), false);

    const ctxA: ToolContext = {
      org_id: ORG_A,
      employee_id: EMP_A,
      employee_slug: 'primary-worker',
      trust_level: 'standard',
    };
    const deniedRead = await getWorkRecordTool({ work_record_id: 'rec-m1-emp' }, ctxA, h.deps);
    assert.equal(deniedRead.isError, true);

    const deniedUpdate = await upsertWorkRecordTool(
      {
        work_record_id: 'rec-m1-emp',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Attempt to escape lost anchor by re-anchoring',
      },
      ctxA,
      h.deps,
    );
    assert.equal(deniedUpdate.isError, true);
  });

  test('upsert refuses a concurrent create or takeover between permission checks and the write', async () => {
    const ctx: ToolContext = {
      org_id: ORG_A, employee_id: EMP_A, employee_slug: 'worker', trust_level: 'standard',
    };
    for (const race of ['create', 'takeover']) {
      const args = { work_record_id: 'race-' + race, anchor_kind: 'task' as const, anchor_id: 'task-1', goal: 'Original' };
      if (race === 'takeover') await upsertWorkRecord({ ...args, org_id: ORG_A, owner_kind: 'employee', owner_id: EMP_A }, h.deps);
      let reads = 0;
      const result = await upsertWorkRecordTool({ ...args, goal: 'Overwrite' }, ctx, {
        ...h.deps,
        findRecordRow: async (orgId, id) => {
          if (++reads === 2) {
            if (race === 'create') {
              await upsertWorkRecord({ ...args, org_id: orgId, owner_kind: 'employee', owner_id: EMP_B }, h.deps);
            } else {
              await takeoverWorkRecord({ org_id: orgId, work_record_id: id, next_owner_kind: 'employee',
                next_owner_id: EMP_B, initiated_by_user_id: USER_ALICE }, h.deps);
            }
          }
          return h.deps.findRecordRow!(orgId, id);
        },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /created concurrently|owned by another principal/);
      const stored = await h.deps.findRecordRow!(ORG_A, args.work_record_id);
      assert.equal(stored?.record.owner_id, EMP_B);
      assert.equal(stored?.record.goal, 'Original');
    }
  });

  test('M2: omitted expected_version in HTTP takeover and reconcile still binds to existing version and owner, returning 409 on concurrent ownership change', async () => {
    await upsertWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-m2-race',
        anchor_kind: 'task',
        anchor_id: 'task-1',
        goal: 'Race test record',
        owner_kind: 'employee',
        owner_id: EMP_A,
        unresolved_external_ops: [
          {
            op_id: 'op-m2-1',
            external_system: 'email',
            operation: 'send_email',
            target_ref: 'ops@acme.test',
            state: 'submitted_unconfirmed',
            idempotency_key: 'email:m2:1',
          },
        ],
      },
      h.deps,
    );

    // Inject a concurrent ownership transfer right after the HTTP route's initial read.
    let findCallsForTakeover = 0;
    const baseFind = h.deps.findRecordRow!;
    const racingTakeoverDeps: WorkRecordDeps = {
      ...h.deps,
      findRecordRow: async (orgId, workRecordId) => {
        findCallsForTakeover += 1;
        if (findCallsForTakeover === 2 && workRecordId === 'rec-m2-race') {
          // Concurrent takeover to Alice's private employee occurs between route check and service write!
          await takeoverWorkRecord(
            {
              org_id: ORG_A,
              work_record_id: 'rec-m2-race',
              next_owner_kind: 'employee',
              next_owner_id: EMP_PRIVATE,
              initiated_by_user_id: USER_ALICE,
            },
            h.deps,
          );
        }
        return baseFind(orgId, workRecordId);
      },
    };

    const takeoverApp = buildAuthedApp(racingTakeoverDeps, () => ({
      id: USER_BOB,
      org_id: ORG_A,
      role: 'member',
    }));

    // Bob omits expected_version, yet the concurrent takeover MUST be rejected with 409 version_conflict.
    const conflictedTakeover = await takeoverApp.request('/api/work-records/rec-m2-race/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        next_owner_kind: 'human',
        next_owner_id: USER_BOB,
      }),
    });
    assert.equal(conflictedTakeover.status, 409);
    assert.equal(((await conflictedTakeover.json()) as { code: string }).code, 'version_conflict');
    assert.equal((await getWorkRecord(ORG_A, 'rec-m2-race', h.deps))?.owner_id, EMP_PRIVATE);

    // Now reset record ownership back to EMP_A and test reconcile race with omitted expected_version.
    await takeoverWorkRecord(
      {
        org_id: ORG_A,
        work_record_id: 'rec-m2-race',
        next_owner_kind: 'employee',
        next_owner_id: EMP_A,
        initiated_by_user_id: USER_ALICE,
      },
      h.deps,
    );

    let findCallsForReconcile = 0;
    const racingReconcileDeps: WorkRecordDeps = {
      ...h.deps,
      findRecordRow: async (orgId, workRecordId) => {
        findCallsForReconcile += 1;
        if (findCallsForReconcile === 2 && workRecordId === 'rec-m2-race') {
          await takeoverWorkRecord(
            {
              org_id: ORG_A,
              work_record_id: 'rec-m2-race',
              next_owner_kind: 'employee',
              next_owner_id: EMP_PRIVATE,
              initiated_by_user_id: USER_ALICE,
            },
            h.deps,
          );
        }
        return baseFind(orgId, workRecordId);
      },
    };

    const reconcileApp = buildAuthedApp(racingReconcileDeps, () => ({
      id: USER_BOB,
      org_id: ORG_A,
      role: 'member',
    }));

    // Bob had authority on EMP_A, omits expected_version, and concurrent handoff moved record to EMP_PRIVATE -> 409!
    const conflictedReconcile = await reconcileApp.request(
      '/api/work-records/rec-m2-race/external-ops/op-m2-1/reconcile',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'resolved', external_id: 'smtp-race' }),
      },
    );
    assert.equal(conflictedReconcile.status, 409);
    assert.equal(((await conflictedReconcile.json()) as { code: string }).code, 'version_conflict');
    assert.equal(
      (await getWorkRecord(ORG_A, 'rec-m2-race', h.deps))?.unresolved_external_ops[0]?.state,
      'submitted_unconfirmed',
    );
  });

  test('M3: deterministic scoped row id prevents duplicate work-record creation on concurrent upsert', async () => {
    const idA1 = deriveWorkRecordRowId(ORG_A, 'rec-concurrent');
    const idA2 = deriveWorkRecordRowId(ORG_A, 'rec-concurrent');
    const idB1 = deriveWorkRecordRowId(ORG_B, 'rec-concurrent');
    assert.equal(idA1, idA2);
    assert.notEqual(idA1, idB1);
    assert.match(idA1, /^wr_[0-9a-f]{32}$/);

    // Synchronize two concurrent upserts so both observe findRecordRow === null before inserting.
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const concurrentDeps: WorkRecordDeps = {
      ...h.deps,
      findRecordRow: async (orgId, workRecordId) => {
        const res = await h.deps.findRecordRow!(orgId, workRecordId);
        arrived += 1;
        if (arrived === 2) {
          releaseBarrier();
        }
        await barrier;
        return res;
      },
    };

    const results = await Promise.allSettled([
      upsertWorkRecord(
        {
          org_id: ORG_A,
          work_record_id: 'rec-concurrent',
          anchor_kind: 'task',
          anchor_id: 'task-1',
          goal: 'First concurrent writer',
          owner_kind: 'employee',
          owner_id: EMP_A,
        },
        concurrentDeps,
      ),
      upsertWorkRecord(
        {
          org_id: ORG_A,
          work_record_id: 'rec-concurrent',
          anchor_kind: 'task',
          anchor_id: 'task-1',
          goal: 'Second concurrent writer',
          owner_kind: 'employee',
          owner_id: EMP_A,
        },
        concurrentDeps,
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof WorkRecordError);
    assert.equal((rejected[0]!.reason as WorkRecordError).status, 409);
    assert.equal((rejected[0]!.reason as WorkRecordError).code, 'version_conflict');
    assert.equal(h.rows.size, 1);
    assert.equal(h.rows.get(keyOf(ORG_A, 'rec-concurrent'))?.rowId, idA1);
  });

  test('M5: POST /external-decisions/:decisionId/verify rejects employee creator and demoted/deactivated users, allowing only active owner/admin or approved_by_user_id', async () => {
    const USER_CREATOR = 'user-creator-member';
    const USER_APPROVER = 'user-approver-member';
    const USER_DEMOTED = 'user-demoted-member';
    const USER_DEACTIVATED = 'user-deactivated-owner';

    h.humans.set(keyOf(ORG_A, USER_CREATOR), {
      userId: USER_CREATOR,
      label: 'Creator Member',
      role: 'member',
      isActive: true,
    });
    h.humans.set(keyOf(ORG_A, USER_APPROVER), {
      userId: USER_APPROVER,
      label: 'Approver Member',
      role: 'member',
      isActive: true,
    });
    h.humans.set(keyOf(ORG_A, USER_DEMOTED), {
      userId: USER_DEMOTED,
      label: 'Demoted Admin',
      role: 'member', // Live org_members role is now member even if JWT says admin!
      isActive: true,
    });
    h.humans.set(keyOf(ORG_A, USER_DEACTIVATED), {
      userId: USER_DEACTIVATED,
      label: 'Deactivated Owner',
      role: 'owner',
      isActive: false,
    });

    const store = createInMemoryExternalDecisionStore({
      [EMP_A]: USER_CREATOR,
    });
    const now = () => new Date('2026-12-18T16:00:00.000Z');
    const externalDeps: ExternalDecisionDeps = {
      store,
      now,
      generateId: () => 'dec-m5-1',
      signingSecret: 'test-m5-secret',
      publishChannelEvent: async () => {},
    };

    const createReportedDecision = async (keySuffix: string): Promise<string> => {
      const prevFlag = process.env.DEFT_EXTERNAL_DECISION_CARDS;
      process.env.DEFT_EXTERNAL_DECISION_CARDS = 'true';
      let created;
      try {
        created = await createExternalDecisionProposal(
          {
            orgId: ORG_A,
            employeeId: EMP_A,
            employeeSlug: 'primary-worker',
            proposal: {
              external_system: 'email',
              external_operation: 'send_release',
              summary: 'Send release note',
              target_ref: 'email:release:1',
              target_version: 'v1',
              expires_at: '2026-12-18T18:00:00.000Z',
              idempotency_key: `key-${keySuffix}`,
            },
          },
          externalDeps,
        );
      } finally {
        if (prevFlag === undefined) {
          delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
        } else {
          process.env.DEFT_EXTERNAL_DECISION_CARDS = prevFlag;
        }
      }
      assert.equal(created.ok, true);
      const decisionId = created.decision.decision_id;

      const authRes = await authorizeExternalDecision(
        {
          orgId: ORG_A,
          decisionId,
          actorUserId: USER_APPROVER,
          liveSnapshot: {
            target_ref: 'email:release:1',
            target_version: 'v1',
          },
        },
        externalDeps,
      );
      assert.equal(authRes.ok, true);

      const reportRes = await reportExternalDecisionOutcome(
        {
          orgId: ORG_A,
          employeeId: EMP_A,
          report: {
            decision_id: decisionId,
            outcome_status: 'reported',
            external_id: 'ext-1',
          },
        },
        externalDeps,
      );
      assert.equal(reportRes.ok, true);
      return decisionId;
    };

    const decisionId1 = await createReportedDecision('dec-m5-1');
    const decisionId2 = await createReportedDecision('dec-m5-2');

    let currentUser: { id: string; org_id: string; role?: string } | null = null;
    const app = buildAuthedApp(h.deps, () => currentUser, externalDeps);

    const verifyPayload = JSON.stringify({
      verification_source: 'provider_webhook',
      verification_note: 'Confirmed delivered',
    });

    // 1. Employee creator (existing.user_id) who was NOT the approver -> 403 FORBIDDEN!
    currentUser = { id: USER_CREATOR, org_id: ORG_A, role: 'member' };
    const creatorAttempt = await app.request(`/api/work-records/external-decisions/${decisionId1}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: verifyPayload,
    });
    assert.equal(creatorAttempt.status, 403);

    // 2. Demoted user carrying stale JWT role='admin' -> 403 FORBIDDEN!
    currentUser = { id: USER_DEMOTED, org_id: ORG_A, role: 'admin' };
    const demotedAttempt = await app.request(`/api/work-records/external-decisions/${decisionId1}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: verifyPayload,
    });
    assert.equal(demotedAttempt.status, 403);

    // 3. Deactivated owner -> 403 FORBIDDEN!
    currentUser = { id: USER_DEACTIVATED, org_id: ORG_A, role: 'owner' };
    const deactivatedAttempt = await app.request(`/api/work-records/external-decisions/${decisionId1}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: verifyPayload,
    });
    assert.equal(deactivatedAttempt.status, 403);

    // 4. Actual approver (approved_by_user_id) who is an active member -> 200 OK!
    currentUser = { id: USER_APPROVER, org_id: ORG_A, role: 'member' };
    const approverAttempt = await app.request(`/api/work-records/external-decisions/${decisionId1}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: verifyPayload,
    });
    assert.equal(approverAttempt.status, 200);

    // 5. Active workspace admin -> 200 OK!
    currentUser = { id: USER_CAROL, org_id: ORG_A, role: 'admin' };
    const adminAttempt = await app.request(`/api/work-records/external-decisions/${decisionId2}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: verifyPayload,
    });
    assert.equal(adminAttempt.status, 200);
  });

  test('m3: GET /api/work-records enforces bounded limit/offset pagination and deduplicates repeated source permission lookups per request', async () => {
    for (const id of ['rec-m3-1', 'rec-m3-2', 'rec-m3-3']) {
      await upsertWorkRecord(
        {
          org_id: ORG_A,
          work_record_id: id,
          anchor_kind: 'task',
          anchor_id: 'task-1',
          goal: `Work record ${id}`,
          owner_kind: 'employee',
          owner_id: EMP_A,
          permitted_sources: [
            { kind: 'task', id: 'task-1' },
            { kind: 'document', id: 'doc-shared' },
            { kind: 'space', id: 'space-shared' },
            { kind: 'drive_file', id: 'file-public' },
          ],
        },
        h.deps,
      );
    }

    const counters = {
      findHumanMember: 0,
      checkTaskAccess: 0,
      checkDocumentAccess: 0,
      checkSpaceAccess: 0,
      checkDriveFileAccess: 0,
    };

    const countingDeps: WorkRecordDeps = {
      ...h.deps,
      findHumanMember: async (orgId, userId) => {
        counters.findHumanMember += 1;
        return h.deps.findHumanMember!(orgId, userId);
      },
      checkTaskAccess: async (params) => {
        counters.checkTaskAccess += 1;
        return h.deps.checkTaskAccess!(params);
      },
      checkDocumentAccess: async (params) => {
        counters.checkDocumentAccess += 1;
        return h.deps.checkDocumentAccess!(params);
      },
      checkSpaceAccess: async (params) => {
        counters.checkSpaceAccess += 1;
        return h.deps.checkSpaceAccess!(params);
      },
      checkDriveFileAccess: async (params) => {
        counters.checkDriveFileAccess += 1;
        return h.deps.checkDriveFileAccess!(params);
      },
    };

    const app = buildAuthedApp(countingDeps, () => ({
      id: USER_BOB,
      org_id: ORG_A,
      role: 'member',
    }));

    // Out-of-bounds pagination rejected with 400.
    assert.equal((await app.request('/api/work-records?limit=101')).status, 400);
    assert.equal((await app.request('/api/work-records?limit=0')).status, 400);
    assert.equal((await app.request('/api/work-records?offset=-1')).status, 400);

    // Bounded pagination: limit=1&offset=0 returns newest record only; offset=1 returns second newest.
    const page1 = await app.request('/api/work-records?limit=1&offset=0');
    assert.equal(page1.status, 200);
    const page1Body = (await page1.json()) as { work_records: Array<{ work_record_id: string }> };
    assert.deepEqual(page1Body.work_records.map((r) => r.work_record_id), ['rec-m3-3']);

    const page2 = await app.request('/api/work-records?limit=1&offset=1');
    assert.equal(page2.status, 200);
    const page2Body = (await page2.json()) as { work_records: Array<{ work_record_id: string }> };
    assert.deepEqual(page2Body.work_records.map((r) => r.work_record_id), ['rec-m3-2']);

    // Reset counters and fetch all 3 records in one request; repeated kind:id checks must be deduplicated to 1 each.
    counters.findHumanMember = 0;
    counters.checkTaskAccess = 0;
    counters.checkDocumentAccess = 0;
    counters.checkSpaceAccess = 0;
    counters.checkDriveFileAccess = 0;

    const allRes = await app.request('/api/work-records?limit=10&offset=0');
    assert.equal(allRes.status, 200);
    const allBody = (await allRes.json()) as { work_records: Array<{ work_record_id: string }> };
    assert.deepEqual(
      allBody.work_records.map((r) => r.work_record_id),
      ['rec-m3-3', 'rec-m3-2', 'rec-m3-1'],
    );
    assert.equal(counters.findHumanMember, 1);
    assert.equal(counters.checkTaskAccess, 1);
    assert.equal(counters.checkDocumentAccess, 1);
    assert.equal(counters.checkSpaceAccess, 1);
    assert.equal(counters.checkDriveFileAccess, 1);
  });
});
