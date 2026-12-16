'use client';
import { useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { usePendingApprovals } from '@/hooks/use-pending-approvals';
import { useDashboardData } from '../lib/data-provider';
import { HeaderSlot } from '../lib/header-slot';
import { ActionReceipt } from '@/components/action-receipt';
import { actionFromApproval } from '@/lib/approval-action';
import { fmtAgentAction, HOME_NOTE, HOME_ROW } from '../lib/shared';
import { PersonAvatar } from '@/components/person-avatar';
import { getAgentActionProposerName } from '@/lib/agent-action-presentation';
import { formatRelativeCompact } from '@/lib/time';

function AgentWidget(_props: WidgetProps) {
  const { agentActivity, agentLoading, agentError, agentEmployees, refreshAgentActivity } = useDashboardData();
  const [employeeFilter, setEmployeeFilter] = useState('all');
  // The filter stands small beside the card's title.
  const slot = useContext(HeaderSlot);

  // The recent actions are read once. When the queue changes they are read again, and at once if they already show a
  // request as waiting that the queue no longer holds.
  const { ids, denied } = usePendingApprovals();
  const queue = ids ? ids.join(' ') : null;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (queue === null || agentLoading) return;
    const before = seen.current;
    seen.current = queue;
    const stale = () => agentActivity.some((a) => a.approval_status === 'pending' && a.viewer_can_review && !ids!.includes(a.id));
    if (before === null ? stale() : before !== queue) void refreshAgentActivity();
    // Only the queue changing is a reason to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, agentLoading]);

  if (agentLoading) {
    return <p className={HOME_NOTE}>Loading recent actions…</p>;
  }
  if (agentError) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load agent activity.
      </p>
    );
  }

  const filtered = agentActivity.filter(a =>
    employeeFilter === 'all' || a.agent_employee_id === employeeFilter
  );

  const filter = agentEmployees.length > 0 && (
    <select
      aria-label="Filter by agent"
      value={employeeFilter}
      onChange={e => setEmployeeFilter(e.target.value)}
      className={slot ? 'deft-input -my-3 w-auto! max-w-[9rem] min-h-7! px-2! text-[12px]! max-md:min-h-11! pointer-coarse:min-h-11!' : 'deft-input'}>
      <option value="all">All agents</option>
      {agentEmployees.map(emp => (<option key={emp.id} value={emp.id}>{emp.name}</option>))}
    </select>
  );

  return (
    <div className="flex flex-col gap-2">
      {filter && (slot ? createPortal(filter, slot) : filter)}
      {filtered.length === 0 ? (
        <p className={HOME_NOTE}>No recent actions.</p>
      ) : (
        <div className="flex flex-col">
          {filtered.slice(0, 6).map(a => {
            // The queue holds 50: a shorter one is all of it, so a request of mine that is not in it no longer waits.
            const decided = Boolean(a.viewer_can_review && !denied && ids && ids.length < 50 && !ids.includes(a.id));
            const isPending = a.approval_status === 'pending' && !decided;
            // Who asked: an agent's square, Defty's reversed one, or the person's own circle.
            const employee = agentEmployees.find((emp) => emp.id === a.agent_employee_id)?.name;
            const who = getAgentActionProposerName({ ...a, employee_name: employee ?? null });
            const byPerson = a.proposer === 'user';
            // Finished: the same receipt as under its message, Undo included.
            if (a.receipt?.executed_at && !a.error && a.approval_status === 'approved') {
              return <ActionReceipt key={a.id} action={{ ...actionFromApproval(a), employee_name: employee ?? null }} className="my-1" />;
            }
            return (
              <div key={a.id} className={`${HOME_ROW} items-start py-2`}>
                <span className={`inline-flex shrink-0${isPending ? ' status-pulse' : ''}`}>
                  <PersonAvatar name={who} kind={byPerson ? undefined : 'agent'} isDefty={a.proposer === 'defty'} size={22} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="m-0 truncate text-[13px] leading-[18px]">{fmtAgentAction(a)}</p>
                  <p className="m-0 text-[12px] leading-4 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                    {who} · {isPending ? 'Awaiting approval · ' : ''}
                    {formatRelativeCompact(a.executed_at || a.created_at)}
                  </p>
                  {isPending && a.viewer_can_review && !denied && (
                    // The one-line summary does not show the full write, so
                    // the decision is made on the full card in the inbox,
                    // which lists the approvals this viewer can review.
                    <Link href="/inbox?tab=approvals" onClick={e => e.stopPropagation()}
                      className="deft-btn deft-btn-secondary deft-btn-sm mt-1.5 no-underline">Review in Notifications</Link>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export const agentDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.agent',
  title: 'Agent',
  description: 'Recent agent actions and pending approvals.',
  category: 'agent',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  Component: AgentWidget,
};
