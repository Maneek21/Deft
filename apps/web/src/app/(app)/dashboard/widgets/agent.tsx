'use client';
import { useState } from 'react';
import Link from 'next/link';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { agentActionIcon, fmtAgentAction } from '../lib/shared';
import { ActionReceipt } from '@/components/action-receipt';
import { actionFromApproval } from '@/lib/approval-action';
import { formatRelativeCompact } from '@/lib/time';

function AgentWidget(_props: WidgetProps) {
  const { agentActivity, agentLoading, agentError, agentEmployees } = useDashboardData();
  const [employeeFilter, setEmployeeFilter] = useState('all');

  if (agentLoading) {
    return <p style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>Loading recent actions…</p>;
  }
  if (agentError) {
    return (
      <p role="alert" style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>
        Couldn’t load agent activity.
      </p>
    );
  }

  const filtered = agentActivity.filter(a =>
    employeeFilter === 'all' || a.agent_employee_id === employeeFilter
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {agentEmployees.length > 0 && (
        <select
          aria-label="Filter by agent"
          value={employeeFilter}
          onChange={e => setEmployeeFilter(e.target.value)}
          style={{
            fontSize: 11, background: 'var(--bg-hover)',
            border: '1px solid var(--border-default)', borderRadius: 6,
            padding: '3px 8px', color: 'var(--text-secondary)', outline: 'none',
            width: '100%',
          }}>
          <option value="all">All agents</option>
          {agentEmployees.map(emp => (<option key={emp.id} value={emp.id}>{emp.name}</option>))}
        </select>
      )}
      {filtered.length === 0 ? (
        <p style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>No recent actions.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          {filtered.slice(0, 6).map(a => {
            const color = a.approval_status === 'approved'
              ? (a.error ? 'var(--status-red)' : 'var(--status-green)')
              : 'var(--status-amber)';
            const isPending = a.approval_status === 'pending';
            // Finished: the same receipt as under its message, Undo included.
            if (a.receipt?.executed_at && !a.error && a.approval_status === 'approved') {
              const employee_name = agentEmployees.find((employee) => employee.id === a.agent_employee_id)?.name ?? null;
              return <ActionReceipt key={a.id} action={{ ...actionFromApproval(a), employee_name }} className="" />;
            }
            return (
              <div
                key={a.id}
                className={isPending ? 'card-lift' : undefined}
                style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}
              >
                <span
                  className={isPending ? 'status-pulse' : undefined}
                  style={{
                    display: 'grid', placeItems: 'center', width: 20, height: 20,
                    borderRadius: 5, flexShrink: 0,
                    background: `color-mix(in srgb, ${color} 12%, transparent)`,
                    color,
                  }}
                >{agentActionIcon(a.action)}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{
                    fontSize: 12, color: 'var(--text-primary)', margin: 0,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{fmtAgentAction(a)}</p>
                  <p style={{ fontSize: 10, color: 'var(--text-tertiary)', margin: '1px 0 0' }}>
                    {a.approval_status === 'pending' ? 'Awaiting approval · ' : ''}
                    {formatRelativeCompact(a.executed_at || a.created_at)}
                  </p>
                  {a.approval_status === 'pending' && a.viewer_can_review && (
                    // The one-line summary does not show the full write, so
                    // the decision is made on the full card in the inbox,
                    // which lists the approvals this viewer can review.
                    <Link href="/inbox?tab=approvals" onClick={e => e.stopPropagation()}
                      style={{
                        display: 'inline-block', marginTop: 6, fontSize: 10, fontWeight: 600,
                        padding: '3px 9px', borderRadius: 5, textDecoration: 'none',
                        color: 'var(--text-secondary)', border: '1px solid var(--border-default)',
                      }}>Review in Notifications</Link>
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
