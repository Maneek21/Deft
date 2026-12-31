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
  Plus, Sunrise, Loader2, X, Check, LayoutGrid, RotateCcw,
} from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { AIProviderBanner } from '@/components/ai-provider-banner';
import { ConfirmEmailLine } from '@/components/confirm-email';
import ConfirmDialog from '@/components/confirm-dialog';
import { sanitizeHtml } from '@/lib/sanitize';
import { formatMessageTime, formatFullDateLong } from '@/lib/time';
import { api } from '@/lib/api';
import { deftyOpenProblem, openDeftyDmOutcome } from '@/lib/quick-actions';

import { DashboardDataProvider, useDashboardData } from './lib/data-provider';
import { DashboardGrid } from './grid/dashboard-grid';
import { AddWidgetDrawer } from './grid/add-widget-drawer';
import { useLayoutStorage } from './lib/use-layout-storage';
import { useDialogA11y } from './lib/use-dialog-a11y';
import { getWidget } from './lib/registry';
import {
  canOfferNewTask,
  findFirstFreeSlot,
  hasWaitingApproval,
  heroLedeState,
  isClearSlate,
  isGuestRole,
  laneWaitingText,
  splitSubtasks,
  unreadSummary,
  waitingApprovalCount,
  withoutDecided,
} from './lib/dashboard-helpers';
import { standupHtml } from './lib/standup-html';
import { useInboxCount } from '@/hooks/use-inbox-count';
import { usePendingApprovals } from '@/hooks/use-pending-approvals';
import type { BreakpointLayoutEntry, DashboardLayout } from './lib/widget-types';
import { registerBuiltInWidgets } from './widgets';
import { StarterCards } from './starter-cards';
import { NeedsYouCard } from './widgets/needs-you';

registerBuiltInWidgets();

/** A link inside the sentence under the date. On touch it is a box of its own, so that two lines of links do not overlap. */
const SENTENCE_LINK = 'text-[var(--on-surface-variant)] underline decoration-[var(--outline-variant)] underline-offset-[3px] hover:text-[var(--on-surface)] max-md:inline-flex max-md:min-h-11 max-md:items-center pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center';

