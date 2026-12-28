import { personalWorkAllowedSql } from './agent-personal-work.js';
import crypto from 'node:crypto';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentCooperativeLog,
  agentEmployees,
  messages,
  orgMembers,
  spaceMembers,
  spaces,
  tasks,
  users,
} from '@deft/db/schema';
import { documentsVisibleToAudience, roomReadableByAudience, tasksVisibleToAudience } from './defty-audience.js';
import { canReadMessage } from './mcp-tools/attachments.js';
import { visibleDriveFileIdSql } from './document-access-sql.js';
import { db } from './db.js';
import { boundedTextIdSchema } from './input-text.js';
import { visibleTaskSql } from './task-visibility.js';
import { employeeCanAccessProject } from './mcp-tools/employee-project-access.js';
import { documentRoleFor, driveFileRoleFor } from './document-access.js';
import {
  canActorInvokeEmployee as defaultCanActorInvokeEmployee,
} from './agent-access-policy.js';
import { isPostMessagesOnly } from './agent-posting-only.js';
import { errorResult, textResult, type ToolContext, type ToolResult } from './mcp-tools/types.js';
import { isGuestRole } from './people-visibility-sql.js';

export const WORK_RECORD_TYPE = 'work_record_v1' as const;
export const DEFAULT_WORK_RECORD_LIST_LIMIT = 50;
export const MAX_WORK_RECORD_LIST_LIMIT = 100;

