'use client';
import Link from 'next/link';
import { Inbox } from 'lucide-react';
import { usePendingApprovals } from '@/hooks/use-pending-approvals';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { AttentionChips } from '../attention-chips';
import { hasWaitingApproval, waitingApprovalCount } from '../lib/dashboard-helpers';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK } from '../lib/shared';

/** What needs the person today, and whether there is anything to show at all. */
function useNeedsYou() {
  const { core, coreError } = useDashboardData();
  const { count, failed, retry } = usePendingApprovals();
  const data = coreError ? null : core;
  const items = data?.attention?.slice(0, 3) ?? [];
  // An approval older than the recent list, or one the three rows left out, still gets a row.
  const unlisted = hasWaitingApproval(data, count) && !items.some((item) => item.kind === 'agent_approval');
  const tasks = data?.overdue ?? [];
  return {
    core: data, coreFailed: Boolean(coreError) || !core, items, tasks, unlisted,
    waiting: waitingApprovalCount(data, count), failed, retry,
    any: items.length > 0 || unlisted || failed,
  };
}

function Rows({ needs }: { needs: ReturnType<typeof useNeedsYou> }) {
  return (
    <div className="flex min-w-0 flex-col">
      <AttentionChips items={needs.items} tasks={needs.tasks} activity={needs.core?.agent_activity} />
      {needs.unlisted && (
        <Link href="/inbox?tab=approvals" className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
          <Inbox size={15} aria-hidden="true" className="shrink-0 text-[var(--outline)]" />
          <span className="min-w-0 flex-1">
            {needs.waiting === 1 ? 'An approval is waiting in Notifications.' : 'Approvals are waiting in Notifications.'}
          </span>
          <span className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Review</span>
        </Link>
      )}
      {needs.failed && (
        <div role="alert" className={HOME_ROW}>
          <span className="min-w-0 flex-1">Couldn’t load approvals.</span>
          <button type="button" onClick={needs.retry} className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Retry</button>
        </div>
      )}
    </div>
  );
}

function NeedsYouWidget(_props: WidgetProps) {
  const needs = useNeedsYou();
  return (
    <>
      {needs.coreFailed && <p role="alert" className={HOME_NOTE}>Couldn’t load what needs you.</p>}
      {needs.any ? <Rows needs={needs} /> : !needs.coreFailed && <p className={HOME_NOTE}>Nothing needs you right now.</p>}
    </>
  );
}

/**
 * The same rows above the grid, for a saved layout that has no Needs you widget:
 * nobody loses what needs them because their Home was arranged before it existed.
 * Not there at all while there is nothing to show.
 */
export function NeedsYouCard() {
  const needs = useNeedsYou();
  if (!needs.any) return null;
  return (
    <section aria-labelledby="home-needs-you" className="deft-soft-card mb-3 px-[18px] pb-4 pt-4">
      <h2 id="home-needs-you" className="deft-section-title m-0 mb-3.5 text-[var(--on-surface)]">Needs you</h2>
      <Rows needs={needs} />
    </section>
  );
}

export const needsYouDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.needs-you',
  title: 'Needs you',
  description: 'Overdue tasks, approvals and recent decisions.',
  icon: Inbox,
  category: 'work',
  defaultSize: { w: 6, h: 4 },
  minSize: { w: 4, h: 3 },
  fixed: true,
  Component: NeedsYouWidget,
};
