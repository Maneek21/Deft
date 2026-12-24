'use client';
import { useCallback, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Users, X } from 'lucide-react';
import type { WidgetDefinition, WidgetProps, WidgetContext } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import type { OneOnePrep } from '../lib/facade';
import { normalizePrepList, resolvePrepReportName } from '../lib/dashboard-helpers';
import { useDialogA11y } from '../lib/use-dialog-a11y';
import { HOME_NOTE } from '../lib/shared';
import { PersonAvatar } from '@/components/person-avatar';
import { formatDayRange } from '@/lib/due-date';
import { personTasksHref } from '@/lib/task-surface-url';
import { formatDateTime } from '@/lib/time';

const TEAM_LEGEND = [
  { label: 'On track', color: 'var(--status-green)' },
  { label: 'Watch', color: 'var(--status-amber)' },
  { label: 'Overloaded', color: 'var(--status-red)' },
] as const;

const TASK_COUNTS = [
  { key: 'overdue', label: 'Overdue', said: 'overdue', width: 'w-[52px]' },
  { key: 'due_this_week', label: 'This week', said: 'due this week', width: 'w-[64px]' },
  { key: 'active', label: 'Active', said: 'active', width: 'w-[48px]' },
] as const;

/**
 * In a narrow card a person's name takes the line above their numbers. A row
 * laid out as a grid is no table row to a screen reader, so each part of the
 * table says what it is (`role`).
 */
const NARROW_ROW = '@max-[300px]:grid @max-[300px]:grid-cols-3';

function TeamWidget(_props: WidgetProps) {
  const { teamHealth, teamError, teamWorkload, teamWorkloadError, oneonePreps } = useDashboardData();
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

  if (teamWorkloadError) {
    return <p role="alert" className={HOME_NOTE}>{teamWorkloadError}</p>;
  }
  if (!teamWorkload) {
    return <p role="status" className={HOME_NOTE}>Loading the team’s tasks…</p>;
  }
  if (teamWorkload.people.length === 0) {
    return <p className={HOME_NOTE}>No one else is in this workspace yet.</p>;
  }

  const healthCards = teamHealth?.healthCards ?? [];
  const wins = normalizePrepList(prepModal?.prep_content?.wins);
  const currentFocus = normalizePrepList(prepModal?.prep_content?.currentFocus);
  const concerns = normalizePrepList(prepModal?.prep_content?.concerns);
  const talkingPoints = normalizePrepList(prepModal?.prep_content?.talkingPoints);
  const summaryText = typeof prepModal?.prep_content?.summary === 'string'
    ? prepModal.prep_content.summary.trim()
    : '';
  const modalReportName = prepModal
    ? resolvePrepReportName(prepModal, healthCards)
    : '';

  return (
    <>
      <div className="@container flex flex-col">
        {healthCards.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1 text-[12px] text-[var(--on-surface-variant)]">
            <div className="flex items-center gap-2.5">
              {TEAM_LEGEND.map((item) => (
                <span key={item.label} className="inline-flex items-center gap-1">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: item.color }} />
                  {item.label}
                </span>
              ))}
            </div>
            {teamHealth?.created_at && (
              <span className="deft-num">
                Health as of {formatDateTime(teamHealth.created_at)}
              </span>
            )}
          </div>
        )}
        {teamError && <p role="alert" className={HOME_NOTE}>Couldn’t load team health.</p>}

        <table role="table" aria-label="Tasks of each person" className="w-full table-fixed border-collapse text-[14px] leading-5 text-[var(--on-surface)] @max-[300px]:block">
          <thead role="rowgroup" className="@max-[300px]:block">
            <tr role="row" className={`border-b border-[var(--ghost-border)] ${NARROW_ROW}`}>
              <th scope="col" role="columnheader" className="deft-label py-1 text-left @max-[300px]:sr-only">Person</th>
              {TASK_COUNTS.map(({ key, label, width }) => (
                <th key={key} scope="col" role="columnheader" className={`deft-label whitespace-nowrap py-1 text-right ${width} @max-[300px]:w-auto`}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup" className="@max-[300px]:block">
            {teamWorkload.people.map((person) => {
              const card = healthCards.find((entry) => entry.userId === person.user_id);
              const health = card && TEAM_LEGEND[card.status === 'green' ? 0 : card.status === 'yellow' ? 1 : 2];
              return (
                <tr key={person.user_id} role="row" className={`border-b border-[var(--ghost-border)] last:border-b-0 ${NARROW_ROW}`}>
                  <th scope="row" role="rowheader" className="py-1 text-left font-normal @max-[300px]:col-span-3 @max-[300px]:pb-0">
                    <span className="flex min-h-8 items-center gap-2.5">
                      <PersonAvatar name={person.name} size={22} />
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 break-words" title={person.name}>{person.name}</span>
                        {health && (
                          <span className="deft-label flex items-center gap-1">
                            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: health.color }} />
                            {health.label}
                          </span>
                        )}
                      </span>
                    </span>
                  </th>
                  {TASK_COUNTS.map(({ key, said }) => {
                    const count = person[key];
                    const late = key === 'overdue' && count > 0;
                    return (
                      <td key={key} role="cell" className="p-0 text-right">
                        {count === 0 ? <span className="text-[var(--outline)]">0</span> : (
                          <Link
                            href={personTasksHref(person.user_id, key, teamWorkload)}
                            aria-label={`${person.name}: ${count} ${said}`}
                            className={`inline-flex min-h-8 min-w-8 items-center justify-end underline decoration-[var(--outline-variant)] underline-offset-[3px] hover:decoration-current max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${late ? 'font-semibold text-[var(--status-red)]' : 'text-[var(--on-surface)]'}`}
                          >
                            {count}
                          </Link>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className={HOME_NOTE}>
          Counts tasks you can see. This week is {formatDayRange(teamWorkload.today, teamWorkload.week_end)}. A task with two people counts for both.
        </p>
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
                <Users size={13} /> 1:1 prep · {resolvePrepReportName(prep, healthCards)}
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
  description: 'Each person’s overdue, due-this-week and active tasks, and team health. For owners and admins.',
  category: 'team',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  visibleWhen: (ctx: WidgetContext) => ctx.user.role === 'owner' || ctx.user.role === 'admin',
  Component: TeamWidget,
};
