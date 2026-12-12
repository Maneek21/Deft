'use client';

import { useState, useEffect, useCallback } from 'react';
import { HIDDEN_DETAILS_TEXT } from '@/lib/hidden-details';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '@/lib/api';
import { canManageAgent, OWNER_ONLY_AGENT_NOTE, type AgentManagement } from '@/lib/agent-management';
import { ArrowLeft, Activity, ChevronDown, ChevronRight } from 'lucide-react';
import { fmtCost, HeartbeatSummaryTiles, type HeartbeatCostSummary } from './heartbeat-summary-tiles';

type HeartbeatTurn = {
  id: string;
  fired_at: string;
  cadence_minutes: number;
  prompt_sha: string;
  action_count: number;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_cents: number | null;
  outcome: string;
  outcome_reason: string | null;
  summary: string | null;
  /** The server withheld the summary (W2-FIX-006). */
  summary_hidden?: boolean;
};

type CostSummary = HeartbeatCostSummary;

type EmployeeSummary = {
  id: string;
  name: string;
  daily_action_count: number;
  max_daily_actions: number;
  unhealthy: boolean;
  unhealthy_reason: string | null;
  management?: AgentManagement;
};

const OUTCOME_LABELS: Record<string, { label: string; tone: string }> = {
  queued: { label: 'Queued', tone: 'text-[var(--on-surface-variant)] bg-[var(--surface-container-low)] border-[var(--outline-variant)]' },
  dispatched: { label: 'Dispatched', tone: 'text-emerald-600 bg-emerald-50 border-emerald-200' },
  no_op: { label: 'No-op', tone: 'text-[var(--on-surface-variant)] bg-[var(--surface-container-low)] border-[var(--outline-variant)]' },
  skipped_budget: { label: 'Skipped (budget)', tone: 'text-amber-600 bg-amber-50 border-amber-200' },
  skipped_idempotent: { label: 'Skipped (idempotent)', tone: 'text-[var(--on-surface-variant)] bg-[var(--surface-container-low)] border-[var(--outline-variant)]' },
  skipped_unhealthy: { label: 'Skipped (unhealthy)', tone: 'text-red-600 bg-red-50 border-red-200' },
  skipped_disconnected: { label: 'Skipped (disconnected)', tone: 'text-red-600 bg-red-50 border-red-200' },
  error: { label: 'Error', tone: 'text-red-700 bg-red-50 border-red-200' },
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
  const [turns, setTurns] = useState<HeartbeatTurn[]>([]);
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [employee, setEmployee] = useState<EmployeeSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterOutcome, setFilterOutcome] = useState<string>('all');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [markHealing, setMarkHealing] = useState(false);
  const [resettingBudget, setResettingBudget] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: '100' });
      if (filterOutcome !== 'all') qs.set('outcome', filterOutcome);
      const [turnsRes, empRes] = await Promise.all([
        api.get(`/api/agent-employees/${id}/heartbeats?${qs.toString()}`),
        api.get(`/api/agent-employees/${id}`),
      ]);
      if (!turnsRes.ok) {
        const body = await turnsRes.json().catch(() => ({}));
        throw new Error(body.error ?? `Request failed with ${turnsRes.status}`);
      }
      const data = await turnsRes.json();
      setTurns(data.turns ?? []);
      setSummary(data.cost_summary_24h ?? null);
      if (empRes.ok) {
        const emp = await empRes.json();
        setEmployee({
          id: emp.id,
          name: emp.name,
          daily_action_count: emp.daily_action_count ?? 0,
          max_daily_actions: emp.max_daily_actions ?? 0,
          unhealthy: !!emp.unhealthy,
          unhealthy_reason: emp.unhealthy_reason ?? null,
          management: emp.management,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [id, filterOutcome]);

  useEffect(() => {
    load();
  }, [load]);

  // Task 8.4 — the API emits `agent:heartbeat:turn` on every new row; the
  // page-owner wires a socket subscription at the app shell level, so we
  // just poll on window focus as a lightweight backup. Avoids pulling the
  // socket dependency into a leaf settings page.
  useEffect(() => {
    function onFocus() {
      load();
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  return (
    <div className="h-full overflow-y-auto">
    <div className="max-w-5xl mx-auto px-6 py-8">
      <Link
        href="/settings/agent-employees"
        className="inline-flex items-center text-sm text-[var(--on-surface-variant)] hover:text-[var(--on-surface)] mb-4"
      >
        <ArrowLeft size={14} className="mr-1" />
        All agent employees
      </Link>

      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-semibold text-[var(--on-surface)] flex items-center">
            <Activity size={22} className="mr-2" />
            Heartbeats
          </h1>
          <p className="text-sm text-[var(--on-surface-variant)] mt-1">
            Autonomous wake-ups — one row per scheduled heartbeat tick.
          </p>
        </div>
        <select
          value={filterOutcome}
          onChange={(e) => setFilterOutcome(e.target.value)}
          className="border border-[var(--outline-variant)] bg-[var(--surface)] text-[var(--on-surface)] rounded-md px-3 py-1.5 text-sm"
        >
          <option value="all">All outcomes</option>
          <option value="queued">Queued</option>
          <option value="skipped_budget">Skipped (budget)</option>
          <option value="skipped_idempotent">Skipped (idempotent)</option>
          <option value="skipped_unhealthy">Skipped (unhealthy)</option>
          <option value="error">Error</option>
        </select>
      </div>

      {employee && (
        <div className="border border-[var(--outline-variant)] rounded-lg p-4 bg-[var(--surface)] mb-4">
          <div className="flex items-center justify-between mb-3">
            <div className="text-sm font-medium text-[var(--on-surface)]">
              Today&apos;s usage
            </div>
            <div className="flex items-center gap-2">
              {!canManageAgent(employee.management) && (
                <span className="text-xs text-[var(--outline)]" title={OWNER_ONLY_AGENT_NOTE}>Owner only</span>
              )}
              {canManageAgent(employee.management) && employee.daily_action_count > 0 && (
                <button
                  disabled={resettingBudget}
                  onClick={async () => {
                    if (!id) return;
                    setResettingBudget(true);
                    setError(null);
                    try {
                      const response = await api.post(`/api/agent-employees/${id}/action-budget/reset`, {});
                      if (!response.ok) {
                        const body = await response.json().catch(() => ({}));
                        throw new Error(body.error ?? `Request failed with ${response.status}`);
                      }
                      await load();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setResettingBudget(false);
                    }
                  }}
                  className="text-xs px-3 py-1 border border-[var(--outline-variant)] text-[var(--on-surface)] bg-[var(--surface)] rounded-md hover:bg-[var(--surface-container-low)] disabled:opacity-50"
                >
                  {resettingBudget ? 'Resetting...' : 'Reset action count'}
                </button>
              )}
              {canManageAgent(employee.management) && employee.unhealthy && (
                <button
                  disabled={markHealing}
                  onClick={async () => {
                    if (!id) return;
                    setMarkHealing(true);
                    try {
                      await api.patch(`/api/agent-employees/${id}`, {
                        mark_healthy: true,
                      });
                      await load();
                    } finally {
                      setMarkHealing(false);
                    }
                  }}
                  className="text-xs px-3 py-1 border border-[var(--error)] text-[var(--error)] bg-[var(--surface)] rounded-md hover:bg-[var(--danger-subtle)] disabled:opacity-50"
                >
                  {markHealing ? 'Clearing...' : 'Mark healthy'}
                </button>
              )}
            </div>
          </div>
          {employee.unhealthy && (
            <div className="mb-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
              Circuit breaker tripped
              {employee.unhealthy_reason ? `: ${employee.unhealthy_reason}` : '.'}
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

      {summary && <HeartbeatSummaryTiles summary={summary} />}

      {loading && <div className="text-sm text-[var(--outline)]">Loading heartbeats...</div>}
      {error && (
        <div className="border border-red-200 bg-red-50 rounded-md p-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {!loading && !error && turns.length === 0 && (
        <div className="border border-dashed border-[var(--outline-variant)] rounded-lg p-12 text-center text-sm text-[var(--outline)]">
          No heartbeat turns yet. They will appear here after the next scheduled tick.
        </div>
      )}

      <div className="space-y-2">
        {turns.map((t) => {
          const o = OUTCOME_LABELS[t.outcome] ?? { label: t.outcome, tone: 'text-[var(--on-surface-variant)] bg-[var(--surface-container-low)] border-[var(--outline-variant)]' };
          const isOpen = !!expanded[t.id];
          return (
            <div
              key={t.id}
              className="border border-[var(--outline-variant)] rounded-md bg-[var(--surface)]"
            >
              <button
                className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-[var(--surface-container-low)]"
                onClick={() => setExpanded({ ...expanded, [t.id]: !isOpen })}
              >
                <div className="flex items-center gap-3">
                  {isOpen ? (
                    <ChevronDown size={14} className="text-[var(--outline)]" />
                  ) : (
                    <ChevronRight size={14} className="text-[var(--outline)]" />
                  )}
                  <span
                    className={`inline-flex items-center border text-xs rounded px-2 py-0.5 ${o.tone}`}
                  >
                    {o.label}
                  </span>
                  <span className="text-sm text-[var(--on-surface)]">
                    {fmtWhen(t.fired_at)}
                  </span>
                </div>
                <div className="flex items-center gap-4 text-xs text-[var(--outline)]">
                  <span>cadence: {t.cadence_minutes}m</span>
                  <span>{fmtCost(t.cost_cents)}</span>
                </div>
              </button>
              {isOpen && (
                <div className="border-t border-[var(--outline-variant)] px-4 py-3 bg-[var(--surface-container-low)] space-y-2">
                  <div className="text-xs text-[var(--outline)]">
                    prompt_sha: <span className="font-mono">{t.prompt_sha}</span>
                  </div>
                  {t.outcome_reason && (
                    <div className="text-xs text-[var(--on-surface-variant)]">
                      <span className="text-[var(--outline)]">reason:</span> {t.outcome_reason}
                    </div>
                  )}
                  {t.summary_hidden && !t.summary && (
                    <div className="text-xs text-[var(--outline)]">{HIDDEN_DETAILS_TEXT}</div>
                  )}
                  {t.summary && (
                    <div className="text-xs">
                      <div className="text-[var(--outline)] mb-1">summary:</div>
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