export function deriveWorkRecordRowId(orgId: string, workRecordId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${WORK_RECORD_TYPE}:${orgId}:${workRecordId}`)
    .digest('hex');
  return `wr_${digest.slice(0, 32)}`;
}

export const WORK_RECORD_ANCHOR_KINDS = ['task', 'document', 'space', 'thread'] as const;
export type WorkRecordAnchorKind = (typeof WORK_RECORD_ANCHOR_KINDS)[number];

export const WORK_RECORD_STATUSES = [
  'active',
  'waiting_external',
  'completed',
  'handed_off',
  'cancelled',
] as const;
export type WorkRecordStatus = (typeof WORK_RECORD_STATUSES)[number];

export const WORK_RECORD_OWNER_KINDS = ['employee', 'human'] as const;
export type WorkRecordOwnerKind = (typeof WORK_RECORD_OWNER_KINDS)[number];

export const WORK_RECORD_SOURCE_KINDS = ['task', 'document', 'space', 'drive_file'] as const;
export type WorkRecordSourceKind = (typeof WORK_RECORD_SOURCE_KINDS)[number];

export const WORK_RECORD_EXTERNAL_OP_STATES = [
  'submitted_unconfirmed',
  'uncertain',
  'resolved',
  'cancelled',
] as const;
export type WorkRecordExternalOpState = (typeof WORK_RECORD_EXTERNAL_OP_STATES)[number];

export const workRecordSourceSchema = z.object({
  kind: z.enum(WORK_RECORD_SOURCE_KINDS),
  id: boundedTextIdSchema,
  revision: z.union([z.string().max(200), z.number()]).nullable().optional(),
  label: z.string().max(300).nullable().optional(),
});
export type WorkRecordSource = z.infer<typeof workRecordSourceSchema>;

export const workRecordOutputSchema = z.object({
  kind: z.string().min(1).max(100),
  id: boundedTextIdSchema,
  revision: z.union([z.string().max(200), z.number()]).nullable().optional(),
  summary: z.string().max(1000).nullable().optional(),
  created_at: z.string().min(1),
});
export type WorkRecordOutput = z.infer<typeof workRecordOutputSchema>;

export const workRecordOutputInputSchema = workRecordOutputSchema.extend({
  created_at: z.string().min(1).optional(),
});
export type WorkRecordOutputInput = z.infer<typeof workRecordOutputInputSchema>;

export const workRecordExternalOpSchema = z.object({
  op_id: boundedTextIdSchema,
  external_system: z.string().min(1).max(120),
  operation: z.string().min(1).max(160),
  target_ref: z.string().min(1).max(500),
  target_version: z.string().max(200).nullable().optional(),
  audience_hash: z.string().max(200).nullable().optional(),
  commit_sha: z.string().max(120).nullable().optional(),
  state: z.enum(WORK_RECORD_EXTERNAL_OP_STATES),
  idempotency_key: z.string().min(1).max(256),
  external_id: z.string().max(500).nullable().optional(),
  detail: z.string().max(2000).nullable().optional(),
  updated_at: z.string().min(1),
});
export type WorkRecordExternalOp = z.infer<typeof workRecordExternalOpSchema>;

export const workRecordExternalOpInputSchema = workRecordExternalOpSchema.extend({
  updated_at: z.string().min(1).optional(),
});
export type WorkRecordExternalOpInput = z.infer<typeof workRecordExternalOpInputSchema>;

export const workRecordHandoffEntrySchema = z.object({
  from_owner_kind: z.enum(WORK_RECORD_OWNER_KINDS),
  from_owner_id: boundedTextIdSchema,
  to_owner_kind: z.enum(WORK_RECORD_OWNER_KINDS),
  to_owner_id: boundedTextIdSchema,
  initiated_by_user_id: boundedTextIdSchema,
  at: z.string().min(1),
  reason: z.string().max(1000).nullable().optional(),
  revoked_source_ids: z.array(z.string()),
  revoked_source_count: z.number().int().nonnegative().optional(),
  unresolved_ops_carried: z.number().int().nonnegative(),
});
export type WorkRecordHandoffEntry = z.infer<typeof workRecordHandoffEntrySchema>;

export const workRecordV1Schema = z.object({
  work_record_id: boundedTextIdSchema,
  org_id: boundedTextIdSchema,
  anchor_kind: z.enum(WORK_RECORD_ANCHOR_KINDS),
  anchor_id: boundedTextIdSchema,
  goal: z.string().min(1).max(4000),
  status: z.enum(WORK_RECORD_STATUSES),
  owner_kind: z.enum(WORK_RECORD_OWNER_KINDS),
  owner_id: boundedTextIdSchema,
  owner_label: z.string().max(300).nullable(),
  permitted_sources: z.array(workRecordSourceSchema),
  outputs: z.array(workRecordOutputSchema),
  unresolved_external_ops: z.array(workRecordExternalOpSchema),
  handoff_history: z.array(workRecordHandoffEntrySchema),
  version: z.number().int().positive(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
export type WorkRecordV1 = z.infer<typeof workRecordV1Schema>;

export type WorkRecordErrorStatus = 400 | 403 | 404 | 409;

export class WorkRecordError extends Error {
  readonly status: WorkRecordErrorStatus;
  readonly code: string;

  constructor(status: WorkRecordErrorStatus, code: string, message: string) {
    super(message);
    this.name = 'WorkRecordError';
    this.status = status;
    this.code = code;
  }
}

export type StoredWorkRecordRow = {
  rowId: string;
  orgId: string;
  logEmployeeId: string;
  record: WorkRecordV1;
};

export type ResolvedHumanOwner = {
  userId: string;
  label: string | null;
  role: string;
  isActive: boolean;
};

type RecordAuthority = Pick<WorkRecordV1, 'owner_kind' | 'owner_id' | 'handoff_history'>;

export type ResolvedEmployeeOwner = {
  employeeId: string;
  userId: string;
  label: string | null;
  createdBy: string | null;
  heartbeatOverrides: unknown;
  projectIds: string[] | null;
  spaceIds: string[] | null;
  disabledTools: string[] | null;
  isActive: boolean;
  isDeleted: boolean;
};

export type ListRecordRowsOptions = {
  anchor_kind?: WorkRecordAnchorKind;
  anchor_id?: string;
  owner_kind?: WorkRecordOwnerKind;
  owner_id?: string;
  status?: WorkRecordStatus;
  has_unresolved_external_ops?: boolean;
  limit?: number;
  offset?: number;
};

export type UpdateRecordExpectedOwner = {
  ownerKind: WorkRecordOwnerKind;
  ownerId: string;
};

export type WorkRecordDeps = {
  now?: () => Date;
  generateId?: () => string;
  findRecordRow?: (orgId: string, workRecordId: string) => Promise<StoredWorkRecordRow | null>;
  listRecordRows?: (orgId: string, options?: ListRecordRowsOptions) => Promise<StoredWorkRecordRow[]>;
  insertRecordRow?: (row: StoredWorkRecordRow) => Promise<boolean | void>;
  updateRecordRow?: (
    row: StoredWorkRecordRow,
    expectedVersion: number,
    expectedOwner: UpdateRecordExpectedOwner,
  ) => Promise<boolean>;
  findHumanMember?: (orgId: string, userId: string) => Promise<ResolvedHumanOwner | null>;
  findEmployee?: (orgId: string, employeeId: string, record?: RecordAuthority) => Promise<ResolvedEmployeeOwner | null>;
  canActorInvokeEmployee?: typeof defaultCanActorInvokeEmployee;
  checkTaskAccess?: (params: {
    orgId: string;
    ownerKind: WorkRecordOwnerKind;
    ownerId: string;
    userId: string;
    taskId: string;
  }) => Promise<boolean>;
  checkDocumentAccess?: (params: {
    orgId: string;
    userId: string;
    documentId: string;
  }) => Promise<boolean>;
  checkSpaceAccess?: (params: {
    orgId: string;
    userId: string;
    spaceId: string;
  }) => Promise<boolean>;
  checkDriveFileAccess?: (params: {
    orgId: string;
    userId: string;
    driveFileId: string;
  }) => Promise<boolean>;
  checkThreadAccess?: (params: {
    orgId: string;
    userId: string;
    threadId: string;
  }) => Promise<boolean>;
};

export type UpsertWorkRecordInput = {
  expected_owner?: UpdateRecordExpectedOwner;
  insert_only?: boolean;
  org_id: string;
  work_record_id?: string;
  anchor_kind: WorkRecordAnchorKind;
  anchor_id: string;
  goal: string;
  status?: WorkRecordStatus;
  owner_kind: WorkRecordOwnerKind;
  owner_id: string;
  owner_label?: string | null;
  log_employee_id?: string;
  permitted_sources?: WorkRecordSource[];
  replace_permitted_sources?: boolean;
  outputs?: WorkRecordOutputInput[];
  unresolved_external_ops?: WorkRecordExternalOpInput[];
  expected_version?: number;
};

export type UpsertWorkRecordResult = {
  record: WorkRecordV1;
  created: boolean;
  requires_external_reconciliation: boolean;
};

export type ListWorkRecordsFilters = {
  anchor_kind?: WorkRecordAnchorKind;
  anchor_id?: string;
  owner_kind?: WorkRecordOwnerKind;
  owner_id?: string;
  status?: WorkRecordStatus;
  has_unresolved_external_ops?: boolean;
  limit?: number;
  offset?: number;
};

export type VerifySourceAccessResult = {
  permittedSources: WorkRecordSource[];
  revokedSources: WorkRecordSource[];
};

export type TakeoverWorkRecordInput = {
  org_id: string;
  work_record_id: string;
  next_owner_kind: WorkRecordOwnerKind;
  next_owner_id: string;
  initiated_by_user_id: string;
  reason?: string | null;
  expected_version?: number;
  expected_owner_kind?: WorkRecordOwnerKind;
  expected_owner_id?: string;
};

export type TakeoverWorkRecordResult = {
  record: WorkRecordV1;
  permitted_sources: WorkRecordSource[];
  revoked_sources: WorkRecordSource[];
  requires_external_reconciliation: boolean;
};

export type ReconcileWorkRecordExternalOpInput = {
  org_id: string;
  work_record_id: string;
  op_id_or_key: string;
  state: 'resolved' | 'cancelled';
  external_id?: string | null;
  detail?: string | null;
  expected_version?: number;
  expected_owner_kind?: WorkRecordOwnerKind;
  expected_owner_id?: string;
};

export type ReconcileWorkRecordExternalOpResult = {
  record: WorkRecordV1;
  op: WorkRecordExternalOp;
  idempotent_replay: boolean;
  requires_external_reconciliation: boolean;
};

export function isExternalOpUnresolved(state: WorkRecordExternalOpState): boolean {
  return state === 'submitted_unconfirmed' || state === 'uncertain';
}

export function hasUnresolvedExternalOps(
  ops: ReadonlyArray<Pick<WorkRecordExternalOp, 'state'>>,
): boolean {
  return ops.some((op) => isExternalOpUnresolved(op.state));
}

export function countUnresolvedExternalOps(
  ops: ReadonlyArray<Pick<WorkRecordExternalOp, 'state'>>,
): number {
  let count = 0;
  for (const op of ops) {
    if (isExternalOpUnresolved(op.state)) count += 1;
  }
  return count;
}

function parseStoredRow(raw: {
  id: string;
  org_id: string;
  employee_id: string;
  metadata: unknown;
}): StoredWorkRecordRow | null {
  if (!raw.metadata || typeof raw.metadata !== 'object' || Array.isArray(raw.metadata)) {
    return null;
  }
  const meta = raw.metadata as Record<string, unknown>;
  if (meta.record_type !== WORK_RECORD_TYPE) return null;
  const parsed = workRecordV1Schema.safeParse(meta);
  if (!parsed.success) return null;
  if (parsed.data.org_id !== raw.org_id) return null;
  const logEmployeeId = typeof meta.log_employee_id === 'string' && meta.log_employee_id.length > 0
    ? meta.log_employee_id
    : raw.employee_id;
  return {
    rowId: raw.id,
    orgId: raw.org_id,
    logEmployeeId,
    record: parsed.data,
  };
}

function buildMetadata(row: StoredWorkRecordRow): Record<string, unknown> {
  return {
    record_type: WORK_RECORD_TYPE,
    log_employee_id: row.logEmployeeId,
    ...row.record,
  };
}

async function defaultFindRecordRow(
  orgId: string,
  workRecordId: string,
): Promise<StoredWorkRecordRow | null> {
  const [row] = await db
    .select({
      id: agentCooperativeLog.id,
      org_id: agentCooperativeLog.org_id,
      employee_id: agentCooperativeLog.employee_id,
      metadata: agentCooperativeLog.metadata,
    })
    .from(agentCooperativeLog)
    .where(and(
      eq(agentCooperativeLog.org_id, orgId),
      eq(agentCooperativeLog.kind, 'milestone'),
      sql`${agentCooperativeLog.metadata}->>'record_type' = ${WORK_RECORD_TYPE}`,
      sql`${agentCooperativeLog.metadata}->>'work_record_id' = ${workRecordId}`,
    ))
    .orderBy(desc(agentCooperativeLog.updated_at))
    .limit(1);

  if (!row) return null;
  return parseStoredRow(row);
}

function normalizePagination(
  limit?: number,
  offset?: number,
): { limit: number; offset: number } {
  const rawLimit = typeof limit === 'number' && Number.isFinite(limit)
    ? Math.trunc(limit)
    : DEFAULT_WORK_RECORD_LIST_LIMIT;
  const clampedLimit = Math.min(Math.max(rawLimit, 1), MAX_WORK_RECORD_LIST_LIMIT);
  const rawOffset = typeof offset === 'number' && Number.isFinite(offset)
    ? Math.trunc(offset)
    : 0;
  const clampedOffset = Math.max(rawOffset, 0);
  return { limit: clampedLimit, offset: clampedOffset };
}

async function defaultListRecordRows(
  orgId: string,
  options?: ListRecordRowsOptions,
): Promise<StoredWorkRecordRow[]> {
  const { limit, offset } = normalizePagination(options?.limit, options?.offset);
  const predicates = [
    eq(agentCooperativeLog.org_id, orgId),
    eq(agentCooperativeLog.kind, 'milestone'),
    sql`${agentCooperativeLog.metadata}->>'record_type' = ${WORK_RECORD_TYPE}`,
  ];
  if (options?.anchor_kind) {
    predicates.push(sql`${agentCooperativeLog.metadata}->>'anchor_kind' = ${options.anchor_kind}`);
  }
  if (options?.anchor_id) {
    predicates.push(sql`${agentCooperativeLog.metadata}->>'anchor_id' = ${options.anchor_id}`);
  }
  if (options?.owner_kind) {
    predicates.push(sql`${agentCooperativeLog.metadata}->>'owner_kind' = ${options.owner_kind}`);
  }
  if (options?.owner_id) {
    predicates.push(sql`${agentCooperativeLog.metadata}->>'owner_id' = ${options.owner_id}`);
  }
  if (options?.status) {
    predicates.push(sql`${agentCooperativeLog.metadata}->>'status' = ${options.status}`);
  }
  if (options?.has_unresolved_external_ops === true) {
    predicates.push(
      sql`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${agentCooperativeLog.metadata}->'unresolved_external_ops', '[]'::jsonb)) AS op WHERE op->>'state' IN ('submitted_unconfirmed', 'uncertain'))`,
    );
  } else if (options?.has_unresolved_external_ops === false) {
    predicates.push(
      sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${agentCooperativeLog.metadata}->'unresolved_external_ops', '[]'::jsonb)) AS op WHERE op->>'state' IN ('submitted_unconfirmed', 'uncertain'))`,
    );
  }

  const rows = await db
    .select({
      id: agentCooperativeLog.id,
      org_id: agentCooperativeLog.org_id,
      employee_id: agentCooperativeLog.employee_id,
      metadata: agentCooperativeLog.metadata,
    })
    .from(agentCooperativeLog)
    .where(and(...predicates))
    .orderBy(
      desc(agentCooperativeLog.created_at),
      desc(agentCooperativeLog.updated_at),
      desc(agentCooperativeLog.id),
    )
    .limit(limit)
    .offset(offset);

  const seen = new Set<string>();
  const result: StoredWorkRecordRow[] = [];
  for (const raw of rows) {
    const parsed = parseStoredRow(raw);
    if (!parsed) continue;
    if (seen.has(parsed.record.work_record_id)) continue;
    seen.add(parsed.record.work_record_id);
    result.push(parsed);
  }
  return result;
}

