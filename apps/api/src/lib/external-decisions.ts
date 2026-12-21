/**
 * Voluntary external decision contract (`accepted` -> `authorized` -> `reported` -> `verified`).
 *
 * When a cooperating agent controls an external account that Deft does not own
 * or execute against, the agent can voluntarily request a pinned human decision
 * in Deft, wait for authorization, report what happened externally, and let an
 * operator independently verify the reported outcome.
 *
 * Every decision row lives in `agent_actions` with `action = 'external_decision'`,
 * `source = 'external_decision'`, and `approval_tier = 'full'`. Authorizing a
 * decision records human approval and issues an authorization digest without
 * triggering any external side effect from Deft.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { isExternalDecisionCardsEnabled } from './agent-rollout-flags.js';
import { errorResult, textResult, type ToolContext, type ToolResult } from './mcp-tools/types.js';

export const EXTERNAL_DECISION_ACTION = 'external_decision' as const;
export const EXTERNAL_DECISION_SOURCE = 'external_decision' as const;
export const EXTERNAL_DECISION_DISCLOSURE =
  'This agent agreed to wait for your decision — Deft does not control its external account.' as const;

export const EXTERNAL_DECISION_STATES = [
  'accepted',
  'authorized',
  'reported',
  'verified',
  'invalidated',
  'expired',
  'rejected',
] as const;

export type ExternalDecisionState = (typeof EXTERNAL_DECISION_STATES)[number];

export type ExternalDecisionOutcomeStatus = 'reported' | 'failed' | 'cancelled';

export type ExternalDecisionApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export type ExternalDecisionPinnedTarget = {
  target_ref: string;
  target_version?: string | null;
  audience_hash?: string | null;
  commit_sha?: string | null;
};

export type ExternalDecisionLiveSnapshot = {
  target_ref?: string | null;
  target_version?: string | null;
  audience_hash?: string | null;
  commit_sha?: string | null;
};

export type ExternalDecisionDriftCode =
  | 'DECISION_EXPIRED'
  | 'TARGET_REF_DRIFT'
  | 'VERSION_DRIFT'
  | 'AUDIENCE_DRIFT'
  | 'COMMIT_DRIFT'
  | 'SNAPSHOT_REQUIRED';

export type ExternalDecisionPinnedField = 'target_version' | 'audience_hash' | 'commit_sha';

export type ExternalDecisionFreshnessVerificationMode =
  | 'snapshot_verified'
  | 'expiry_only_unverified';

export type ExternalDecisionSnapshotSource =
  | 'agent_self_reported'
  | 'authoritative_snapshot'
  | 'none';

export type ExternalDecisionFreshnessResult =
  | {
      fresh: true;
      verification_mode: ExternalDecisionFreshnessVerificationMode;
      unverified_pins?: ExternalDecisionPinnedField[];
    }
  | {
      fresh: false;
      code: ExternalDecisionDriftCode;
      state: 'expired' | 'invalidated';
      reason: string;
      drift: {
        field:
          | 'expires_at'
          | 'target_ref'
          | 'target_version'
          | 'audience_hash'
          | 'commit_sha'
          | 'live_snapshot';
        expected: string | null;
        actual: string | null;
      };
    };

export type ExternalDecisionHistoryActor = {
  kind: 'agent_employee' | 'user' | 'system';
  id: string;
  slug?: string;
};

export type ExternalDecisionHistoryEntry = {
  state: ExternalDecisionState;
  at: string;
  actor: ExternalDecisionHistoryActor;
  detail?: string;
  code?: string;
};

export type ExternalDecisionParams = {
  external_system: string;
  external_operation: string;
  summary: string;
  target_ref: string;
  target_version: string | null;
  audience_hash: string | null;
  commit_sha: string | null;
  pin_target_ref_only: boolean;
  expires_at: string;
  disclosure: typeof EXTERNAL_DECISION_DISCLOSURE;
  idempotency_key: string | null;
  requested_by_employee_slug: string;
  task_id?: string | null;
  space_id?: string | null;
  metadata?: Record<string, unknown>;
};

export type ExternalDecisionResult = {
  state: ExternalDecisionState;
  disclosure: typeof EXTERNAL_DECISION_DISCLOSURE;
  accepted_at: string;
  expires_at: string;
  pinned: ExternalDecisionPinnedTarget;
  authorized_at?: string;
  authorized_by_user_id?: string;
  authorization_digest?: string;
  freshness_verification_mode?: ExternalDecisionFreshnessVerificationMode;
  unverified_pins?: ExternalDecisionPinnedField[];
  rejected_at?: string;
  rejected_by_user_id?: string;
  rejection_reason?: string | null;
  invalidated_at?: string;
  invalidation_code?: ExternalDecisionDriftCode;
  invalidation_reason?: string;
  expired_at?: string;
  reported_at?: string;
  reported_by_employee_id?: string;
  outcome_status?: ExternalDecisionOutcomeStatus;
  report_idempotency_key?: string | null;
  report_detail?: string | null;
  reported_snapshot_source?: ExternalDecisionSnapshotSource;
  report_freshness_verification_mode?: ExternalDecisionFreshnessVerificationMode;
  external_id?: string | null;
  external_url?: string | null;
  verified: boolean;
  verified_at?: string;
  verified_by_user_id?: string;
  verification_source?: string;
  verification_note?: string | null;
  history: ExternalDecisionHistoryEntry[];
};

export type ExternalDecisionRow = {
  id: string;
  org_id: string;
  user_id: string;
  agent_employee_id: string | null;
  channel_event_id: string | null;
  runtime_request_key: string | null;
  message_id: string | null;
  source: string | null;
  action: string;
  params: Record<string, unknown>;
  result: Record<string, unknown> | null;
  approval_tier: 'auto' | 'quick' | 'full';
  approval_status: ExternalDecisionApprovalStatus;
  approved_at: Date | null;
  approved_by_user_id: string | null;
  executed_at: Date | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
};

export type ExternalDecisionView = {
  decision_id: string;
  org_id: string;
  agent_employee_id: string | null;
  approval_status: ExternalDecisionApprovalStatus;
  state: ExternalDecisionState;
  disclosure: typeof EXTERNAL_DECISION_DISCLOSURE;
  external_system: string;
  external_operation: string;
  summary: string;
  pinned: ExternalDecisionPinnedTarget;
  expires_at: string;
  verified: boolean;
  authorization_digest: string | null;
  params: ExternalDecisionParams;
  result: ExternalDecisionResult;
  approved_at: string | null;
  approved_by_user_id: string | null;
  executed_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

export const EXTERNAL_DECISION_MIN_TTL_MS = 60_000; // 1 minute
export const EXTERNAL_DECISION_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const trimmedOptionalCoord = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .nullable()
  .optional();

function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const safeHttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(isSafeHttpUrl, { message: 'external_url must be a valid http or https URL' });

export const ExternalDecisionLiveSnapshotSchema = z.strictObject({
  target_ref: z.string().trim().min(1).max(500).nullable().optional(),
  target_version: trimmedOptionalCoord,
  audience_hash: trimmedOptionalCoord,
  commit_sha: z.string().trim().min(1).max(128).nullable().optional(),
});

export const RequestExternalDecisionSchema = z
  .strictObject({
    caller_employee_slug: z.string().trim().min(1).max(120).optional(),
    external_system: z.string().trim().min(1).max(120),
    external_operation: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(1000),
    target_ref: z.string().trim().min(1).max(500),
    target_version: trimmedOptionalCoord,
    audience_hash: trimmedOptionalCoord,
    commit_sha: z.string().trim().min(1).max(128).nullable().optional(),
    pin_target_ref_only: z.boolean().optional(),
    expires_at: z.string().trim().min(1).max(64),
    idempotency_key: z.string().trim().min(1).max(300).optional(),
    task_id: z.string().trim().min(1).max(128).nullable().optional(),
    space_id: z.string().trim().min(1).max(128).nullable().optional(),
    message_id: z.string().trim().min(1).max(128).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    // Accepted only so caller spoofing attempts are explicitly ignored and overwritten.
    disclosure: z.unknown().optional(),
  })
  .superRefine((value, ctx) => {
    const hasCoordPin = Boolean(value.target_version || value.audience_hash || value.commit_sha);
    if (!hasCoordPin && value.pin_target_ref_only !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['target_ref'],
        message:
          'Provide at least one pinning coordinate (target_version, audience_hash, or commit_sha) ' +
          'or explicitly set pin_target_ref_only to true.',
      });
    }
    const parsedDate = parseIsoTimestamp(value.expires_at);
    if (!parsedDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['expires_at'],
        message: 'expires_at must be a valid ISO-8601 timestamp.',
      });
    }
  });

export type RequestExternalDecisionInput = z.infer<typeof RequestExternalDecisionSchema>;

export const ReportExternalOutcomeSchema = z.strictObject({
  caller_employee_slug: z.string().trim().min(1).max(120).optional(),
  decision_id: z.string().trim().min(1).max(128),
  outcome_status: z.enum(['reported', 'failed', 'cancelled']),
  external_id: z.string().trim().min(1).max(256).nullable().optional(),
  external_url: safeHttpUrlSchema.nullable().optional(),
  detail: z.string().trim().min(1).max(2000).nullable().optional(),
  live_snapshot: ExternalDecisionLiveSnapshotSchema.optional(),
  idempotency_key: z.string().trim().min(1).max(300).optional(),
});

export type ReportExternalOutcomeInput = z.infer<typeof ReportExternalOutcomeSchema>;

export const VerifyExternalOutcomeSchema = z.strictObject({
  decision_id: z.string().trim().min(1).max(128),
  verification_source: z.string().trim().min(1).max(160),
  verification_note: z.string().trim().min(1).max(2000).nullable().optional(),
  external_id: z.string().trim().min(1).max(256).nullable().optional(),
  external_url: safeHttpUrlSchema.nullable().optional(),
});

export type VerifyExternalOutcomeInput = z.infer<typeof VerifyExternalOutcomeSchema>;

function normalizeCoord(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseIsoTimestamp(value: Date | string): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // Require ISO-8601 date+time with timezone designator (Z or +/-HH:MM).
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function sanitizeMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(metadata)) {
    if (key === 'disclosure') continue;
    cleaned[key] = val;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function buildRuntimeRequestKey(idempotencyKey: string): string {
  return `external_decision:${idempotencyKey}`;
}

export function deriveExternalDecisionId(
  orgId: string,
  employeeId: string,
  runtimeRequestKey: string,
): string {
  const digest = createHash('sha256')
    .update(`${orgId}\0${employeeId}\0${runtimeRequestKey}`)
    .digest('hex')
    .slice(0, 32);
  return `extdec_${digest}`;
}

export function computeExternalAuthorizationDigest(input: {
  actionId: string;
  orgId: string;
  pinned: ExternalDecisionPinnedTarget;
  approvedAt: string;
  signingSecret?: string | null;
}): string {
  const payload = JSON.stringify({
    v: 1,
    action_id: input.actionId,
    org_id: input.orgId,
    target_ref: input.pinned.target_ref,
    target_version: normalizeCoord(input.pinned.target_version),
    audience_hash: normalizeCoord(input.pinned.audience_hash),
    commit_sha: normalizeCoord(input.pinned.commit_sha),
    approved_at: input.approvedAt,
  });
  if (input.signingSecret && input.signingSecret.trim().length > 0) {
    const mac = createHmac('sha256', input.signingSecret).update(payload).digest('hex');
    return `hmac-sha256:${mac}`;
  }
  const digest = createHash('sha256').update(payload).digest('hex');
  return `sha256:${digest}`;
}

/**
 * Pure, deterministic freshness evaluation for pinned external decision coordinates.
 *
 * Checks expiry first, then verifies that every pinned coordinate matches the
 * supplied live snapshot. Explicit mismatches are reported before missing
 * pinned coordinates so callers always receive the most specific drift code.
 */
