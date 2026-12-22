'use client';

import type { CSSProperties } from 'react';
import {
  CheckCircle2,
  Circle,
  Clock3,
  ExternalLink,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { Callout } from './controls/callout';
import {
  EXTERNAL_DECISION_DISCLOSURE,
  buildExternalDecisionStepper,
  describeExternalDecisionState,
  formatPinnedTargetDetails,
  type ExternalDecisionBadgeTone,
  type ExternalDecisionStepStatus,
  type ExternalDecisionViewModel,
} from '@/lib/external-decision-ui';

/** A handler left out is something this person may not do: its button is not shown. */
export interface ExternalDecisionCardProps {
  decision: ExternalDecisionViewModel;
  onAuthorize?: (decisionId: string) => void;
  onReject?: (decisionId: string) => void;
  onVerify?: (decisionId: string) => void;
  busy?: boolean;
  className?: string;
}

const BADGE_TONE_STYLES: Record<ExternalDecisionBadgeTone, CSSProperties> = {
  neutral: {
    background: 'var(--status-neutral-bg)',
    color: 'var(--status-neutral-fg)',
    borderColor: 'var(--ghost-border)',
  },
  accent: {
    background: 'var(--accent-subtle)',
    color: 'var(--accent)',
    borderColor: 'var(--primary-container)',
  },
  warning: {
    background: 'var(--warning-subtle)',
    color: 'var(--warning)',
    borderColor: 'var(--status-review-fg)',
  },
  success: {
    background: 'var(--success-container)',
    color: 'var(--success)',
    borderColor: 'var(--status-done-fg)',
  },
  danger: {
    background: 'var(--danger-subtle)',
    color: 'var(--danger)',
    borderColor: 'var(--status-blocked-fg)',
  },
};

function stepContainerStyle(status: ExternalDecisionStepStatus): CSSProperties {
  switch (status) {
    case 'completed':
      return {
        background: 'var(--success-container)',
        color: 'var(--success)',
        borderColor: 'var(--ghost-border)',
      };
    case 'current':
      return {
        background: 'var(--accent-subtle)',
        color: 'var(--accent)',
        borderColor: 'var(--primary-container)',
      };
    case 'halted':
      return {
        background: 'var(--danger-subtle)',
        color: 'var(--danger)',
        borderColor: 'var(--status-blocked-fg)',
      };
    case 'upcoming':
      return {
        background: 'var(--surface-container-low)',
        color: 'var(--on-surface-variant)',
        borderColor: 'var(--ghost-border)',
      };
  }
}

function StepIcon({ status }: { status: ExternalDecisionStepStatus }) {
  switch (status) {
    case 'completed':
      return <CheckCircle2 size={14} aria-hidden="true" className="shrink-0" />;
    case 'current':
      return <Clock3 size={14} aria-hidden="true" className="shrink-0" />;
    case 'halted':
      return <XCircle size={14} aria-hidden="true" className="shrink-0" />;
    case 'upcoming':
      return <Circle size={14} aria-hidden="true" className="shrink-0" />;
  }
}

function isSafeExternalUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatTimestamp(value?: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function ExternalDecisionCard({
  decision,
  onAuthorize,
  onReject,
  onVerify,
  busy = false,
  className = '',
}: ExternalDecisionCardProps) {
  const stateInfo = describeExternalDecisionState(decision.state);
  const steps = buildExternalDecisionStepper(decision.state);
  const pinnedDetails = formatPinnedTargetDetails(decision.pinned);
  const expiresLabel = formatTimestamp(decision.expiresAt) ?? decision.expiresAt;
  const reportedLabel = formatTimestamp(decision.reportedAt);
  const verifiedLabel = formatTimestamp(decision.verifiedAt);
  const safeExternalUrl = isSafeExternalUrl(decision.externalUrl) ? decision.externalUrl : null;
  const showExternalReference = decision.state === 'reported' || decision.state === 'verified';
  const showStaleWarning = decision.state === 'invalidated' || decision.state === 'expired';

  return (
    <article
      className={`rounded-[var(--radius-xl)] border p-4 ${className}`.trim()}
      style={{
        background: 'var(--surface-container)',
        color: 'var(--on-surface)',
        borderColor: 'var(--ghost-border)',
      }}
      data-external-decision-card={decision.id}
      data-decision-state={decision.state}
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div
            className="flex flex-wrap items-center gap-1.5 text-xs font-medium"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            <span>{decision.externalSystem}</span>
            <span aria-hidden="true">·</span>
            <code className="font-mono text-xs">{decision.externalOperation}</code>
          </div>
          <h3 className="mt-1 text-sm font-semibold leading-5 break-words">{decision.summary}</h3>
          <p className="mt-0.5 text-xs leading-4 break-words [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {decision.source}
          </p>
        </div>
        <span
          className="inline-flex shrink-0 items-center rounded-full border px-2.5 py-0.5 text-xs font-medium"
          style={BADGE_TONE_STYLES[stateInfo.badgeTone]}
        >
          {stateInfo.label}
        </span>
      </header>

      <section aria-label="Decision lifecycle progress" className="mt-3.5">
        <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {steps.map((step, index) => (
            <li
              key={step.key}
              className="flex items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 py-1.5 text-xs font-medium"
              style={stepContainerStyle(step.status)}
              aria-current={step.status === 'current' ? 'step' : undefined}
              data-step-key={step.key}
              data-step-status={step.status}
            >
              <StepIcon status={step.status} />
              <span className="truncate">
                {index + 1}. {step.label}
              </span>
            </li>
          ))}
        </ol>
        <p className="mt-2 text-xs leading-5" style={{ color: 'var(--on-surface-variant)' }}>
          {stateInfo.description}
        </p>
      </section>

      <div className="mt-3" data-external-decision-disclosure="">
        <Callout tone="info" icon={<ShieldAlert size={16} aria-hidden="true" />}>
          <p className="leading-5">{EXTERNAL_DECISION_DISCLOSURE}</p>
        </Callout>
      </div>

      {showStaleWarning && (
        <div className="mt-3" data-external-decision-stale="">
          <Callout tone={decision.state === 'invalidated' ? 'error' : 'warn'} urgent>
            <p className="font-medium leading-5">
              {decision.state === 'invalidated'
                ? 'This decision is no longer valid — a fresh decision is required.'
                : 'This decision expired — a fresh decision is required.'}
            </p>
            <p className="mt-1 text-xs leading-5" style={{ color: 'var(--on-surface-variant)' }}>
              {decision.invalidationReason?.trim()
                ? decision.invalidationReason
                : 'The target version, audience, commit, or expiry window changed before the action ran.'}
            </p>
          </Callout>
        </div>
      )}

      <dl
        className="mt-3.5 grid gap-2 rounded-[var(--radius-md)] border p-3 text-xs sm:grid-cols-2"
        style={{
          background: 'var(--surface-container-low)',
          borderColor: 'var(--ghost-border)',
        }}
      >
        {pinnedDetails.map((item) => (
          <div key={item.label} className="min-w-0">
            <dt className="font-medium" style={{ color: 'var(--on-surface-variant)' }}>
              {item.label}
            </dt>
            <dd className="mt-0.5 font-mono break-words [overflow-wrap:anywhere]">{item.value}</dd>
          </div>
        ))}
        <div className="min-w-0">
          <dt className="font-medium" style={{ color: 'var(--on-surface-variant)' }}>
            Expires
          </dt>
          <dd className="mt-0.5 break-words">{expiresLabel}</dd>
        </div>
      </dl>

      {showExternalReference && (decision.externalId || safeExternalUrl || reportedLabel || verifiedLabel) && (
        <section
          aria-label="External outcome reference"
          className="mt-3 rounded-[var(--radius-md)] border p-3 text-xs"
          style={{
            background: 'var(--surface-container-low)',
            borderColor: 'var(--ghost-border)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              {decision.externalId && (
                <p className="break-words">
                  <span style={{ color: 'var(--on-surface-variant)' }}>External reference: </span>
                  <code className="font-mono font-medium">{decision.externalId}</code>
                </p>
              )}
              {reportedLabel && (
                <p className="mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
                  Reported by agent on {reportedLabel}
                </p>
              )}
              {decision.state === 'verified' && (
                <p className="mt-0.5 flex items-center gap-1" style={{ color: 'var(--success)' }}>
                  <ShieldCheck size={14} aria-hidden="true" className="shrink-0" />
                  <span>
                    Verified{decision.verifiedByName ? ` by ${decision.verifiedByName}` : ''}
                    {verifiedLabel ? ` on ${verifiedLabel}` : ''}
                  </span>
                </p>
              )}
            </div>
            {safeExternalUrl && (
              <a
                href={safeExternalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
                style={{ color: 'var(--accent)' }}
              >
                <span>Open in {decision.externalSystem}</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
          </div>
        </section>
      )}

      {(decision.state === 'accepted' || (decision.state === 'reported' && onVerify)) && (
        <footer className="mt-4 flex flex-wrap items-center justify-end gap-2">
          {decision.state === 'accepted' && !onReject && !onAuthorize && (
            <p role="status" className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>Waiting for review</p>
          )}
          {decision.state === 'accepted' && onReject && (
            <button
              type="button"
              className="deft-btn deft-btn-secondary deft-btn-sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => onReject(decision.id)}
            >
              Reject
            </button>
          )}
          {decision.state === 'accepted' && onAuthorize && (
            <button
              type="button"
              className="deft-btn deft-btn-primary deft-btn-sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => onAuthorize(decision.id)}
            >
              Authorize
            </button>
          )}
          {decision.state === 'reported' && onVerify && (
            <button
              type="button"
              className="deft-btn deft-btn-primary deft-btn-sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => onVerify(decision.id)}
            >
              Mark Verified
            </button>
          )}
        </footer>
      )}
    </article>
  );
}