async function defaultInsertRecordRow(row: StoredWorkRecordRow): Promise<boolean> {
  const deterministicRowId = deriveWorkRecordRowId(row.orgId, row.record.work_record_id);
  const inserted = await db
    .insert(agentCooperativeLog)
    .values({
      id: deterministicRowId,
      org_id: row.orgId,
      employee_id: row.logEmployeeId,
      kind: 'milestone',
      summary: row.record.goal,
      metadata: buildMetadata({ ...row, rowId: deterministicRowId }),
      created_at: new Date(row.record.created_at),
      updated_at: new Date(row.record.updated_at),
    })
    .onConflictDoNothing({ target: agentCooperativeLog.id })
    .returning({ id: agentCooperativeLog.id });

  return inserted.length > 0;
}

async function defaultUpdateRecordRow(
  row: StoredWorkRecordRow,
  expectedVersion: number,
  expectedOwner: UpdateRecordExpectedOwner,
): Promise<boolean> {
  const predicates = [
    eq(agentCooperativeLog.id, row.rowId),
    eq(agentCooperativeLog.org_id, row.orgId),
    sql`(${agentCooperativeLog.metadata}->>'version')::int = ${expectedVersion}`,
    sql`${agentCooperativeLog.metadata}->>'owner_kind' = ${expectedOwner.ownerKind}`,
    sql`${agentCooperativeLog.metadata}->>'owner_id' = ${expectedOwner.ownerId}`,
  ];

  const updated = await db
    .update(agentCooperativeLog)
    .set({
      employee_id: row.logEmployeeId,
      summary: row.record.goal,
      metadata: buildMetadata(row),
      updated_at: new Date(row.record.updated_at),
    })
    .where(and(...predicates))
    .returning({ id: agentCooperativeLog.id });

  return updated.length > 0;
}

async function defaultFindHumanMember(
  orgId: string,
  userId: string,
): Promise<ResolvedHumanOwner | null> {
  const [row] = await db
    .select({
      user_id: orgMembers.user_id,
      role: orgMembers.role,
      is_active: orgMembers.is_active,
      name: users.name,
      email: users.email,
    })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.user_id, userId),
    ))
    .limit(1);

  if (!row) return null;
  return {
    userId: row.user_id,
    label: row.name || row.email || null,
    role: row.role,
    isActive: row.is_active,
  };
}

async function defaultFindEmployee(
  orgId: string,
  employeeId: string,
  record?: RecordAuthority,
): Promise<ResolvedEmployeeOwner | null> {
  const [row] = await db
    .select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      name: agentEmployees.name,
      created_by: agentEmployees.created_by,
      heartbeat_overrides: agentEmployees.heartbeat_overrides,
      project_ids: agentEmployees.project_ids,
      space_ids: agentEmployees.space_ids,
      disabled_tools: agentEmployees.disabled_tools,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, employeeId),
      eq(agentEmployees.org_id, orgId),
      record && personalWorkAllowedSql({
        kind: 'record', orgId, employeeId, holder: record.owner_kind, holderId: record.owner_id,
        assignedBy: record.handoff_history.at(-1)?.initiated_by_user_id,
      }),
    ))
    .limit(1);

  if (!row) return null;
  return {
    employeeId: row.id,
    userId: row.user_id,
    label: row.name || null,
    createdBy: row.created_by,
    heartbeatOverrides: row.heartbeat_overrides,
    projectIds: row.project_ids ?? null,
    spaceIds: row.space_ids ?? null,
    disabledTools: row.disabled_tools ?? null,
    isActive: row.is_active,
    isDeleted: row.is_deleted,
  };
}

async function defaultCheckTaskAccess(params: {
  orgId: string;
  ownerKind: WorkRecordOwnerKind;
  ownerId: string;
  userId: string;
  taskId: string;
}): Promise<boolean> {
  const [task] = await db
    .select({
      id: tasks.id,
      project_id: tasks.project_id,
    })
    .from(tasks)
    .where(and(
      eq(tasks.id, params.taskId),
      eq(tasks.org_id, params.orgId),
      eq(tasks.is_deleted, false),
      visibleTaskSql(params.userId),
    ))
    .limit(1);

  if (!task) return false;
  if (params.ownerKind === 'employee') {
    return employeeCanAccessProject(
      { org_id: params.orgId, employee_id: params.ownerId },
      task.project_id,
    );
  }
  return true;
}

async function defaultCheckDocumentAccess(params: {
  orgId: string;
  userId: string;
  documentId: string;
}): Promise<boolean> {
  const role = await documentRoleFor(params.userId, params.orgId, params.documentId);
  return role !== null;
}

async function defaultCheckSpaceAccess(params: {
  orgId: string;
  userId: string;
  spaceId: string;
}): Promise<boolean> {
  const [space] = await db
    .select({
      id: spaces.id,
      type: spaces.type,
      is_archived: spaces.is_archived,
    })
    .from(spaces)
    .where(and(
      eq(spaces.id, params.spaceId),
      eq(spaces.org_id, params.orgId),
    ))
    .limit(1);

  if (!space || space.is_archived) return false;

  const [membership] = await db
    .select({ id: spaceMembers.id })
    .from(spaceMembers)
    .where(and(
      eq(spaceMembers.space_id, params.spaceId),
      eq(spaceMembers.user_id, params.userId),
    ))
    .limit(1);

  if (membership) return true;

  if (space.type === 'public') {
    const [orgMember] = await db
      .select({ id: orgMembers.id })
      .from(orgMembers)
      .where(and(
        eq(orgMembers.org_id, params.orgId),
        eq(orgMembers.user_id, params.userId),
        eq(orgMembers.is_active, true),
        ne(orgMembers.role, 'guest'),
      ))
      .limit(1);
    return Boolean(orgMember);
  }

  return false;
}

async function defaultCheckDriveFileAccess(params: {
  orgId: string;
  userId: string;
  driveFileId: string;
}): Promise<boolean> {
  const role = await driveFileRoleFor(params.userId, params.orgId, params.driveFileId);
  return role !== null;
}

async function defaultCheckThreadAccess(params: {
  orgId: string;
  userId: string;
  threadId: string;
}): Promise<boolean> {
  const [msg] = await db
    .select({ space_id: messages.space_id })
    .from(messages)
    .where(and(
      eq(messages.id, params.threadId),
      eq(messages.org_id, params.orgId),
      eq(messages.is_deleted, false),
    ))
    .limit(1);

  if (!msg) return false;
  return defaultCheckSpaceAccess({
    orgId: params.orgId,
    userId: params.userId,
    spaceId: msg.space_id,
  });
}

function resolveDeps(deps?: WorkRecordDeps): Required<WorkRecordDeps> {
  return {
    now: deps?.now ?? (() => new Date()),
    generateId: deps?.generateId ?? (() => crypto.randomUUID()),
    findRecordRow: deps?.findRecordRow ?? defaultFindRecordRow,
    listRecordRows: deps?.listRecordRows ?? defaultListRecordRows,
    insertRecordRow: deps?.insertRecordRow ?? defaultInsertRecordRow,
    updateRecordRow: deps?.updateRecordRow ?? defaultUpdateRecordRow,
    findHumanMember: deps?.findHumanMember ?? defaultFindHumanMember,
    findEmployee: deps?.findEmployee ?? defaultFindEmployee,
    canActorInvokeEmployee: deps?.canActorInvokeEmployee ?? defaultCanActorInvokeEmployee,
    checkTaskAccess: deps?.checkTaskAccess ?? defaultCheckTaskAccess,
    checkDocumentAccess: deps?.checkDocumentAccess ?? defaultCheckDocumentAccess,
    checkSpaceAccess: deps?.checkSpaceAccess ?? defaultCheckSpaceAccess,
    checkDriveFileAccess: deps?.checkDriveFileAccess ?? defaultCheckDriveFileAccess,
    checkThreadAccess: deps?.checkThreadAccess ?? defaultCheckThreadAccess,
  };
}