export function evaluateExternalDecisionFreshness(input: {
  pinned: ExternalDecisionPinnedTarget;
  liveSnapshot?: ExternalDecisionLiveSnapshot | null;
  requireLiveSnapshot?: boolean;
  expiresAt: Date | string;
  now?: Date;
}): ExternalDecisionFreshnessResult {
  const now = input.now ?? new Date();
  const expiresDate = parseIsoTimestamp(input.expiresAt);
  if (!expiresDate || now.getTime() >= expiresDate.getTime()) {
    const expectedIso = expiresDate ? expiresDate.toISOString() : String(input.expiresAt);
    return {
      fresh: false,
      code: 'DECISION_EXPIRED',
      state: 'expired',
      reason: `External decision expired at ${expectedIso}.`,
      drift: {
        field: 'expires_at',
        expected: expectedIso,
        actual: now.toISOString(),
      },
    };
  }

  const pinnedTargetRef = normalizeCoord(input.pinned.target_ref);
  const pinnedVersion = normalizeCoord(input.pinned.target_version);
  const pinnedAudience = normalizeCoord(input.pinned.audience_hash);
  const pinnedCommit = normalizeCoord(input.pinned.commit_sha);

  const pinnedFields: ExternalDecisionPinnedField[] = [];
  if (pinnedVersion !== null) pinnedFields.push('target_version');
  if (pinnedAudience !== null) pinnedFields.push('audience_hash');
  if (pinnedCommit !== null) pinnedFields.push('commit_sha');

  const snapshot = input.liveSnapshot;
  if (!snapshot) {
    if (input.requireLiveSnapshot === true) {
      return {
        fresh: false,
        code: 'SNAPSHOT_REQUIRED',
        state: 'invalidated',
        reason: 'Live target snapshot is required to verify pinned coordinates',
        drift: {
          field: 'live_snapshot',
          expected: pinnedFields.length > 0 ? pinnedFields.join(',') : 'target_ref',
          actual: null,
        },
      };
    }
    return {
      fresh: true,
      verification_mode: 'expiry_only_unverified',
      ...(pinnedFields.length > 0 ? { unverified_pins: pinnedFields } : {}),
    };
  }

  // Target-ref-only decisions must verify target_ref in the supplied snapshot (never fail open on {}).
  if (pinnedTargetRef !== null && pinnedFields.length === 0 && snapshot.target_ref === undefined) {
    return {
      fresh: false,
      code: 'TARGET_REF_DRIFT',
      state: 'invalidated',
      reason: `Pinned target_ref "${pinnedTargetRef}" is missing from the live snapshot.`,
      drift: {
        field: 'target_ref',
        expected: pinnedTargetRef,
        actual: null,
      },
    };
  }

  // Check target_ref if supplied in the live snapshot.
  if (snapshot.target_ref !== undefined) {
    const liveTargetRef = normalizeCoord(snapshot.target_ref);
    if (liveTargetRef !== pinnedTargetRef) {
      return {
        fresh: false,
        code: 'TARGET_REF_DRIFT',
        state: 'invalidated',
        reason: `Pinned target_ref "${pinnedTargetRef}" does not match live target_ref "${liveTargetRef ?? 'missing'}".`,
        drift: {
          field: 'target_ref',
          expected: pinnedTargetRef,
          actual: liveTargetRef,
        },
      };
    }
  }

  // Pass 1: detect explicit coordinate mismatches before missing fields.
  if (pinnedVersion !== null && snapshot.target_version !== undefined) {
    const liveVersion = normalizeCoord(snapshot.target_version);
    if (liveVersion !== pinnedVersion) {
      return {
        fresh: false,
        code: 'VERSION_DRIFT',
        state: 'invalidated',
        reason: `Pinned target_version "${pinnedVersion}" drifted to "${liveVersion ?? 'missing'}".`,
        drift: {
          field: 'target_version',
          expected: pinnedVersion,
          actual: liveVersion,
        },
      };
    }
  }

  if (pinnedAudience !== null && snapshot.audience_hash !== undefined) {
    const liveAudience = normalizeCoord(snapshot.audience_hash);
    if (liveAudience !== pinnedAudience) {
      return {
        fresh: false,
        code: 'AUDIENCE_DRIFT',
        state: 'invalidated',
        reason: `Pinned audience_hash "${pinnedAudience}" drifted to "${liveAudience ?? 'missing'}".`,
        drift: {
          field: 'audience_hash',
          expected: pinnedAudience,
          actual: liveAudience,
        },
      };
    }
  }

  if (pinnedCommit !== null && snapshot.commit_sha !== undefined) {
    const liveCommit = normalizeCoord(snapshot.commit_sha);
    if (liveCommit !== pinnedCommit) {
      return {
        fresh: false,
        code: 'COMMIT_DRIFT',
        state: 'invalidated',
        reason: `Pinned commit_sha "${pinnedCommit}" drifted to "${liveCommit ?? 'missing'}".`,
        drift: {
          field: 'commit_sha',
          expected: pinnedCommit,
          actual: liveCommit,
        },
      };
    }
  }

  // Pass 2: every pinned coordinate must be present in the live snapshot.
  if (pinnedVersion !== null && snapshot.target_version === undefined) {
    return {
      fresh: false,
      code: 'VERSION_DRIFT',
      state: 'invalidated',
      reason: `Pinned target_version "${pinnedVersion}" is missing from the live snapshot.`,
      drift: {
        field: 'target_version',
        expected: pinnedVersion,
        actual: null,
      },
    };
  }

  if (pinnedAudience !== null && snapshot.audience_hash === undefined) {
    return {
      fresh: false,
      code: 'AUDIENCE_DRIFT',
      state: 'invalidated',
      reason: `Pinned audience_hash "${pinnedAudience}" is missing from the live snapshot.`,
      drift: {
        field: 'audience_hash',
        expected: pinnedAudience,
        actual: null,
      },
    };
  }

  if (pinnedCommit !== null && snapshot.commit_sha === undefined) {
    return {
      fresh: false,
      code: 'COMMIT_DRIFT',
      state: 'invalidated',
      reason: `Pinned commit_sha "${pinnedCommit}" is missing from the live snapshot.`,
      drift: {
        field: 'commit_sha',
        expected: pinnedCommit,
        actual: null,
      },
    };
  }

  return { fresh: true, verification_mode: 'snapshot_verified' };
}

export type InsertExternalDecisionResult = {
  row: ExternalDecisionRow;
  inserted: boolean;
};

export interface ExternalDecisionStore {
  /** The agent employee's own user: who a card with no known asker is stored under. */
  resolveEmployeeUserId(orgId: string, employeeId: string): Promise<string | null>;
  pendingMessageDeliveryRefusal(orgId: string, employeeId: string, messageId: string): Promise<string | null>;
  findByRuntimeRequestKey(
    orgId: string,
    employeeId: string,
    runtimeRequestKey: string,
  ): Promise<ExternalDecisionRow | null>;
  insertDecision(input: {
    id: string;
    org_id: string;
    user_id: string;
    agent_employee_id: string;
    channel_event_id: string | null;
    runtime_request_key: string | null;
    message_id: string | null;
    params: ExternalDecisionParams;
    result: ExternalDecisionResult;
    now: Date;
  }): Promise<InsertExternalDecisionResult>;
  getById(orgId: string, decisionId: string): Promise<ExternalDecisionRow | null>;
  listOpenByTargetRef(orgId: string, targetRef: string): Promise<ExternalDecisionRow[]>;
  updateDecision(input: {
    orgId: string;
    decisionId: string;
    expectedApprovalStatuses?: ExternalDecisionApprovalStatus[];
    expectedStates?: ExternalDecisionState[];
    extraWhere?: SQL[];
    assertBeforeCommit?: () => Promise<boolean> | boolean;
    patch: {
      approval_status?: ExternalDecisionApprovalStatus;
      approved_at?: Date | null;
      approved_by_user_id?: string | null;
      executed_at?: Date | null;
      error?: string | null;
      result?: ExternalDecisionResult;
      updated_at: Date;
    };
  }): Promise<ExternalDecisionRow | null>;
}

