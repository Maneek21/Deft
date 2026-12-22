'use client';

import {
  TRUST_READ_ONLY_NOTE,
  isTrustLevel,
  trustLevelLabel,
  type TrustLevel,
} from '@/components/trust-level-control';

const TRUST_ORDER: readonly TrustLevel[] = ['conservative', 'standard', 'autonomous'];

/** Trust levels strictly below `current`, highest first. */
export function lowerTrustLevels(current: string): TrustLevel[] {
  if (!isTrustLevel(current)) return [];
  return TRUST_ORDER.slice(0, TRUST_ORDER.indexOf(current)).reverse();
}

export function EmployeeTrustActions({
  trustLevel,
  canEdit,
  readOnlyNote = TRUST_READ_ONLY_NOTE,
  busy,
  onUpgrade,
  onLower,
}: {
  trustLevel: string;
  canEdit: boolean;
  readOnlyNote?: string;
  busy: boolean;
  onUpgrade?: () => void;
  onLower: (level: TrustLevel) => void;
}) {
  const label = isTrustLevel(trustLevel) ? trustLevelLabel(trustLevel) : trustLevel;
  const lower = canEdit ? lowerTrustLevels(trustLevel) : [];
  return (
    <div className="flex-1 min-w-0" data-testid="employee-trust-actions">
      {canEdit && onUpgrade && trustLevel !== 'autonomous' ? (
        <button
          type="button"
          onClick={onUpgrade}
          disabled={busy}
          className="deft-btn deft-btn-secondary deft-btn-sm w-full"
          style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' }}
          data-testid="upgrade-autonomous-btn"
        >
          Upgrade to autonomous
        </button>
      ) : (
        <div
          className="text-[12px] px-3 py-2 rounded-lg text-center bg-[var(--surface-container-high)]"
          style={{ color: 'var(--on-surface-variant)' }}
        >
          Trust: {label}
        </div>
      )}
      {!canEdit && (
        <p className="mt-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>{readOnlyNote}</p>
      )}
      {lower.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] max-[720px]:mt-3 pointer-coarse:mt-3" style={{ color: 'var(--muted)' }}>
          <span>Lower trust to</span>
          {lower.map((level) => (
            <button
              key={level}
              type="button"
              onClick={() => onLower(level)}
              disabled={busy}
              className="deft-btn deft-btn-secondary deft-btn-sm"
              data-testid={`lower-trust-${level}`}
            >
              {trustLevelLabel(level)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