/** Home opens with the date, one sentence about what is waiting, and the things most often started. */
function Hero({
  onStandup, standupGenerating, hasStandup, isGuest,
  editMode, onToggleEdit,
}: {
  onStandup: () => void; standupGenerating: boolean; hasStandup: boolean; isGuest: boolean;
  editMode: boolean; onToggleEdit: () => void;
}) {
  const { openDmWith, unreadCounts, unreadCountsLoaded } = useChatContext();
  // Defty by id: a guest's member list carries no one else's email (Q15).
  const deftyUserId = useAuth().org?.defty_user_id ?? null;
  const { core, coreError, refreshCore, agentActivity, agentLoading, agentError, agentBehind } = useDashboardData();
  const [retrying, setRetrying] = useState(false);

  const [askingDefty, setAskingDefty] = useState(false);
  const [deftyError, setDeftyError] = useState<string | null>(null);
  // The bell's own number: the day is not called clear while it shows one, or while it is not known.
  const { count: badge, known: badgeKnown, open: laneOpen } = useInboxCount();

  const askDefty = async () => {
    if (askingDefty) return;
    setAskingDefty(true);
    setDeftyError(null);
    try {
      // A guest who shares no space with Defty is told how to reach it, not to try again (Q15).
      setDeftyError(deftyOpenProblem(await openDeftyDmOutcome(api, openDmWith, deftyUserId), isGuest));
    } finally {
      setAskingDefty(false);
    }
  };

  // The recent actions on screen: unread, out of date or holding a failure, they are not "nothing".
  const activityUnsure = agentLoading || Boolean(agentError) || agentBehind
    || agentActivity.some((action) => action.approval_status === 'approved' && action.executed_at !== null && action.error);
  // The same counts as the Chat badge (Q18), once they are read: until then the map is empty, not "none
  // unread", so the dashboard's own list stands in and the day is not called clear.
  const unreadKnown = unreadCountsLoaded !== false;
  const { total: totalUnread, spaces } = unreadSummary(unreadKnown
    ? unreadCounts
    : new Map((core?.unread_spaces ?? []).map((space) => [space.space_id, space.unread_count])));
  // My Tasks, which the link opens, does not list subtasks.
  const late = splitSubtasks(core?.overdue ?? []);
  const dueTodayN = core?.due_today.length ?? 0;
  const inProgressN = core?.in_progress.length ?? 0;
  const { count: pendingApprovals, ids, denied: approvalsDenied, isLoading: approvalsLoading, failed: approvalsFailed } = usePendingApprovals();
  // A request decided since the page loaded is not waiting any more.
  const settled = withoutDecided(core, ids);
  const ledeState = heroLedeState(settled, coreError, pendingApprovals, unreadKnown ? totalUnread : undefined);
  const waiting = waitingApprovalCount(settled, pendingApprovals);
  const tasksAre = (n: number) => (n === 1 ? 'One task is' : `${n} tasks are`);
  // The day is only called clear when every count is known and zero, nothing waits and no agent action failed.
  // Seen is not done: an open item in Notifications' Needs you lane still waits (Q17).
  const clear = isClearSlate({
    badge, badgeKnown, laneOpen, unreadKnown,
    approvalsLoading, approvalsFailed, approvalsDenied, activityUnsure,
    agentError: Boolean(settled?.attention?.some((item) => item.kind === 'agent_error')),
  });

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refreshCore();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <header className="pb-4">
      <h1 className="deft-page-title m-0 text-[var(--on-surface)] [overflow-wrap:anywhere]">{formatFullDateLong(new Date())}</h1>
      <p className="lede" style={{ margin: '16px 0 14px', maxWidth: 720 }}>
        {ledeState === 'error' ? (
          <span role="alert" className="inline-flex flex-wrap items-center gap-2.5">
            <span>We couldn’t load your dashboard.</span>
            <button
              type="button"
              onClick={() => { void handleRetry(); }}
              disabled={retrying}
              className="deft-btn deft-btn-secondary deft-btn-sm"
            >
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </span>
        ) : (
          <>
            {approvalsFailed && <span role="alert">Could not load approvals.{' '}</span>}
            {ledeState === 'empty' && badge === 0 ? (
              (laneOpen ?? 0) > 0 ? (
                // Seen, so the bell is quiet, but still open in Notifications (Q17).
                <Link href="/inbox?tab=needs_you" className={SENTENCE_LINK}>{laneWaitingText(laneOpen!)}</Link>
              ) : (
                // Nothing to name.
                clear && <>A clear slate today: nothing is waiting on you.</>
              )
            ) : ledeState === 'empty' ? (
              <>
                {/* Kept together, so that the full stop never starts a line of its own. */}
                <span className="whitespace-nowrap">
                  <Link href="/inbox" className={SENTENCE_LINK}>
                    {badge}{' '}unread notification{badge === 1 ? '' : 's'}
                  </Link>.
                </span>
              </>
            ) : (
              <>
                {/* What needs the person comes first, and only what is there is named. */}
                {!approvalsFailed && hasWaitingApproval(settled, pendingApprovals) && (
                  <>
                    <Link href="/inbox?tab=approvals" className={SENTENCE_LINK}>
                      {waiting === 1 ? 'One thing needs you.' : `${waiting}${pendingApprovals >= 50 ? '+' : ''} things need you.`}
                    </Link>{' '}
                  </>
                )}
                {late.tasks.length > 0 && (
                  <>
                    {tasksAre(late.tasks.length)}{' '}
                    <span className="whitespace-nowrap">
                      <Link href="/tasks?view=my&dueDate=overdue" className={SENTENCE_LINK}>overdue</Link>.
                    </span>{' '}
                  </>
                )}
                {late.subtasks.length > 0 && <>{late.subtasks.length === 1 ? 'One subtask is' : `${late.subtasks.length} subtasks are`}{' '}overdue.{' '}</>}
                {dueTodayN > 0 && <>{tasksAre(dueTodayN)}{' '}due today.{' '}</>}
                {inProgressN > 0 && <>{tasksAre(inProgressN)}{' '}in progress.{' '}</>}
                {totalUnread > 0 && (
                  <>
                    Across the workspace,{' '}
                    <Link href="/chat" className={SENTENCE_LINK}>
                      {totalUnread}{' '}unread message{totalUnread === 1 ? '' : 's'}
                    </Link>{' '}
                    across {spaces} space{spaces === 1 ? '' : 's'}.
                  </>
                )}
              </>
            )}
          </>
        )}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        {canOfferNewTask(isGuest, core?.projects) && (
          <Link href="/tasks?new=1" className="deft-btn deft-btn-primary">
            <Plus size={14} aria-hidden="true" />
            New task
          </Link>
        )}
        <Link href="/chat" className="deft-btn deft-btn-secondary">Message</Link>
        <button type="button" onClick={() => { void askDefty(); }} disabled={askingDefty} aria-busy={askingDefty || undefined} className="deft-btn deft-btn-secondary">
          Ask Defty
        </button>
        {!isGuest && (
          <button
            type="button"
            onClick={onStandup}
            disabled={standupGenerating}
            aria-busy={standupGenerating || undefined}
            className="deft-btn deft-btn-secondary"
          >
            {/* The sunrise says today's standup is already written. */}
            {hasStandup && !standupGenerating && <Sunrise size={14} aria-hidden="true" />}
            Standup
          </button>
        )}
        <button
          type="button"
          onClick={onToggleEdit}
          className="deft-btn deft-btn-ghost"
          aria-label={editMode ? 'Done customizing' : 'Customize dashboard'}
        >
          {editMode && <Check size={14} aria-hidden="true" />}
          {editMode ? 'Done' : 'Customize'}
        </button>
        {deftyError && <p role="alert" className="m-0 basis-full text-[13px] text-[var(--on-surface-variant)]">{deftyError}</p>}
      </div>
    </header>
  );
}