export type ExternalDecisionChannelNotification = {
  orgId: string;
  employeeId: string;
  kind: 'approval.resolved';
  sourceKind: 'external_decision';
  sourceId: string;
  actorUserId?: string | null;
  payload: Record<string, unknown>;
  idempotencyKey: string;
};

export type ExternalDecisionDeps = {
  store?: ExternalDecisionStore;
  now?: () => Date;
  generateId?: () => string;
  signingSecret?: string | null;
  loadLiveSnapshot?: (input: {
    orgId: string;
    decisionId: string;
    externalSystem: string;
    externalOperation: string;
    pinned: ExternalDecisionPinnedTarget;
  }) => Promise<ExternalDecisionLiveSnapshot | null | undefined>;
  publishChannelEvent?: (event: ExternalDecisionChannelNotification) => Promise<void>;
  raiseAttention?: (row: ExternalDecisionRow) => Promise<void>;
};

let cachedDefaultStore: ExternalDecisionStore | null = null;

function createPostgresExternalDecisionStore(): ExternalDecisionStore {
  return {
    async pendingMessageDeliveryRefusal(orgId, employeeId, messageId) {
      const { pendingMessageDeliveryRefusal } = await import('./dispatch-agent-message.js');
      return pendingMessageDeliveryRefusal(orgId, employeeId, messageId);
    },

    async resolveEmployeeUserId(orgId, employeeId) {
      const [{ db }, { agentEmployees }, { and, eq }] = await Promise.all([
        import('./db.js'),
        import('@deft/db/schema'),
        import('drizzle-orm'),
      ]);
      const [row] = await db
        .select({ user_id: agentEmployees.user_id })
        .from(agentEmployees)
        .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId)))
        .limit(1);
      return row?.user_id ?? null;
    },

    async findByRuntimeRequestKey(orgId, employeeId, runtimeRequestKey) {
      const [{ db }, { agentActions }, { and, desc, eq }] = await Promise.all([
        import('./db.js'),
        import('@deft/db/schema'),
        import('drizzle-orm'),
      ]);
      const [row] = await db
        .select()
        .from(agentActions)
        .where(
          and(
            eq(agentActions.org_id, orgId),
            eq(agentActions.agent_employee_id, employeeId),
            eq(agentActions.action, EXTERNAL_DECISION_ACTION),
            eq(agentActions.runtime_request_key, runtimeRequestKey),
          ),
        )
        .orderBy(desc(agentActions.created_at))
        .limit(1);
      return (row as unknown as ExternalDecisionRow) ?? null;
    },

    async insertDecision(input) {
      const [{ db }, { agentActions }, { and, eq }] = await Promise.all([
        import('./db.js'),
        import('@deft/db/schema'),
        import('drizzle-orm'),
      ]);
      const [row] = await db
        .insert(agentActions)
        .values({
          id: input.id,
          org_id: input.org_id,
          user_id: input.user_id,
          agent_employee_id: input.agent_employee_id,
          channel_event_id: input.channel_event_id,
          runtime_request_key: input.runtime_request_key,
          message_id: input.message_id,
          source: EXTERNAL_DECISION_SOURCE,
          action: EXTERNAL_DECISION_ACTION,
          params: input.params,
          result: input.result,
          approval_tier: 'full',
          approval_status: 'pending',
          // Use the database defaults so the card and its delivery share a clock.
          // An application clock behind Postgres can otherwise reverse their order.
        })
        .onConflictDoNothing({ target: agentActions.id })
        .returning();
      if (row) {
        return { row: row as unknown as ExternalDecisionRow, inserted: true };
      }
      const [existing] = await db
        .select()
        .from(agentActions)
        .where(
          and(
            eq(agentActions.org_id, input.org_id),
            eq(agentActions.id, input.id),
            eq(agentActions.action, EXTERNAL_DECISION_ACTION),
          ),
        )
        .limit(1);
      if (!existing) {
        throw new Error(`External decision insert conflict for ${input.id} could not re-select existing row.`);
      }
      return { row: existing as unknown as ExternalDecisionRow, inserted: false };
    },

    async getById(orgId, decisionId) {
      const [{ db }, { agentActions }, { and, eq }] = await Promise.all([
        import('./db.js'),
        import('@deft/db/schema'),
        import('drizzle-orm'),
      ]);
      const [row] = await db
        .select()
        .from(agentActions)
        .where(
          and(
            eq(agentActions.org_id, orgId),
            eq(agentActions.id, decisionId),
            eq(agentActions.action, EXTERNAL_DECISION_ACTION),
          ),
        )
        .limit(1);
      return (row as unknown as ExternalDecisionRow) ?? null;
    },

    async listOpenByTargetRef(orgId, targetRef) {
      const [{ db }, { agentActions }, { and, eq, inArray, sql }] = await Promise.all([
        import('./db.js'),
        import('@deft/db/schema'),
        import('drizzle-orm'),
      ]);
      const rows = await db
        .select()
        .from(agentActions)
        .where(
          and(
            eq(agentActions.org_id, orgId),
            eq(agentActions.action, EXTERNAL_DECISION_ACTION),
            inArray(agentActions.approval_status, ['pending', 'approved']),
            sql`${agentActions.params}->>'target_ref' = ${targetRef}`,
          ),
        );
      return rows as unknown as ExternalDecisionRow[];
    },

    async updateDecision(input) {
      if (input.assertBeforeCommit) {
        const ok = await input.assertBeforeCommit();
        if (!ok) return null;
      }
      const [{ db }, { agentActions }, { and, eq, inArray, sql }] = await Promise.all([
        import('./db.js'),
        import('@deft/db/schema'),
        import('drizzle-orm'),
      ]);
      const conditions: SQL[] = [
        eq(agentActions.org_id, input.orgId),
        eq(agentActions.id, input.decisionId),
        eq(agentActions.action, EXTERNAL_DECISION_ACTION),
      ];
      if (input.expectedApprovalStatuses && input.expectedApprovalStatuses.length > 0) {
        conditions.push(inArray(agentActions.approval_status, input.expectedApprovalStatuses));
      }
      if (input.expectedStates && input.expectedStates.length > 0) {
        conditions.push(
          sql`${agentActions.result}->>'state' IN (${sql.join(
            input.expectedStates.map((s) => sql`${s}`),
            sql`, `,
          )})`,
        );
      }
      if (input.extraWhere && input.extraWhere.length > 0) {
        conditions.push(...input.extraWhere);
      }
      const [row] = await db
        .update(agentActions)
        .set({
          ...(input.patch.approval_status !== undefined ? { approval_status: input.patch.approval_status } : {}),
          ...(input.patch.approved_at !== undefined ? { approved_at: input.patch.approved_at } : {}),
          ...(input.patch.approved_by_user_id !== undefined
            ? { approved_by_user_id: input.patch.approved_by_user_id }
            : {}),
          ...(input.patch.executed_at !== undefined ? { executed_at: input.patch.executed_at } : {}),
          ...(input.patch.error !== undefined ? { error: input.patch.error } : {}),
          ...(input.patch.result !== undefined ? { result: input.patch.result } : {}),
          updated_at: input.patch.updated_at,
        })
        .where(and(...conditions))
        .returning();
      return (row as unknown as ExternalDecisionRow) ?? null;
    },
  };
}

function getStore(deps?: ExternalDecisionDeps): ExternalDecisionStore {
  if (deps?.store) return deps.store;
  if (!cachedDefaultStore) {
    cachedDefaultStore = createPostgresExternalDecisionStore();
  }
  return cachedDefaultStore;
}

async function emitChannelNotification(
  event: ExternalDecisionChannelNotification,
  deps?: ExternalDecisionDeps,
): Promise<void> {
  try {
    if (deps?.publishChannelEvent) {
      await deps.publishChannelEvent(event);
      return;
    }
    if (deps?.store) {
      // Injected unit-test store without a channel publisher skips DB channel delivery.
      return;
    }
    const { publishAgentChannelEvent } = await import('./agent-channel.js');
    await publishAgentChannelEvent({
      orgId: event.orgId,
      employeeId: event.employeeId,
      kind: event.kind,
      sourceKind: event.sourceKind,
      sourceId: event.sourceId,
      actorUserId: event.actorUserId ?? null,
      payload: event.payload,
      idempotencyKey: event.idempotencyKey,
    });
  } catch {
    // Channel notification is best-effort and never rolls back decision state.
  }
}

async function raiseExternalDecisionAttention(
  row: ExternalDecisionRow,
  deps?: ExternalDecisionDeps,
): Promise<void> {
  try {
    if (deps?.raiseAttention) {
      await deps.raiseAttention(row);
      return;
    }
    if (deps?.store) {
      // Injected unit-test store without an attention hook skips DB attention sync.
      return;
    }
    const { syncApprovalToAttention } = await import('./attention.js');
    await syncApprovalToAttention(row as any);
  } catch {
    // Attention creation is best-effort and never rolls back proposal creation.
  }
}

/**
 * In-memory store implementing `ExternalDecisionStore` for zero-DB unit tests.
 */
