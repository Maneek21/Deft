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
  outputs: WorkRecordOutputRef[];
  unresolvedExternalOps: WorkRecordExternalOp[];
}

export interface WorkRecordHandoffSummary {
  unresolvedCount: number;
  requiresReconciliation: boolean;
  warningBanner: string | null;
  revokedCount: number;
}

const ORDERED_STAGES: ReadonlyArray<{ key: ExternalDecisionStepKey; label: string }> = [
  { key: 'accepted', label: 'Accepted' },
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
        label: 'Accepted',
        stepIndex: 0,
        badgeTone: 'neutral',
        description:
          'Proposed by the agent and waiting for your authorization before running externally.',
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
    revokedCount: revokedIds.size,
  };
}