function EditBar({
  onAdd, onReset, addButtonRef, resetButtonRef,
}: {
  onAdd: () => void; onReset: () => void;
  addButtonRef: RefObject<HTMLButtonElement | null>; resetButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <div
      className="deft-soft-card mb-3 flex flex-wrap items-center gap-2.5 px-4 py-2.5"
      style={{ borderStyle: 'dashed', borderColor: 'var(--outline-variant)' }}
    >
      <LayoutGrid size={14} strokeWidth={1.8} aria-hidden="true" className="text-[var(--primary)]" />
      <span className="text-[13px] font-semibold text-[var(--on-surface)]">Edit mode</span>
      <span className="text-[12px] text-[var(--on-surface-variant)]">
        Drag the header of a widget to move it. Grab the bottom-right corner to resize.
      </span>
      <span className="flex-1" />
      <button ref={addButtonRef} data-add-widget type="button" onClick={onAdd} className="deft-btn deft-btn-primary dash-touch-target">
        <Plus size={14} aria-hidden="true" />
        Add widget
      </button>
      <button ref={resetButtonRef} type="button" onClick={onReset} className="deft-btn deft-btn-secondary dash-touch-target">
        <RotateCcw size={14} aria-hidden="true" />
        Reset
      </button>
    </div>
  );
}