export function createInMemoryExternalDecisionStore(options?: {
  employeeUsers?: Record<string, string>;
  evaluateExtraWhere?: (row: ExternalDecisionRow, extraWhere: SQL[]) => boolean;
}): ExternalDecisionStore & { rows: Map<string, ExternalDecisionRow> } {
  const rows = new Map<string, ExternalDecisionRow>();
  const employeeUsers = new Map<string, string>(Object.entries(options?.employeeUsers ?? {}));

  const cloneRow = (row: ExternalDecisionRow): ExternalDecisionRow => ({
    ...row,
    params: structuredClone(row.params),
    result: row.result ? structuredClone(row.result) : null,
    approved_at: row.approved_at ? new Date(row.approved_at.getTime()) : null,
    executed_at: row.executed_at ? new Date(row.executed_at.getTime()) : null,
    created_at: new Date(row.created_at.getTime()),
    updated_at: new Date(row.updated_at.getTime()),
  });

  return {
    rows,
    async pendingMessageDeliveryRefusal() {
      return null;
    },
    async resolveEmployeeUserId(_orgId, employeeId) {
      return employeeUsers.get(employeeId) ?? `user_of_${employeeId}`;
    },
    async findByRuntimeRequestKey(orgId, employeeId, runtimeRequestKey) {
      for (const row of rows.values()) {
        if (
          row.org_id === orgId
          && row.agent_employee_id === employeeId
          && row.action === EXTERNAL_DECISION_ACTION
          && row.runtime_request_key === runtimeRequestKey
        ) {
          return cloneRow(row);
        }
      }
      return null;
    },
    async insertDecision(input) {
      const existing = rows.get(input.id);
      if (existing) {
        if (existing.org_id !== input.org_id) {
          throw new Error(`External decision ID collision across orgs for ${input.id}.`);
        }
        return { row: cloneRow(existing), inserted: false };
      }
      const row: ExternalDecisionRow = {
        id: input.id,
        org_id: input.org_id,
        user_id: input.user_id,
        agent_employee_id: input.agent_employee_id,
        channel_event_id: input.channel_event_id,
        runtime_request_key: input.runtime_request_key,
        message_id: input.message_id,
        source: EXTERNAL_DECISION_SOURCE,
        action: EXTERNAL_DECISION_ACTION,
        params: structuredClone(input.params) as unknown as Record<string, unknown>,
        result: structuredClone(input.result) as unknown as Record<string, unknown>,
        approval_tier: 'full',
        approval_status: 'pending',
        approved_at: null,
        approved_by_user_id: null,
        executed_at: null,
        error: null,
        created_at: new Date(input.now.getTime()),
        updated_at: new Date(input.now.getTime()),
      };
      rows.set(row.id, row);
      return { row: cloneRow(row), inserted: true };
    },
    async getById(orgId, decisionId) {
      const row = rows.get(decisionId);
      if (!row || row.org_id !== orgId || row.action !== EXTERNAL_DECISION_ACTION) {
        return null;
      }
      return cloneRow(row);
    },
    async listOpenByTargetRef(orgId, targetRef) {
      const matched: ExternalDecisionRow[] = [];
      for (const row of rows.values()) {
        if (
          row.org_id === orgId
          && row.action === EXTERNAL_DECISION_ACTION
          && (row.approval_status === 'pending' || row.approval_status === 'approved')
          && row.params.target_ref === targetRef
        ) {
          matched.push(cloneRow(row));
        }
      }
      return matched;
    },
    async updateDecision(input) {
      if (input.assertBeforeCommit) {
        const ok = await input.assertBeforeCommit();
        if (!ok) return null;
      }
      const existing = rows.get(input.decisionId);
      if (!existing || existing.org_id !== input.orgId || existing.action !== EXTERNAL_DECISION_ACTION) {
        return null;
      }
      if (
        input.expectedApprovalStatuses
        && input.expectedApprovalStatuses.length > 0
        && !input.expectedApprovalStatuses.includes(existing.approval_status)
      ) {
        return null;
      }
      if (input.expectedStates && input.expectedStates.length > 0) {
        const existingState = (existing.result as { state?: ExternalDecisionState } | null)?.state;
        if (!existingState || !input.expectedStates.includes(existingState)) {
          return null;
        }
      }
      if (
        input.extraWhere
        && input.extraWhere.length > 0
        && options?.evaluateExtraWhere
        && !options.evaluateExtraWhere(cloneRow(existing), input.extraWhere)
      ) {
        return null;
      }
      const next: ExternalDecisionRow = {
        ...existing,
        ...(input.patch.approval_status !== undefined ? { approval_status: input.patch.approval_status } : {}),
        ...(input.patch.approved_at !== undefined ? { approved_at: input.patch.approved_at } : {}),
        ...(input.patch.approved_by_user_id !== undefined
          ? { approved_by_user_id: input.patch.approved_by_user_id }
          : {}),
        ...(input.patch.executed_at !== undefined ? { executed_at: input.patch.executed_at } : {}),
        ...(input.patch.error !== undefined ? { error: input.patch.error } : {}),
        ...(input.patch.result !== undefined
          ? { result: structuredClone(input.patch.result) as unknown as Record<string, unknown> }
          : {}),
        updated_at: new Date(input.patch.updated_at.getTime()),
      };
      rows.set(next.id, next);
      return cloneRow(next);
    },
  };
}

function extractParams(row: ExternalDecisionRow): ExternalDecisionParams {
  const raw = row.params ?? {};
  return {
    external_system: typeof raw.external_system === 'string' ? raw.external_system : '',
    external_operation: typeof raw.external_operation === 'string' ? raw.external_operation : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    target_ref: typeof raw.target_ref === 'string' ? raw.target_ref : '',
    target_version: normalizeCoord(raw.target_version as string | null | undefined),
    audience_hash: normalizeCoord(raw.audience_hash as string | null | undefined),
    commit_sha: normalizeCoord(raw.commit_sha as string | null | undefined),
    pin_target_ref_only: raw.pin_target_ref_only === true,
    expires_at: typeof raw.expires_at === 'string' ? raw.expires_at : '',
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    idempotency_key: typeof raw.idempotency_key === 'string' ? raw.idempotency_key : null,
    requested_by_employee_slug:
      typeof raw.requested_by_employee_slug === 'string' ? raw.requested_by_employee_slug : '',
    ...(raw.task_id !== undefined ? { task_id: (raw.task_id as string | null) ?? null } : {}),
    ...(raw.space_id !== undefined ? { space_id: (raw.space_id as string | null) ?? null } : {}),
    ...(raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
      ? { metadata: sanitizeMetadata(raw.metadata as Record<string, unknown>) }
      : {}),
  };
}

function extractPinned(params: ExternalDecisionParams): ExternalDecisionPinnedTarget {
  return {
    target_ref: params.target_ref,
    target_version: params.target_version,
    audience_hash: params.audience_hash,
    commit_sha: params.commit_sha,
  };
}

function extractResult(row: ExternalDecisionRow, params: ExternalDecisionParams): ExternalDecisionResult {
  const raw = (row.result ?? {}) as Partial<ExternalDecisionResult>;
  const validState =
    typeof raw.state === 'string'
    && (EXTERNAL_DECISION_STATES as readonly string[]).includes(raw.state)
      ? (raw.state as ExternalDecisionState)
      : row.approval_status === 'approved'
        ? 'authorized'
        : row.approval_status === 'rejected'
          ? 'rejected'
          : row.approval_status === 'expired'
            ? 'expired'
            : 'accepted';

  const history = Array.isArray(raw.history) ? [...raw.history] : [];
  return {
    ...raw,
    state: validState,
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    accepted_at: typeof raw.accepted_at === 'string' ? raw.accepted_at : row.created_at.toISOString(),
    expires_at: typeof raw.expires_at === 'string' ? raw.expires_at : params.expires_at,
    pinned: extractPinned(params),
    verified: validState === 'verified' ? true : false,
    history,
  };
}

