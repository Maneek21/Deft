'use client';
import { useCallback, useId, useRef, useState } from 'react';
import { Users, X } from 'lucide-react';
import type { WidgetDefinition, WidgetProps, WidgetContext } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import type { OneOnePrep } from '../lib/facade';
import { normalizePrepList, resolvePrepReportName } from '../lib/dashboard-helpers';
import { useDialogA11y } from '../lib/use-dialog-a11y';
import { initials } from '../lib/shared';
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
    return <p style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>Loading team health…</p>;
  }
  if (teamError) {
    return (
      <p role="alert" style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>
        Couldn’t load team health.
      </p>
    );
  }
  if (!teamHealth || teamHealth.healthCards.length === 0) {
    return <p style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>No team data yet.</p>;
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
          gap: 8, fontSize: 10, color: 'var(--text-tertiary)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {TEAM_LEGEND.map((item) => (
              <span key={item.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: 6, height: 6, borderRadius: 99, background: item.color }} />
                {item.label}
              </span>
            ))}
          </div>
          {teamHealth.created_at && (
            <span style={{ fontFamily: 'var(--font-mono)' }}>
              As of {formatDateTime(teamHealth.created_at)}
            </span>
          )}
        </div>

        {teamHealth.healthCards.map(c => {
          const dot = c.status === 'green' ? 'var(--status-green)' :
            c.status === 'yellow' ? 'var(--status-amber)' : 'var(--status-red)';
          return (
            <div key={c.userId} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{
                display: 'grid', placeItems: 'center', width: 22, height: 22,
                borderRadius: 5, flexShrink: 0,
                background: 'var(--bg-hover)',
                color: 'var(--text-secondary)', fontSize: 9, fontWeight: 700,
              }}>{initials(c.name)}</span>
              <span style={{
                fontSize: 12.5, color: 'var(--text-primary)', flex: 1,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>{c.name}</span>
              <span style={{ width: 6, height: 6, borderRadius: 99, background: dot }} />
              <span style={{ fontSize: 10, color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}>
                {c.activeTasks}t
              </span>
            </div>
          );
        })}
        {oneonePreps.length > 0 && (
          <div style={{ marginTop: 4, paddingTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 5 }}>
            {oneonePreps.map(prep => (
              <button
                key={prep.id}
                type="button"
                onClick={(e) => {
                  prepOpenerRef.current = e.currentTarget;
                  setPrepModal(prep);
                }}
                style={{
                  fontSize: 11, display: 'flex', alignItems: 'center', gap: 6,
                  width: '100%', textAlign: 'left',
                  color: 'var(--accent)', background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                }}>
                <Users size={11} /> 1:1 prep · {resolvePrepReportName(prep, teamHealth.healthCards)}
              </button>
            ))}
          </div>
        )}
      </div>

      {prepModal && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,0.5)' }}
          onClick={e => { if (e.target === e.currentTarget) closePrep(); }}>
          <div
            ref={prepPanelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={prepTitleId}
            tabIndex={-1}
            style={{
              width: 'calc(100vw - 2rem)', maxWidth: 520, maxHeight: '90vh',
              padding: 20, borderRadius: 14, overflowY: 'auto',
              background: 'var(--bg-surface)', border: '1px solid var(--border-default)',
              boxShadow: '0 8px 30px rgba(0,0,0,0.35)',
              outline: 'none',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <h3 id={prepTitleId} style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>
                1:1 Prep — {modalReportName}
              </h3>
              <button
                type="button"
                onClick={closePrep}
                aria-label="Close 1:1 prep"
                className="dash-touch-target"
                style={{ padding: 4, color: 'var(--text-tertiary)', background: 'transparent', border: 'none', cursor: 'pointer', borderRadius: 6 }}
              >
                <X size={16} />
              </button>
            </div>
            {prepModal.prep_content && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                {summaryText && (
                  <div><span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Summary</span>
                    <p style={{ marginTop: 4 }}>{summaryText}</p></div>
                )}
                {wins.length > 0 && (
                  <div><span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Wins</span>
                    <ul style={{ marginTop: 4, paddingLeft: 16, listStyle: 'disc' }}>{wins.map((w, i) => <li key={i}>{w}</li>)}</ul>
                  </div>
                )}
                {currentFocus.length > 0 && (
                  <div><span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Current focus</span>
                    <ul style={{ marginTop: 4, paddingLeft: 16, listStyle: 'disc' }}>{currentFocus.map((f, i) => <li key={i}>{f}</li>)}</ul>
                  </div>
                )}
                {concerns.length > 0 && (
                  <div><span style={{ fontWeight: 600, color: 'var(--status-amber)' }}>Concerns</span>
                    <ul style={{ marginTop: 4, paddingLeft: 16, listStyle: 'disc' }}>{concerns.map((c, i) => <li key={i}>{c}</li>)}</ul>
                  </div>
                )}
                {talkingPoints.length > 0 && (
                  <div><span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Talking points</span>
                    <ul style={{ marginTop: 4, paddingLeft: 16, listStyle: 'disc' }}>{talkingPoints.map((t, i) => <li key={i}>{t}</li>)}</ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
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
