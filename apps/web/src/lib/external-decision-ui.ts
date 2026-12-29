export const EXTERNAL_DECISION_DISCLOSURE =
  'This agent agreed to wait for your decision — Deft does not control its external account.' as const;

export const WORK_RECORD_RECONCILIATION_WARNING =
  'Resolve or confirm these external operations before retrying so nothing is sent twice.' as const;

export type ExternalDecisionState =
  | 'accepted'
  | 'authorized'
  | 'reported'
  | 'verified'
  | 'invalidated'
  | 'expired'
  | 'rejected';

export type ExternalDecisionBadgeTone = 'neutral' | 'accent' | 'warning' | 'success' | 'danger';

export interface ExternalDecisionPinnedTarget {
  targetRef: string;
  targetVersion?: string | null;
  audienceHash?: string | null;
  commitSha?: string | null;
}

export interface ExternalDecisionViewModel {
  id: string;
  externalSystem: string;
  externalOperation: string;
  summary: string;
  state: ExternalDecisionState;
  /** The agent that waits for it, and who asked the agent when this person may be told. */
  source: string;
  disclosure?: string | null;
  pinned: ExternalDecisionPinnedTarget;
  expiresAt: string;
  invalidationReason?: string | null;
  externalId?: string | null;
  externalUrl?: string | null;
  reportedAt?: string | null;
  verifiedAt?: string | null;
  verifiedByName?: string | null;
}

export interface ExternalDecisionStateDescription {
  label: string;
  stepIndex: number;
  badgeTone: ExternalDecisionBadgeTone;
  description: string;
}

export type ExternalDecisionStepKey = 'accepted' | 'authorized' | 'reported' | 'verified';
export type ExternalDecisionStepStatus = 'completed' | 'current' | 'upcoming' | 'halted';

export interface ExternalDecisionStep {
  key: ExternalDecisionStepKey;
  label: string;
  status: ExternalDecisionStepStatus;
}

export interface PinnedTargetDetail {
  label: 'Target' | 'Version' | 'Audience' | 'Commit';
  value: string;
}

export type WorkRecordOwnerKind = 'agent' | 'human';

export type WorkRecordExternalOpState =
  | 'pending'
  | 'accepted'
  | 'authorized'
  | 'reported'
  | 'ambiguous'
  | 'unresolved'
  | 'resolved'
  | 'verified'
  | 'cancelled';

export interface WorkRecordSourceRef {
  id: string;
  label: string;
  kind?: string;
  revoked?: boolean;
}

export interface WorkRecordOutputRef {
  id: string;
  label: string;
  kind?: string;
  href?: string | null;
}

export interface WorkRecordExternalOp {
  id: string;
  externalSystem: string;
  externalOperation?: string;
  targetRef: string;
  targetVersion?: string | null;
  commitSha?: string | null;
  state: WorkRecordExternalOpState;
  summary?: string | null;
}

export interface WorkRecordHandoffModel {
  id?: string;
  goal: string;
  status?: string;
  ownerKind: WorkRecordOwnerKind;
  ownerLabel: string;
  permittedSources: WorkRecordSourceRef[];
  revokedSourceIds: string[];
  revokedSourceCount?: number;
  outputs: WorkRecordOutputRef[];
  unresolvedExternalOps: WorkRecordExternalOp[];
}

export interface WorkRecordHandoffSummary {
  unresolvedCount: number;
  requiresReconciliation: boolean;
  warningBanner: string | null;
  revokedCount: number;
}

export interface ExternalDecisionAgentActionInput {
  id: string;
  action?: string;
  params?: Record<string, unknown> | null;
  result?: unknown;
  status?: string | null;
  approval_status?: string | null;
  error?: string | null;
  created_at?: string | null;
  proposer?: string | null;
  employee_name?: string | null;
  requested_by_name?: string | null;
  requested_by_viewer?: boolean;
  /** False when nobody asked for it. */
  asked?: boolean;
}

export interface ApiWorkRecordSource {
  kind: string;
  id: string;
  revision?: string | number | null;
  label?: string | null;
}

export interface ApiWorkRecordOutput {
  kind: string;
  id: string;
  revision?: string | number | null;
  summary?: string | null;
  created_at?: string | null;
}

export interface ApiWorkRecordExternalOp {
  op_id: string;
  external_system: string;
  operation?: string | null;
  target_ref: string;
  target_version?: string | null;
  audience_hash?: string | null;
  commit_sha?: string | null;
  state: string;
  external_id?: string | null;
  detail?: string | null;
  updated_at?: string | null;
}

export interface ApiWorkRecordHandoffEntry {
  revoked_source_ids?: string[] | null;
  revoked_source_count?: number | null;
}

