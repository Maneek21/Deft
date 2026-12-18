'use client';

import type { CSSProperties } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ExternalLink,
  FileOutput,
  KeyRound,
  User,
} from 'lucide-react';
import { Callout } from './controls/callout';
import {
  isExternalOpUnresolved,
  summarizeWorkRecordHandoff,
  type WorkRecordExternalOpState,
  type WorkRecordHandoffModel,
} from '@/lib/external-decision-ui';

export interface WorkRecordHandoffPanelProps {
  record: WorkRecordHandoffModel;
  onTakeover?: () => void;
  onReconcileOp?: (opId: string, state: 'resolved' | 'cancelled') => void;
  busy?: boolean;
  className?: string;
}

const SUCCESS_OP_BADGE_STYLE: CSSProperties = {
  background: 'var(--success-container)',
  color: 'var(--success)',
  borderColor: 'var(--ghost-border)',
};

const NEUTRAL_OP_BADGE_STYLE: CSSProperties = {
  background: 'var(--surface-container-high)',
  color: 'var(--on-surface-variant)',
  borderColor: 'var(--ghost-border)',
};

const DANGER_OP_BADGE_STYLE: CSSProperties = {
  background: 'var(--danger-subtle)',
  color: 'var(--danger)',
  borderColor: 'var(--danger)',
};

const WARNING_OP_BADGE_STYLE: CSSProperties = {
  background: 'var(--warning-subtle)',
  color: 'var(--warning)',
  borderColor: 'var(--warning)',
};

function opStateStyle(state: WorkRecordExternalOpState): CSSProperties {
  if (state === 'resolved' || state === 'verified') return SUCCESS_OP_BADGE_STYLE;
  if (state === 'cancelled') return NEUTRAL_OP_BADGE_STYLE;
  if (state === 'ambiguous' || state === 'unresolved') return DANGER_OP_BADGE_STYLE;
  return WARNING_OP_BADGE_STYLE;
}

function formatOpStateLabel(state: WorkRecordExternalOpState): string {
  switch (state) {
    case 'pending':
      return 'Pending';
    case 'accepted':
      return 'Accepted';
    case 'authorized':
      return 'Authorized';
    case 'reported':
      return 'Reported';
    case 'ambiguous':
      return 'Needs confirmation';
    case 'unresolved':
      return 'Unresolved';
    case 'resolved':
      return 'Resolved';
    case 'verified':
      return 'Verified';
    case 'cancelled':
      return 'Cancelled';
  }
}