export function toExternalDecisionView(row: ExternalDecisionRow): ExternalDecisionView {
  const params = extractParams(row);
  const result = extractResult(row, params);
  return {
    decision_id: row.id,
    org_id: row.org_id,
    agent_employee_id: row.agent_employee_id,
    approval_status: row.approval_status,
    state: result.state,
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    external_system: params.external_system,
    external_operation: params.external_operation,
    summary: params.summary,
    pinned: result.pinned,
    expires_at: params.expires_at,
    verified: result.verified,
    authorization_digest: result.authorization_digest ?? null,
    params,
    result,
    approved_at: row.approved_at ? row.approved_at.toISOString() : null,
    approved_by_user_id: row.approved_by_user_id,
    executed_at: row.executed_at ? row.executed_at.toISOString() : null,
    error: row.error,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

// ─── State 1: Accepted ────────────────────────────────────────────────────────

export type CreateExternalDecisionResult =
  | {
      ok: true;
      created: boolean;
      replayed: boolean;
      state: ExternalDecisionState;
      decision: ExternalDecisionView;
    }
  | {
      ok: false;
      code:
        | 'VALIDATION_ERROR'
        | 'DECISION_EXPIRED'
        | 'INVALID_EXPIRY'
        | 'AGENT_STOPPED'
        | 'MESSAGE_DELIVERY_PENDING'
        | 'EMPLOYEE_NOT_FOUND'
        | 'FEATURE_DISABLED';
      error: string;
      reason?: string;
    };

export async function createExternalDecisionProposal(
  input: {
    orgId: string;
    employeeId: string;
    employeeSlug: string;
    channelEventId?: string | null;
    runtimeRequestKey?: string | null;
    replayOnly?: string;
    proposal: RequestExternalDecisionInput | Record<string, unknown>;
  },
  deps?: ExternalDecisionDeps,
): Promise<CreateExternalDecisionResult> {
  if (!isExternalDecisionCardsEnabled()) {
    const message = 'External decision cards are disabled by workspace operator configuration.';
    return {
      ok: false,
      code: 'FEATURE_DISABLED',
      error: message,
      reason: message,
    };
  }
  const parsed = RequestExternalDecisionSchema.safeParse(input.proposal);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: firstIssue ? `${firstIssue.path.join('.') || 'input'}: ${firstIssue.message}` : 'Invalid proposal payload',
    };
  }

  const data = parsed.data;
  const store = getStore(deps);
  const idempotencyKey = data.idempotency_key ?? null;
  const scopedRequestKey = idempotencyKey
    ? buildRuntimeRequestKey(idempotencyKey)
    : (input.runtimeRequestKey ?? null);

  if (idempotencyKey && scopedRequestKey) {
    const existing = await store.findByRuntimeRequestKey(input.orgId, input.employeeId, scopedRequestKey);
    if (existing) {
      const view = toExternalDecisionView(existing);
      return {
        ok: true,
        created: false,
        replayed: true,
        state: view.state,
        decision: view,
      };
    }
  }

  if (input.replayOnly) return { ok: false, code: 'AGENT_STOPPED', error: input.replayOnly };

  if (data.message_id) {
    const refusal = await store.pendingMessageDeliveryRefusal(input.orgId, input.employeeId, data.message_id);
    if (refusal) return { ok: false, code: 'MESSAGE_DELIVERY_PENDING', error: refusal };
  }

  const now = deps?.now?.() ?? new Date();
  const expiresDate = parseIsoTimestamp(data.expires_at);
  if (!expiresDate) {
    return { ok: false, code: 'INVALID_EXPIRY', error: 'expires_at must be a valid ISO-8601 timestamp.' };
  }

  const ttlMs = expiresDate.getTime() - now.getTime();
  if (ttlMs <= 0) {
    return {
      ok: false,
      code: 'DECISION_EXPIRED',
      error: 'expires_at must be in the future; already-expired decision proposals are rejected.',
    };
  }
  if (ttlMs < EXTERNAL_DECISION_MIN_TTL_MS) {
    return {
      ok: false,
      code: 'INVALID_EXPIRY',
      error: 'expires_at must be at least 1 minute in the future.',
    };
  }
  if (ttlMs > EXTERNAL_DECISION_MAX_TTL_MS) {
    return {
      ok: false,
      code: 'INVALID_EXPIRY',
      error: 'expires_at cannot be more than 7 days in the future.',
    };
  }

  // The person who asked is found from the server's own record of the request
  // (lib/agent-action-requester.ts). With none, the card is the agent's own,
  // so every admin can decide it.
  const userId = await store.resolveEmployeeUserId(input.orgId, input.employeeId);
  if (!userId) {
    return {
      ok: false,
      code: 'EMPLOYEE_NOT_FOUND',
      error: 'This agent no longer exists.',
    };
  }

  const nowIso = now.toISOString();
  const expiresIso = expiresDate.toISOString();
  const pinned: ExternalDecisionPinnedTarget = {
    target_ref: data.target_ref,
    target_version: normalizeCoord(data.target_version),
    audience_hash: normalizeCoord(data.audience_hash),
    commit_sha: normalizeCoord(data.commit_sha),
  };

  const params: ExternalDecisionParams = {
    external_system: data.external_system,
    external_operation: data.external_operation,
    summary: data.summary,
    target_ref: pinned.target_ref,
    target_version: pinned.target_version ?? null,
    audience_hash: pinned.audience_hash ?? null,
    commit_sha: pinned.commit_sha ?? null,
    pin_target_ref_only: data.pin_target_ref_only === true,
    expires_at: expiresIso,
    // Always enforce the honest disclosure regardless of any caller-supplied value.
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    idempotency_key: idempotencyKey,
    requested_by_employee_slug: input.employeeSlug,
    ...(data.task_id !== undefined ? { task_id: data.task_id } : {}),
    ...(data.space_id !== undefined ? { space_id: data.space_id } : {}),
    ...(data.metadata ? { metadata: sanitizeMetadata(data.metadata) } : {}),
  };

  const result: ExternalDecisionResult = {
    state: 'accepted',
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    accepted_at: nowIso,
    expires_at: expiresIso,
    pinned,
    verified: false,
    history: [
      {
        state: 'accepted',
        at: nowIso,
        actor: {
          kind: 'agent_employee',
          id: input.employeeId,
          slug: input.employeeSlug,
        },
        detail: data.summary,
      },
    ],
  };

  const decisionId =
    idempotencyKey && scopedRequestKey
      ? deriveExternalDecisionId(input.orgId, input.employeeId, scopedRequestKey)
      : (deps?.generateId?.() ?? randomUUID());

  const { row: inserted, inserted: wasInserted } = await store.insertDecision({
    id: decisionId,
    org_id: input.orgId,
    user_id: userId,
    agent_employee_id: input.employeeId,
    channel_event_id: input.channelEventId ?? null,
    runtime_request_key: scopedRequestKey,
    message_id: data.message_id ?? null,
    params,
    result,
    now,
  });

  if (wasInserted) {
    await raiseExternalDecisionAttention(inserted, deps);
  }

  const view = toExternalDecisionView(inserted);
  return {
    ok: true,
    created: wasInserted,
    replayed: !wasInserted,
    state: view.state,
    decision: view,
  };
}

// ─── State 2: Authorized (or Rejected / Invalidated / Expired) ────────────────

export type AuthorizeExternalDecisionErrorCode =
  | ExternalDecisionDriftCode
  | 'DECISION_NOT_FOUND'
  | 'DECISION_INVALIDATED'
  | 'DECISION_REJECTED'
  | 'ALREADY_AUTHORIZED'
  | 'ALREADY_REPORTED'
  | 'ALREADY_VERIFIED'
  | 'CONFLICT';

export type AuthorizeExternalDecisionResult =
  | {
      ok: true;
      state: 'authorized';
      authorization_digest: string;
      decision: ExternalDecisionView;
    }
  | {
      ok: false;
      code: AuthorizeExternalDecisionErrorCode;
      state?: ExternalDecisionState;
      reason: string;
      decision?: ExternalDecisionView;
    };

export async function authorizeExternalDecision(
  input: {
    orgId: string;
    decisionId: string;
    actorUserId: string;
    liveSnapshot?: ExternalDecisionLiveSnapshot | null;
    requireLiveSnapshot?: boolean;
    note?: string;
    extraWhere?: SQL[];
    assertBeforeCommit?: () => Promise<boolean> | boolean;
  },
  deps?: ExternalDecisionDeps,
): Promise<AuthorizeExternalDecisionResult> {
  const store = getStore(deps);
  const row = await store.getById(input.orgId, input.decisionId);
  if (!row) {
    return {
      ok: false,
      code: 'DECISION_NOT_FOUND',
      reason: 'External decision not found.',
    };
  }

  const params = extractParams(row);
  const current = extractResult(row, params);
  const currentView = toExternalDecisionView(row);

  if (current.state !== 'accepted' || row.approval_status !== 'pending') {
    if (current.state === 'authorized') {
      return {
        ok: false,
        code: 'ALREADY_AUTHORIZED',
        state: 'authorized',
        reason: 'External decision is already authorized.',
        decision: currentView,
      };
    }
    if (current.state === 'reported') {
      return {
        ok: false,
        code: 'ALREADY_REPORTED',
        state: 'reported',
        reason: 'External decision outcome has already been reported.',
        decision: currentView,
      };
    }
    if (current.state === 'verified') {
      return {
        ok: false,
        code: 'ALREADY_VERIFIED',
        state: 'verified',
        reason: 'External decision has already been verified.',
        decision: currentView,
      };
    }
    if (current.state === 'rejected') {
      return {
        ok: false,
        code: 'DECISION_REJECTED',
        state: 'rejected',
        reason: current.rejection_reason || 'External decision was rejected.',
        decision: currentView,
      };
    }
    if (current.state === 'expired') {
      return {
        ok: false,
        code: 'DECISION_EXPIRED',
        state: 'expired',
        reason: current.invalidation_reason || 'External decision has expired.',
        decision: currentView,
      };
    }
    return {
      ok: false,
      code: current.invalidation_code ?? 'DECISION_INVALIDATED',
      state: 'invalidated',
      reason: current.invalidation_reason || 'External decision was invalidated.',
      decision: currentView,
    };
  }

  const now = deps?.now?.() ?? new Date();
  const nowIso = now.toISOString();

  const liveSnapshot =
    input.liveSnapshot !== undefined
      ? input.liveSnapshot
      : deps?.loadLiveSnapshot
        ? await deps.loadLiveSnapshot({
            orgId: input.orgId,
            decisionId: row.id,
            externalSystem: params.external_system,
            externalOperation: params.external_operation,
            pinned: current.pinned,
          })
        : undefined;

  const freshness = evaluateExternalDecisionFreshness({
    pinned: current.pinned,
    liveSnapshot,
    requireLiveSnapshot: input.requireLiveSnapshot,
    expiresAt: params.expires_at,
    now,
  });

  if (!freshness.fresh) {
    const nextResult: ExternalDecisionResult = {
      ...current,
      state: freshness.state,
      disclosure: EXTERNAL_DECISION_DISCLOSURE,
      verified: false,
      invalidation_code: freshness.code,
      invalidation_reason: freshness.reason,
      ...(freshness.state === 'invalidated' ? { invalidated_at: nowIso } : { expired_at: nowIso }),
      history: [
        ...current.history,
        {
          state: freshness.state,
          at: nowIso,
          actor: { kind: 'user', id: input.actorUserId },
          code: freshness.code,
          detail: freshness.reason,
        },
      ],
    };

    const updated = await store.updateDecision({
      orgId: input.orgId,
      decisionId: row.id,
      expectedApprovalStatuses: ['pending'],
      expectedStates: ['accepted'],
      ...(input.extraWhere ? { extraWhere: input.extraWhere } : {}),
      ...(input.assertBeforeCommit ? { assertBeforeCommit: input.assertBeforeCommit } : {}),
      patch: {
        approval_status: 'expired',
        error: freshness.reason,
        result: nextResult,
        updated_at: now,
      },
    });

    if (!updated && ((input.extraWhere && input.extraWhere.length > 0) || input.assertBeforeCommit)) {
      const latest = await store.getById(input.orgId, row.id);
      const latestView = latest ? toExternalDecisionView(latest) : undefined;
      return {
        ok: false,
        code: 'CONFLICT',
        ...(latestView ? { state: latestView.state, decision: latestView } : {}),
        reason: 'External decision authorization predicate no longer satisfied.',
      };
    }

    const finalRow = updated ?? (await store.getById(input.orgId, row.id)) ?? row;
    const finalView = toExternalDecisionView(finalRow);

    if (row.agent_employee_id) {
      await emitChannelNotification(
        {
          orgId: input.orgId,
          employeeId: row.agent_employee_id,
          kind: 'approval.resolved',
          sourceKind: 'external_decision',
          sourceId: row.id,
          actorUserId: input.actorUserId,
          payload: {
            decision_id: row.id,
            state: freshness.state,
            code: freshness.code,
            reason: freshness.reason,
            disclosure: EXTERNAL_DECISION_DISCLOSURE,
          },
          idempotencyKey: `external_decision:${row.id}:${freshness.state}`,
        },
        deps,
      );
    }

    return {
      ok: false,
      code: freshness.code,
      state: freshness.state,
      reason: freshness.reason,
      decision: finalView,
    };
  }

  const authorizationDigest = computeExternalAuthorizationDigest({
    actionId: row.id,
    orgId: input.orgId,
    pinned: current.pinned,
    approvedAt: nowIso,
    signingSecret: deps?.signingSecret,
  });

  const authorizedResult: ExternalDecisionResult = {
    ...current,
    state: 'authorized',
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    authorized_at: nowIso,
    authorized_by_user_id: input.actorUserId,
    authorization_digest: authorizationDigest,
    freshness_verification_mode: freshness.verification_mode,
    ...(freshness.unverified_pins && freshness.unverified_pins.length > 0
      ? { unverified_pins: freshness.unverified_pins }
      : {}),
    verified: false,
    history: [
      ...current.history,
      {
        state: 'authorized',
        at: nowIso,
        actor: { kind: 'user', id: input.actorUserId },
        ...(input.note ? { detail: input.note } : {}),
      },
    ],
  };

  const updated = await store.updateDecision({
    orgId: input.orgId,
    decisionId: row.id,
    expectedApprovalStatuses: ['pending'],
    expectedStates: ['accepted'],
    ...(input.extraWhere ? { extraWhere: input.extraWhere } : {}),
    ...(input.assertBeforeCommit ? { assertBeforeCommit: input.assertBeforeCommit } : {}),
    patch: {
      approval_status: 'approved',
      approved_at: now,
      approved_by_user_id: input.actorUserId,
      result: authorizedResult,
      updated_at: now,
    },
  });

  if (!updated) {
    const latest = await store.getById(input.orgId, row.id);
    const latestView = latest ? toExternalDecisionView(latest) : undefined;
    return {
      ok: false,
      code: 'CONFLICT',
      ...(latestView ? { state: latestView.state, decision: latestView } : {}),
      reason: 'External decision state changed concurrently before authorization completed.',
    };
  }

  const view = toExternalDecisionView(updated);

  if (row.agent_employee_id) {
    await emitChannelNotification(
      {
        orgId: input.orgId,
        employeeId: row.agent_employee_id,
        kind: 'approval.resolved',
        sourceKind: 'external_decision',
        sourceId: row.id,
        actorUserId: input.actorUserId,
        payload: {
          decision_id: row.id,
          state: 'authorized',
          authorization_digest: authorizationDigest,
          freshness_verification_mode: freshness.verification_mode,
          ...(freshness.unverified_pins && freshness.unverified_pins.length > 0
            ? { unverified_pins: freshness.unverified_pins }
            : {}),
          pinned: current.pinned,
          expires_at: params.expires_at,
          disclosure: EXTERNAL_DECISION_DISCLOSURE,
        },
        idempotencyKey: `approval.resolved:${row.id}:approved`,
      },
      deps,
    );
  }

  return {
    ok: true,
    state: 'authorized',
    authorization_digest: authorizationDigest,
    decision: view,
  };
}