function mergePermittedSources(
  existing: readonly WorkRecordSource[],
  incoming: readonly WorkRecordSource[] | undefined,
): WorkRecordSource[] {
  const merged = new Map<string, WorkRecordSource>();
  for (const src of existing) {
    merged.set(`${src.kind}:${src.id}`, { ...src });
  }
  for (const src of incoming ?? []) {
    const key = `${src.kind}:${src.id}`;
    const prev = merged.get(key);
    if (prev) {
      merged.set(key, {
        kind: src.kind,
        id: src.id,
        revision: src.revision !== undefined ? src.revision : prev.revision,
        label: src.label !== undefined ? src.label : prev.label,
      });
    } else {
      merged.set(key, { ...src });
    }
  }
  return Array.from(merged.values());
}

function mergeOutputs(
  existing: readonly WorkRecordOutput[],
  incoming: readonly WorkRecordOutputInput[] | undefined,
  nowIso: string,
): WorkRecordOutput[] {
  const merged = new Map<string, WorkRecordOutput>();
  for (const out of existing) {
    merged.set(`${out.kind}:${out.id}:${out.revision ?? ''}`, { ...out });
  }
  for (const out of incoming ?? []) {
    const key = `${out.kind}:${out.id}:${out.revision ?? ''}`;
    const prev = merged.get(key);
    if (prev) {
      merged.set(key, {
        kind: out.kind,
        id: out.id,
        revision: out.revision !== undefined ? out.revision : prev.revision,
        summary: out.summary !== undefined ? out.summary : prev.summary,
        created_at: prev.created_at,
      });
    } else {
      merged.set(key, {
        kind: out.kind,
        id: out.id,
        revision: out.revision,
        summary: out.summary,
        created_at: out.created_at ?? nowIso,
      });
    }
  }
  return Array.from(merged.values());
}

function mergeExternalOps(
  existing: readonly WorkRecordExternalOp[],
  incoming: readonly WorkRecordExternalOpInput[] | undefined,
  nowIso: string,
): WorkRecordExternalOp[] {
  const result: WorkRecordExternalOp[] = existing.map((op) => ({ ...op }));
  const indexByOpId = new Map<string, number>();
  const indexByKey = new Map<string, number>();

  result.forEach((op, idx) => {
    indexByOpId.set(op.op_id, idx);
    indexByKey.set(op.idempotency_key, idx);
  });

  for (const next of incoming ?? []) {
    const matchedIdx = indexByOpId.get(next.op_id) ?? indexByKey.get(next.idempotency_key);
    if (matchedIdx !== undefined) {
      const prev = result[matchedIdx]!;
      const prevSettled = !isExternalOpUnresolved(prev.state);
      const nextUnresolved = isExternalOpUnresolved(next.state);
      // Do not regress an already settled external operation back to uncertain.
      const nextState = prevSettled && nextUnresolved ? prev.state : next.state;
      const mergedOp: WorkRecordExternalOp = {
        op_id: prev.op_id,
        external_system: next.external_system || prev.external_system,
        operation: next.operation || prev.operation,
        target_ref: next.target_ref || prev.target_ref,
        target_version: next.target_version !== undefined ? next.target_version : prev.target_version,
        audience_hash: next.audience_hash !== undefined ? next.audience_hash : prev.audience_hash,
        commit_sha: next.commit_sha !== undefined ? next.commit_sha : prev.commit_sha,
        state: nextState,
        idempotency_key: prev.idempotency_key,
        external_id: next.external_id !== undefined ? next.external_id : prev.external_id,
        detail: next.detail !== undefined ? next.detail : prev.detail,
        updated_at: next.updated_at ?? nowIso,
      };
      result[matchedIdx] = mergedOp;
    } else {
      const insertedOp: WorkRecordExternalOp = {
        op_id: next.op_id,
        external_system: next.external_system,
        operation: next.operation,
        target_ref: next.target_ref,
        target_version: next.target_version ?? null,
        audience_hash: next.audience_hash ?? null,
        commit_sha: next.commit_sha ?? null,
        state: next.state,
        idempotency_key: next.idempotency_key,
        external_id: next.external_id ?? null,
        detail: next.detail ?? null,
        updated_at: next.updated_at ?? nowIso,
      };
      const newIdx = result.length;
      result.push(insertedOp);
      indexByOpId.set(insertedOp.op_id, newIdx);
      indexByKey.set(insertedOp.idempotency_key, newIdx);
    }
  }

  return result;
}

const upsertInputSchema = z.object({
  expected_owner: z.object({ ownerKind: z.enum(WORK_RECORD_OWNER_KINDS), ownerId: boundedTextIdSchema }).optional(),
  insert_only: z.boolean().optional(),
  org_id: boundedTextIdSchema,
  work_record_id: boundedTextIdSchema.optional(),
  anchor_kind: z.enum(WORK_RECORD_ANCHOR_KINDS),
  anchor_id: boundedTextIdSchema,
  goal: z.string().trim().min(1).max(4000),
  status: z.enum(WORK_RECORD_STATUSES).optional(),
  owner_kind: z.enum(WORK_RECORD_OWNER_KINDS),
  owner_id: boundedTextIdSchema,
  owner_label: z.string().max(300).nullable().optional(),
  log_employee_id: boundedTextIdSchema.optional(),
  permitted_sources: z.array(workRecordSourceSchema).optional(),
  replace_permitted_sources: z.boolean().optional(),
  outputs: z.array(workRecordOutputInputSchema).optional(),
  unresolved_external_ops: z.array(workRecordExternalOpInputSchema).optional(),
  expected_version: z.number().int().positive().optional(),
});

async function canPrincipalSeeWorkRecordAnchor(
  orgId: string,
  ownerKind: WorkRecordOwnerKind,
  ownerId: string,
  anchor: Pick<WorkRecordV1, 'anchor_kind' | 'anchor_id'>,
  deps: WorkRecordDeps,
): Promise<boolean> {
  if (ownerKind === 'human') {
    return canUserSeeWorkRecordAnchor(orgId, ownerId, anchor, deps);
  }
  return canEmployeeSeeWorkRecordAnchor(orgId, ownerId, anchor, deps);
}