function DashboardBody() {
  const { user } = useAuth();
  const { loading, core, aiConfig, refreshCore, widgetContext, setStandup, setStandupHandler } = useDashboardData();
  const [standupOpen, setStandupOpen] = useState(false);
  const [standupGenerating, setStandupGenerating] = useState(false);
  const [standupError, setStandupError] = useState<string | null>(null);
  const [standupForbidden, setStandupForbidden] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const resetButtonRef = useRef<HTMLButtonElement>(null);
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
          void refreshCore();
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
  }, [isGuest, core?.standup, widgetContext.api, setStandup, refreshCore]);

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

  const needsYouPlaced = layout.placements.some((p) => p.widgetId === 'deft.needs-you');

  if (loading) {
    return (
      // A busy cue in words too: under reduced motion the spinner stands still (170 retest).
      <div role="status" aria-busy="true" style={{ height: '100%', display: 'grid', placeItems: 'center', background: 'var(--bg-primary)' }}>
        <span className="inline-flex items-center gap-2 text-[13px] text-[var(--on-surface-variant)]">
          <Loader2 size={20} aria-hidden="true" className="animate-spin text-[var(--outline)]" />
          Loading Home…
        </span>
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
        .dashboard4-grid { position: relative; }
        .dashboard4-grid .react-grid-item.react-grid-placeholder {
          background: var(--accent) !important;
          opacity: 0.18 !important;
          border-radius: var(--radius-xl) !important;
        }

        /* One column outside editing: the grid's own cards in plain flow, in the person's order. */
        .dashboard4-grid[data-flow] .react-grid-layout {
          display: flex;
          flex-direction: column;
          gap: 12px;
          height: auto !important;
        }
        .dashboard4-grid[data-flow] .react-grid-item {
          position: static !important;
          width: auto !important;
          height: auto !important;
          transform: none !important;
          transition: none;
        }
        .dashboard4-grid[data-flow] .react-resizable-handle {
          display: none;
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
        .dashboard4-grid .react-grid-item > .react-resizable-handle-e {
          width: 10px !important;
          height: 40% !important;
          top: 30% !important;
          right: -2px !important;
          margin: 0 !important;
          transform: none !important;
          cursor: ew-resize;
        }
        .dashboard4-grid .react-grid-item > .react-resizable-handle-e::after {
          content: '';
          position: absolute;
          top: 0;
          bottom: 0;
          right: 4px;
          left: auto;
          width: 2px !important;
          height: auto !important;
          border: 0 !important;
          border-radius: 2px;
          background: var(--border-strong);
          transition: background 140ms;
        }
        .dashboard4-grid .react-grid-item > .react-resizable-handle-e:hover::after {
          background: var(--accent);
        }

        /* South edge — thin horizontal bar. */
        .dashboard4-grid .react-grid-item > .react-resizable-handle-s {
          width: 40% !important;
          height: 10px !important;
          left: 30% !important;
          bottom: -2px !important;
          margin: 0 !important;
          transform: none !important;
          cursor: ns-resize;
        }
        .dashboard4-grid .react-grid-item > .react-resizable-handle-s::after {
          content: '';
          position: absolute;
          left: 0;
          right: 0;
          bottom: 4px;
          top: auto;
          width: auto !important;
          height: 2px !important;
          border: 0 !important;
          border-radius: 2px;
          background: var(--border-strong);
          transition: background 140ms;
        }
        .dashboard4-grid .react-grid-item > .react-resizable-handle-s:hover::after {
          background: var(--accent);
        }

        /* While resizing, drop opacity on content so the size grid shows. */
        .dashboard4-grid .react-grid-item.resizing .widget-shell {
          opacity: 0.85;
          outline: 2px solid var(--accent);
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

      {/* The end padding keeps the last widget above whatever covers the bottom of the screen. */}
      <div className="mx-auto w-full max-w-[1320px] px-4 pt-10 md:px-6" style={{ paddingBottom: 'calc(64px + var(--bottom-clear, 0px))' }}>
        {!editMode && <AIProviderBanner inline initialConfig={aiConfig ?? null} />}
        <ConfirmEmailLine closable />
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
          <EditBar
            onAdd={() => setAddOpen(true)}
            onReset={() => setResetOpen(true)}
            addButtonRef={addButtonRef}
            resetButtonRef={resetButtonRef}
          />
        )}

        {!needsYouPlaced && <NeedsYouCard />}

        <DashboardGrid
          layout={layout}
          ctx={widgetContext}
          editMode={editMode}
          onLayoutChange={handleLayoutChange}
          onRemove={handleRemove}
          onConfigChange={handleConfigChange}
        />
      </div>

      {resetOpen && (
        <ConfirmDialog
          title="Reset dashboard to default layout?"
          message="Your widgets go back to their starting places."
          confirmLabel="Reset"
          onConfirm={() => { setResetOpen(false); reset(); }}
          onCancel={() => setResetOpen(false)}
          returnFocusRef={resetButtonRef}
        />
      )}

      <AddWidgetDrawer
        open={addOpen}
        onClose={() => setAddOpen(false)}
        layout={layout}
        ctx={widgetContext}
        onAdd={handleAdd}
        returnFocusRef={addButtonRef}
      />

      {standupOpen && (
        <div className="deft-scrim fixed inset-0 z-[100] grid place-items-center"
          onClick={e => { if (e.target === e.currentTarget) closeStandup(); }}>
          <div
            ref={standupPanelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="dashboard-standup-title"
            tabIndex={-1}
            className="mx-4 flex max-h-[70vh] w-full max-w-[520px] flex-col overflow-hidden rounded-[var(--radius-2xl)] border border-[var(--ghost-border)] bg-[var(--surface-container)] shadow-[var(--shadow-dialog)] outline-none"
          >
            <div className="flex items-center justify-between border-b border-[var(--ghost-border)] px-[18px] py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Sunrise size={16} strokeWidth={1.8} aria-hidden="true" className="text-[var(--outline)]" />
                <h2 id="dashboard-standup-title" className="deft-section-title m-0 text-[var(--on-surface)]">Daily standup</h2>
                {core?.standup && (
                  <>
                    {' '}
                    <span className="deft-label">{formatMessageTime(core.standup.date)}</span>
                    {' '}
                    <span aria-hidden="true" className="deft-label">·</span>
                    {' '}
                    <span className="deft-label">
                      {core.standup.generator === 'fallback' ? 'Basic activity summary' : 'AI synthesis'}
                    </span>
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={closeStandup}
                aria-label="Close daily standup"
                className="deft-icon-button shrink-0"
                style={{ minWidth: 44, minHeight: 44 }}
              >
                <X size={16} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-[18px] py-3.5">
              {core?.standup ? (
                <div className="text-[14px] leading-[1.55] text-[var(--on-surface-variant)] [&_a]:text-[var(--primary)] [&_a]:underline [&_a]:underline-offset-2"
                  dangerouslySetInnerHTML={{ __html: sanitizeHtml(standupHtml(core.standup.summary), undefined, 'own-pictures') }} />
              ) : standupGenerating ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-[var(--on-surface-variant)]">
                  <Loader2 size={16} className="animate-spin" />
                  <span>Generating standup…</span>
                </div>
              ) : standupForbidden ? (
                <div className="py-10 text-center">
                  <p role="alert" className="m-0 text-[13px] text-[var(--on-surface-variant)]">
                    {standupError || 'Only workspace members can view or generate the daily standup.'}
                  </p>
                </div>
              ) : (
                <div className="py-10 text-center">
                  <p className="text-[13px] text-[var(--on-surface-variant)]">
                    {standupError || 'No standup generated yet today.'}
                  </p>
                  <button type="button" onClick={() => { void handleStandup(); }} className="deft-btn deft-btn-primary mt-3">
                    Generate now
                  </button>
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