// ─── Reject ───────────────────────────────────────────────────────────────────

export type RejectExternalDecisionResult =
  | {
      ok: true;
      state: 'rejected';
      decision: ExternalDecisionView;
    }
  | {
      ok: false;
      code: 'DECISION_NOT_FOUND' | 'INVALID_TRANSITION' | 'CONFLICT';
      state?: ExternalDecisionState;
      reason: string;
      decision?: ExternalDecisionView;
    };

export async function rejectExternalDecision(
  input: {
    orgId: string;
    decisionId: string;
    actorUserId: string;
    reason?: string | null;
  },
  deps?: ExternalDecisionDeps,
): Promise<RejectExternalDecisionResult> {
  const store = getStore(deps);
  const row = await store.getById(input.orgId, input.decisionId);
  if (!row) {
    return { ok: false, code: 'DECISION_NOT_FOUND', reason: 'External decision not found.' };
  }

  const params = extractParams(row);
  const current = extractResult(row, params);
  const currentView = toExternalDecisionView(row);

  if (current.state !== 'accepted' || row.approval_status !== 'pending') {
    return {
      ok: false,
      code: 'INVALID_TRANSITION',
      state: current.state,
      reason: `Cannot reject an external decision in "${current.state}" state.`,
      decision: currentView,
    };
  }

  const now = deps?.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const cleanReason = normalizeCoord(input.reason ?? null);

  const rejectedResult: ExternalDecisionResult = {
    ...current,
    state: 'rejected',
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    rejected_at: nowIso,
    rejected_by_user_id: input.actorUserId,
    rejection_reason: cleanReason,
    verified: false,
    history: [
      ...current.history,
      {
        state: 'rejected',
        at: nowIso,
        actor: { kind: 'user', id: input.actorUserId },
        ...(cleanReason ? { detail: cleanReason } : {}),
      },
    ],
  };

  const updated = await store.updateDecision({
    orgId: input.orgId,
    decisionId: row.id,
    expectedApprovalStatuses: ['pending'],
    expectedStates: ['accepted'],
    patch: {
      approval_status: 'rejected',
      approved_at: now,
      approved_by_user_id: input.actorUserId,
      error: cleanReason,
      result: rejectedResult,
      updated_at: now,
    },
  });

  if (!updated) {
    const latest = await store.getById(input.orgId, row.id);
    const latestView = latest ? toExternalDecisionView(latest) : undefined;
    return {
      ok: false,
      code: 'CONFLICT',
      ...(latestView ? { state: latestView.state, decision: latestView } : {}),
      reason: 'External decision state changed concurrently before rejection completed.',
    };
  }

  const view = toExternalDecisionView(updated);

  if (row.agent_employee_id) {
    await emitChannelNotification(
      {
        orgId: input.orgId,
        employeeId: row.agent_employee_id,
        kind: 'approval.resolved',
        sourceKind: 'external_decision',
        sourceId: row.id,
        actorUserId: input.actorUserId,
        payload: {
          decision_id: row.id,
          state: 'rejected',
          reason: cleanReason,
          disclosure: EXTERNAL_DECISION_DISCLOSURE,
        },
        idempotencyKey: `approval.resolved:${row.id}:rejected`,
      },
      deps,
    );
  }

  return {
    ok: true,
    state: 'rejected',
    decision: view,
  };
}

// ─── Invalidate on Upstream Change ────────────────────────────────────────────

export type InvalidatedDecisionSummary = {
  decision_id: string;
  previous_state: 'accepted' | 'authorized';
  state: 'invalidated' | 'expired';
  code: ExternalDecisionDriftCode;
  reason: string;
};

export type InvalidateExternalDecisionsResult = {
  ok: true;
  checked_count: number;
  invalidated_count: number;
  invalidated: InvalidatedDecisionSummary[];
};

export async function invalidateExternalDecisionsForTarget(
  input: {
    orgId: string;
    targetRef: string;
    currentVersion?: string | null;
    currentAudienceHash?: string | null;
    currentCommitSha?: string | null;
    reason?: string;
    actorUserId?: string | null;
  },
  deps?: ExternalDecisionDeps,
): Promise<InvalidateExternalDecisionsResult> {
  const store = getStore(deps);
  const candidates = await store.listOpenByTargetRef(input.orgId, input.targetRef);
  const now = deps?.now?.() ?? new Date();
  const nowIso = now.toISOString();

  const invalidated: InvalidatedDecisionSummary[] = [];
  let checkedCount = 0;

  for (const row of candidates) {
    const params = extractParams(row);
    const current = extractResult(row, params);

    // Only invalidate open `accepted` or un-reported `authorized` decisions.
    if (current.state !== 'accepted' && current.state !== 'authorized') {
      continue;
    }
    checkedCount += 1;

    // For upstream change events, only substitute coordinates reported by the
    // upstream change; unspecified coordinates stay equal to the pinned value.
    const liveSnapshot: ExternalDecisionLiveSnapshot = {
      target_ref: input.targetRef,
      target_version:
        input.currentVersion !== undefined ? input.currentVersion : (current.pinned.target_version ?? undefined),
      audience_hash:
        input.currentAudienceHash !== undefined
          ? input.currentAudienceHash
          : (current.pinned.audience_hash ?? undefined),
      commit_sha:
        input.currentCommitSha !== undefined ? input.currentCommitSha : (current.pinned.commit_sha ?? undefined),
    };

    const freshness = evaluateExternalDecisionFreshness({
      pinned: current.pinned,
      liveSnapshot,
      expiresAt: params.expires_at,
      now,
    });

    if (freshness.fresh) {
      continue;
    }

    const combinedReason = input.reason ? `${freshness.reason} ${input.reason}` : freshness.reason;
    const actor: ExternalDecisionHistoryActor = input.actorUserId
      ? { kind: 'user', id: input.actorUserId }
      : { kind: 'system', id: 'upstream_change' };

    const nextResult: ExternalDecisionResult = {
      ...current,
      state: freshness.state,
      disclosure: EXTERNAL_DECISION_DISCLOSURE,
      verified: false,
      invalidation_code: freshness.code,
      invalidation_reason: combinedReason,
      ...(freshness.state === 'invalidated' ? { invalidated_at: nowIso } : { expired_at: nowIso }),
      history: [
        ...current.history,
        {
          state: freshness.state,
          at: nowIso,
          actor,
          code: freshness.code,
          detail: combinedReason,
        },
      ],
    };

    const updated = await store.updateDecision({
      orgId: input.orgId,
      decisionId: row.id,
      expectedApprovalStatuses: ['pending', 'approved'],
      expectedStates: ['accepted', 'authorized'],
      patch: {
        approval_status: 'expired',
        error: combinedReason,
        result: nextResult,
        updated_at: now,
      },
    });

    if (!updated) continue;

    invalidated.push({
      decision_id: row.id,
      previous_state: current.state,
      state: freshness.state,
      code: freshness.code,
      reason: combinedReason,
    });

    if (row.agent_employee_id) {
      await emitChannelNotification(
        {
          orgId: input.orgId,
          employeeId: row.agent_employee_id,
          kind: 'approval.resolved',
          sourceKind: 'external_decision',
          sourceId: row.id,
          actorUserId: input.actorUserId ?? null,
          payload: {
            decision_id: row.id,
            state: freshness.state,
            code: freshness.code,
            reason: combinedReason,
            disclosure: EXTERNAL_DECISION_DISCLOSURE,
          },
          idempotencyKey: `external_decision:${row.id}:${freshness.state}:${freshness.code}`,
        },
        deps,
      );
    }
  }

  return {
    ok: true,
    checked_count: checkedCount,
    invalidated_count: invalidated.length,
    invalidated,
  };
}