export async function upsertWorkRecord(
  input: UpsertWorkRecordInput,
  deps?: WorkRecordDeps,
): Promise<UpsertWorkRecordResult> {
  const parsed = upsertInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new WorkRecordError(400, 'invalid_work_record', parsed.error.issues[0]?.message ?? 'Invalid work record input');
  }

  const d = resolveDeps(deps);
  const data = parsed.data;
  const nowIso = d.now().toISOString();
  const workRecordId = data.work_record_id ?? d.generateId();

  const expectedOwner = data.expected_owner ?? { ownerKind: data.owner_kind, ownerId: data.owner_id };
  if (expectedOwner.ownerKind !== data.owner_kind || expectedOwner.ownerId !== data.owner_id) {
    throw new WorkRecordError(403, 'owner_mismatch', 'Use takeover to transfer ownership.');
  }
  const existingRow = await d.findRecordRow(data.org_id, workRecordId);

  if (existingRow) {
    if (data.insert_only) {
      throw new WorkRecordError(409, 'version_conflict', 'Work record was created concurrently');
    }
    if (existingRow.record.owner_kind !== expectedOwner.ownerKind || existingRow.record.owner_id !== expectedOwner.ownerId) {
      throw new WorkRecordError(403, 'owner_mismatch', 'Work record is currently owned by another principal.');
    }
    const canSeeExistingAnchor = await canPrincipalSeeWorkRecordAnchor(
      data.org_id,
      data.owner_kind,
      data.owner_id,
      existingRow.record,
      d,
    );
    if (!canSeeExistingAnchor) {
      throw new WorkRecordError(
        403,
        'anchor_access_denied',
        'Owner does not have live access to the work record anchor',
      );
    }

    if (
      data.anchor_kind !== existingRow.record.anchor_kind
      || data.anchor_id !== existingRow.record.anchor_id
    ) {
      const canSeeNewAnchor = await canPrincipalSeeWorkRecordAnchor(
        data.org_id,
        data.owner_kind,
        data.owner_id,
        { anchor_kind: data.anchor_kind, anchor_id: data.anchor_id },
        d,
      );
      if (!canSeeNewAnchor) {
        throw new WorkRecordError(
          403,
          'anchor_access_denied',
          'Owner does not have live access to the target anchor',
        );
      }
    }

    if (data.expected_version !== undefined && existingRow.record.version !== data.expected_version) {
      throw new WorkRecordError(409, 'version_conflict', 'Work record was updated concurrently');
    }

    const mergedSources = data.replace_permitted_sources
      ? mergePermittedSources([], data.permitted_sources)
      : mergePermittedSources(existingRow.record.permitted_sources, data.permitted_sources);
    const mergedOutputs = mergeOutputs(existingRow.record.outputs, data.outputs, nowIso);
    const mergedOps = mergeExternalOps(existingRow.record.unresolved_external_ops, data.unresolved_external_ops, nowIso);
    const unresolved = hasUnresolvedExternalOps(mergedOps);

    const logEmployeeId = data.log_employee_id
      ?? (data.owner_kind === 'employee' ? data.owner_id : existingRow.logEmployeeId);

    const nextRecord: WorkRecordV1 = {
      ...existingRow.record,
      anchor_kind: data.anchor_kind,
      anchor_id: data.anchor_id,
      goal: data.goal,
      status: data.status ?? (unresolved ? 'waiting_external' : existingRow.record.status),
      owner_kind: data.owner_kind,
      owner_id: data.owner_id,
      owner_label: data.owner_label !== undefined ? data.owner_label : existingRow.record.owner_label,
      permitted_sources: mergedSources,
      outputs: mergedOutputs,
      unresolved_external_ops: mergedOps,
      version: existingRow.record.version + 1,
      updated_at: nowIso,
    };

    const updated = await d.updateRecordRow(
      {
        rowId: existingRow.rowId,
        orgId: data.org_id,
        logEmployeeId,
        record: nextRecord,
      },
      existingRow.record.version,
      expectedOwner,
    );
    if (!updated) {
      throw new WorkRecordError(409, 'version_conflict', 'Work record was updated concurrently');
    }

    return {
      record: nextRecord,
      created: false,
      requires_external_reconciliation: unresolved,
    };
  }

  if (data.expected_version !== undefined) {
    throw new WorkRecordError(409, 'version_conflict', 'Work record no longer exists');
  }
  const canSeeTargetAnchor = await canPrincipalSeeWorkRecordAnchor(
    data.org_id,
    data.owner_kind,
    data.owner_id,
    { anchor_kind: data.anchor_kind, anchor_id: data.anchor_id },
    d,
  );
  if (!canSeeTargetAnchor) {
    throw new WorkRecordError(
      403,
      'anchor_access_denied',
      'Owner does not have live access to the target anchor',
    );
  }

  const logEmployeeId = data.log_employee_id ?? (data.owner_kind === 'employee' ? data.owner_id : undefined);
  if (!logEmployeeId) {
    throw new WorkRecordError(
      400,
      'missing_log_employee',
      'An originating employee id is required when creating a work record',
    );
  }

  const mergedSources = mergePermittedSources([], data.permitted_sources);
  const mergedOutputs = mergeOutputs([], data.outputs, nowIso);
  const mergedOps = mergeExternalOps([], data.unresolved_external_ops, nowIso);
  const unresolved = hasUnresolvedExternalOps(mergedOps);

  const newRecord: WorkRecordV1 = {
    work_record_id: workRecordId,
    org_id: data.org_id,
    anchor_kind: data.anchor_kind,
    anchor_id: data.anchor_id,
    goal: data.goal,
    status: data.status ?? (unresolved ? 'waiting_external' : 'active'),
    owner_kind: data.owner_kind,
    owner_id: data.owner_id,
    owner_label: data.owner_label ?? null,
    permitted_sources: mergedSources,
    outputs: mergedOutputs,
    unresolved_external_ops: mergedOps,
    handoff_history: [],
    version: 1,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const inserted = await d.insertRecordRow({
    rowId: deriveWorkRecordRowId(data.org_id, workRecordId),
    orgId: data.org_id,
    logEmployeeId,
    record: newRecord,
  });
  if (inserted === false) {
    throw new WorkRecordError(409, 'version_conflict', 'Work record was created concurrently');
  }

  return {
    record: newRecord,
    created: true,
    requires_external_reconciliation: unresolved,
  };
}

export async function getWorkRecord(
  orgId: string,
  workRecordId: string,
  deps?: WorkRecordDeps,
): Promise<WorkRecordV1 | null> {
  if (!orgId || !workRecordId) return null;
  const d = resolveDeps(deps);
  const row = await d.findRecordRow(orgId, workRecordId);
  return row ? row.record : null;
}

export async function listWorkRecords(
  orgId: string,
  filters?: ListWorkRecordsFilters,
  deps?: WorkRecordDeps,
): Promise<WorkRecordV1[]> {
  if (!orgId) return [];
  const d = resolveDeps(deps);
  const { limit, offset } = normalizePagination(filters?.limit, filters?.offset);
  const usingDefaultListRows = !deps?.listRecordRows || deps.listRecordRows === defaultListRecordRows;
  const rows = await d.listRecordRows(orgId, {
    anchor_kind: filters?.anchor_kind,
    anchor_id: filters?.anchor_id,
    owner_kind: filters?.owner_kind,
    owner_id: filters?.owner_id,
    status: filters?.status,
    has_unresolved_external_ops: filters?.has_unresolved_external_ops,
    limit,
    offset,
  });

  const filtered: WorkRecordV1[] = [];
  for (const row of rows) {
    const rec = row.record;
    if (rec.org_id !== orgId) continue;
    if (filters?.anchor_kind && rec.anchor_kind !== filters.anchor_kind) continue;
    if (filters?.anchor_id && rec.anchor_id !== filters.anchor_id) continue;
    if (filters?.owner_kind && rec.owner_kind !== filters.owner_kind) continue;
    if (filters?.owner_id && rec.owner_id !== filters.owner_id) continue;
    if (filters?.status && rec.status !== filters.status) continue;
    if (filters?.has_unresolved_external_ops !== undefined) {
      const unresolved = hasUnresolvedExternalOps(rec.unresolved_external_ops);
      if (unresolved !== filters.has_unresolved_external_ops) continue;
    }
    filtered.push(rec);
  }

  filtered.sort(
    (a, b) =>
      Date.parse(b.created_at) - Date.parse(a.created_at)
      || Date.parse(b.updated_at) - Date.parse(a.updated_at)
      || b.work_record_id.localeCompare(a.work_record_id),
  );
  return usingDefaultListRows
    ? filtered.slice(0, limit)
    : filtered.slice(offset, offset + limit);
}

export async function projectWorkRecordForViewer(
  orgId: string,
  viewerKind: WorkRecordOwnerKind,
  viewerId: string,
  record: WorkRecordV1,
  deps?: WorkRecordDeps,
): Promise<WorkRecordV1> {
  const { permittedSources } = await verifyWorkRecordSourceAccess(
    orgId,
    viewerKind,
    viewerId,
    record.permitted_sources,
    deps,
  );
  return {
    ...record,
    permitted_sources: permittedSources,
    // Keep revoked_source_ids in internal audit history; redact raw IDs from viewer projections.
    handoff_history: record.handoff_history.map((entry) => ({
      ...entry,
      revoked_source_ids: [],
      revoked_source_count: Math.max(
        typeof (entry as { revoked_source_count?: unknown }).revoked_source_count === 'number'
          ? (entry as { revoked_source_count: number }).revoked_source_count
          : 0,
        entry.revoked_source_ids.length,
      ),
    })),
  };
}

export function createRequestScopedWorkRecordDeps(deps?: WorkRecordDeps): WorkRecordDeps {
  const base = resolveDeps(deps);
  const humanCache = new Map<string, Promise<ResolvedHumanOwner | null>>();
  const employeeCache = new Map<string, Promise<ResolvedEmployeeOwner | null>>();
  const accessCache = new Map<string, Promise<boolean>>();

  const cachedAccess = (key: string, fn: () => Promise<boolean>): Promise<boolean> => {
    const existing = accessCache.get(key);
    if (existing) return existing;
    const pending = Promise.resolve()
      .then(fn)
      .catch(() => false);
    accessCache.set(key, pending);
    return pending;
  };

  return {
    ...base,
    findHumanMember: (orgId, userId) => {
      const key = `${orgId}:${userId}`;
      const existing = humanCache.get(key);
      if (existing) return existing;
      const pending = base.findHumanMember(orgId, userId);
      humanCache.set(key, pending);
      return pending;
    },
    findEmployee: (orgId, employeeId) => {
      const key = `${orgId}:${employeeId}`;
      const existing = employeeCache.get(key);
      if (existing) return existing;
      const pending = base.findEmployee(orgId, employeeId);
      employeeCache.set(key, pending);
      return pending;
    },
    checkTaskAccess: (params) =>
      cachedAccess(
        `task:${params.orgId}:${params.ownerKind}:${params.ownerId}:${params.userId}:${params.taskId}`,
        () => base.checkTaskAccess(params),
      ),
    checkDocumentAccess: (params) =>
      cachedAccess(
        `document:${params.orgId}:${params.userId}:${params.documentId}`,
        () => base.checkDocumentAccess(params),
      ),
    checkSpaceAccess: (params) =>
      cachedAccess(
        `space:${params.orgId}:${params.userId}:${params.spaceId}`,
        () => base.checkSpaceAccess(params),
      ),
    checkDriveFileAccess: (params) =>
      cachedAccess(
        `drive_file:${params.orgId}:${params.userId}:${params.driveFileId}`,
        () => base.checkDriveFileAccess(params),
      ),
    checkThreadAccess: (params) =>
      cachedAccess(
        `thread:${params.orgId}:${params.userId}:${params.threadId}`,
        () => base.checkThreadAccess(params),
      ),
  };
}

