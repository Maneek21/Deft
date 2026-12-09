'use client';

/**
 * Dashboard — Variant C ("Bento Registry").
 *
 * Every panel is a self-contained widget declared via WidgetDefinition.
 * Phase 2 adds an edit mode: users toggle a "Customize" button to drag,
 * resize, remove, and add widgets. Layout persists per-user in localStorage.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import {
  MessageSquare, Plus, Bot, Sunrise, Loader2, X, Pencil, Check,
  LayoutGrid, RotateCcw,
} from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { AIProviderBanner } from '@/components/ai-provider-banner';
import { sanitizeHtml } from '@/lib/sanitize';
import { formatMessageTime, formatFullDateLong } from '@/lib/time';
import { api } from '@/lib/api';
import { openDeftyDm } from '@/lib/quick-actions';

import { DashboardDataProvider, useDashboardData } from './lib/data-provider';
import { DashboardGrid } from './grid/dashboard-grid';
import { AddWidgetDrawer } from './grid/add-widget-drawer';
import { useLayoutStorage } from './lib/use-layout-storage';
import { useDialogA11y } from './lib/use-dialog-a11y';
import { getWidget } from './lib/registry';
import {
  findFirstFreeSlot,
  formatAttentionTitle,
  hasWaitingApproval,
  heroLedeState,
  isGuestRole,
  waitingApprovalCount,
} from './lib/dashboard-helpers';
import { usePendingApprovals } from '@/hooks/use-pending-approvals';
import type { BreakpointLayoutEntry, DashboardLayout } from './lib/widget-types';
import { registerBuiltInWidgets } from './widgets';
import { StarterCards } from './starter-cards';

registerBuiltInWidgets();

// ───── helpers ─────

function getGreeting(): string {
  const h = new Date().getHours();
  if (h < 5) return 'Still up';
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function renderSimpleMarkdown(text: string): string {
  if (!text) return '';
  let html = text
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/^### (.+)$/gm, '<h3 style="font-size:13px;font-weight:600;margin:8px 0 3px">$1</h3>')
    .replace(/^## (.+)$/gm, '<h2 style="font-size:14px;font-weight:600;margin:10px 0 4px">$1</h2>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/^\d+\. (.+)$/gm, '<li>$1</li>')
    .replace(/((?:<li>.*<\/li>\n?)+)/g, '<ul style="list-style:disc;padding-left:20px;margin:4px 0">$1</ul>')
    .replace(/^> (.+)$/gm, '<blockquote style="border-left:3px solid var(--accent);padding-left:12px;margin:6px 0">$1</blockquote>')
    .replace(/\n\n/g, '</p><p>')
    .replace(/\n/g, '<br/>');
  if (!html.startsWith('<')) html = '<p>' + html + '</p>';
  return html;
}

function Hero({
  onStandup, standupGenerating, hasStandup, isGuest,
  editMode, onToggleEdit,
}: {
  onStandup: () => void; standupGenerating: boolean; hasStandup: boolean; isGuest: boolean;
  editMode: boolean; onToggleEdit: () => void;
}) {
  const { user } = useAuth();
  const { openDmWith } = useChatContext();
  const { core, coreError, refreshCore } = useDashboardData();
  const [clientGreeting, setClientGreeting] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    setClientGreeting(getGreeting());
  }, []);

  const firstName = user?.name?.split(' ')[0] || '';
  const greetingText = clientGreeting ?? core?.greeting ?? 'Hello';

  const totalUnread = core?.unread_spaces.reduce((s, u) => s + u.unread_count, 0) ?? 0;
  const overdueN = core?.overdue.length ?? 0;
  const dueTodayN = core?.due_today.length ?? 0;
  const inProgressN = core?.in_progress.length ?? 0;
  const attention = core?.attention?.slice(0, 3) ?? [];
  const { count: pendingApprovals } = usePendingApprovals();
  const ledeState = heroLedeState(core, coreError, pendingApprovals);

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refreshCore();
    } finally {
      setRetrying(false);
    }
  };

  const Stat = ({ n, color }: { n: number; color: string }) => (
    <span style={{
      fontVariantNumeric: 'tabular-nums', fontWeight: 700, color,
      fontSize: 22, letterSpacing: '-0.02em', margin: '0 2px',
    }}>{n}</span>
  );

  const heroActions = [
    { label: 'New task', icon: Plus, href: '/tasks?new=1', primary: true, onClick: null },
    { label: 'Message', icon: MessageSquare, href: '/chat', primary: false, onClick: null },
    { label: 'Ask Defty', icon: Bot, href: null, primary: false, onClick: () => { void openDeftyDm(api, openDmWith); } },
  ] as const;

  return (
    <header style={{
      position: 'relative', paddingTop: 36, paddingBottom: 28,
      marginBottom: 24, marginLeft: -24, marginRight: -24,
      paddingLeft: 24, paddingRight: 24,
      borderBottom: '1px solid var(--border-default)',
    }}>
      <div style={{
        display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between',
        gap: 24, flexWrap: 'wrap',
      }}>
        <div style={{ maxWidth: 780, minWidth: 0, width: '100%' }}>
          <div
            className="eyebrow"
            style={{
              marginBottom: 8,
              display: 'inline-flex', alignItems: 'center', gap: 8,
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: 99, background: 'var(--outline)' }} />
            {formatFullDateLong(new Date())}
          </div>
          <h1 className="display" style={{ margin: 0 }}>{greetingText}, {firstName}.</h1>
          <p
            className="lede"
            style={{
              margin: '18px 0 0', maxWidth: 720,
            }}
          >
            {ledeState === 'error' ? (
              <span role="alert" style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span>We couldn’t load your dashboard.</span>
                <button
                  type="button"
                  onClick={() => { void handleRetry(); }}
                  disabled={retrying}
                  className="fc-btn"
                  style={{
                    fontSize: 12, fontWeight: 600,
                    padding: '4px 10px', borderRadius: 7,
                    color: 'var(--text-primary)',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-strong)',
                    cursor: retrying ? 'default' : 'pointer',
                  }}
                >
                  {retrying ? 'Retrying…' : 'Retry'}
                </button>
              </span>
            ) : ledeState === 'empty' ? (
              <>A clear slate today. No tasks pending, your inbox is empty, and nothing is mid-flight. A rare kind of quiet.</>
            ) : (
              <>
                You have{' '}
                {overdueN > 0 && (
                  <>
                    <Stat n={overdueN} color="var(--status-red)" />{' '}
                    <Link href="/tasks?view=my&dueDate=overdue" style={{
                      color: 'var(--text-secondary)', textDecoration: 'underline',
                      textDecorationColor: 'var(--border-strong)', textUnderlineOffset: 3,
                    }}>overdue</Link>,{' '}
                  </>
                )}
                <Stat n={dueTodayN} color="var(--status-amber)" />{' '}
                due today, and{' '}
                <Stat n={inProgressN} color="var(--status-blue)" />{' '}
                in progress.
                {totalUnread > 0 && (
                  <>{' '}Across the workspace,{' '}
                    <Link href="/chat" style={{
                      color: 'var(--text-secondary)', textDecoration: 'underline',
                      textDecorationColor: 'var(--border-strong)', textUnderlineOffset: 3,
                    }}>
                      <Stat n={totalUnread} color="var(--accent)" />{' '}unread message{totalUnread === 1 ? '' : 's'}
                    </Link>{' '}
                    across {core?.unread_spaces.length ?? 0} space{(core?.unread_spaces.length ?? 0) === 1 ? '' : 's'}.
                  </>
                )}
                {hasWaitingApproval(core, pendingApprovals) && (
                  <>{' '}
                    <Link href="/inbox?tab=approvals" style={{
                      color: 'var(--text-secondary)', textDecoration: 'underline',
                      textDecorationColor: 'var(--border-strong)', textUnderlineOffset: 3,
                    }}>{waitingApprovalCount(core, pendingApprovals) === 1
                      ? 'An approval is waiting in your Inbox.' : 'Approvals are waiting in your Inbox.'}</Link>
                  </>
                )}
              </>
            )}
          </p>
          {attention.length > 0 && (
            <div
              aria-label="Workspace attention"
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 8,
                marginTop: 16,
                maxWidth: 760,
              }}
            >
              {attention.map((item) => {
                const displayTitle = formatAttentionTitle(item);
                const chip = (
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {displayTitle}
                  </span>
                );
                const chipStyle = {
                  display: 'inline-flex',
                  alignItems: 'center',
                  minHeight: 34,
                  maxWidth: '100%',
                  borderRadius: 8,
                  padding: '7px 10px',
                  border: '1px solid var(--border-default)',
                  background: item.severity === 'critical'
                    ? 'rgba(239, 68, 68, 0.08)'
                    : item.severity === 'warning'
                      ? 'rgba(245, 158, 11, 0.08)'
                      : 'color-mix(in srgb, var(--bg-surface) 90%, white 3%)',
                  color: 'var(--text-secondary)',
                  fontSize: 12,
                  lineHeight: 1.25,
                  textDecoration: 'none',
                } as const;

                if (!item.href) {
                  return (
                    <span
                      key={`${item.kind}:static:${item.title}`}
                      style={chipStyle}
                      title={displayTitle}
                    >
                      {chip}
                    </span>
                  );
                }

                return (
                  <Link
                    key={`${item.kind}:${item.href}:${item.title}`}
                    href={item.href}
                  style={{
                    ...chipStyle,
                  }}
                  title={displayTitle}
                >
                  {chip}
                </Link>
                );
              })}
            </div>
          )}
        </div>

        <div
          className={`grid w-full ${isGuest ? 'grid-cols-4' : 'grid-cols-5'} gap-2 p-2 md:flex md:w-auto md:flex-wrap md:items-center md:justify-end md:gap-1.5 md:p-1`}
          style={{
            borderRadius: 14,
            background: 'color-mix(in srgb, var(--bg-surface) 88%, black 12%)',
            border: '1px solid var(--border-default)',
            boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.02)',
            flexShrink: 0,
            maxWidth: '100%',
          }}
        >
          {heroActions.map(a => {
            const style = {
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              minHeight: 44,
              minWidth: 44,
              padding: '10px 12px', borderRadius: 10,
              fontSize: 12, fontWeight: 500,
              color: a.primary ? 'var(--text-primary)' : 'var(--text-secondary)',
              background: a.primary
                ? 'color-mix(in srgb, var(--bg-hover) 75%, white 4%)'
                : 'transparent',
              textDecoration: 'none',
              border: 'none',
              cursor: 'pointer',
            } as const;
            const body = (
              <>
                <a.icon size={13} strokeWidth={1.8} />
                <span className="hidden md:inline">{a.label}</span>
              </>
            );
            if (a.onClick) {
              return (
                <button key={a.label} type="button" onClick={a.onClick} className="fc-btn"
                  style={style} aria-label={a.label} title={a.label}>
                  {body}
                </button>
              );
            }
            return (
              <Link key={a.label} href={a.href!} className="fc-btn"
                style={style} aria-label={a.label} title={a.label}>
                {body}
              </Link>
            );
          })}
          {!isGuest && (
            <>
              <span className="hidden md:block" style={{ width: 1, height: 20, background: 'var(--border-default)', margin: '0 2px' }} />
              <button onClick={onStandup} disabled={standupGenerating} className="fc-btn" style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                minHeight: 44,
                minWidth: 44,
                padding: '10px 12px', borderRadius: 10,
                fontSize: 12, fontWeight: 500,
                color: hasStandup ? 'var(--status-amber)' : 'var(--text-secondary)',
                background: hasStandup ? 'rgba(245, 158, 11, 0.08)' : 'transparent',
                border: 'none', cursor: 'pointer',
              }} aria-label="Standup" title="Standup">
                {standupGenerating ? <Loader2 size={13} className="animate-spin" /> : <Sunrise size={13} strokeWidth={1.8} />}
                <span className="hidden md:inline">Standup</span>
              </button>
            </>
          )}
          <span className="hidden md:block" style={{ width: 1, height: 20, background: 'var(--border-default)', margin: '0 2px' }} />
          <button onClick={onToggleEdit} className="fc-btn" style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
            minHeight: 44,
            minWidth: 44,
            padding: '10px 12px', borderRadius: 10,
            fontSize: 12, fontWeight: 500,
            color: editMode ? 'var(--accent)' : 'var(--text-secondary)',
            background: editMode ? 'var(--bg-hover)' : 'transparent',
            border: 'none', cursor: 'pointer',
          }} aria-label={editMode ? 'Done customizing' : 'Customize dashboard'} title={editMode ? 'Done' : 'Customize'}>
            {editMode ? <Check size={13} strokeWidth={1.8} /> : <Pencil size={13} strokeWidth={1.8} />}
            <span className="hidden md:inline">{editMode ? 'Done' : 'Customize'}</span>
          </button>
        </div>
      </div>
    </header>
  );
}

function EditBar({
  onAdd, onReset, addButtonRef,
}: { onAdd: () => void; onReset: () => void; addButtonRef: RefObject<HTMLButtonElement | null> }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10,
      padding: '10px 14px', marginBottom: 14,
      borderRadius: 10,
      background: 'var(--bg-surface)',
      border: '1px dashed var(--border-strong)',
    }}>
      <LayoutGrid size={14} strokeWidth={1.8} style={{ color: 'var(--accent)' }} />
      <span style={{
        fontSize: 12, fontWeight: 600, color: 'var(--text-primary)',
        letterSpacing: '0.02em',
      }}>
        Edit mode
      </span>
      <span style={{
        fontSize: 11, color: 'var(--text-tertiary)',
      }}>
        Drag the header of a widget to move it. Grab the bottom-right corner to resize.
      </span>
      <span style={{ flex: 1 }} />
      <button
        ref={addButtonRef}
        type="button"
        onClick={onAdd}
        className="dash-touch-target"
        style={{
          display: 'flex', alignItems: 'center', gap: 6,
          padding: '6px 12px', borderRadius: 7,
          fontSize: 12, fontWeight: 500,
          color: 'white', background: 'var(--accent-fill)',
          border: 'none', cursor: 'pointer',
        }}
      >
        <Plus size={13} strokeWidth={1.8} />
        Add widget
      </button>
      <button
        type="button"
        onClick={onReset}
        className="fc-btn dash-touch-target"
        style={{
          display: 'flex', alignItems: 'center', gap: 6,
          padding: '6px 12px', borderRadius: 7,
          fontSize: 12, fontWeight: 500,
          color: 'var(--text-secondary)',
          background: 'transparent',
          border: '1px solid var(--border-default)', cursor: 'pointer',
        }}
      >
        <RotateCcw size={13} strokeWidth={1.8} />
        Reset
      </button>
    </div>
  );
}

function DashboardBody() {
  const { user } = useAuth();
  const { loading, core, widgetContext, setStandup, setStandupHandler } = useDashboardData();
  const [standupOpen, setStandupOpen] = useState(false);
  const [standupGenerating, setStandupGenerating] = useState(false);
  const [standupError, setStandupError] = useState<string | null>(null);
  const [standupForbidden, setStandupForbidden] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const standupPanelRef = useRef<HTMLDivElement>(null);
  const standupOpenerRef = useRef<HTMLElement | null>(null);

  const isGuest = isGuestRole(user?.role);
  const isManager = user?.role === 'owner' || user?.role === 'admin';
  const { layout, setLayout, reset } = useLayoutStorage(user?.id, isManager);

  const closeStandup = useCallback(() => setStandupOpen(false), []);
  useDialogA11y({
    open: standupOpen,
    onClose: closeStandup,
    panelRef: standupPanelRef,
    returnFocusRef: standupOpenerRef,
  });

  const handleStandup = useCallback(async () => {
    if (
      typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement &&
      !standupPanelRef.current?.contains(document.activeElement)
    ) {
      standupOpenerRef.current = document.activeElement;
    }
    if (isGuest) {
      setStandupForbidden(true);
      setStandupError('Only workspace members can view or generate the daily standup.');
      setStandupOpen(true);
      return;
    }
    setStandupError(null);
    setStandupForbidden(false);
    if (!core?.standup) {
      setStandupGenerating(true);
      try {
        const res = await widgetContext.api.generateStandupResult();
        if (res.ok) {
          if (res.data) setStandup(res.data);
        } else if (res.status === 403) {
          setStandupForbidden(true);
          setStandupError('Only workspace members can view or generate the daily standup.');
        } else if (res.status === 409) {
          setStandupError('Today’s standup is already being generated. Try again in a moment.');
        } else {
          setStandupError(res.error || 'Couldn’t generate today’s standup.');
        }
      } finally {
        setStandupGenerating(false);
      }
    }
    setStandupOpen(true);
  }, [isGuest, core?.standup, widgetContext.api, setStandup]);

  useEffect(() => {
    setStandupHandler(() => { void handleStandup(); });
    return () => setStandupHandler(null);
  }, [setStandupHandler, handleStandup]);

  const handleRemove = useCallback((instanceId: string) => {
    const stripFrom = (entries?: BreakpointLayoutEntry[]) =>
      entries?.filter(e => e.i !== instanceId);
    const overrides = layout.responsiveLayouts;
    setLayout({
      version: 2,
      placements: layout.placements.filter(p => p.instanceId !== instanceId),
      responsiveLayouts: overrides
        ? {
            md: stripFrom(overrides.md),
            sm: stripFrom(overrides.sm),
            xs: stripFrom(overrides.xs),
            xxs: stripFrom(overrides.xxs),
          }
        : undefined,
    });
  }, [layout, setLayout]);

  const handleAdd = useCallback((widgetId: string) => {
    const def = getWidget(widgetId);
    if (!def) return;
    const activePlacements = layout.placements.filter((p) => {
      const candidate = getWidget(p.widgetId);
      if (!candidate) return false;
      if (candidate.visibleWhen && !candidate.visibleWhen(widgetContext)) return false;
      return true;
    });
    const slot = findFirstFreeSlot(activePlacements, def.defaultSize, 12);
    const instanceId = `${widgetId.split('.').pop() ?? 'widget'}-${Date.now()}`;
    setLayout({
      version: 2,
      placements: [
        ...layout.placements,
        {
          instanceId, widgetId,
          x: slot.x, y: slot.y,
          w: def.defaultSize.w, h: def.defaultSize.h,
        },
      ],
      responsiveLayouts: layout.responsiveLayouts,
    });
    setAddOpen(false);
  }, [layout, setLayout, widgetContext]);

  const handleLayoutChange = useCallback((next: DashboardLayout) => {
    setLayout(next);
  }, [setLayout]);

  const handleConfigChange = useCallback((instanceId: string, config: unknown) => {
    setLayout({
      version: 2,
      placements: layout.placements.map(p =>
        p.instanceId === instanceId ? { ...p, config } : p
      ),
      responsiveLayouts: layout.responsiveLayouts,
    });
  }, [layout, setLayout]);

  const handleReset = useCallback(() => {
    if (typeof window !== 'undefined' && !window.confirm('Reset dashboard to default layout?')) return;
    reset();
  }, [reset]);

  if (loading) {
    return (
      <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: 'var(--bg-primary)' }}>
        <Loader2 size={20} className="animate-spin" style={{ color: 'var(--text-tertiary)' }} />
      </div>
    );
  }

  return (
    <div style={{
      // The app shell owns the viewport and clips body overflow, so the
      // dashboard must provide its own scroll area on mobile and desktop.
      height: '100%',
      minHeight: 0,
      overflowX: 'hidden',
      overflowY: 'auto',
      WebkitOverflowScrolling: 'touch',
      touchAction: 'pan-y',
      background: 'var(--bg-primary)',
      color: 'var(--text-primary)',
    }}>
      <style>{`
        .fc-btn { transition: background 140ms; }
        .fc-btn:hover { background: var(--bg-hover); }
        .dashboard4-grid { position: relative; }
        .dashboard4-grid .react-grid-item.react-grid-placeholder {
          background: var(--accent) !important;
          opacity: 0.18 !important;
          border-radius: 12px !important;
        }

        /* Hide the default react-resizable triangle — we draw our own. */
        .dashboard4-grid .react-resizable-handle {
          background-image: none !important;
          padding: 0 !important;
          opacity: 0;
          transition: opacity 140ms;
        }
        .dashboard4-grid[data-edit="true"] .react-resizable-handle {
          opacity: 1;
        }

        /* Corner (SE) — a visible 14×14 grip block with two chevron lines. */
        .dashboard4-grid .react-resizable-handle-se {
          width: 16px !important;
          height: 16px !important;
          right: 4px !important;
          bottom: 4px !important;
          cursor: se-resize;
          border-right: 2px solid var(--text-tertiary);
          border-bottom: 2px solid var(--text-tertiary);
          border-bottom-right-radius: 4px;
        }
        .dashboard4-grid .react-resizable-handle-se::after {
          content: '';
          position: absolute;
          right: 4px;
          bottom: 4px;
          width: 6px;
          height: 6px;
          border-right: 2px solid var(--text-tertiary);
          border-bottom: 2px solid var(--text-tertiary);
        }
        .dashboard4-grid .react-resizable-handle-se:hover,
        .dashboard4-grid .react-grid-item:hover .react-resizable-handle-se {
          border-color: var(--accent);
        }
        .dashboard4-grid .react-resizable-handle-se:hover::after {
          border-color: var(--accent);
        }

        /* East edge — thin vertical bar, wider hit area. */
        .dashboard4-grid .react-resizable-handle-e {
          width: 10px !important;
          height: 40% !important;
          top: 30% !important;
          right: -2px !important;
          cursor: ew-resize;
        }
        .dashboard4-grid .react-resizable-handle-e::after {
          content: '';
          position: absolute;
          top: 0;
          bottom: 0;
          right: 4px;
          width: 2px;
          border-radius: 2px;
          background: var(--border-strong);
          transition: background 140ms;
        }
        .dashboard4-grid .react-resizable-handle-e:hover::after {
          background: var(--accent);
        }

        /* South edge — thin horizontal bar. */
        .dashboard4-grid .react-resizable-handle-s {
          width: 40% !important;
          height: 10px !important;
          left: 30% !important;
          bottom: -2px !important;
          cursor: ns-resize;
        }
        .dashboard4-grid .react-resizable-handle-s::after {
          content: '';
          position: absolute;
          left: 0;
          right: 0;
          bottom: 4px;
          height: 2px;
          border-radius: 2px;
          background: var(--border-strong);
          transition: background 140ms;
        }
        .dashboard4-grid .react-resizable-handle-s:hover::after {
          background: var(--accent);
        }

        /* While resizing, drop opacity on content so the size grid shows. */
        .dashboard4-grid .react-grid-item.resizing .widget-shell {
          opacity: 0.85;
          box-shadow: 0 0 0 2px var(--accent);
        }

        /* 44px touch targets on phones and coarse pointers without changing desktop. */
        @media (max-width: 767px), (pointer: coarse) {
          .dash-touch-target {
            min-width: 44px !important;
            min-height: 44px !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
          }
        }

        /* My work stacks by widget container width, not only viewport. */
        .my-work-container {
          container-type: inline-size;
          container-name: my-work;
        }
        .my-work-grid {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 14px;
          height: 100%;
        }
        @container my-work (max-width: 640px) {
          .my-work-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            height: auto;
          }
        }
        @container my-work (max-width: 420px) {
          .my-work-grid {
            grid-template-columns: 1fr;
            height: auto;
          }
        }

        /* Today keeps task titles readable on narrow containers by stacking metadata. */
        .today-widget-container {
          container-type: inline-size;
          container-name: today-widget;
        }
        .today-task-body {
          flex: 1;
          min-width: 0;
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .today-task-title {
          flex: 1;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .today-task-meta {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
        }
        @container today-widget (max-width: 440px) {
          .today-task-body {
            flex-direction: column;
            align-items: flex-start;
            gap: 4px;
          }
          .today-task-title {
            white-space: normal;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
          }
          .today-task-meta {
            flex-wrap: wrap;
          }
        }
      `}</style>

      <div style={{ width: '100%', maxWidth: 1320, margin: '0 auto', padding: '0 24px 64px' }}>
        <AIProviderBanner />
        <Hero
          onStandup={handleStandup}
          standupGenerating={standupGenerating}
          hasStandup={!!core?.standup}
          isGuest={isGuest}
          editMode={editMode}
          onToggleEdit={() => setEditMode(e => !e)}
        />

        <StarterCards />

        {editMode && (
          <EditBar onAdd={() => setAddOpen(true)} onReset={handleReset} addButtonRef={addButtonRef} />
        )}

        <DashboardGrid
          layout={layout}
          ctx={widgetContext}
          editMode={editMode}
          onLayoutChange={handleLayoutChange}
          onRemove={handleRemove}
          onConfigChange={handleConfigChange}
        />
      </div>

      <AddWidgetDrawer
        open={addOpen}
        onClose={() => setAddOpen(false)}
        layout={layout}
        ctx={widgetContext}
        onAdd={handleAdd}
        returnFocusRef={addButtonRef}
      />

      {standupOpen && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 100, display: 'grid', placeItems: 'center',
          background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(4px)',
        }}
          onClick={e => { if (e.target === e.currentTarget) closeStandup(); }}>
          <div
            ref={standupPanelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="dashboard-standup-title"
            tabIndex={-1}
            style={{
              width: '100%', maxWidth: 520, margin: '0 16px', maxHeight: '70vh',
              display: 'flex', flexDirection: 'column', borderRadius: 14, overflow: 'hidden',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              boxShadow: '0 8px 30px rgba(0,0,0,0.35)',
              outline: 'none',
            }}
          >
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '14px 18px', borderBottom: '1px solid var(--border-default)',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Sunrise size={16} strokeWidth={1.8} style={{ color: 'var(--status-amber)' }} />
                <h2 id="dashboard-standup-title" style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>Daily standup</h2>
                {core?.standup && (
                  <span style={{ fontSize: 11, color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}>
                    {formatMessageTime(core.standup.date)}
                  </span>
                )}
                {core?.standup && (
                  <span style={{ fontSize: 10, color: 'var(--text-tertiary)' }}>
                    {core.standup.generator === 'fallback' ? 'Basic activity summary' : 'AI synthesis'}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={closeStandup}
                aria-label="Close daily standup"
                className="inline-flex items-center justify-center"
                style={{ minWidth: 44, minHeight: 44, color: 'var(--text-tertiary)' }}
              >
                <X size={16} />
              </button>
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: '14px 18px' }}>
              {core?.standup ? (
                <div style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--text-secondary)' }}
                  dangerouslySetInnerHTML={{ __html: sanitizeHtml(renderSimpleMarkdown(core.standup.summary)) }} />
              ) : standupGenerating ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '40px 0', color: 'var(--text-tertiary)' }}>
                  <Loader2 size={16} className="animate-spin" />
                  <span style={{ fontSize: 13 }}>Generating standup…</span>
                </div>
              ) : standupForbidden ? (
                <div style={{ textAlign: 'center', padding: '40px 0' }}>
                  <p role="alert" style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
                    {standupError || 'Only workspace members can view or generate the daily standup.'}
                  </p>
                </div>
              ) : (
                <div style={{ textAlign: 'center', padding: '40px 0' }}>
                  <p style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>
                    {standupError || 'No standup generated yet today.'}
                  </p>
                  <button onClick={() => { void handleStandup(); }}
                    style={{
                      marginTop: 12, padding: '8px 16px', borderRadius: 8,
                      fontSize: 13, fontWeight: 500, color: 'white',
                      background: 'var(--accent-fill)', border: 'none', cursor: 'pointer',
                    }}>Generate now</button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function Dashboard4Page() {
  return (
    <DashboardDataProvider>
      <DashboardBody />
    </DashboardDataProvider>
  );
}