function isSafeHref(raw?: string | null): raw is string {
  if (!raw) return false;
  if (raw.startsWith('/')) return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function WorkRecordHandoffPanel({
  record,
  onTakeover,
  onReconcileOp,
  busy = false,
  className = '',
}: WorkRecordHandoffPanelProps) {
  const summary = summarizeWorkRecordHandoff(record);
  const revokedSet = new Set(record.revokedSourceIds.map((id) => id.trim()).filter(Boolean));
  const statusLabel =
    record.status?.trim() ||
    (summary.requiresReconciliation ? 'Reconciliation required' : 'Ready for handoff');

  const statusBadgeStyle: CSSProperties = summary.requiresReconciliation
    ? {
        background: 'var(--warning-subtle)',
        color: 'var(--warning)',
        borderColor: 'var(--status-review-fg)',
      }
    : {
        background: 'var(--success-container)',
        color: 'var(--success)',
        borderColor: 'var(--ghost-border)',
      };

  const ownerBadgeStyle: CSSProperties =
    record.ownerKind === 'agent'
      ? {
          background: 'var(--accent-subtle)',
          color: 'var(--accent)',
          borderColor: 'var(--primary-container)',
        }
      : {
          background: 'var(--status-neutral-bg)',
          color: 'var(--on-surface)',
          borderColor: 'var(--ghost-border)',
        };

  return (
    <section
      aria-label="Work record handoff"
      className={`rounded-[var(--radius-xl)] border p-4 ${className}`.trim()}
      style={{
        background: 'var(--surface-container)',
        color: 'var(--on-surface)',
        borderColor: 'var(--ghost-border)',
      }}
      data-work-record-handoff={record.id ?? 'work-record'}
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium"
              style={ownerBadgeStyle}
            >
              {record.ownerKind === 'agent' ? (
                <Bot size={13} aria-hidden="true" />
              ) : (
                <User size={13} aria-hidden="true" />
              )}
              <span>
                {record.ownerKind === 'agent' ? 'Agent' : 'Human'}: {record.ownerLabel}
              </span>
            </span>
            <span
              className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium"
              style={statusBadgeStyle}
            >
              {statusLabel}
            </span>
          </div>
          <h3 className="mt-2 text-sm font-semibold leading-5 break-words">{record.goal}</h3>
        </div>
      </header>

      <div className="mt-4 space-y-4">
        <section aria-label="Unresolved external operations">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
              External operations ({summary.unresolvedCount} unresolved)
            </h4>
          </div>

          {summary.requiresReconciliation && summary.warningBanner && (
            <div className="mt-2" data-reconciliation-warning="">
              <Callout tone="warn" urgent icon={<AlertTriangle size={16} aria-hidden="true" />}>
                <p className="font-medium leading-5">{summary.warningBanner}</p>
              </Callout>
            </div>
          )}

          {record.unresolvedExternalOps.length === 0 ? (
            <p
              className="mt-2 flex items-center gap-1.5 text-xs"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              <CheckCircle2 size={14} aria-hidden="true" style={{ color: 'var(--success)' }} />
              <span>No unresolved external operations on this work record.</span>
            </p>
          ) : (
            <ul className="mt-2.5 space-y-2">
              {record.unresolvedExternalOps.map((op) => {
                const unresolved = isExternalOpUnresolved(op);
                return (
                  <li
                    key={op.id}
                    className="rounded-[var(--radius-md)] border p-3 text-xs"
                    style={{
                      background: 'var(--surface-container-low)',
                      borderColor: 'var(--ghost-border)',
                    }}
                    data-external-op={op.id}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 font-medium">
                          <span>{op.externalSystem}</span>
                          {op.externalOperation && (
                            <>
                              <span aria-hidden="true" style={{ color: 'var(--on-surface-variant)' }}>
                                ·
                              </span>
                              <code className="font-mono text-xs">{op.externalOperation}</code>
                            </>
                          )}
                        </div>
                        {op.summary && (
                          <p className="mt-0.5 break-words" style={{ color: 'var(--on-surface-variant)' }}>
                            {op.summary}
                          </p>
                        )}
                        <dl className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
                          <div className="min-w-0">
                            <dt className="inline" style={{ color: 'var(--on-surface-variant)' }}>
                              Target:{' '}
                            </dt>
                            <dd className="inline font-mono break-words">{op.targetRef}</dd>
                          </div>
                          {op.targetVersion && (
                            <div className="min-w-0">
                              <dt className="inline" style={{ color: 'var(--on-surface-variant)' }}>
                                Version:{' '}
                              </dt>
                              <dd className="inline font-mono break-words">{op.targetVersion}</dd>
                            </div>
                          )}
                          {op.commitSha && (
                            <div className="min-w-0">
                              <dt className="inline" style={{ color: 'var(--on-surface-variant)' }}>
                                Commit:{' '}
                              </dt>
                              <dd className="inline font-mono break-words">{op.commitSha}</dd>
                            </div>
                          )}
                        </dl>
                      </div>
                      <span
                        className="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium"
                        style={opStateStyle(op.state)}
                      >
                        {formatOpStateLabel(op.state)}
                      </span>
                    </div>

                    {unresolved && (
                      <div className="mt-2.5 flex flex-wrap justify-end gap-2">
                        <button
                          type="button"
                          className="deft-btn deft-btn-secondary deft-btn-sm"
                          disabled={busy || !onReconcileOp}
                          aria-busy={busy || undefined}
                          onClick={() => onReconcileOp?.(op.id, 'cancelled')}
                        >
                          Cancel operation
                        </button>
                        <button
                          type="button"
                          className="deft-btn deft-btn-primary deft-btn-sm"
                          disabled={busy || !onReconcileOp}
                          aria-busy={busy || undefined}
                          onClick={() => onReconcileOp?.(op.id, 'resolved')}
                        >
                          Mark resolved
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-label="Permitted sources">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
              <KeyRound size={13} aria-hidden="true" />
              <span>Permitted sources ({record.permittedSources.length})</span>
            </h4>
            {summary.revokedCount > 0 && (
              <span
                className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium"
                style={{
                  background: 'var(--warning-subtle)',
                  color: 'var(--warning)',
                  borderColor: 'var(--ghost-border)',
                }}
                data-revoked-sources-notice=""
              >
                {summary.revokedCount} revoked on handoff
              </span>
            )}
          </div>

          {record.permittedSources.length === 0 ? (
            <p className="mt-1.5 text-xs" style={{ color: 'var(--on-surface-variant)' }}>
              No sources attached to this work record.
            </p>
          ) : (
            <ul className="mt-2 flex flex-wrap gap-2">
              {record.permittedSources.map((source) => {
                const isRevoked = Boolean(source.revoked || revokedSet.has(source.id));
                return (
                  <li
                    key={source.id}
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 py-1 text-xs"
                    style={{
                      background: isRevoked
                        ? 'var(--status-neutral-bg)'
                        : 'var(--surface-container-low)',
                      color: isRevoked ? 'var(--on-surface-variant)' : 'var(--on-surface)',
                      borderColor: 'var(--ghost-border)',
                    }}
                  >
                    <span className={isRevoked ? 'line-through' : undefined}>{source.label}</span>
                    {source.kind && (
                      <span style={{ color: 'var(--on-surface-variant)' }}>({source.kind})</span>
                    )}
                    {isRevoked && (
                      <span className="font-medium" style={{ color: 'var(--warning)' }}>
                        Revoked
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-label="Produced outputs">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
            <FileOutput size={13} aria-hidden="true" />
            <span>Produced outputs ({record.outputs.length})</span>
          </h4>
          {record.outputs.length === 0 ? (
            <p className="mt-1.5 text-xs" style={{ color: 'var(--on-surface-variant)' }}>
              No outputs recorded yet.
            </p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {record.outputs.map((output) => {
                const href = isSafeHref(output.href) ? output.href : null;
                return (
                  <li
                    key={output.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-xs"
                    style={{
                      background: 'var(--surface-container-low)',
                      borderColor: 'var(--ghost-border)',
                    }}
                  >
                    <div className="min-w-0 flex-1 break-words">
                      <span className="font-medium">{output.label}</span>
                      {output.kind && (
                        <span className="ml-1.5" style={{ color: 'var(--on-surface-variant)' }}>
                          · {output.kind}
                        </span>
                      )}
                    </div>
                    {href && (
                      <a
                        href={href}
                        target={href.startsWith('http') ? '_blank' : undefined}
                        rel={href.startsWith('http') ? 'noopener noreferrer' : undefined}
                        className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
                        style={{ color: 'var(--accent)' }}
                      >
                        <span>Open</span>
                        <ExternalLink size={12} aria-hidden="true" />
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <footer
        className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t pt-3"
        style={{ borderColor: 'var(--ghost-border)' }}
      >
        <p className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>
          {summary.requiresReconciliation
            ? 'Reconcile pending external operations before retrying automated steps.'
            : 'All external operations are reconciled for handoff.'}
        </p>
        <button
          type="button"
          className="deft-btn deft-btn-primary deft-btn-sm"
          disabled={busy || !onTakeover}
          aria-busy={busy || undefined}
          onClick={onTakeover}
        >
          {record.ownerKind === 'agent' ? 'Take over work' : 'Reassign work'}
        </button>
      </footer>
    </section>
  );
}