export async function verifyWorkRecordSourceAccess(
  orgId: string,
  ownerKind: WorkRecordOwnerKind,
  ownerId: string,
  sources: readonly WorkRecordSource[],
  deps?: WorkRecordDeps,
): Promise<VerifySourceAccessResult> {
  if (sources.length === 0) {
    return { permittedSources: [], revokedSources: [] };
  }

  const d = resolveDeps(deps);
  let targetUserId: string | null = null;

  try {
    if (ownerKind === 'human') {
      const member = await d.findHumanMember(orgId, ownerId);
      if (member && member.isActive) {
        targetUserId = member.userId;
      }
    } else {
      const employee = await d.findEmployee(orgId, ownerId);
      if (
        employee
        && employee.isActive
        && !employee.isDeleted
        && !isPostMessagesOnly(employee.disabledTools)
      ) {
        targetUserId = employee.userId;
      }
    }
  } catch {
    // Fail closed if resolving the target principal fails.
    return {
      permittedSources: [],
      revokedSources: sources.map((s) => ({ ...s })),
    };
  }

  if (!targetUserId) {
    return {
      permittedSources: [],
      revokedSources: sources.map((s) => ({ ...s })),
    };
  }

  const permittedSources: WorkRecordSource[] = [];
  const revokedSources: WorkRecordSource[] = [];

  for (const source of sources) {
    let allowed = false;
    try {
      if (source.kind === 'task') {
        allowed = await d.checkTaskAccess({
          orgId,
          ownerKind,
          ownerId,
          userId: targetUserId,
          taskId: source.id,
        });
      } else if (source.kind === 'document') {
        allowed = await d.checkDocumentAccess({
          orgId,
          userId: targetUserId,
          documentId: source.id,
        });
      } else if (source.kind === 'space') {
        allowed = await d.checkSpaceAccess({
          orgId,
          userId: targetUserId,
          spaceId: source.id,
        });
      } else if (source.kind === 'drive_file') {
        allowed = await d.checkDriveFileAccess({
          orgId,
          userId: targetUserId,
          driveFileId: source.id,
        });
      } else {
        allowed = false;
      }
    } catch {
      // Any permission lookup error fails closed.
      allowed = false;
    }

    if (allowed) {
      permittedSources.push({ ...source });
    } else {
      revokedSources.push({ ...source });
    }
  }

  return { permittedSources, revokedSources };
}

export async function canUserSeeWorkRecordAnchor(
  orgId: string,
  userId: string,
  record: Pick<WorkRecordV1, 'anchor_kind' | 'anchor_id'>,
  deps?: WorkRecordDeps,
): Promise<boolean> {
  if (!orgId || !userId) return false;

  const d = resolveDeps(deps);
  try {
    const member = await d.findHumanMember(orgId, userId);
    if (!member || !member.isActive) return false;

    if (record.anchor_kind === 'task') {
      return await d.checkTaskAccess({
        orgId,
        ownerKind: 'human',
        ownerId: userId,
        userId,
        taskId: record.anchor_id,
      });
    }
    if (record.anchor_kind === 'document') {
      return await d.checkDocumentAccess({
        orgId,
        userId,
        documentId: record.anchor_id,
      });
    }
    if (record.anchor_kind === 'space') {
      return await d.checkSpaceAccess({
        orgId,
        userId,
        spaceId: record.anchor_id,
      });
    }
    if (record.anchor_kind === 'thread') {
      return await d.checkThreadAccess({
        orgId,
        userId,
        threadId: record.anchor_id,
      });
    }
    return false;
  } catch {
    return false;
  }
}

