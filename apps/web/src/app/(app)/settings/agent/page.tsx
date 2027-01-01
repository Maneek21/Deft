'use client';
import { useState, useEffect, useCallback, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import Link from 'next/link';
import { MoreHorizontal, Terminal, Webhook, Copy, FileText, ShieldCheck, X } from 'lucide-react';
import { AppDialog, useOverlayDismiss } from '@/components/overlay-primitives';
import { AgentStateNote } from '@/components/agent-state-note';
import { LoadFailed } from '@/components/load-failed';
import { agentStateLabel } from '@/lib/agent-state';
import { getAgentActionProposerName } from '@/lib/agent-action-presentation';
import { read, send } from '@/lib/settings-request';
import { PersonAvatar } from '@/components/person-avatar';
import { useToast } from '@/components/toast';
import { api } from '@/lib/api';
import { ReceiptViewer } from '@/components/receipt-viewer';
import { ConfirmDangerous } from '@/components/confirm-dangerous';
import { SessionTurnCard, type SessionTurn } from '@/components/session-turn-card';
import {
  TRUST_LEGEND,
  TRUST_LOAD_ERROR,
  AUTONOMOUS_EMPLOYEE_CONFIRM,
  TrustLevelControl,
  canEditTrustLevel,
  createGenerationGuard,
  trustLevelLabel,
  loadTrustLevel,
  saveTrustLevelAndReconcile,
  type TrustLevel,
  type TrustViewPatch,
} from '@/components/trust-level-control';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { AgentOwnerLeft } from '@/components/agent-owner-left';
import { EmployeeTrustActions } from './employee-trust-actions';
import { setupCodeNote, type AgentContact } from '@/lib/agent-bridge-setup';
import { OWNER_ONLY_AGENT_NOTE, othersPersonalAgentNote, type AgentManagement, type PersonalAgentFacts } from '@/lib/agent-management';

// Phase 10 — mirrors apps/api/src/lib/model-pricing.ts. Kept in sync by hand
// because the cost column is advisory only.
const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'anthropic/claude-opus-4-6': { input: 15, output: 75 },
  'anthropic/claude-sonnet-4-6': { input: 3, output: 15 },
  'anthropic/claude-sonnet-5-5': { input: 2, output: 10 },
  'anthropic/claude-haiku-4-5-20251001': { input: 0.8, output: 4 },
};

function computeTurnCostUsd(
  modelName: string | null | undefined,
  tin: number | null | undefined,
  tout: number | null | undefined,
): number | null {
  if (!modelName) return null;
  const p = MODEL_PRICING[modelName];
  if (!p) return null;
  return ((tin ?? 0) / 1_000_000) * p.input + ((tout ?? 0) / 1_000_000) * p.output;
}

type Action = {
  id: string;
  action: string;
  params: any;
  approval_status: string;
  created_at: string;
  user_id: string;
  agent_employee_id?: string | null;
  /** Who asked, said by the server also where it does not say which agent it was. */
  proposer?: string;
  requested_by_name?: string | null;
  source?: string | null;
  error?: string | null;
  has_receipt?: boolean;
};

/** What an action was about. A document's title is kept as its size only (an object), so only text is shown. */
function loggedSubject(params: Action['params']): string {
  return [params?.title, params?.task_identifier, params?.space_name].find((value) => typeof value === 'string' && value) ?? '';
}

type Employee = PersonalAgentFacts & AgentContact & {
  id: string;
  name: string;
  slug: string;
  role: string;
  trust_level: string;
  is_active: boolean;
  /** True once Deft has stopped the agent after repeated errors. */
  unhealthy?: boolean | null;
  avatar_url?: string | null;
  trigger_subscriptions?: string[] | null;
  last_heartbeat_at?: string | null;
  pending_action_count?: number;
  recent_turn_count_24h?: number;
  last_turn_at?: string | null;
  avg_latency_ms_24h?: number | null;
  /** Whether this viewer may manage it (an agent that is or was an admin is the owner's). */
  management?: AgentManagement;
  /** The projects chosen for it. None: it works in every project. */
  project_ids?: string[] | null;
};

/** Why this viewer may not change the agent; undefined when they may. */
function managementNote(employee: Employee, viewerId: string | undefined) {
  const { management } = employee;
  if (management?.can_manage) return othersPersonalAgentNote(employee, viewerId) ?? undefined;
  return management?.owner_only ? OWNER_ONLY_AGENT_NOTE : 'Only workspace owners and admins can manage agents.';
}

type Turn = SessionTurn;


// Visual treatment for proposer badges. Defty (built-in) vs BYOA employees.
const PROPOSER_STYLE = {
  defty: { label: 'Defty', bg: 'var(--person-tint-1-bg)', fg: 'var(--person-tint-1-fg)' },
  employee: { label: 'BYOA', bg: 'var(--person-tint-3-bg)', fg: 'var(--person-tint-3-fg)' },
} as const;

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

