'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { HIDDEN_DETAILS_TEXT } from '@/lib/hidden-details';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import type { AgentContact } from '@/lib/agent-bridge-setup';
import { useSetupCodeNote } from '@/hooks/use-agent-states';
import { bringIntoView, send } from '@/lib/settings-request';
import { AgentOwnerLeft } from '@/components/agent-owner-left';
import { OWNER_ONLY_AGENT_NOTE, othersPersonalAgentNote, ownsWithoutManaging, type AgentManagement, type PersonalAgentFacts } from '@/lib/agent-management';
import { atDailyLimit, DAILY_LIMIT_REACHED, resetCountQuestion } from '@/lib/agent-daily-limit';
import ConfirmDialog from '@/components/confirm-dialog';
import { ArrowLeft, Activity, ChevronDown, ChevronRight } from 'lucide-react';
import { AgentUsageNumbers } from '@/components/agent-usage-numbers';
import { HeartbeatSummaryTiles, type HeartbeatCostSummary } from './heartbeat-summary-tiles';

type HeartbeatTurn = {
  id: string;
  fired_at: string;
  cadence_minutes: number;
  prompt_sha: string;
  action_count: number;
  tokens_in: number | null;
  tokens_out: number | null;
  outcome: string;
  outcome_reason: string | null;
  summary: string | null;
  /** The server withheld the summary (W2-FIX-006). */
  summary_hidden?: boolean;
};

type CostSummary = HeartbeatCostSummary;

type EmployeeSummary = PersonalAgentFacts & AgentContact & {
  id: string;
  name: string;
  daily_action_count: number;
  max_daily_actions: number;
  unhealthy: boolean;
  unhealthy_reason: string | null;
  management?: AgentManagement;
  is_active: boolean;
};

const OUTCOME_LABELS: Record<string, { label: string; tone: string }> = {
  queued: { label: 'Queued', tone: 'text-[var(--status-neutral-fg)] bg-[var(--status-neutral-bg)] border-transparent' },
  dispatched: { label: 'Sent', tone: 'text-[var(--status-done-fg)] bg-[var(--status-done-bg)] border-transparent' },
  no_op: { label: 'No action needed', tone: 'text-[var(--status-neutral-fg)] bg-[var(--status-neutral-bg)] border-transparent' },
  skipped_budget: { label: 'At daily limit', tone: 'text-[var(--status-review-fg)] bg-[var(--status-review-bg)] border-transparent' },
  skipped_idempotent: { label: 'Already handled', tone: 'text-[var(--status-neutral-fg)] bg-[var(--status-neutral-bg)] border-transparent' },
  skipped_unhealthy: { label: 'Agent stopped', tone: 'text-[var(--status-blocked-fg)] bg-[var(--status-blocked-bg)] border-transparent' },
  skipped_disconnected: { label: 'Not connected', tone: 'text-[var(--status-blocked-fg)] bg-[var(--status-blocked-bg)] border-transparent' },
  error: { label: 'Error', tone: 'text-[var(--status-blocked-fg)] bg-[var(--status-blocked-bg)] border-transparent' },
};

function fmtWhen(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString();
  } catch {
    return iso;
  }
}