export async function canEmployeeSeeWorkRecordAnchor(
  orgId: string,
  employeeId: string,
  record: Pick<WorkRecordV1, 'anchor_kind' | 'anchor_id'> & Partial<RecordAuthority>,
  deps?: WorkRecordDeps,
): Promise<boolean> {
  if (!orgId || !employeeId) return false;

  const d = resolveDeps(deps);
  try {
    const employee = await d.findEmployee(orgId, employeeId, record.owner_kind && record.owner_id
      ? { owner_kind: record.owner_kind, owner_id: record.owner_id, handoff_history: record.handoff_history ?? [] } : undefined);
    if (
      !employee
      || !employee.isActive
      || employee.isDeleted
      || isPostMessagesOnly(employee.disabledTools)
    ) {
      return false;
    }

    if (record.anchor_kind === 'task') {
      return await d.checkTaskAccess({
        orgId,
        ownerKind: 'employee',
        ownerId: employeeId,
        userId: employee.userId,
        taskId: record.anchor_id,
      });
    }
    if (record.anchor_kind === 'document') {
      return await d.checkDocumentAccess({
        orgId,
        userId: employee.userId,
        documentId: record.anchor_id,
      });
    }
    if (record.anchor_kind === 'space') {
      return await d.checkSpaceAccess({
        orgId,
        userId: employee.userId,
        spaceId: record.anchor_id,
      });
    }
    if (record.anchor_kind === 'thread') {
      return await d.checkThreadAccess({
        orgId,
        userId: employee.userId,
        threadId: record.anchor_id,
      });
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Who may act on work someone holds: a workspace owner or admin, the person
 * who holds it, or a member who may use the agent that holds it. A guest acts
 * only on work they hold themselves. Fails closed.
 */
async function mayActOnHeldWork(
  orgId: string,
  user: { id: string; role?: string | null },
  record: Pick<WorkRecordV1, 'owner_kind' | 'owner_id'>,
  d: ReturnType<typeof resolveDeps>,
): Promise<boolean> {
  if (user.role === 'owner' || user.role === 'admin') return true;
  if (record.owner_kind === 'human') return record.owner_id === user.id;
  if (isGuestRole(user.role)) return false;
  try {
    const employee = await d.findEmployee(orgId, record.owner_id);
    if (!employee || !employee.isActive || employee.isDeleted) return false;
    return await d.canActorInvokeEmployee(
      orgId,
      {
        id: employee.employeeId,
        created_by: employee.createdBy,
        heartbeat_overrides: employee.heartbeatOverrides,
        project_ids: employee.projectIds,
      },
      user.id,
    );
  } catch {
    return false;
  }
}

export async function canUserReconcileWorkRecord(
  orgId: string,
  user: { id: string; role?: string | null },
  record: Pick<WorkRecordV1, 'owner_kind' | 'owner_id'>,
  deps?: WorkRecordDeps,
): Promise<{ allowed: true } | { allowed: false; code: 'FORBIDDEN' | 'invoke_not_allowed'; message: string }> {
  if (await mayActOnHeldWork(orgId, user, record, resolveDeps(deps))) return { allowed: true };
  if (record.owner_kind === 'human') {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      message: 'Only the current owner or a workspace admin can reconcile external operations',
    };
  }
  return {
    allowed: false,
    code: 'invoke_not_allowed',
    message: 'You do not have permission to reconcile external operations for this agent employee',
  };
}

export async function takeoverWorkRecord(
  input: TakeoverWorkRecordInput,
  deps?: WorkRecordDeps,
): Promise<TakeoverWorkRecordResult> {
  const d = resolveDeps(deps);
  const existingRow = await d.findRecordRow(input.org_id, input.work_record_id);
  if (!existingRow) {
    throw new WorkRecordError(404, 'work_record_not_found', 'Work record not found');
  }

  if (
    (input.expected_version !== undefined && existingRow.record.version !== input.expected_version)
    || (input.expected_owner_kind !== undefined && existingRow.record.owner_kind !== input.expected_owner_kind)
    || (input.expected_owner_id !== undefined && existingRow.record.owner_id !== input.expected_owner_id)
  ) {
    throw new WorkRecordError(409, 'version_conflict', 'Work record was updated concurrently');
  }

  // Against the holder just read: the write below fails if someone else holds it by then.
  const initiator = await d.findHumanMember(input.org_id, input.initiated_by_user_id);
  if (!initiator?.isActive || !(await mayActOnHeldWork(
    input.org_id, { id: input.initiated_by_user_id, role: initiator.role }, existingRow.record, d,
  ))) {
    throw new WorkRecordError(
      403,
      'takeover_not_allowed',
      existingRow.record.owner_kind === 'human'
        ? 'Only the person working on this, an owner or an admin can pass it on'
        : initiator?.isActive && isGuestRole(initiator.role) ? 'Guests can pass on only work they hold themselves'
          : 'You can take over work only from an agent you may use',
    );
  }

  let nextOwnerLabel: string | null = null;
  let nextLogEmployeeId = existingRow.logEmployeeId;

  if (input.next_owner_kind === 'human') {
    const member = await d.findHumanMember(input.org_id, input.next_owner_id);
    if (!member || !member.isActive) {
      throw new WorkRecordError(
        404,
        'target_owner_not_found',
        'Target operator is not an active member of this workspace',
      );
    }
    nextOwnerLabel = member.label;
    // Keep log_employee_id bound to the originating/current employee row so the FK remains valid.
  } else {
    const employee = await d.findEmployee(input.org_id, input.next_owner_id);
    if (
      !employee
      || !employee.isActive
      || employee.isDeleted
      || isPostMessagesOnly(employee.disabledTools)
    ) {
      throw new WorkRecordError(
        404,
        'target_owner_not_found',
        'Target agent employee is not active or cannot take over work',
      );
    }

    let canInvoke = false;
    try {
      canInvoke = await d.canActorInvokeEmployee(
        input.org_id,
        {
          id: employee.employeeId,
          created_by: employee.createdBy,
          heartbeat_overrides: employee.heartbeatOverrides,
          project_ids: employee.projectIds,
        },
        input.initiated_by_user_id,
      );
    } catch {
      canInvoke = false;
    }

    if (!canInvoke) {
      throw new WorkRecordError(
        403,
        'invoke_not_allowed',
        'You do not have permission to hand off work to this agent employee',
      );
    }

    nextOwnerLabel = employee.label;
    nextLogEmployeeId = employee.employeeId;
  }

  const recipientCanSeeAnchor = await canPrincipalSeeWorkRecordAnchor(
    input.org_id,
    input.next_owner_kind,
    input.next_owner_id,
    { anchor_kind: existingRow.record.anchor_kind, anchor_id: existingRow.record.anchor_id },
    d,
  );
  if (!recipientCanSeeAnchor) {
    throw new WorkRecordError(
      403,
      'recipient_anchor_access_denied',
      'Recipient does not have live access to the work record anchor',
    );
  }

  const { permittedSources, revokedSources } = await verifyWorkRecordSourceAccess(
    input.org_id,
    input.next_owner_kind,
    input.next_owner_id,
    existingRow.record.permitted_sources,
    d,
  );

  const revokedSourceIds = [...new Set(revokedSources.map((src) => src.id))];
  const unresolvedOpsCarried = countUnresolvedExternalOps(existingRow.record.unresolved_external_ops);
  const requiresExternalReconciliation = unresolvedOpsCarried > 0;
  const nowIso = d.now().toISOString();

  const handoffEntry: WorkRecordHandoffEntry = {
    from_owner_kind: existingRow.record.owner_kind,
    from_owner_id: existingRow.record.owner_id,
    to_owner_kind: input.next_owner_kind,
    to_owner_id: input.next_owner_id,
    initiated_by_user_id: input.initiated_by_user_id,
    at: nowIso,
    reason: input.reason ?? null,
    revoked_source_ids: revokedSourceIds,
    unresolved_ops_carried: unresolvedOpsCarried,
  };

  const nextStatus: WorkRecordStatus = requiresExternalReconciliation
    ? 'waiting_external'
    : 'handed_off';

  const nextRecord: WorkRecordV1 = {
    ...existingRow.record,
    status: nextStatus,
    owner_kind: input.next_owner_kind,
    owner_id: input.next_owner_id,
    owner_label: nextOwnerLabel,
    permitted_sources: permittedSources,
    // Unresolved external operations are always preserved verbatim across takeover.
    unresolved_external_ops: existingRow.record.unresolved_external_ops.map((op) => ({ ...op })),
    handoff_history: [...existingRow.record.handoff_history, handoffEntry],
    version: existingRow.record.version + 1,
    updated_at: nowIso,
  };

  const updated = await d.updateRecordRow(
    {
      rowId: existingRow.rowId,
      orgId: input.org_id,
      logEmployeeId: nextLogEmployeeId,
      record: nextRecord,
    },
    input.expected_version ?? existingRow.record.version,
    {
      ownerKind: input.expected_owner_kind ?? existingRow.record.owner_kind,
      ownerId: input.expected_owner_id ?? existingRow.record.owner_id,
    },
  );

  if (!updated) {
    throw new WorkRecordError(409, 'version_conflict', 'Work record was updated concurrently');
  }

  return {
    record: nextRecord,
    permitted_sources: permittedSources,
    revoked_sources: revokedSources,
    requires_external_reconciliation: requiresExternalReconciliation,
  };
}

export async function reconcileWorkRecordExternalOp(
  input: ReconcileWorkRecordExternalOpInput,
  deps?: WorkRecordDeps,
): Promise<ReconcileWorkRecordExternalOpResult> {
  const d = resolveDeps(deps);
  const existingRow = await d.findRecordRow(input.org_id, input.work_record_id);
  if (!existingRow) {
    throw new WorkRecordError(404, 'work_record_not_found', 'Work record not found');
  }

  if (
    (input.expected_version !== undefined && existingRow.record.version !== input.expected_version)
    || (input.expected_owner_kind !== undefined && existingRow.record.owner_kind !== input.expected_owner_kind)
    || (input.expected_owner_id !== undefined && existingRow.record.owner_id !== input.expected_owner_id)
  ) {
    throw new WorkRecordError(409, 'version_conflict', 'Work record was updated concurrently');
  }

  const targetIdx = existingRow.record.unresolved_external_ops.findIndex(
    (op) => op.op_id === input.op_id_or_key || op.idempotency_key === input.op_id_or_key,
  );
  if (targetIdx === -1) {
    throw new WorkRecordError(404, 'external_op_not_found', 'External operation not found on work record');
  }

  const currentOp = existingRow.record.unresolved_external_ops[targetIdx]!;
  if (currentOp.state === input.state) {
    const externalIdMatches = input.external_id === undefined || currentOp.external_id === input.external_id;
    const detailMatches = input.detail === undefined || currentOp.detail === input.detail;
    if (externalIdMatches && detailMatches) {
      return {
        record: existingRow.record,
        op: currentOp,
        idempotent_replay: true,
        requires_external_reconciliation: hasUnresolvedExternalOps(existingRow.record.unresolved_external_ops),
      };
    }
  } else if (!isExternalOpUnresolved(currentOp.state)) {
    throw new WorkRecordError(
      409,
      'external_op_already_settled',
      `External operation is already ${currentOp.state}`,
    );
  }

  const nowIso = d.now().toISOString();
  const updatedOp: WorkRecordExternalOp = {
    ...currentOp,
    state: input.state,
    external_id: input.external_id !== undefined ? input.external_id : currentOp.external_id,
    detail: input.detail !== undefined ? input.detail : currentOp.detail,
    updated_at: nowIso,
  };

  const nextOps = existingRow.record.unresolved_external_ops.map((op, idx) => (
    idx === targetIdx ? updatedOp : { ...op }
  ));

  const requiresExternalReconciliation = hasUnresolvedExternalOps(nextOps);
  const nextStatus: WorkRecordStatus = !requiresExternalReconciliation && existingRow.record.status === 'waiting_external'
    ? 'active'
    : existingRow.record.status;

  const nextRecord: WorkRecordV1 = {
    ...existingRow.record,
    status: nextStatus,
    unresolved_external_ops: nextOps,
    version: existingRow.record.version + 1,
    updated_at: nowIso,
  };

  const updated = await d.updateRecordRow(
    {
      rowId: existingRow.rowId,
      orgId: input.org_id,
      logEmployeeId: existingRow.logEmployeeId,
      record: nextRecord,
    },
    input.expected_version ?? existingRow.record.version,
    {
      ownerKind: input.expected_owner_kind ?? existingRow.record.owner_kind,
      ownerId: input.expected_owner_id ?? existingRow.record.owner_id,
    },
  );

  if (!updated) {
    throw new WorkRecordError(409, 'version_conflict', 'Work record was updated concurrently');
  }

  return {
    record: nextRecord,
    op: updatedOp,
    idempotent_replay: false,
    requires_external_reconciliation: requiresExternalReconciliation,
  };
}

// ─── MCP Tool Handlers & Schemas ──────────────────────────────────────────

const upsertToolArgsSchema = z.object({
  work_record_id: boundedTextIdSchema.optional(),
  anchor_kind: z.enum(WORK_RECORD_ANCHOR_KINDS),
  anchor_id: boundedTextIdSchema,
  goal: z.string().trim().min(1).max(4000),
  status: z.enum(WORK_RECORD_STATUSES).optional(),
  permitted_sources: z.array(workRecordSourceSchema).max(50).optional(),
  outputs: z.array(workRecordOutputInputSchema).max(50).optional(),
  unresolved_external_ops: z.array(workRecordExternalOpInputSchema).max(50).optional(),
  expected_version: z.number().int().positive().optional(),
});

const getToolArgsSchema = z.object({
  work_record_id: boundedTextIdSchema,
});

async function sharedWorkSource(ctx: ToolContext, kind: WorkRecordAnchorKind | WorkRecordSourceKind, id: string) {
  const audience = ctx.room?.audience;
  if (!audience) return true;
  switch (kind) {
    case 'space': return roomReadableByAudience(audience, id);
    case 'thread': return canReadMessage(id, ctx);
    case 'task': return (await tasksVisibleToAudience(audience, [id])).has(id);
    case 'document': return (await documentsVisibleToAudience(audience, [id])).has(id);
    case 'drive_file': {
      const result = await db.execute(sql`SELECT 1 FROM unnest(${sql.param([...audience.readerIds])}::text[]) r(id)
        WHERE NOT ${visibleDriveFileIdSql(sql.raw('r.id'), ctx.org_id, sql`${id}`)} LIMIT 1`);
      return audience.readerIds.length > 0 && !result.rows.length;
    }
  }
}

export async function upsertWorkRecordTool(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps?: WorkRecordDeps,
): Promise<ToolResult> {
  const parsed = upsertToolArgsSchema.safeParse(args);
  if (!parsed.success) {
    return errorResult(`Invalid work record arguments: ${parsed.error.issues[0]?.message ?? 'validation failed'}`);
  }

  try {
    const d = resolveDeps(deps);
    let existing: StoredWorkRecordRow | null = null;
    if (parsed.data.work_record_id) {
      existing = await d.findRecordRow(ctx.org_id, parsed.data.work_record_id);
      if (existing && ctx.room && !(await sharedWorkSource(ctx, existing.record.anchor_kind, existing.record.anchor_id))) {
        return errorResult('Work record not found');
      }
    }

    // Re-verify ALL permitted_sources (both previously stored and incoming) against live employee permissions.
    const candidateSources = mergePermittedSources(
      existing?.record.permitted_sources ?? [],
      parsed.data.permitted_sources,
    );
    if (ctx.room) {
      if (!(await sharedWorkSource(ctx, parsed.data.anchor_kind, parsed.data.anchor_id))) return errorResult('Work record not found');
      for (const source of candidateSources) {
        if (!(await sharedWorkSource(ctx, source.kind, source.id))) return errorResult('Work record not found');
      }
    }
    if (existing && (existing.record.owner_kind !== 'employee' || existing.record.owner_id !== ctx.employee_id)) {
      return errorResult('Work record is currently owned by another principal; use takeover to transfer ownership.');
    }
    const { permittedSources: verifiedSources } = await verifyWorkRecordSourceAccess(
      ctx.org_id,
      'employee',
      ctx.employee_id,
      candidateSources,
      d,
    );

    const employee = await d.findEmployee(ctx.org_id, ctx.employee_id).catch(() => null);
    const result = await upsertWorkRecord(
      {
        org_id: ctx.org_id,
        work_record_id: parsed.data.work_record_id,
        anchor_kind: parsed.data.anchor_kind,
        anchor_id: parsed.data.anchor_id,
        goal: parsed.data.goal,
        status: parsed.data.status,
        owner_kind: 'employee',
        owner_id: ctx.employee_id,
        owner_label: employee?.label ?? ctx.employee_slug,
        log_employee_id: ctx.employee_id,
        permitted_sources: verifiedSources,
        replace_permitted_sources: true,
        outputs: parsed.data.outputs,
        unresolved_external_ops: parsed.data.unresolved_external_ops,
        expected_owner: { ownerKind: 'employee', ownerId: ctx.employee_id },
        insert_only: !existing,
        expected_version: parsed.data.expected_version ?? existing?.record.version,
      },
      d,
    );

    // Earlier output and external operations have no individual audience.
    if (ctx.room && ctx.room.lookups !== 'all') return textResult({ work_record_id: result.record.work_record_id, version: result.record.version });
    const projectedRecord = await projectWorkRecordForViewer(
      ctx.org_id,
      'employee',
      ctx.employee_id,
      result.record,
      d,
    );

    return textResult({
      work_record: projectedRecord,
      created: result.created,
      requires_external_reconciliation: result.requires_external_reconciliation,
    });
  } catch (err) {
    if (err instanceof WorkRecordError) {
      return errorResult(err.message);
    }
    return errorResult('Failed to save work record');
  }
}

export async function getWorkRecordTool(
  args: Record<string, unknown>,
  ctx: ToolContext,
  deps?: WorkRecordDeps,
): Promise<ToolResult> {
  const parsed = getToolArgsSchema.safeParse(args);
  if (!parsed.success) {
    return errorResult(`Invalid arguments: ${parsed.error.issues[0]?.message ?? 'work_record_id is required'}`);
  }

  try {
    const d = resolveDeps(deps);
    const record = await getWorkRecord(ctx.org_id, parsed.data.work_record_id, d);
    if (!record) {
      return errorResult('Work record not found');
    }

    const canSeeAnchor = await canEmployeeSeeWorkRecordAnchor(
      ctx.org_id,
      ctx.employee_id,
      record,
      d,
    );
    if (!canSeeAnchor) {
      return errorResult('Work record not found');
    }

    const projectedRecord = await projectWorkRecordForViewer(
      ctx.org_id,
      'employee',
      ctx.employee_id,
      record,
      d,
    );
    const keptKeys = new Set(projectedRecord.permitted_sources.map((s) => `${s.kind}:${s.id}`));
    const revokedSourceIds = record.permitted_sources
      .filter((s) => !keptKeys.has(`${s.kind}:${s.id}`))
      .map((s) => s.id);

    return textResult({
      work_record: projectedRecord,
      revoked_source_count: revokedSourceIds.length,
      requires_external_reconciliation: hasUnresolvedExternalOps(record.unresolved_external_ops),
    });
  } catch (err) {
    if (err instanceof WorkRecordError) {
      return errorResult(err.message);
    }
    return errorResult('Failed to read work record');
  }
}

const CALLER_SLUG_PROPERTY = {
  caller_employee_slug: {
    type: 'string',
    description: 'Slug of the employee making the call.',
  },
};

export const WORK_RECORD_TOOL_SCHEMAS: Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}> = [
  {
    name: 'work_record_upsert',
    description:
      'Create or update a compact persistent work record anchored to a task, document, space, or thread. ' +
      'Tracks goal, permitted source references, outputs, and unresolved external operations so another agent or human operator can safely take over.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CALLER_SLUG_PROPERTY,
        work_record_id: {
          type: 'string',
          description: 'Optional existing work record id to update. Omit to create a new record.',
        },
        anchor_kind: {
          type: 'string',
          enum: [...WORK_RECORD_ANCHOR_KINDS],
        },
        anchor_id: {
          type: 'string',
          description: 'Id of the task, document, space, or thread anchoring this work.',
        },
        goal: {
          type: 'string',
          description: 'Concise statement of what this work is trying to accomplish.',
        },
        status: {
          type: 'string',
          enum: [...WORK_RECORD_STATUSES],
        },
        permitted_sources: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: [...WORK_RECORD_SOURCE_KINDS] },
              id: { type: 'string' },
              revision: { type: ['string', 'number', 'null'] },
              label: { type: ['string', 'null'] },
            },
            required: ['kind', 'id'],
          },
        },
        outputs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              revision: { type: ['string', 'number', 'null'] },
              summary: { type: ['string', 'null'] },
              created_at: { type: 'string' },
            },
            required: ['kind', 'id'],
          },
        },
        unresolved_external_ops: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op_id: { type: 'string' },
              external_system: { type: 'string' },
              operation: { type: 'string' },
              target_ref: { type: 'string' },
              target_version: { type: ['string', 'null'] },
              audience_hash: { type: ['string', 'null'] },
              commit_sha: { type: ['string', 'null'] },
              state: { type: 'string', enum: [...WORK_RECORD_EXTERNAL_OP_STATES] },
              idempotency_key: { type: 'string' },
              external_id: { type: ['string', 'null'] },
              detail: { type: ['string', 'null'] },
              updated_at: { type: 'string' },
            },
            required: ['op_id', 'external_system', 'operation', 'target_ref', 'state', 'idempotency_key'],
          },
        },
        expected_version: {
          type: 'integer',
          minimum: 1,
        },
      },
      required: ['caller_employee_slug', 'anchor_kind', 'anchor_id', 'goal'],
    },
  },
  {
    name: 'work_record_get',
    description:
      'Fetch a compact work record by id with live source permission checks applied for the calling employee and an indicator of whether external operations require reconciliation before retrying.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CALLER_SLUG_PROPERTY,
        work_record_id: {
          type: 'string',
          description: 'Id of the work record to read.',
        },
      },
      required: ['caller_employee_slug', 'work_record_id'],
    },
  },
];