export default function AgentSettingsPage() {
  const [actions, setActions] = useState<Action[]>([]);
  const { user } = useAuth();
  const { refreshOrgMembers } = useChatContext();
  const canEditTrust = canEditTrustLevel(user?.role);
  // null = not yet confirmed by the server (loading or failed load).
  const [trustLevel, setTrustLevel] = useState<TrustLevel | null>(null);
  const [trustLoadError, setTrustLoadError] = useState<string | null>(null);
  const [trustSaveError, setTrustSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Every trust GET/PATCH takes a generation; only the newest may update state,
  // so an obsolete load (e.g. a Strict Mode effect replay) cannot overwrite a
  // value confirmed by a later save or reload.
  const trustGuard = useRef(createGenerationGuard());
  const applyTrustPatch = useCallback((patch: TrustViewPatch) => {
    if (patch.value !== undefined) setTrustLevel(patch.value);
    if (patch.loadError !== undefined) setTrustLoadError(patch.loadError);
    if (patch.saveError !== undefined) setTrustSaveError(patch.saveError);
    if (patch.saving !== undefined) setSaving(patch.saving);
  }, []);

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeesLoading, setEmployeesLoading] = useState(true);
  const [employeesFailed, setEmployeesFailed] = useState<{ refused: boolean } | null>(null);
  const [actionsLoading, setActionsLoading] = useState(true);
  const [actionsFailed, setActionsFailed] = useState<{ refused: boolean } | null>(null);
  const [turnsFailed, setTurnsFailed] = useState<{ refused: boolean } | null>(null);
  // Only the latest request for turns writes, whichever answer comes first.
  const turnsRequest = useRef(0);
  // Block UX-sweep — per-employee kebab menu state. Stores the id of the
  // open menu, or null.
  const toast = useToast();
  const [rowMenuOpen, setRowMenuOpen] = useState<string | null>(null);
  const [rowActionBusy, setRowActionBusy] = useState<string | null>(null);
  const [saveTemplateFor, setSaveTemplateFor] = useState<Employee | null>(null);

  // Close the kebab menu when clicking outside it OR pressing Escape.
  useEffect(() => {
    if (!rowMenuOpen) return undefined;
    const onDown = () => setRowMenuOpen(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRowMenuOpen(null);
    };
    // Attach on the next tick so the click that opened doesn't instantly close.
    const t = setTimeout(() => document.addEventListener('click', onDown), 0);
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('click', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [rowMenuOpen]);

  const handleCloneEmployee = useCallback(async (emp: Employee) => {
    setRowActionBusy(emp.id);
    const cloned = await send(api.post(`/api/agent-employees/${emp.id}/clone`, {}));
    if (cloned.ok) {
      refreshOrgMembers?.();
      // Refetch list so the new row appears
      const list = await read<Employee[]>(api.get('/api/agent-employees'));
      if (list.ok) setEmployees(list.data);
    } else {
      toast({ message: cloned.reason, tone: 'error' });
    }
    setRowActionBusy(null);
    setRowMenuOpen(null);
  }, [refreshOrgMembers, toast]);

  const [drawerEmp, setDrawerEmp] = useState<Employee | null>(null);
  const [drawerTurns, setDrawerTurns] = useState<Turn[]>([]);
  const [drawerTurnsLoading, setDrawerTurnsLoading] = useState(false);
  const [expandedTurn, setExpandedTurn] = useState<string | null>(null);
  const [turnsLimit, setTurnsLimit] = useState(20);
  const [turnFilterTrigger, setTurnFilterTrigger] = useState<string>('');
  const [turnFilterResult, setTurnFilterResult] = useState<string>('');
  const [turnReceiptActionId, setTurnReceiptActionId] = useState<string | null>(null);
  const [turnReceiptIds, setTurnReceiptIds] = useState<Record<string, string>>({});

  // Phase 10 — typed-confirmation modals for the drawer's destructive actions.
  const [confirmAutonomous, setConfirmAutonomous] = useState(false);
  const [employeeTrustBusy, setEmployeeTrustBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Phase 7 — signed receipt viewer modal state.
  const [receiptActionId, setReceiptActionId] = useState<string | null>(null);

  const flash = useCallback((kind: 'success' | 'error' | 'info', message: string) => {
    toast({ message, tone: kind === 'error' ? 'error' : 'info' });
  }, [toast]);

  const fetchActions = useCallback(async () => {
    setActionsLoading(true);
    const answer = await read<Action[]>(api.get('/api/agent/actions'));
    setActionsFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) setActions(answer.data);
    setActionsLoading(false);
  }, []);

  const fetchEmployees = useCallback(async () => {
    setEmployeesLoading(true);
    const answer = await read<Employee[]>(api.get('/api/agent-employees?expand=stats'));
    setEmployeesFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) setEmployees(answer.data);
    setEmployeesLoading(false);
  }, []);

  useEffect(() => {
    void fetchActions();
    void fetchEmployees();
  }, [fetchActions, fetchEmployees]);

  useEffect(() => {
    const guard = trustGuard.current;
    const isCurrent = guard.begin();
    void loadTrustLevel((path) => api.get(path)).then((result) => {
      if (!isCurrent()) return;
      if (result.ok) applyTrustPatch({ value: result.value, loadError: null });
      else applyTrustPatch({ loadError: TRUST_LOAD_ERROR });
    });
    return () => guard.cancel();
  }, [applyTrustPatch]);

  const changeTrustLevel = useCallback(
    async (next: TrustLevel) => {
      if (!canEditTrust || saving) return;
      const isCurrent = trustGuard.current.begin();
      const outcome = await saveTrustLevelAndReconcile(
        { patch: (path, body) => api.patch(path, body), get: (path) => api.get(path) },
        next,
        applyTrustPatch,
        isCurrent,
      );
      if (outcome === 'saved') flash('success', 'Trust level saved');
    },
    [canEditTrust, saving, flash, applyTrustPatch],
  );

  const fetchTurns = useCallback(
    async (empId: string, limit: number, trigger: string, result: string) => {
      const request = ++turnsRequest.current;
      setDrawerTurnsLoading(true);
      const params = new URLSearchParams({ limit: String(limit) });
      if (trigger) params.set('trigger_kind', trigger);
      if (result) params.set('result', result);
      const answer = await read<{ turns?: Turn[] }>(api.get(`/api/agent-employees/${empId}/turns?${params}`));
      if (request !== turnsRequest.current) return;
      setTurnsFailed(answer.ok ? null : { refused: answer.refused });
      setDrawerTurns(answer.ok ? answer.data.turns || [] : []);
      setDrawerTurnsLoading(false);
    },
    [],
  );

  const openDrawer = useCallback(
    async (emp: Employee) => {
      setDrawerEmp(emp);
      setDrawerTurns([]);
      setExpandedTurn(null);
      setTurnsLimit(20);
      setTurnFilterTrigger('');
      setTurnFilterResult('');
      setTurnReceiptIds({});
      await fetchTurns(emp.id, 20, '', '');
    },
    [fetchTurns],
  );

  // Refetch turns when filters/limit change while the drawer is open.
  useEffect(() => {
    if (!drawerEmp) return;
    void fetchTurns(drawerEmp.id, turnsLimit, turnFilterTrigger, turnFilterResult);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnsLimit, turnFilterTrigger, turnFilterResult]);

  // Probe the receipt proxy lazily when the user expands a turn.
  const checkReceipt = useCallback(
    async (turnId: string) => {
      if (!drawerEmp) return;
      if (turnReceiptIds[turnId]) return; // already resolved
      // No receipt button is the answer when this one cannot be asked.
      const answer = await read<{ action_id?: string }>(api.get(`/api/agent-employees/${drawerEmp.id}/turns/${turnId}/receipt`));
      const actionId = answer.ok ? answer.data.action_id : undefined;
      if (actionId) setTurnReceiptIds((prev) => ({ ...prev, [turnId]: actionId }));
    },
    [drawerEmp, turnReceiptIds],
  );

  const setEmployeeTrust = useCallback(async (level: TrustLevel) => {
    if (!drawerEmp) return;
    const target = drawerEmp;
    setEmployeeTrustBusy(true);
    try {
      const res = await api.patch(`/api/agent-employees/${target.id}`, {
        trust_level: level,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({} as any));
        throw new Error(body.error || 'Failed to change trust level');
      }
      setDrawerEmp((current) => (current && current.id === target.id ? { ...current, trust_level: level } : current));
      setEmployees((prev) =>
        prev.map((e) => (e.id === target.id ? { ...e, trust_level: level } : e)),
      );
      flash('success', `${target.name} trust set to ${trustLevelLabel(level).toLowerCase()}`);
    } finally {
      setEmployeeTrustBusy(false);
    }
  }, [drawerEmp, flash]);

  const upgradeToAutonomous = useCallback(() => setEmployeeTrust('autonomous'), [setEmployeeTrust]);

  const lowerEmployeeTrust = useCallback((level: TrustLevel) => {
    void setEmployeeTrust(level).catch((error: unknown) => {
      flash('error', error instanceof Error ? error.message : 'Failed to change trust level');
    });
  }, [setEmployeeTrust, flash]);

  const deleteEmployee = useCallback(async () => {
    if (!drawerEmp) return;
    const res = await api.delete(`/api/agent-employees/${drawerEmp.id}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({} as any));
      throw new Error(body.error || 'Failed to delete employee');
    }
    refreshOrgMembers?.();
    setEmployees((prev) => prev.filter((e) => e.id !== drawerEmp.id));
    flash('info', `${drawerEmp.name} deleted`);
    setDrawerEmp(null);
  }, [drawerEmp, flash, refreshOrgMembers]);

  const labels: Record<string, string> = {
    create_task: 'Create task',
    update_task_status: 'Update status',
    assign_task: 'Assign task',
    post_message: 'Post message',
    task_create: 'Create task (MCP)',
    task_update: 'Update task (MCP)',
    message_post: 'Post message (MCP)',
    memory_update: 'Update memory (MCP)',
  };
  const statusColors: Record<string, string> = {
    pending: 'var(--status-review-fg)',
    approved: 'var(--status-done-fg)',
    rejected: 'var(--status-blocked-fg)',
    expired: 'var(--outline)',
  };

  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerId = drawerEmp?.id;
  // A receipt opened from the drawer lies over it, holds the keyboard and takes Escape first.
  useOverlayDismiss({ open: !!drawerId, onClose: () => setDrawerEmp(null), refs: [drawerRef], closeOnOutside: false, closeOnEscape: !turnReceiptActionId });
  useEffect(() => {
    if (!drawerId) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const drawer = drawerRef.current;
    drawer?.focus();
    return () => {
      if (opener?.isConnected && (document.activeElement === document.body || drawer?.contains(document.activeElement))) opener.focus();
    };
  }, [drawerId]);
  /** Tab goes round inside `box`. */
  const holdTab = (event: ReactKeyboardEvent, box: HTMLElement | null) => {
    if (event.key !== 'Tab') return;
    const stops = Array.from(box?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled])') ?? []);
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (!first || !last) return;
    const at = document.activeElement;
    if (event.shiftKey && (at === first || at === box)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && at === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const employeeById = new Map(employees.map((e) => [e.id, e]));
  const drawerPersonalNote = drawerEmp?.management?.can_manage ? othersPersonalAgentNote(drawerEmp, user?.id) : null;

  return (
    <div className="h-full overflow-y-auto">
    <div className="mx-auto w-full max-w-[900px] p-4 sm:p-6">
      <div className="mb-6">
        <h1 className="deft-page-title">
          Policies & audit
        </h1>
        <p className="text-[12px] mt-1 max-w-[640px]" style={{ color: 'var(--muted)' }}>
          Set Defty's workspace trust level, check each agent employee's own trust level, and review approvals, receipts, and agent health from one place.
        </p>
      </div>

      <nav className="deft-tabs no-scrollbar mb-4" aria-label="Agent employee settings">
        <Link href="/settings/agent-employees" className="deft-tab">Employees</Link>
        <Link href="/settings/agent" className="deft-tab" aria-current="page">Governance & audit</Link>
      </nav>

      {/* Approvals moved banner */}
      <div
        className="deft-soft-card mb-4 px-4 py-3 text-[13px]"
        style={{ color: 'var(--on-surface)' }}
      >
        Pending approvals moved to{' '}
        <Link href="/inbox?tab=approvals" className="underline" style={{ color: 'var(--accent)' }}>Notifications &gt; Needs you</Link>.
      </div>

      {/* Workspace (Defty) trust level — owner/admin only; value shown only once the server confirms it */}
      <div className="mb-8">
        <h3 className="deft-section-title mb-1">
          {TRUST_LEGEND}
        </h3>
        <TrustLevelControl
          value={trustLevel}
          loadError={trustLoadError}
          canEdit={canEditTrust}
          saving={saving}
          error={trustSaveError}
          onSelect={(next) => void changeTrustLevel(next)}
        />
      </div>

      {/* Employees — Phase 6.5 */}
      <div className="mb-8">
        <div className="flex items-center justify-between mb-3">
          <h3 className="deft-section-title">
            Employees
          </h3>
          {user && user.role !== 'guest' && (
            <a
              href="/settings/agent-employees/create"
              data-testid="connect-agent"
              className="deft-btn deft-btn-primary deft-btn-sm"
            >
              Connect agent
            </a>
          )}
        </div>
        {employeesLoading ? (
          <p className="text-[12px]" style={{ color: 'var(--muted)' }}>
            Loading...
          </p>
        ) : employeesFailed && employees.length === 0 ? (
          <LoadFailed what="agent employees" refused={employeesFailed.refused} onRetry={() => void fetchEmployees()} />
        ) : employees.length === 0 ? (
          <p className="text-[13px]" style={{ color: 'var(--muted)' }}>
            No agent employees yet.
          </p>
        ) : (
          <>
          <div className="space-y-2">
            {employees.map((emp) => {
              // Not told to a guest.
              const triggers = emp.trigger_subscriptions === undefined ? null : emp.trigger_subscriptions ?? [];
              const pendingCount = emp.pending_action_count ?? 0;
              return (
                <div
                  key={emp.id}
                  data-testid={`employee-row-${emp.slug}`}
                  className="deft-soft-card w-full flex flex-wrap items-center gap-3 px-4 py-3 relative sm:flex-nowrap"
                  style={rowMenuOpen === emp.id ? { zIndex: 20 } : undefined}
                >
                  <button
                    type="button"
                    onClick={() => openDrawer(emp)}
                    className="absolute inset-0 rounded-[var(--radius-xl)] hover:bg-[var(--bg-hover)]"
                    style={{ zIndex: 0 }}
                    aria-label={`Open drawer for ${emp.name}`}
                  />
                  <div className="relative z-10 flex-shrink-0 pointer-events-none">
                    <PersonAvatar name={emp.name} avatarUrl={emp.avatar_url} kind="agent" size={36} />
                  </div>
                  <div className="flex-1 min-w-0 relative z-10 pointer-events-none">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <p
                        title={emp.name}
                        className="min-w-0 max-w-full text-[14px] font-medium truncate"
                        style={{ color: 'var(--foreground)' }}
                      >
                        {emp.name}
                      </p>
                      <span
                        className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                        style={{ background: PROPOSER_STYLE.employee.bg, color: PROPOSER_STYLE.employee.fg }}
                      >
                        {PROPOSER_STYLE.employee.label}
                      </span>
                      <AgentStateNote state={agentStateLabel(emp)} />
                    </div>
                    <AgentOwnerLeft agent={emp} onChanged={fetchEmployees} className="pointer-events-auto mt-2" />
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      {triggers === null ? null : triggers.length === 0 ? (
                        <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                          No triggers
                        </span>
                      ) : (
                        triggers.map((t) => (
                          <span
                            key={t}
                            className="min-w-0 text-[11px] px-1.5 py-0.5 rounded-md font-mono bg-[var(--surface-container-high)] [overflow-wrap:anywhere]"
                            style={{ color: 'var(--on-surface-variant)' }}
                          >
                            {t}
                          </span>
                        ))
                      )}
                    </div>
                    {triggers !== null && triggers.length > 0 && setupCodeNote(emp) && (
                      <p className="mt-1 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>{setupCodeNote(emp)}</p>
                    )}
                  </div>
                  <div className="order-last flex w-full items-center justify-between gap-3 relative z-10 pointer-events-none sm:order-none sm:w-auto sm:flex-shrink-0">
                  <div
                    className="flex flex-col gap-0.5 text-[11px] sm:text-right"
                    style={{ color: 'var(--muted)' }}
                  >
                    {emp.recent_turn_count_24h !== undefined && <span>{emp.recent_turn_count_24h} turns / 24h</span>}
                    {emp.last_heartbeat_at !== undefined && <span>heartbeat {formatRelative(emp.last_heartbeat_at)}</span>}
                  </div>
                  {pendingCount > 0 && (
                    <Link
                      href="/approvals"
                      onClick={(e) => e.stopPropagation()}
                      className="deft-control deft-control-sm deft-slim inline-flex flex-shrink-0 items-center justify-center rounded-full px-3 text-[11px] font-medium pointer-events-auto"
                      style={{
                        background: 'var(--status-review-bg)',
                        color: 'var(--status-review-fg)',
                      }}
                      data-testid={`employee-pending-${emp.slug}`}
                    >
                      {pendingCount} pending
                    </Link>
                  )}
                  </div>
                  {/* UX sweep — per-employee kebab menu. Keeps the big-click
                      drawer affordance AND surfaces the deep links that
                      were previously URL-only. */}
                  <div className={`relative flex-shrink-0 ${rowMenuOpen === emp.id ? 'z-30' : 'z-10'}`}>
                    <button
                      type="button"
                      aria-label={`More actions for ${emp.name}`}
                      data-testid={`employee-menu-${emp.slug}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setRowMenuOpen(rowMenuOpen === emp.id ? null : emp.id);
                      }}
                      className="deft-icon-button"
                    >
                      <MoreHorizontal className="size-4" />
                    </button>
                    {rowMenuOpen === emp.id && (
                      <div
                        className="deft-menu-surface absolute right-0 top-full mt-1 w-56 p-1"
                        style={{ zIndex: 30 }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {/* Personality page was retired in PR 1 of the
                            self-hosted v1 reframe — it edited SOUL.md
                            files via the BYOA gateway. Native agents
                            edit their system_prompt on the detail page;
                            BYOA agents own their prompt in the user's own
                            codebase. */}
                        <Link
                          href={`/settings/agent-employees/${emp.id}/developer`}
                          className="deft-menu-item flex items-center gap-2 px-3 text-[13px]"
                          onClick={() => setRowMenuOpen(null)}
                        >
                          <Terminal className="size-3.5" /> Developer
                        </Link>
                        <Link
                          href={`/settings/agent-employees/${emp.id}/webhooks`}
                          className="deft-menu-item flex items-center gap-2 px-3 text-[13px]"
                          onClick={() => setRowMenuOpen(null)}
                        >
                          <Webhook className="size-3.5" /> Webhooks
                        </Link>
                        <Link
                          href={`/settings/agent-employees/${emp.id}/access`}
                          className="deft-menu-item flex items-center gap-2 px-3 text-[13px]"
                          onClick={() => setRowMenuOpen(null)}
                        >
                          <ShieldCheck className="size-3.5" /> What it can do
                        </Link>
                        <div className="my-1 h-px" style={{ background: 'var(--border)' }} />
                        <button
                          type="button"
                          onClick={() => handleCloneEmployee(emp)}
                          disabled={rowActionBusy === emp.id || managementNote(emp, user?.id) !== undefined || emp.owner_left}
                          title={managementNote(emp, user?.id) ?? (emp.owner_left ? 'Take over this agent before cloning it.' : undefined)}
                          className="deft-menu-item flex w-full items-center gap-2 px-3 text-left text-[13px] disabled:opacity-50"
                        >
                          <Copy className="size-3.5" />
                          {rowActionBusy === emp.id ? 'Cloning…' : 'Clone agent'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSaveTemplateFor(emp);
                            setRowMenuOpen(null);
                          }}
                          disabled={managementNote(emp, user?.id) !== undefined}
                          title={managementNote(emp, user?.id)}
                          className="deft-menu-item flex w-full items-center gap-2 px-3 text-left text-[13px] disabled:opacity-50"
                        >
                          <FileText className="size-3.5" /> Save as template
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          </>
        )}
      </div>

      {/* Action log — unchanged behavior, now with source badge */}
      <h3
        className="text-[14px] font-semibold mb-3"
        style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}
      >
        Action Log
      </h3>
      {actionsFailed ? (
        <LoadFailed what="the action log" refused={actionsFailed.refused} onRetry={() => void fetchActions()} />
      ) : actionsLoading && actions.length === 0 ? (
        <p role="status" className="text-[13px]" style={{ color: 'var(--muted)' }}>Loading...</p>
      ) : actions.length === 0 ? (
        <p className="text-[13px]" style={{ color: 'var(--muted)' }}>
          No agent actions yet.
        </p>
      ) : (
        <div className="space-y-1.5">
          {actions.map((a) => {
            const emp = a.agent_employee_id ? employeeById.get(a.agent_employee_id) : undefined;
            const byAgent = Boolean(emp) || a.proposer === 'employee';
            const sourceLabel = emp?.name ?? getAgentActionProposerName(a);
            return (
              <div
                key={a.id}
                className="deft-soft-card flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 text-[12px] sm:flex-nowrap sm:py-2"
              >
                <span
                  className="min-w-0 text-[11px] px-2 py-0.5 rounded-full font-medium [overflow-wrap:anywhere]"
                  style={{
                    background: byAgent
                      ? PROPOSER_STYLE.employee.bg
                      : PROPOSER_STYLE.defty.bg,
                    color: byAgent
                      ? PROPOSER_STYLE.employee.fg
                      : PROPOSER_STYLE.defty.fg,
                  }}
                >
                  {sourceLabel}
                </span>
                <span style={{ color: 'var(--foreground)' }}>{labels[a.action] || a.action}</span>
                <span className="order-last w-full truncate sm:order-none sm:w-auto sm:flex-1" style={{ color: 'var(--muted)' }}>
                  {loggedSubject(a.params)}
                </span>
                <span
                  className="px-1.5 py-0.5 rounded text-[11px] font-medium"
                  style={{ color: statusColors[a.approval_status] || 'var(--muted)' }}
                >
                  {a.approval_status}
                </span>
                <span className="whitespace-nowrap" style={{ color: 'var(--muted)' }}>
                  {new Date(a.created_at).toLocaleDateString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  })}
                </span>
                {a.has_receipt && (
                  <button
                    onClick={() => setReceiptActionId(a.id)}
                    data-testid={`view-receipt-${a.id}`}
                    className="deft-btn deft-btn-secondary deft-btn-sm shrink-0"
                  >
                    View receipt
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Phase 7 — signed receipt viewer modal */}
      {receiptActionId && (
        <ReceiptViewer
          actionId={receiptActionId}
          isOpen={receiptActionId !== null}
          onClose={() => setReceiptActionId(null)}
        />
      )}

      {/* Phase 10 — turn-scoped receipt viewer (from the drawer) */}
      {turnReceiptActionId && (
        <ReceiptViewer
          actionId={turnReceiptActionId}
          isOpen={turnReceiptActionId !== null}
          onClose={() => setTurnReceiptActionId(null)}
        />
      )}

      {/* Phase 10 — trust upgrade to autonomous */}
      {drawerEmp && (
        <ConfirmDangerous
          open={confirmAutonomous}
          onClose={() => setConfirmAutonomous(false)}
          title="Upgrade trust level to AUTONOMOUS?"
          body={
            <>
              {AUTONOMOUS_EMPLOYEE_CONFIRM.map((line) => (
                <p key={line} className="mb-2 last:mb-0">
                  {line}
                </p>
              ))}
            </>
          }
          confirmWord="AUTONOMOUS"
          confirmLabel="Upgrade trust level"
          variant="warning"
          onConfirm={upgradeToAutonomous}
          testId="confirm-upgrade-autonomous"
        />
      )}

      {/* Phase 10 — delete employee */}
      {drawerEmp && (
        <ConfirmDangerous
          open={confirmDelete}
          onClose={() => setConfirmDelete(false)}
          title={`Delete ${drawerEmp.name}?`}
          body={
            <>
              <p className="mb-2">
                Soft-deletes the employee and revokes its API key. Pending
                approvals are marked expired. You can still access the audit
                log afterwards.
              </p>
              <p>
                Type the employee slug to confirm —{' '}
                <span className="font-mono">{drawerEmp.slug}</span>
              </p>
            </>
          }
          confirmWord={drawerEmp.slug}
          confirmLabel="Delete employee"
          variant="danger"
          onConfirm={deleteEmployee}
          testId="confirm-delete-employee"
        />
      )}

      {/* Drawer */}
      {drawerEmp && (
        <div
          className="deft-scrim fixed inset-0 z-50 flex justify-end"
          onClick={() => setDrawerEmp(null)}
        >
          <div
            className="w-[480px] max-w-full h-full overflow-y-auto"
            style={{ background: 'var(--surface-container)', borderLeft: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-dialog)' }}
            onClick={(e) => e.stopPropagation()}
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label={drawerEmp.name}
            tabIndex={-1}
            onKeyDown={(event) => { if (!turnReceiptActionId) holdTab(event, drawerRef.current); }}
            data-testid="employee-drawer"
          >
            <div
              className="p-5 flex items-center gap-3 sticky top-0 z-10"
              style={{ background: 'var(--surface-container)', borderBottom: '1px solid var(--ghost-border)' }}
            >
              <PersonAvatar name={drawerEmp.name} avatarUrl={drawerEmp.avatar_url} kind="agent" size={40} />
              <div className="flex-1 min-w-0">
                <p
                  className="text-[14px] font-semibold truncate"
                  style={{ color: 'var(--foreground)' }}
                >
                  {drawerEmp.name}
                </p>
                <div className="flex items-center gap-2 mt-0.5">
                  <span
                    className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                    style={{
                      background: PROPOSER_STYLE.employee.bg,
                      color: PROPOSER_STYLE.employee.fg,
                    }}
                  >
                    {PROPOSER_STYLE.employee.label}
                  </span>
                  <AgentStateNote state={agentStateLabel(drawerEmp)} />
                  {drawerEmp.trust_level && <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    trust: {drawerEmp.trust_level}
                  </span>}
                </div>
              </div>
              <button
                onClick={() => setDrawerEmp(null)}
                className="deft-icon-button"
                aria-label="Close drawer"
                data-testid="drawer-close"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-5">
              {/* Phase 10 — destructive action gates */}
              <div className="flex items-start gap-2 mb-4">
                {drawerEmp.trust_level && <EmployeeTrustActions
                  trustLevel={drawerEmp.trust_level}
                  canEdit={canEditTrust && !!drawerEmp.management?.can_manage && !drawerPersonalNote}
                  readOnlyNote={drawerPersonalNote ?? undefined}
                  busy={employeeTrustBusy}
                  onUpgrade={drawerEmp.owner_left ? undefined : () => setConfirmAutonomous(true)}
                  onLower={lowerEmployeeTrust}
                />}
                {!drawerPersonalNote && (
                  <button
                    onClick={() => setConfirmDelete(true)}
                    disabled={!drawerEmp.management?.can_manage}
                    title={managementNote(drawerEmp, user?.id)}
                    className="deft-btn deft-btn-danger deft-btn-sm"
                    data-testid="delete-employee-btn"
                  >
                    Delete
                  </button>
                )}
              </div>

              {/* Recent turns header + filter bar */}
              <div className="flex items-center justify-between mb-2">
                <h4
                  className="text-[12px] font-semibold"
                  style={{ color: 'var(--foreground)' }}
                >
                  Recent turns
                </h4>
                <div className="flex gap-1.5">
                  <select
                    value={turnFilterTrigger}
                    onChange={(e) => {
                      setTurnsLimit(20);
                      setTurnFilterTrigger(e.target.value);
                    }}
                    className="deft-input w-auto text-[12px]"
                    data-testid="turn-filter-trigger"
                    aria-label="Filter turns by trigger"
                  >
                    <option value="">all triggers</option>
                    <option value="chat_mention">chat_mention</option>
                    <option value="cron">cron</option>
                    <option value="webhook">webhook</option>
                    <option value="event">event</option>
                  </select>
                  <select
                    value={turnFilterResult}
                    onChange={(e) => {
                      setTurnsLimit(20);
                      setTurnFilterResult(e.target.value);
                    }}
                    className="deft-input w-auto text-[12px]"
                    data-testid="turn-filter-result"
                    aria-label="Filter turns by result"
                  >
                    <option value="">all results</option>
                    <option value="success">success</option>
                    <option value="error">error</option>
                    <option value="timeout">timeout</option>
                    <option value="rejected_approval">rejected</option>
                  </select>
                </div>
              </div>

              {drawerTurnsLoading ? (
                <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
                  Loading...
                </p>
              ) : turnsFailed ? (
                <LoadFailed
                  what="recent turns"
                  refused={turnsFailed.refused}
                  onRetry={() => void fetchTurns(drawerEmp.id, turnsLimit, turnFilterTrigger, turnFilterResult)}
                />
              ) : drawerTurns.length === 0 ? (
                <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
                  No recent turns.
                </p>
              ) : (
                <>
                  <div className="space-y-1.5">
                    {drawerTurns.map((turn) => {
                      const expanded = expandedTurn === turn.id;
                      const cost = computeTurnCostUsd(
                        turn.model_name,
                        turn.tokens_in,
                        turn.tokens_out,
                      );
                      const receiptActionId = turnReceiptIds[turn.id];
                      return (
                        <SessionTurnCard
                          key={turn.id}
                          turn={turn}
                          expanded={expanded}
                          costUsd={cost}
                          receiptAvailable={Boolean(receiptActionId)}
                          onViewReceipt={
                            receiptActionId
                              ? () => setTurnReceiptActionId(receiptActionId)
                              : undefined
                          }
                          onToggle={() => {
                            const next = expanded ? null : turn.id;
                            setExpandedTurn(next);
                            if (next) void checkReceipt(turn.id);
                          }}
                        />
                      );
                    })}
                  </div>
                  {drawerTurns.length >= turnsLimit && turnsLimit < 100 && (
                    <button
                      onClick={() => setTurnsLimit(Math.min(turnsLimit + 20, 100))}
                      className="deft-btn deft-btn-secondary deft-btn-sm w-full mt-2"
                      data-testid="turns-load-more"
                    >
                      Load more
                    </button>
                  )}
                </>
              )}

            </div>
          </div>
        </div>
      )}

    </div>
    {/* UX sweep — save-as-template modal */}
    {saveTemplateFor && (
      <SaveAsTemplateModal
        employee={saveTemplateFor}
        onClose={() => setSaveTemplateFor(null)}
        onSuccess={(msg) => {
          flash('success', msg);
          setSaveTemplateFor(null);
        }}
      />
    )}
    </div>
  );
}

// UX sweep — modal that collects slug/name/description and POSTs
// to /save-as-template.
function SaveAsTemplateModal({
  employee,
  onClose,
  onSuccess,
}: {
  employee: Pick<Employee, 'id' | 'name' | 'slug' | 'project_ids'>;
  onClose: () => void;
  onSuccess: (msg: string) => void;
}) {
  const [slug, setSlug] = useState(`${employee.slug}-template`);
  const [name, setName] = useState(`${employee.name} (template)`);
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setSaving(true);
    setError(null);
    const saved = await send(api.post(`/api/agent-employees/${employee.id}/save-as-template`, {
      slug,
      name,
      description: description.trim() || `Template seeded from ${employee.name}`,
    }));
    if (saved.ok) onSuccess(`Template "${name}" saved.`);
    else setError(saved.reason);
    setSaving(false);
  };

  return (
    <AppDialog
      onClose={onClose}
      title={`Save ${employee.name} as template`}
      width={448}
      footer={
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-secondary deft-btn-sm">
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={saving || !slug || !name}
            className="deft-btn deft-btn-primary deft-btn-sm"
          >
            {saving ? 'Saving…' : 'Save template'}
          </button>
        </div>
      }
    >
      <p className="mb-3 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        Owners and admins can choose it as a saved template when they connect an agent.
      </p>
      {!!employee.project_ids?.length && (
        <p className="mb-3 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
          The template does not keep the projects chosen for {employee.name}. An agent connected from it can work in every project.
        </p>
      )}
      <div className="space-y-3">
        <label className="block">
          <span className="deft-label">Slug</span>
          <input
            type="text"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            pattern="[a-z0-9\-]+"
            className="deft-input mt-1 font-mono"
          />
        </label>
        <label className="block">
          <span className="deft-label">Name</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="deft-input mt-1"
          />
        </label>
        <label className="block">
          <span className="deft-label">Description</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={2}
            placeholder="Short description shown in the wizard"
            className="deft-input mt-1"
          />
        </label>
      </div>
      {error && (
        <div className="mt-2 rounded-lg bg-[var(--danger-subtle)] px-3 py-2 text-[12px]" role="alert" style={{ color: 'var(--on-surface)' }}>
          {error}
        </div>
      )}
    </AppDialog>
  );
}