// ─── State 3: Reported ────────────────────────────────────────────────────────

export type ReportExternalOutcomeResult =
  | {
      ok: true;
      replayed: boolean;
      state: 'reported';
      verified: false;
      decision: ExternalDecisionView;
    }
  | {
      ok: false;
      code:
        | 'VALIDATION_ERROR'
        | 'DECISION_NOT_FOUND'
        | 'FORBIDDEN'
        | 'NOT_AUTHORIZED'
        | 'DECISION_INVALIDATED'
        | 'DECISION_EXPIRED'
        | 'ALREADY_REPORTED'
        | 'ALREADY_VERIFIED'
        | ExternalDecisionDriftCode
        | 'CONFLICT';
      state?: ExternalDecisionState;
      reason: string;
      decision?: ExternalDecisionView;
    };

export async function reportExternalDecisionOutcome(
  input: {
    orgId: string;
    employeeId: string;
    employeeSlug?: string;
    requireLiveSnapshot?: boolean;
    replayOnly?: string;
    report: ReportExternalOutcomeInput | Record<string, unknown>;
  },
  deps?: ExternalDecisionDeps,
): Promise<ReportExternalOutcomeResult> {
  const parsed = ReportExternalOutcomeSchema.safeParse(input.report);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      reason: firstIssue ? `${firstIssue.path.join('.') || 'input'}: ${firstIssue.message}` : 'Invalid outcome payload',
    };
  }

  const data = parsed.data;
  const store = getStore(deps);
  const row = await store.getById(input.orgId, data.decision_id);
  if (!row) {
    return {
      ok: false,
      code: 'DECISION_NOT_FOUND',
      reason: 'External decision not found.',
    };
  }

  if (row.org_id !== input.orgId || row.agent_employee_id !== input.employeeId) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      reason: 'Only the employee that requested this external decision may report its outcome.',
    };
  }

  const params = extractParams(row);
  const current = extractResult(row, params);
  const currentView = toExternalDecisionView(row);

  if (input.replayOnly && (current.state !== 'reported' || !data.idempotency_key
    || current.report_idempotency_key !== data.idempotency_key)) {
    return { ok: false, code: 'FORBIDDEN', reason: input.replayOnly };
  }

  // Idempotent replay for an already-reported decision.
  if (current.state === 'reported') {
    const sameIdempotencyKey =
      Boolean(data.idempotency_key)
      && Boolean(current.report_idempotency_key)
      && data.idempotency_key === current.report_idempotency_key;
    const sameExternalId =
      !data.idempotency_key
      && Boolean(data.external_id)
      && Boolean(current.external_id)
      && data.external_id === current.external_id
      && data.outcome_status === current.outcome_status;

    if (sameIdempotencyKey || sameExternalId) {
      return {
        ok: true,
        replayed: true,
        state: 'reported',
        verified: false,
        decision: currentView,
      };
    }

    return {
      ok: false,
      code: 'ALREADY_REPORTED',
      state: 'reported',
      reason: 'An outcome has already been reported for this external decision.',
      decision: currentView,
    };
  }

  if (current.state === 'verified') {
    return {
      ok: false,
      code: 'ALREADY_VERIFIED',
      state: 'verified',
      reason: 'External decision has already been verified and can no longer be reported.',
      decision: currentView,
    };
  }

  if (current.state === 'invalidated') {
    return {
      ok: false,
      code: 'DECISION_INVALIDATED',
      state: 'invalidated',
      reason: current.invalidation_reason || 'External decision was invalidated due to upstream changes.',
      decision: currentView,
    };
  }

  if (current.state === 'expired') {
    return {
      ok: false,
      code: 'DECISION_EXPIRED',
      state: 'expired',
      reason: current.invalidation_reason || 'External decision has expired.',
      decision: currentView,
    };
  }

  if (current.state !== 'authorized' || row.approval_status !== 'approved') {
    return {
      ok: false,
      code: 'NOT_AUTHORIZED',
      state: current.state,
      reason:
        current.state === 'rejected'
          ? 'External decision was rejected and cannot be reported.'
          : 'External decision has not been authorized by a reviewer yet.',
      decision: currentView,
    };
  }

  const now = deps?.now?.() ?? new Date();
  const nowIso = now.toISOString();

  let liveSnapshot: ExternalDecisionLiveSnapshot | null | undefined;
  let reportedSnapshotSource: ExternalDecisionSnapshotSource = 'none';
  if (data.live_snapshot !== undefined) {
    liveSnapshot = data.live_snapshot;
    reportedSnapshotSource = 'agent_self_reported';
  } else if (deps?.loadLiveSnapshot) {
    liveSnapshot = await deps.loadLiveSnapshot({
      orgId: input.orgId,
      decisionId: row.id,
      externalSystem: params.external_system,
      externalOperation: params.external_operation,
      pinned: current.pinned,
    });
    reportedSnapshotSource = liveSnapshot ? 'authoritative_snapshot' : 'none';
  }

  const freshness = evaluateExternalDecisionFreshness({
    pinned: current.pinned,
    liveSnapshot,
    requireLiveSnapshot: input.requireLiveSnapshot,
    expiresAt: params.expires_at,
    now,
  });

  if (!freshness.fresh) {
    const staleResult: ExternalDecisionResult = {
      ...current,
      state: freshness.state,
      disclosure: EXTERNAL_DECISION_DISCLOSURE,
      verified: false,
      invalidation_code: freshness.code,
      invalidation_reason: freshness.reason,
      ...(freshness.state === 'invalidated' ? { invalidated_at: nowIso } : { expired_at: nowIso }),
      history: [
        ...current.history,
        {
          state: freshness.state,
          at: nowIso,
          actor: {
            kind: 'agent_employee',
            id: input.employeeId,
            ...(input.employeeSlug ? { slug: input.employeeSlug } : {}),
          },
          code: freshness.code,
          detail: freshness.reason,
        },
      ],
    };

    const invalidatedRow = await store.updateDecision({
      orgId: input.orgId,
      decisionId: row.id,
      expectedApprovalStatuses: ['approved'],
      expectedStates: ['authorized'],
      patch: {
        approval_status: 'expired',
        error: freshness.reason,
        result: staleResult,
        updated_at: now,
      },
    });

    const finalView = toExternalDecisionView(invalidatedRow ?? row);
    return {
      ok: false,
      code: freshness.code,
      state: freshness.state,
      reason: freshness.reason,
      decision: finalView,
    };
  }

  const reportedResult: ExternalDecisionResult = {
    ...current,
    state: 'reported',
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    verified: false,
    reported_at: nowIso,
    reported_by_employee_id: input.employeeId,
    outcome_status: data.outcome_status,
    report_idempotency_key: data.idempotency_key ?? null,
    report_detail: data.detail ?? null,
    reported_snapshot_source: reportedSnapshotSource,
    report_freshness_verification_mode: freshness.verification_mode,
    external_id: data.external_id ?? null,
    external_url: data.external_url ?? null,
    history: [
      ...current.history,
      {
        state: 'reported',
        at: nowIso,
        actor: {
          kind: 'agent_employee',
          id: input.employeeId,
          ...(input.employeeSlug ? { slug: input.employeeSlug } : {}),
        },
        detail: data.detail ?? `Agent reported external outcome: ${data.outcome_status}`,
      },
    ],
  };

  const updated = await store.updateDecision({
    orgId: input.orgId,
    decisionId: row.id,
    expectedApprovalStatuses: ['approved'],
    expectedStates: ['authorized'],
    patch: {
      executed_at: now,
      error: data.outcome_status === 'failed' ? (data.detail ?? 'External action failed') : null,
      result: reportedResult,
      updated_at: now,
    },
  });

  if (!updated) {
    const latest = await store.getById(input.orgId, row.id);
    const latestView = latest ? toExternalDecisionView(latest) : undefined;
    return {
      ok: false,
      code: 'CONFLICT',
      ...(latestView ? { state: latestView.state, decision: latestView } : {}),
      reason: 'External decision state changed concurrently while recording the outcome.',
    };
  }

  return {
    ok: true,
    replayed: false,
    state: 'reported',
    verified: false,
    decision: toExternalDecisionView(updated),
  };
}

// ─── State 4: Verified ────────────────────────────────────────────────────────

export type VerifyExternalOutcomeResult =
  | {
      ok: true;
      replayed: boolean;
      state: 'verified';
      verified: true;
      decision: ExternalDecisionView;
    }
  | {
      ok: false;
      code: 'VALIDATION_ERROR' | 'DECISION_NOT_FOUND' | 'NOT_REPORTED' | 'CONFLICT';
      state?: ExternalDecisionState;
      reason: string;
      decision?: ExternalDecisionView;
    };