export default function HeartbeatsPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id;
  const { user } = useAuth();
  const userId = user?.id;
  const [turns, setTurns] = useState<HeartbeatTurn[]>([]);
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [employee, setEmployee] = useState<EmployeeSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterOutcome, setFilterOutcome] = useState<string>('all');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [markHealing, setMarkHealing] = useState(false);
  // Why a restart or a reset was refused, said under its button.
  const [actionError, setActionError] = useState<string | null>(null);
  const [resettingBudget, setResettingBudget] = useState(false);
  // The reset asks first; Cancel sends nothing.
  const [confirmReset, setConfirmReset] = useState(false);
  const resetButton = useRef<HTMLButtonElement>(null);
  const usageHeading = useRef<HTMLHeadingElement>(null);

  // Only the newest read fills the page, says that it failed, or ends the loading.
  const newestRead = useRef(0);
  const load = useCallback(async () => {
    if (!id || !userId) return;
    const read = ++newestRead.current;
    setLoading(true);
    setError(null);
    setActionError(null);
    try {
      const qs = new URLSearchParams({ limit: '100' });
      if (filterOutcome !== 'all') qs.set('outcome', filterOutcome);
      const empRes = await api.get(`/api/agent-employees/${id}`);
      const emp = empRes.ok ? await empRes.json() : null;
      if (read !== newestRead.current) return;
      // Someone who only owns the agent sees its numbers, and the scheduled checks are not for them.
      const turnsRes = emp && ownsWithoutManaging(emp, userId) ? null : await api.get(`/api/agent-employees/${id}/heartbeats?${qs.toString()}`);
      if (read !== newestRead.current) return;
      if (turnsRes && !turnsRes.ok) {
        setTurns([]);
        setSummary(null);
        setEmployee(null);
        setConfirmReset(false);
        const body = await turnsRes.json().catch(() => ({}));
        throw new Error(body.error ?? `Request failed with ${turnsRes.status}`);
      }
      const data = turnsRes ? await turnsRes.json() : {};
      if (read !== newestRead.current) return;
      setTurns(data.turns ?? []);
      setSummary(data.cost_summary_24h ?? null);
      if (!emp) setEmployee(null);
      if (emp) {
        setEmployee({
          id: emp.id,
          name: emp.name,
          daily_action_count: emp.daily_action_count ?? 0,
          max_daily_actions: emp.max_daily_actions ?? 0,
          unhealthy: !!emp.unhealthy,
          unhealthy_reason: emp.unhealthy_reason ?? null,
          management: emp.management,
          is_active: emp.is_active,
          owner_left: emp.owner_left,
          runtime_kind: emp.runtime_kind,
          can_have_schedules: emp.can_have_schedules,
          access_profile: emp.access_profile,
          last_mcp_call_at: emp.last_mcp_call_at,
        });
      }
    } catch (err) {
      if (read === newestRead.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (read === newestRead.current) setLoading(false);
    }
  }, [id, userId, filterOutcome]);

  // For what is answered late, when another filter may be chosen than the one it was asked in.
  const loadShown = useRef(load);
  useEffect(() => {
    loadShown.current = load;
    load();
  }, [load]);

  const resetCount = async () => {
    if (!id) return false;
    setResettingBudget(true);
    setActionError(null);
    const answer = await send(api.post(`/api/agent-employees/${id}/action-budget/reset`, {}));
    if (answer.ok) await loadShown.current();
    else setActionError(answer.reason);
    setResettingBudget(false);
    return answer.ok;
  };
  // After a confirmed reset, once the request has settled, focus goes where the person can go on: "Today's usage",
  // whose count it changed; the reset button again if it failed (or "Today's usage" if that button is gone). The
  // dialog would hand it to a disabled button. Only while focus is still where the question left it (on that button,
  // or nowhere): if the person has gone on to another control or dialog meanwhile, it stays with them.
  const [refocus, setRefocus] = useState<{ invoker: HTMLElement | null; done: boolean } | null>(null);
  useEffect(() => {
    if (!refocus) return;
    setRefocus(null);
    const active = document.activeElement;
    if (active && active !== document.body && active !== refocus.invoker) return;
    const button = resetButton.current;
    (!refocus.done && button && button.isConnected && !button.disabled ? button : usageHeading.current)?.focus();
  }, [refocus]);
  const numbersOnly = employee !== null && ownsWithoutManaging(employee, userId);
  const personalNote = employee && othersPersonalAgentNote(employee, user?.id);
  const startNote = useSetupCodeNote(employee);
  const canManageUsage = !employee?.owner_left && !personalNote && employee?.management?.can_manage;
  const limitReached = employee ? atDailyLimit(employee.daily_action_count, employee.max_daily_actions) : false;
  const question = employee ? resetCountQuestion(employee.name, employee.max_daily_actions) : null;

  // No live event says that the agent woke up: the page reads again when somebody comes back to it.
  useEffect(() => {
    function onFocus() {
      load();
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  return (
    <div className="h-full overflow-y-auto">
    {confirmReset && question && (
      <ConfirmDialog
        title={question.title}
        message={question.message}
        confirmLabel={question.confirmLabel}
        returnFocusRef={resetButton}
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          const invoker = resetButton.current;
          setConfirmReset(false);
          void resetCount().then((done) => setRefocus({ invoker, done }));
        }}
      />
    )}
    <div className="max-w-5xl mx-auto px-6 py-8">
      <Link
        href="/settings/agent-employees"
        className="deft-btn deft-btn-ghost deft-btn-sm mb-4"
      >
        <ArrowLeft size={14} className="mr-1" />
        All agent employees
      </Link>

      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] flex items-center">
            <Activity size={22} className="mr-2" />
            {/* As the agent list's link to it says: "Usage for <name>". */}
            {employee ? `Usage for ${employee.name}` : 'Usage'}
          </h1>
          {!numbersOnly && (
            <p className="text-sm text-[var(--on-surface-variant)] mt-1">
              Each row shows what happened at a scheduled check.
            </p>
          )}
          {startNote && <p className="mt-2 text-sm text-[var(--on-surface)]">{startNote}</p>}
        </div>
        {!numbersOnly && <select
          value={filterOutcome}
          onChange={(e) => setFilterOutcome(e.target.value)}
          aria-label="Filter by outcome"
          className="deft-input w-auto"
        >
          <option value="all">All outcomes</option>
          <option value="queued">Queued</option>
          <option value="skipped_budget">At daily limit</option>
          <option value="skipped_idempotent">Already handled</option>
          <option value="skipped_unhealthy">Agent stopped</option>
          <option value="error">Error</option>
        </select>}
      </div>

      {employee && (
        <div className="deft-soft-card p-4 mb-4">
          <AgentOwnerLeft agent={employee} onChanged={() => loadShown.current()} className="mb-3" />
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 ref={usageHeading} tabIndex={-1} className="text-sm font-medium text-[var(--on-surface)] focus:outline-none focus-visible:outline-none">
              Today&apos;s usage
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {limitReached && (
                <span data-daily-limit="" className="inline-flex items-center rounded-full bg-[var(--status-review-bg)] px-2 py-0.5 text-xs font-medium text-[var(--status-review-fg)]">
                  {DAILY_LIMIT_REACHED}
                </span>
              )}
              {employee.management?.owner_only && !employee.management.can_manage && (
                <span className="text-xs text-[var(--outline)]" title={OWNER_ONLY_AGENT_NOTE}>Owner only</span>
              )}
              {canManageUsage && employee.daily_action_count > 0 && (
                <button
                  type="button"
                  ref={resetButton}
                  disabled={resettingBudget}
                  onClick={() => setConfirmReset(true)}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  {resettingBudget ? 'Resetting...' : 'Reset action count'}
                </button>
              )}
              {canManageUsage && employee.unhealthy && (
                <button
                  disabled={markHealing}
                  onClick={async () => {
                    if (!id) return;
                    setMarkHealing(true);
                    setActionError(null);
                    try {
                      const result = await send(api.patch(`/api/agent-employees/${id}`, {
                        mark_healthy: true,
                      }));
                      if (!result.ok) {
                        setActionError(result.reason);
                        return;
                      }
                      await loadShown.current();
                    } finally {
                      setMarkHealing(false);
                    }
                  }}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  {markHealing ? 'Restarting...' : 'Restart'}
                </button>
              )}
            </div>
          </div>
          {personalNote && !employee.owner_left && employee.management?.can_manage && (
            <p className="mb-3 text-xs text-[var(--on-surface-variant)]">{personalNote}</p>
          )}
          {actionError && (
            <div role="alert" ref={bringIntoView} className="mb-3 text-sm text-[var(--danger)] [overflow-wrap:anywhere]">
              {actionError}
            </div>
          )}
          {employee.unhealthy && (
            <div className="mb-3 text-xs rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[var(--on-surface)] [overflow-wrap:anywhere]">
              {`Stopped${employee.unhealthy_reason ? `: ${employee.unhealthy_reason}` : ''}. It can read but not change anything until ${personalNote ? 'its owner' : 'an owner or admin'} restarts it.`}
            </div>
          )}
          <div className="grid grid-cols-1 gap-3">
            <div>
              <div className="text-xs text-[var(--outline)]">Actions</div>
              <div className="text-lg font-semibold mt-0.5">
                {employee.daily_action_count} / {employee.max_daily_actions}
              </div>
            </div>
          </div>
        </div>
      )}

      {id && employee && <AgentUsageNumbers id={id} className="deft-soft-card mb-4 p-4" />}

      {summary && <HeartbeatSummaryTiles summary={summary} />}

      {loading && <div className="text-sm text-[var(--outline)]">Loading usage…</div>}
      {error && (
        <div role="alert" className="rounded-xl bg-[var(--danger-subtle)] p-3 text-sm text-[var(--on-surface)]">
          {error}
        </div>
      )}

      {!loading && !error && !numbersOnly && turns.length === 0 && (
        <div className="border border-dashed border-[var(--outline-variant)] rounded-2xl p-12 text-center text-sm text-[var(--outline)]">
          No checks yet. The next scheduled check will appear here.
        </div>
      )}

      <div className="space-y-2">
        {turns.map((t) => {
          const o = OUTCOME_LABELS[t.outcome] ?? { label: t.outcome, tone: 'text-[var(--status-neutral-fg)] bg-[var(--status-neutral-bg)] border-transparent' };
          const isOpen = !!expanded[t.id];
          return (
            <div
              key={t.id}
              className="deft-soft-card overflow-hidden"
            >
              <button
                className="w-full flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-left hover:bg-[var(--surface-container-low)]"
                onClick={() => setExpanded({ ...expanded, [t.id]: !isOpen })}
              >
                <div className="flex items-center gap-3">
                  {isOpen ? (
                    <ChevronDown size={14} className="text-[var(--outline)]" />
                  ) : (
                    <ChevronRight size={14} className="text-[var(--outline)]" />
                  )}
                  <span
                    className={`inline-flex items-center border text-xs rounded-full px-2 py-0.5 ${o.tone}`}
                  >
                    {o.label}
                  </span>
                  <span className="text-sm text-[var(--on-surface)]">
                    {fmtWhen(t.fired_at)}
                  </span>
                </div>
                <div className="flex items-center gap-4 text-xs text-[var(--outline)]">
                  <span>Every {t.cadence_minutes} min</span>
                </div>
              </button>
              {isOpen && (
                <div className="border-t border-[var(--outline-variant)] px-4 py-3 bg-[var(--surface-container-low)] space-y-2">
                  <div className="text-xs text-[var(--outline)]">
                    Instructions version <span className="font-mono">{t.prompt_sha}</span>
                  </div>
                  {t.outcome_reason && (
                    <div className="text-xs text-[var(--on-surface-variant)]">
                      <span className="text-[var(--outline)]">Reason</span> {t.outcome_reason}
                    </div>
                  )}
                  {t.summary_hidden && !t.summary && (
                    <div className="text-xs text-[var(--outline)]">{HIDDEN_DETAILS_TEXT}</div>
                  )}
                  {t.summary && (
                    <div className="text-xs">
                      <div className="text-[var(--outline)] mb-1">Summary</div>
                      <pre className="whitespace-pre-wrap text-[var(--on-surface)] text-xs bg-[var(--surface)] border border-[var(--outline-variant)] rounded p-2 overflow-x-auto">
                        {t.summary}
                      </pre>
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-2 text-xs text-[var(--outline)] pt-1">
                    <div>actions: {t.action_count}</div>
                    <div>tokens in: {t.tokens_in ?? '—'}</div>
                    <div>tokens out: {t.tokens_out ?? '—'}</div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
    </div>
  );
}