export interface ApiWorkRecord {
  work_record_id: string;
  version?: number;
  goal: string;
  status?: string | null;
  owner_kind: 'employee' | 'human' | string;
  owner_id?: string | null;
  owner_label?: string | null;
  permitted_sources?: ApiWorkRecordSource[] | null;
  outputs?: ApiWorkRecordOutput[] | null;
  unresolved_external_ops?: ApiWorkRecordExternalOp[] | null;
  handoff_history?: ApiWorkRecordHandoffEntry[] | null;
}

const VALID_DECISION_STATES: ReadonlySet<ExternalDecisionState> = new Set([
  'accepted',
  'authorized',
  'reported',
  'verified',
  'invalidated',
  'expired',
  'rejected',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asExternalDecisionState(value: unknown): ExternalDecisionState | null {
  if (typeof value !== 'string') return null;
  return VALID_DECISION_STATES.has(value as ExternalDecisionState)
    ? (value as ExternalDecisionState)
    : null;
}

function normalizeWorkRecordOpState(state: string): WorkRecordExternalOpState {
  switch (state) {
    case 'pending':
    case 'accepted':
    case 'authorized':
    case 'reported':
    case 'ambiguous':
    case 'unresolved':
    case 'resolved':
    case 'verified':
    case 'cancelled':
      return state;
    case 'uncertain':
      return 'ambiguous';
    case 'submitted_unconfirmed':
    default:
      return 'unresolved';
  }
}

function formatWorkRecordStatus(status?: string | null): string | undefined {
  const cleaned = asNonEmptyString(status);
  if (!cleaned) return undefined;
  switch (cleaned) {
    case 'active':
      return 'Active';
    case 'waiting_external':
      return 'Waiting on external';
    case 'completed':
      return 'Completed';
    case 'handed_off':
      return 'Handed off';
    case 'cancelled':
      return 'Cancelled';
    default:
      return cleaned.replaceAll('_', ' ');
  }
}

export function externalDecisionViewModelFromAgentAction(
  action: ExternalDecisionAgentActionInput,
): ExternalDecisionViewModel {
  const params = asRecord(action.params) ?? {};
  const rawResult = asRecord(action.result);
  const decisionWrapper = asRecord(rawResult?.decision);
  const nestedResult = asRecord(decisionWrapper?.result) ?? asRecord(rawResult?.result);
  const resultObj = nestedResult ?? decisionWrapper ?? rawResult;

  const rawState =
    asExternalDecisionState(resultObj?.state) ??
    asExternalDecisionState(decisionWrapper?.state) ??
    asExternalDecisionState(rawResult?.state);

  const actionStatus = asNonEmptyString(action.approval_status) ?? asNonEmptyString(action.status);
  let state: ExternalDecisionState;
  if (rawState && rawState !== 'accepted') {
    state = rawState;
  } else if (actionStatus === 'rejected') {
    state = 'rejected';
  } else if (actionStatus === 'expired') {
    state = 'expired';
  } else if (actionStatus === 'approved') {
    state = 'authorized';
  } else {
    state = rawState ?? 'accepted';
  }

  const pinnedObj =
    asRecord(resultObj?.pinned) ??
    asRecord(decisionWrapper?.pinned) ??
    asRecord(rawResult?.pinned);

  const targetRef =
    asNonEmptyString(pinnedObj?.target_ref) ??
    asNonEmptyString(pinnedObj?.targetRef) ??
    asNonEmptyString(params.target_ref) ??
    asNonEmptyString(params.targetRef) ??
    'Unspecified target';

  const targetVersion =
    asNonEmptyString(pinnedObj?.target_version) ??
    asNonEmptyString(pinnedObj?.targetVersion) ??
    asNonEmptyString(params.target_version) ??
    asNonEmptyString(params.targetVersion);

  const audienceHash =
    asNonEmptyString(pinnedObj?.audience_hash) ??
    asNonEmptyString(pinnedObj?.audienceHash) ??
    asNonEmptyString(params.audience_hash) ??
    asNonEmptyString(params.audienceHash);

  const commitSha =
    asNonEmptyString(pinnedObj?.commit_sha) ??
    asNonEmptyString(pinnedObj?.commitSha) ??
    asNonEmptyString(params.commit_sha) ??
    asNonEmptyString(params.commitSha);

  const externalSystem =
    asNonEmptyString(params.external_system) ??
    asNonEmptyString(params.externalSystem) ??
    asNonEmptyString(decisionWrapper?.external_system) ??
    asNonEmptyString(rawResult?.external_system) ??
    'External system';

  const externalOperation =
    asNonEmptyString(params.external_operation) ??
    asNonEmptyString(params.externalOperation) ??
    asNonEmptyString(decisionWrapper?.external_operation) ??
    asNonEmptyString(rawResult?.external_operation) ??
    'external_action';

  const summary =
    asNonEmptyString(params.summary) ??
    asNonEmptyString(decisionWrapper?.summary) ??
    asNonEmptyString(rawResult?.summary) ??
    'External action decision';

  const expiresAt =
    asNonEmptyString(resultObj?.expires_at) ??
    asNonEmptyString(decisionWrapper?.expires_at) ??
    asNonEmptyString(rawResult?.expires_at) ??
    asNonEmptyString(params.expires_at) ??
    asNonEmptyString(params.expiresAt) ??
    asNonEmptyString(action.created_at) ??
    '';

  const invalidationReason =
    asNonEmptyString(resultObj?.invalidation_reason) ??
    asNonEmptyString(resultObj?.rejection_reason) ??
    asNonEmptyString(action.error);

  const externalId =
    asNonEmptyString(resultObj?.external_id) ?? asNonEmptyString(resultObj?.externalId);
  const externalUrl =
    asNonEmptyString(resultObj?.external_url) ?? asNonEmptyString(resultObj?.externalUrl);
  const reportedAt =
    asNonEmptyString(resultObj?.reported_at) ?? asNonEmptyString(resultObj?.reportedAt);
  const verifiedAt =
    asNonEmptyString(resultObj?.verified_at) ?? asNonEmptyString(resultObj?.verifiedAt);
  const verifiedByName =
    asNonEmptyString(resultObj?.verified_by_name) ?? asNonEmptyString(resultObj?.verifiedByName);
  const askedBy = action.asked === false ? null : action.requested_by_viewer ? 'you' : asNonEmptyString(action.requested_by_name);

  return {
    id: action.id,
    externalSystem,
    externalOperation,
    summary,
    state,
    source: `Proposed by ${asNonEmptyString(action.employee_name) ?? 'Connected agent'}${askedBy ? `, asked by ${askedBy}` : ''}`,
    // Always pin the trusted disclosure copy — never allow untrusted params/result to override it.
    disclosure: EXTERNAL_DECISION_DISCLOSURE,
    pinned: {
      targetRef,
      targetVersion,
      audienceHash,
      commitSha,
    },
    expiresAt,
    invalidationReason,
    externalId,
    externalUrl,
    reportedAt,
    verifiedAt,
    verifiedByName,
  };
}

export function workRecordHandoffModelFromApi(record: ApiWorkRecord): WorkRecordHandoffModel {
  const revokedIds = new Set<string>();
  let redactedRevokedCount = 0;
  for (const entry of record.handoff_history ?? []) {
    const ids = entry?.revoked_source_ids ?? [];
    for (const id of ids) {
      const cleaned = asNonEmptyString(id);
      if (cleaned) revokedIds.add(cleaned);
    }
    if (ids.length === 0 && typeof entry?.revoked_source_count === 'number' && entry.revoked_source_count > 0) {
      redactedRevokedCount += entry.revoked_source_count;
    }
  }

  const ownerKind: WorkRecordOwnerKind = record.owner_kind === 'human' ? 'human' : 'agent';
  const ownerLabel =
    asNonEmptyString(record.owner_label) ??
    (ownerKind === 'agent' ? 'Agent employee' : 'Member');

  return {
    id: record.work_record_id,
    goal: asNonEmptyString(record.goal) ?? 'Work record',
    status: formatWorkRecordStatus(record.status),
    ownerKind,
    ownerLabel,
    permittedSources: (record.permitted_sources ?? []).map((source) => ({
      id: source.id,
      label: asNonEmptyString(source.label) ?? `${source.kind}:${source.id}`,
      kind: source.kind,
      revoked: revokedIds.has(source.id),
    })),
    revokedSourceIds: [...revokedIds],
    revokedSourceCount: Math.max(revokedIds.size, redactedRevokedCount),
    outputs: (record.outputs ?? []).map((output) => ({
      id: output.id,
      label: asNonEmptyString(output.summary) ?? `${output.kind}:${output.id}`,
      kind: output.kind,
    })),
    unresolvedExternalOps: (record.unresolved_external_ops ?? []).map((op) => ({
      id: op.op_id,
      externalSystem: asNonEmptyString(op.external_system) ?? 'External system',
      externalOperation: asNonEmptyString(op.operation) ?? undefined,
      targetRef: asNonEmptyString(op.target_ref) ?? 'Unspecified target',
      targetVersion: asNonEmptyString(op.target_version),
      commitSha: asNonEmptyString(op.commit_sha),
      state: normalizeWorkRecordOpState(op.state),
      summary: asNonEmptyString(op.detail),
    })),
  };
}

const ORDERED_STAGES: ReadonlyArray<{ key: ExternalDecisionStepKey; label: string }> = [
  { key: 'accepted', label: 'Requested' },
  { key: 'authorized', label: 'Authorized' },
  { key: 'reported', label: 'Reported' },
  { key: 'verified', label: 'Verified' },
];

const RESOLVED_OP_STATES: ReadonlySet<WorkRecordExternalOpState> = new Set([
  'resolved',
  'verified',
  'cancelled',
]);

export function describeExternalDecisionState(
  state: ExternalDecisionState,
): ExternalDecisionStateDescription {
  switch (state) {
    case 'accepted':
      return {
        label: 'Waiting for a decision',
        stepIndex: 0,
        badgeTone: 'neutral',
        description:
          'The agent waits for a decision before it does this.',
      };
    case 'authorized':
      return {
        label: 'Authorized',
        stepIndex: 1,
        badgeTone: 'accent',
        description:
          'Authorized by a person for these exact pinned details; waiting for the agent to report completion.',
      };
    case 'reported':
      return {
        label: 'Reported',
        stepIndex: 2,
        badgeTone: 'warning',
        description:
          'The agent reported that the external action ran; an operator has not independently verified the result yet.',
      };
    case 'verified':
      return {
        label: 'Verified',
        stepIndex: 3,
        badgeTone: 'success',
        description:
          'An operator independently verified that the external outcome matches the authorized decision.',
      };
    case 'invalidated':
      return {
        label: 'Invalidated',
        stepIndex: -1,
        badgeTone: 'danger',
        description:
          'The pinned target version, audience, or commit changed. A fresh decision is required.',
      };
    case 'expired':
      return {
        label: 'Expired',
        stepIndex: -1,
        badgeTone: 'warning',
        description:
          'The decision window expired before the action completed. A fresh decision is required.',
      };
    case 'rejected':
      return {
        label: 'Rejected',
        stepIndex: -1,
        badgeTone: 'danger',
        description: 'Declined by a person. The agent should not perform this external action.',
      };
  }
}

export function buildExternalDecisionStepper(
  state: ExternalDecisionState,
): ExternalDecisionStep[] {
  const { stepIndex } = describeExternalDecisionState(state);

  if (stepIndex === -1) {
    return ORDERED_STAGES.map((stage, index) => ({
      ...stage,
      status: index === 0 ? 'completed' : index === 1 ? 'halted' : 'upcoming',
    }));
  }

  if (state === 'verified') {
    return ORDERED_STAGES.map((stage) => ({
      ...stage,
      status: 'completed',
    }));
  }

  return ORDERED_STAGES.map((stage, index) => ({
    ...stage,
    status: index < stepIndex ? 'completed' : index === stepIndex ? 'current' : 'upcoming',
  }));
}

export function formatPinnedTargetDetails(
  pinned: ExternalDecisionPinnedTarget,
): PinnedTargetDetail[] {
  const details: PinnedTargetDetail[] = [];

  const target = pinned.targetRef?.trim();
  if (target) {
    details.push({ label: 'Target', value: target });
  }

  const version = pinned.targetVersion?.trim();
  if (version) {
    details.push({ label: 'Version', value: version });
  }

  const audience = pinned.audienceHash?.trim();
  if (audience) {
    details.push({ label: 'Audience', value: audience });
  }

  const commit = pinned.commitSha?.trim();
  if (commit) {
    details.push({ label: 'Commit', value: commit });
  }

  return details;
}

export function isExternalOpUnresolved(op: Pick<WorkRecordExternalOp, 'state'>): boolean {
  return !RESOLVED_OP_STATES.has(op.state);
}

export function summarizeWorkRecordHandoff(
  record: WorkRecordHandoffModel,
): WorkRecordHandoffSummary {
  const unresolvedCount = record.unresolvedExternalOps.filter(isExternalOpUnresolved).length;
  const requiresReconciliation = unresolvedCount > 0;

  const revokedIds = new Set<string>();
  for (const id of record.revokedSourceIds) {
    const trimmed = id.trim();
    if (trimmed) revokedIds.add(trimmed);
  }
  for (const source of record.permittedSources) {
    if (source.revoked && source.id.trim()) {
      revokedIds.add(source.id.trim());
    }
  }

  return {
    unresolvedCount,
    requiresReconciliation,
    warningBanner: requiresReconciliation ? WORK_RECORD_RECONCILIATION_WARNING : null,
    revokedCount: Math.max(revokedIds.size, record.revokedSourceCount ?? 0),
  };
}