export async function verifyExternalDecisionOutcome(
  input: {
    orgId: string;
    decisionId: string;
    verifiedByUserId: string;
    verificationSource: string;
    verificationNote?: string | null;
    externalId?: string | null;
    externalUrl?: string | null;
  },
  deps?: ExternalDecisionDeps,
): Promise<VerifyExternalOutcomeResult> {
  const parsed = VerifyExternalOutcomeSchema.safeParse({
    decision_id: input.decisionId,
    verification_source: input.verificationSource,
    verification_note: input.verificationNote,
    external_id: input.externalId,
    external_url: input.externalUrl,
  });
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      reason: firstIssue ? `${firstIssue.path.join('.') || 'input'}: ${firstIssue.message}` : 'Invalid verification input',
    };
  }

  const data = parsed.data;
  const store = getStore(deps);
  const row = await store.getById(input.orgId, data.decision_id);
  if (!row) {
    return {
      ok: false,
      code: 'DECISION_NOT_FOUND',
      reason: 'External decision not found.',
    };
  }

  const params = extractParams(row);
  const current = extractResult(row, params);
  const currentView = toExternalDecisionView(row);

  if (current.state === 'verified') {
    return {
      ok: true,
      replayed: true,
      state: 'verified',
      verified: true,
      decision: currentView,
    };
  }

  if (current.state !== 'reported') {
    return {
      ok: false,
      code: 'NOT_REPORTED',
      state: current.state,
      reason: `Cannot verify an external decision in "${current.state}" state; the agent must report an outcome first.`,
      decision: currentView,
    };
  }

  const now = deps?.now?.() ?? new Date();
  const nowIso = now.toISOString();

  const verifiedResult: ExternalDecisionResult = {
    ...current,
    state: 'verified',
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    verified: true,
    verified_at: nowIso,
    verified_by_user_id: input.verifiedByUserId,
    verification_source: data.verification_source,
    verification_note: data.verification_note ?? null,
    external_id: data.external_id !== undefined ? data.external_id : (current.external_id ?? null),
    external_url: data.external_url !== undefined ? data.external_url : (current.external_url ?? null),
    history: [
      ...current.history,
      {
        state: 'verified',
        at: nowIso,
        actor: { kind: 'user', id: input.verifiedByUserId },
        detail: data.verification_note ?? `Verified via ${data.verification_source}`,
      },
    ],
  };

  const updated = await store.updateDecision({
    orgId: input.orgId,
    decisionId: row.id,
    expectedApprovalStatuses: ['approved'],
    expectedStates: ['reported'],
    patch: {
      result: verifiedResult,
      updated_at: now,
    },
  });

  if (!updated) {
    const latest = await store.getById(input.orgId, row.id);
    const latestView = latest ? toExternalDecisionView(latest) : undefined;
    return {
      ok: false,
      code: 'CONFLICT',
      ...(latestView ? { state: latestView.state, decision: latestView } : {}),
      reason: 'External decision state changed concurrently while verifying the outcome.',
    };
  }

  return {
    ok: true,
    replayed: false,
    state: 'verified',
    verified: true,
    decision: toExternalDecisionView(updated),
  };
}

// ─── MCP Tool Wrappers & JSON Schemas ─────────────────────────────────────────

export async function requestExternalDecisionTool(
  args: unknown,
  ctx: ToolContext,
  deps?: ExternalDecisionDeps,
): Promise<ToolResult> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return errorResult('request_external_decision requires an object argument.');
  }

  const outcome = await createExternalDecisionProposal(
    {
      orgId: ctx.org_id,
      employeeId: ctx.employee_id,
      employeeSlug: ctx.employee_slug,
      channelEventId: ctx.channel_event_id ?? null,
      runtimeRequestKey: ctx.runtime_request_key ?? null,
      replayOnly: ctx.replayOnly,
      proposal: args as Record<string, unknown>,
    },
    deps,
  );

  if (!outcome.ok) {
    const result = textResult({ ok: false, code: outcome.code, error: outcome.error }, true);
    if (outcome.code === 'MESSAGE_DELIVERY_PENDING') {
      result.structuredContent = { code: outcome.code, retryable: true };
    }
    return result;
  }

  const payload = {
    ok: true,
    decision_id: outcome.decision.decision_id,
    state: outcome.state,
    replayed: outcome.replayed,
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    pinned: outcome.decision.pinned,
    expires_at: outcome.decision.expires_at,
    verified: false,
    message:
      'Decision request accepted and queued for human review. Wait until it is authorized before taking action externally, then call report_external_outcome.',
  };

  return {
    ...textResult(payload),
    structuredContent: payload,
  };
}

export async function reportExternalOutcomeTool(
  args: unknown,
  ctx: ToolContext,
  deps?: ExternalDecisionDeps,
): Promise<ToolResult> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return errorResult('report_external_outcome requires an object argument.');
  }

  const outcome = await reportExternalDecisionOutcome(
    {
      orgId: ctx.org_id,
      employeeId: ctx.employee_id,
      employeeSlug: ctx.employee_slug,
      replayOnly: ctx.replayOnly,
      report: args as Record<string, unknown>,
    },
    deps,
  );

  if (!outcome.ok) {
    const errPayload = {
      ok: false,
      code: outcome.code,
      ...(outcome.state ? { state: outcome.state } : {}),
      error: outcome.reason,
      reason: outcome.reason,
    };
    return {
      ...textResult(errPayload, true),
      structuredContent: errPayload,
    };
  }

  const payload = {
    ok: true,
    decision_id: outcome.decision.decision_id,
    state: outcome.state,
    replayed: outcome.replayed,
    verified: false,
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    outcome_status: outcome.decision.result.outcome_status,
    reported_snapshot_source: outcome.decision.result.reported_snapshot_source ?? 'none',
    external_id: outcome.decision.result.external_id ?? null,
    external_url: outcome.decision.result.external_url ?? null,
    reported_at: outcome.decision.result.reported_at ?? null,
  };

  return {
    ...textResult(payload),
    structuredContent: payload,
  };
}

export type ExternalDecisionToolSchema = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const CALLER_SLUG_PROPERTY = {
  caller_employee_slug: {
    type: 'string',
    description:
      'The slug of the employee making this call. Required on every MCP tool call so Deft can scope identity and permissions.',
  },
};

export const EXTERNAL_DECISION_TOOL_SCHEMAS: ExternalDecisionToolSchema[] = [
  {
    name: 'request_external_decision',
    description:
      'Request a voluntary human decision before taking an action in an external account that Deft does not control. ' +
      'Pin exact target coordinates (target_version, audience_hash, or commit_sha) and an expiry timestamp. ' +
      'Wait until a human reviewer authorizes the decision before acting externally.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CALLER_SLUG_PROPERTY,
        external_system: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Name of the external system where the agent plans to act (for example, github or mailchimp).',
        },
        external_operation: {
          type: 'string',
          minLength: 1,
          maxLength: 160,
          description: 'Specific external operation awaiting review (for example, merge_pull_request or send_campaign).',
        },
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: 1000,
          description: 'Plain-language summary of what the agent intends to do once authorized.',
        },
        target_ref: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Canonical identifier of the external target resource.',
        },
        target_version: {
          type: ['string', 'null'],
          description: 'Pinned asset or revision identifier that must still match at authorization and reporting time.',
        },
        audience_hash: {
          type: ['string', 'null'],
          description: 'Pinned audience digest that must still match before sending or publishing.',
        },
        commit_sha: {
          type: ['string', 'null'],
          description: 'Pinned repository commit SHA that must still match before merging or deploying.',
        },
        pin_target_ref_only: {
          type: 'boolean',
          description:
            'Set to true only when no target_version, audience_hash, or commit_sha exists and target_ref alone is pinned.',
        },
        expires_at: {
          type: 'string',
          description: 'ISO-8601 UTC timestamp between 1 minute and 7 days in the future when this decision expires.',
        },
        idempotency_key: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Optional deterministic key so retries return the existing decision card instead of creating duplicates.',
        },
        task_id: {
          type: ['string', 'null'],
          description: 'Optional related Deft task ID.',
        },
        space_id: {
          type: ['string', 'null'],
          description: 'Optional related Deft space ID.',
        },
        message_id: {
          type: ['string', 'null'],
          description: 'Optional related Deft message ID.',
        },
        metadata: {
          type: 'object',
          description: 'Optional structured context displayed with the review card.',
        },
      },
      required: ['caller_employee_slug', 'external_system', 'external_operation', 'summary', 'target_ref', 'expires_at'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_external_outcome',
    description:
      'Report the external outcome for an authorized decision back to Deft. ' +
      'Outcomes are recorded as agent-reported (unverified) until an operator independently verifies them.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CALLER_SLUG_PROPERTY,
        decision_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'The decision_id returned by request_external_decision.',
        },
        outcome_status: {
          type: 'string',
          enum: ['reported', 'failed', 'cancelled'],
          description: 'Whether the external action completed (reported), failed, or was cancelled.',
        },
        external_id: {
          type: ['string', 'null'],
          description: 'Optional identifier created or updated in the external system.',
        },
        external_url: {
          type: ['string', 'null'],
          description: 'Optional http or https link to the external artifact or receipt.',
        },
        detail: {
          type: ['string', 'null'],
          description: 'Optional plain-language summary of what occurred externally.',
        },
        live_snapshot: {
          type: 'object',
          description: 'Optional live target coordinates checked right before reporting to confirm no drift occurred.',
          properties: {
            target_ref: { type: ['string', 'null'] },
            target_version: { type: ['string', 'null'] },
            audience_hash: { type: ['string', 'null'] },
            commit_sha: { type: ['string', 'null'] },
          },
          additionalProperties: false,
        },
        idempotency_key: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Optional deterministic key so repeated outcome reports replay cleanly without duplicating history.',
        },
      },
      required: ['caller_employee_slug', 'decision_id', 'outcome_status'],
      additionalProperties: false,
    },
  },
];
