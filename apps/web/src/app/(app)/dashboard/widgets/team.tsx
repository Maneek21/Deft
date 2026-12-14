'use client';
import { useCallback, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Users, X } from 'lucide-react';
import type { WidgetDefinition, WidgetProps, WidgetContext } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import type { OneOnePrep } from '../lib/facade';
import { normalizePrepList, resolvePrepReportName } from '../lib/dashboard-helpers';
import { useDialogA11y } from '../lib/use-dialog-a11y';
import { HOME_NOTE, HOME_ROW } from '../lib/shared';
import { PersonAvatar } from '@/components/person-avatar';
import { formatDateTime } from '@/lib/time';

const TEAM_LEGEND = [
  { label: 'On track', color: 'var(--status-green)' },
  { label: 'Watch', color: 'var(--status-amber)' },
  { label: 'Overloaded', color: 'var(--status-red)' },
] as const;

function TeamWidget(_props: WidgetProps) {
  const { teamHealth, teamLoading, teamError, oneonePreps } = useDashboardData();
  const [prepModal, setPrepModal] = useState<OneOnePrep | null>(null);
  const prepPanelRef = useRef<HTMLDivElement>(null);
  const prepOpenerRef = useRef<HTMLElement | null>(null);
  const prepTitleId = useId();
  const closePrep = useCallback(() => setPrepModal(null), []);

  useDialogA11y({
    open: Boolean(prepModal),
    onClose: closePrep,
    panelRef: prepPanelRef,
    returnFocusRef: prepOpenerRef,
  });

  if (teamLoading) {
    return <p className={HOME_NOTE}>Loading team health…</p>;
  }
  if (teamError) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load team health.
      </p>
    );
  }
  if (!teamHealth || teamHealth.healthCards.length === 0) {
    return <p className={HOME_NOTE}>No team data yet.</p>;
  }

  const wins = normalizePrepList(prepModal?.prep_content?.wins);
  const currentFocus = normalizePrepList(prepModal?.prep_content?.currentFocus);
  const concerns = normalizePrepList(prepModal?.prep_content?.concerns);
  const talkingPoints = normalizePrepList(prepModal?.prep_content?.talkingPoints);
  const summaryText = typeof prepModal?.prep_content?.summary === 'string'
    ? prepModal.prep_content.summary.trim()
    : '';
  const modalReportName = prepModal
    ? resolvePrepReportName(prepModal, teamHealth.healthCards)
    : '';

  return (
    <>
      <div className="flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1 text-[12px] text-[var(--on-surface-variant)]">
          <div className="flex items-center gap-2.5">
            {TEAM_LEGEND.map((item) => (
              <span key={item.label} className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: item.color }} />
                {item.label}
              </span>
            ))}
          </div>
          {teamHealth.created_at && (
            <span className="deft-num">
              As of {formatDateTime(teamHealth.created_at)}
            </span>
          )}
        </div>

        {teamHealth.healthCards.map(c => {
          const dot = c.status === 'green' ? 'var(--status-green)' :
            c.status === 'yellow' ? 'var(--status-amber)' : 'var(--status-red)';
          const health = TEAM_LEGEND[c.status === 'green' ? 0 : c.status === 'yellow' ? 1 : 2].label;
          return (
            <div key={c.userId} className={HOME_ROW}>
              <PersonAvatar name={c.name} size={22} />
              <span className="min-w-0 flex-1 truncate">{c.name}</span>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: dot }} />
              <span className="deft-label">{health}</span>
              <span className="deft-label deft-num">
                {c.activeTasks}t
              </span>
            </div>
          );
        })}
        {oneonePreps.length > 0 && (
          <div className="mt-1 flex flex-col items-start gap-1 border-t border-[var(--ghost-border)] pt-2">
            {oneonePreps.map(prep => (
              <button
                key={prep.id}
                type="button"
                onClick={(e) => {
                  prepOpenerRef.current = e.currentTarget;
                  setPrepModal(prep);
                }}
                className="deft-btn deft-btn-ghost deft-btn-sm">
                <Users size={13} /> 1:1 prep · {resolvePrepReportName(prep, teamHealth.healthCards)}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Over the page, not inside the card, which would cut it off. */}
      {prepModal && createPortal(
        <div className="deft-scrim fixed inset-0 z-[90] grid place-items-center"
          onClick={e => { if (e.target === e.currentTarget) closePrep(); }}>
          <div
            ref={prepPanelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={prepTitleId}
            tabIndex={-1}
            className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-[520px] overflow-y-auto rounded-[var(--radius-2xl)] border border-[var(--ghost-border)] bg-[var(--surface-container)] p-5 shadow-[var(--shadow-dialog)] outline-none"
          >
            <div className="mb-3.5 flex items-center justify-between">
              <h3 id={prepTitleId} className="deft-section-title m-0 min-w-0 text-[var(--on-surface)] [overflow-wrap:anywhere]">
                1:1 Prep — {modalReportName}
              </h3>
              <button
                type="button"
                onClick={closePrep}
                aria-label="Close 1:1 prep"
                className="deft-icon-button dash-touch-target"
              >
                <X size={16} />
              </button>
            </div>
            {prepModal.prep_content && (
              <div className="flex flex-col gap-2.5 text-[13px] text-[var(--on-surface-variant)]">
                {summaryText && (
                  <div><span className="font-semibold text-[var(--on-surface)]">Summary</span>
                    <p className="mt-1">{summaryText}</p></div>
                )}
                {wins.length > 0 && (
                  <div><span className="font-semibold text-[var(--on-surface)]">Wins</span>
                    <ul className="mt-1 list-disc pl-4">{wins.map((w, i) => <li key={i}>{w}</li>)}</ul>
                  </div>
                )}
                {currentFocus.length > 0 && (
                  <div><span className="font-semibold text-[var(--on-surface)]">Current focus</span>
                    <ul className="mt-1 list-disc pl-4">{currentFocus.map((f, i) => <li key={i}>{f}</li>)}</ul>
                  </div>
                )}
                {concerns.length > 0 && (
                  <div><span className="font-semibold text-[var(--status-amber)]">Concerns</span>
                    <ul className="mt-1 list-disc pl-4">{concerns.map((c, i) => <li key={i}>{c}</li>)}</ul>
                  </div>
                )}
                {talkingPoints.length > 0 && (
                  <div><span className="font-semibold text-[var(--on-surface)]">Talking points</span>
                    <ul className="mt-1 list-disc pl-4">{talkingPoints.map((t, i) => <li key={i}>{t}</li>)}</ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

export const teamDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.team',
  title: 'Team',
  description: 'Team health signals, visible to managers.',
  category: 'team',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  visibleWhen: (ctx: WidgetContext) => ctx.user.role === 'owner' || ctx.user.role === 'admin',
  Component: TeamWidget,
};
