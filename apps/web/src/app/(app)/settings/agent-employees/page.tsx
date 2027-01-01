'use client';

import { useCallback, useState, useMemo, type ReactNode } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { useAgentListPoll } from '@/hooks/use-agent-status-poll';
import { runtimeLabel } from '@/lib/agent-runtime-catalog';
import type { LucideIcon } from 'lucide-react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Plus,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  AGENT_EMPLOYEE_FLEET_FILTERS,
  countAgentEmployeeFleet,
  filterAndSortAgentEmployeeFleet,
  type AgentEmployeeFleetFilter,
} from '@/lib/agent-employee-fleet';
import { presetShortLabel, type AgentAccessProfile } from '@/components/agent-access-preset-section';
import { AgentOwnerLeft } from '@/components/agent-owner-left';
import { AgentStateNote } from '@/components/agent-state-note';
import { EmptyState } from '@/components/empty-state';
import { LoadFailed } from '@/components/load-failed';
import { PersonalAgentsSwitch } from '@/components/personal-agents-switch';
import { PersonAvatar } from '@/components/person-avatar';
import { agentStateLabel } from '@/lib/agent-state';
import { agentEmployeeLifecycle, NEEDS_KEY, type AgentEmployeeHealth, type AgentEmployeeLifecycle } from '@/lib/agent-employee-status';
import { OWNER_ONLY_AGENT_NOTE, othersPersonalAgentNote, ownsWithoutManaging, type AgentManagement } from '@/lib/agent-management';
import { bringIntoView, send } from '@/lib/settings-request';
import { formatRelative } from '@/lib/time';
import { atDailyLimit, dailyActionsText, DAILY_LIMIT_REACHED } from '@/lib/agent-daily-limit';

type AgentEmployee = {
  id: string;
  name: string;
  slug: string;
  role: string;
  is_active: boolean;
  is_byoa: boolean;
  trust_level: string;
  max_daily_actions: number;
  daily_action_count?: number;
  avatar_url: string | null;
  created_at: string;
  last_heartbeat_at: string | null;
  last_mcp_call_at: string | null;
  last_work_outcome_at: string | null;
  byoa_model_info: string | null;
  heartbeat_enabled: boolean;
  heartbeat_interval_min: number;
  runtime_kind: string;
  wake_mode?: string;
  certification_status: string;
  has_key?: boolean;
  unhealthy: boolean;
  unhealthy_reason: string | null;
  pending_action_count?: number;
  recent_turn_count_24h?: number;
  last_turn_at?: string | null;
  channel_last_seen_at?: string | null;
  channel_status?: string | null;
  program_status?: AgentEmployeeHealth['program_status'];
  program_access?: AgentEmployeeHealth['program_access'];
  viewer_can_use?: boolean;
  installed_skill_count?: number;
  required_workspace_skill_installed?: boolean;
  management?: AgentManagement;
  personal_agent?: string | null;
  access_profile?: Pick<AgentAccessProfile, 'preset' | 'owner_name' | 'owner_user_id' | 'allowed_user_ids'>;
  owner_left?: boolean;
};

const ROLE_LABELS: Record<string, string> = {
  project_manager: 'Project Manager',
  engineering_lead: 'Engineering Lead',
  executive_assistant: 'Executive Assistant',
  product_designer: 'Product Designer',
  qa_engineer: 'QA Engineer',
  customer_success: 'Customer Success',
  community_manager: 'Community Manager',
  cfo: 'CFO',
  superintendent: 'Superintendent',
  custom: 'Custom',
};

const TRUST_LABELS: Record<string, string> = {
  conservative: 'Conservative',
  standard: 'Standard',
  autonomous: 'Autonomous',
};

const isSelfHosted = process.env.NEXT_PUBLIC_DEFT_SELF_HOSTED === 'true';

/** Each state's colours: the same pairs the task statuses use. */
const tone = (name: 'done' | 'progress' | 'review' | 'blocked' | 'neutral') =>
  ({ color: `var(--status-${name}-fg)`, background: `var(--status-${name}-bg)` });
const STATUS_TONES = {
  green: tone('done'),
  blue: tone('progress'),
  amber: tone('review'),
  red: tone('blocked'),
  gray: tone('neutral'),
  purple: tone('neutral'),
} as const;

function FleetMetric({ icon: Icon, label, value, tone = 'default' }: {
  icon: LucideIcon;
  label: string;
  value: number;
  tone?: 'default' | 'good' | 'warning' | 'danger';
}) {
  const color = tone === 'good' ? 'var(--status-done-fg)'
    : tone === 'warning' ? 'var(--status-review-fg)'
      : tone === 'danger' ? 'var(--status-blocked-fg)'
        : 'var(--on-surface)';
  return (
    <div className="deft-soft-card min-h-[72px] p-3">
      <div className="deft-label flex items-center gap-1.5 text-[var(--on-surface-variant)]">
        <Icon size={12} strokeWidth={1.8} />
        {label}
      </div>
      <p className="mt-2 text-[23px] font-semibold leading-none" style={{ color }}>{value}</p>
    </div>
  );
}

function AgentDetails({ href, children }: { href: string | null; children: ReactNode }) {
  const className = 'flex min-w-0 flex-1 items-start gap-2.5';
  return href ? <Link href={href} className={className}>{children}</Link> : <div className={className}>{children}</div>;
}

function listAdvice(emp: AgentEmployee, canOpen: boolean, { label, detail }: AgentEmployeeLifecycle) {
  if (label === NEEDS_KEY && (!canOpen || emp.management?.can_manage === false)) {
    return `none of its keys works any more, so ask ${emp.management?.owner_only ? 'a workspace owner' : 'a workspace owner or admin'} to make a new one`;
  }
  const state = emp.program_status?.state;
  if (!state) return detail;
  // On, and still paused: the workspace has members' own agents off.
  if (state === 'paused' && emp.is_active) return detail;
  if (!canOpen) {
    const person = emp.access_profile?.owner_name || 'a workspace owner or admin';
    if (state === 'stopped' && !emp.is_active) return `It is also paused. Ask ${person} to have it restarted, then resumed.`;
    if (['paused', 'stopped', 'signed_out', 'not_installed', 'setup_required', 'offline'].includes(state)) {
      return `Ask ${person} for help starting ${emp.name}.`;
    }
  }
  if (state === 'setup_required') return 'Open the Developer page for setup instructions.';
  if (state === 'offline') return 'Open the Developer page for the command to start it again.';
  return detail;
}

/** Whether a member's own agent runs now, from when its program was last heard; the page reads this again every 15 seconds. */
function personalAgentSeen(emp: AgentEmployee): string {
  if (!emp.channel_last_seen_at) return 'Never connected';
  const running = emp.is_active && emp.channel_status === 'connected' && Date.now() - Date.parse(emp.channel_last_seen_at) < 60_000;
  return running ? 'Running now' : `Last seen ${formatRelative(emp.channel_last_seen_at)}`;
}

export default function AgentEmployeesPage() {
  const { user } = useAuth();
  const { refreshOrgMembers } = useChatContext();
  const canOpenDeveloper = user?.role === 'owner' || user?.role === 'admin';
  const [employees, setEmployees] = useState<AgentEmployee[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  // Why an action was refused, said on the row of the agent it was for.
  const [refusal, setRefusal] = useState<{ id: string; reason: string } | null>(null);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const [search, setSearch] = useState('');
  const [fleetFilter, setFleetFilter] = useState<AgentEmployeeFleetFilter>('all');

  const fetchEmployees = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.fetch('/api/agent-employees?expand=stats', { signal });
      if (signal?.aborted) return;
      if (!res.ok) {
        // Someone who may no longer see the agents keeps none of them on screen.
        if (res.status === 403) setEmployees([]);
        setLoadFailed({ refused: res.status === 403 });
        return;
      }
      const rows = await res.json();
      if (signal?.aborted) return;
      setEmployees(rows);
      setLoadFailed(null);
    } catch {
      if (!signal?.aborted) setLoadFailed({ refused: false });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useAgentListPoll(fetchEmployees, setEmployees, 15_000);

  const fleetCounts = useMemo(() => countAgentEmployeeFleet(employees), [employees]);
  const visibleEmployees = useMemo(
    () => filterAndSortAgentEmployeeFleet(employees, fleetFilter, search),
    [employees, fleetFilter, search],
  );

  const handleToggleActive = async (emp: AgentEmployee) => {
    setRefusal(null);
    setTogglingId(emp.id);
    const answer = await send(api.post(`/api/agent-employees/${emp.id}/${emp.is_active ? 'pause' : 'resume'}`));
    if (answer.ok) {
      refreshOrgMembers?.();
      if (emp.program_status) await fetchEmployees();
      else setEmployees((prev) => prev.map((e) => (e.id === emp.id ? { ...e, is_active: !e.is_active } : e)));
    } else {
      setRefusal({ id: emp.id, reason: answer.reason });
    }
    setTogglingId(null);
  };

  const handleDelete = async (id: string) => {
    setRefusal(null);
    const answer = await send(api.delete(`/api/agent-employees/${id}`));
    if (answer.ok) {
      refreshOrgMembers?.();
      setEmployees((prev) => prev.filter((e) => e.id !== id));
    } else {
      setRefusal({ id, reason: answer.reason });
    }
    setConfirmDelete(null);
  };

  return (
    <div className="relative h-full overflow-y-auto">
    <div className="mx-auto w-full max-w-[980px] p-4 md:p-6">
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
            Agent employees
          </h1>
          <p className="mt-1 max-w-[620px] text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            Connected agents — put Claude, Codex, or a team agent on call in Deft. Each agent runs on your own runtime and replies as itself.
          </p>
        </div>
        {/* A guest cannot connect an agent. A member is told whom to ask. */}
        {!user || user.role === 'guest' ? null : isSelfHosted ? (
          <Link href="/settings/agent-employees/create" className="deft-btn deft-btn-primary self-start">
            <ExternalLink size={13} />
            Connect external agent
          </Link>
        ) : (
          <Link href="/settings/agent-employees/create" className="deft-btn deft-btn-primary self-start">
            <Plus size={13} />
            Create agent
          </Link>
        )}
      </div>

      <nav className="deft-tabs no-scrollbar mb-4" aria-label="Agent employee settings">
        <Link href="/settings/agent-employees" className="deft-tab" aria-current="page">Employees</Link>
        <Link href="/settings/agent" className="deft-tab">Governance & audit</Link>
      </nav>

      {canOpenDeveloper && <PersonalAgentsSwitch onChanged={() => void fetchEmployees()} />}

      {loadFailed && (
        <LoadFailed what="agent employees" refused={loadFailed.refused} onRetry={() => void fetchEmployees()} className="mb-4" />
      )}

      {!loading && employees.length > 0 && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-4">
            <FleetMetric icon={Users} label="Total" value={employees.length} />
            <FleetMetric icon={CheckCircle2} label="Active" value={fleetCounts.active} tone="good" />
            <FleetMetric icon={AlertTriangle} label="Attention" value={fleetCounts.attention} tone="danger" />
            <FleetMetric icon={Clock3} label="Setup" value={fleetCounts.setup} tone="warning" />
          </div>
          <div className="deft-soft-card mb-4 p-3">
            <label className="relative block">
              <Search
                size={15}
                strokeWidth={1.7}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
                style={{ color: 'var(--on-surface-variant)' }}
              />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search agents, roles, runtimes..."
                aria-label="Search agent employees"
                className="deft-input pl-9"
              />
            </label>
            <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Filter agent employees">
              {AGENT_EMPLOYEE_FLEET_FILTERS.map((filter) => {
                const count = filter.id === 'all' ? employees.length : fleetCounts[filter.id];
                return (
                  <button
                    key={filter.id}
                    type="button"
                    onClick={() => setFleetFilter(filter.id)}
                    className="deft-pill"
                    data-active={fleetFilter === filter.id}
                    aria-pressed={fleetFilter === filter.id}
                  >
                    {filter.label} <span className="deft-count">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {loading ? (
        <div className="py-12 text-center text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Loading...
        </div>
      ) : employees.length === 0 ? (
        !loadFailed && (
          <div className="deft-soft-card">
            <EmptyState
              icon={<Bot size={18} />}
              title="No connected agents yet."
              description="Put Claude, Codex, or a team agent on call in Deft."
            />
          </div>
        )
      ) : (
        <div className="space-y-2">
          {visibleEmployees.length === 0 && (
            <div className="rounded-2xl border border-dashed border-[var(--outline-variant)] px-4 py-10 text-center text-[13px] text-[var(--on-surface-variant)]">
              No agent employees match this view.
            </div>
          )}
          {visibleEmployees.map((emp) => {
            const lifecycle = agentEmployeeLifecycle(emp);
            const lifecycleTone = STATUS_TONES[lifecycle.tone];
            const state = emp.program_status ? null : agentStateLabel(emp);
            const personalNote = othersPersonalAgentNote(emp, user?.id);
            // A member's own Claude or Codex has no settings here: it can be paused, resumed and deleted.
            const membersOwn = Boolean(emp.personal_agent);
            const limitReached = !emp.program_status && atDailyLimit(emp.daily_action_count, emp.max_daily_actions);
            return (
            <div
              key={emp.id}
              className="deft-soft-card flex flex-col gap-2 px-3 py-2.5 md:flex-row md:flex-wrap md:items-center md:gap-3"
            >
              {/* Clickable area: avatar + name/role + secondary metadata */}
              <AgentDetails href={!membersOwn && (canOpenDeveloper || !emp.program_status) ? `/settings/agent-employees/${emp.id}/developer` : null}>
                <PersonAvatar name={emp.name} avatarUrl={emp.avatar_url} kind="agent" size={36} />

                {/* Name, role, and secondary metadata stacked */}
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p
                      title={emp.name}
                      className="max-w-full truncate text-[14px] font-medium"
                      style={{ color: 'var(--on-surface)' }}
                    >
                      {emp.name}
                    </p>
                    {state !== lifecycle.label && <AgentStateNote state={state} />}
                    <span className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium" style={lifecycleTone}>
                      <span className="w-1.5 h-1.5 rounded-full" style={{ background: lifecycleTone.color }} />
                      {lifecycle.label}
                    </span>
                    <span className="min-w-0 text-[11px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                      {listAdvice(emp, canOpenDeveloper && !membersOwn, lifecycle)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                    {emp.access_profile?.owner_name && (
                      <span className="min-w-0 text-[11px] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                        Owner: {emp.access_profile.owner_name}
                      </span>
                    )}
                    {emp.access_profile && emp.program_status?.state !== 'restricted' && (
                      <span
                        className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={STATUS_TONES.gray}
                        title="Who can use this agent"
                      >
                        {presetShortLabel(emp.program_access ?? emp.access_profile.preset)}
                      </span>
                    )}
                    {!membersOwn && <span className="text-[11px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>
                      {ROLE_LABELS[emp.role] || emp.role}
                    </span>}
                    {emp.trust_level && <span className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {TRUST_LABELS[emp.trust_level] || emp.trust_level}
                    </span>}
                    <span className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {runtimeLabel(emp.runtime_kind)}{!emp.program_status && emp.wake_mode && ` / ${emp.wake_mode}`}
                    </span>
                    {!membersOwn && emp.installed_skill_count !== undefined && <span className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {emp.installed_skill_count} skill{emp.installed_skill_count === 1 ? '' : 's'}
                    </span>}
                    <div className="flex items-center gap-1">
                      {emp.heartbeat_enabled && (
                        <span style={{ fontSize: '11px', color: 'var(--on-surface-variant)', marginLeft: '4px' }}>
                          &#9829; every {emp.heartbeat_interval_min}m
                        </span>
                      )}
                    </div>
                    {/* The server leaves this, the skills and how it wakes up out for a guest. */}
                    {typeof emp.daily_action_count === 'number' && (membersOwn ? typeof emp.max_daily_actions === 'number' : emp.viewer_can_use !== false) && <span className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {dailyActionsText(emp.daily_action_count, emp.max_daily_actions)}
                    </span>}
                    {membersOwn && canOpenDeveloper && (
                      <span className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>{personalAgentSeen(emp)}</span>
                    )}
                    {limitReached && (
                      <span data-daily-limit="" className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium" style={STATUS_TONES.amber}>
                        {DAILY_LIMIT_REACHED}
                      </span>
                    )}
                    {emp.unhealthy && (
                      <span className="sr-only">Stopped: {emp.unhealthy_reason || 'needs attention'}</span>
                    )}
                  </div>
                </div>
              </AgentDetails>

              {/* Controls stay aligned on desktop and wrap below the identity on mobile. Only someone who may manage
                  this agent has them. An agent that is or was an owner or admin is the owner's to pause or delete.
                  Someone else's personal agent can only be paused. */}
              {emp.management?.can_manage !== false ? (
              <div className="ml-11 flex flex-shrink-0 flex-wrap items-center gap-3 md:ml-0">
                {/* Its usage page: today's count and, for owners and admins, the reset; for a stopped agent, recovery too. */}
                {membersOwn ? null : emp.unhealthy ? (
                  <Link
                    href={`/settings/agent-employees/${emp.id}/heartbeats`}
                    aria-label={`Recovery options for ${emp.name}`}
                    className="deft-btn deft-btn-secondary deft-btn-sm"
                  >
                    Recovery options
                  </Link>
                ) : (
                  <Link
                    href={`/settings/agent-employees/${emp.id}/heartbeats`}
                    aria-label={`Usage for ${emp.name}`}
                    className="deft-btn deft-btn-secondary deft-btn-sm"
                  >
                    Usage
                  </Link>
                )}
                {!emp.owner_left && (emp.is_active || !personalNote || membersOwn) && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); handleToggleActive(emp); }}
                    disabled={togglingId === emp.id}
                    className="deft-control deft-control-sm flex shrink-0 items-center justify-center"
                    title={emp.is_active ? 'Pause agent' : 'Resume agent'}
                    aria-label={emp.is_active ? `Pause ${emp.name}` : `Resume ${emp.name}`}
                  >
                    <span
                      className="deft-switch relative block h-5 w-9 rounded-full border"
                      style={{
                        background: emp.is_active ? 'var(--accent-fill)' : 'var(--outline)',
                        borderColor: emp.is_active ? 'var(--primary-container)' : 'var(--input-border)',
                      }}
                    >
                      <span
                        className="deft-switch-thumb absolute h-4 w-4 rounded-full bg-white"
                        style={{ top: 1, left: 1, transform: emp.is_active ? 'translateX(16px)' : 'translateX(0)' }}
                      />
                    </span>
                  </button>
                )}

                {/* Delete */}
                {personalNote && !membersOwn ? null : confirmDelete === emp.id ? (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleDelete(emp.id)}
                      className="deft-btn deft-btn-danger deft-btn-sm"
                    >
                      Confirm
                    </button>
                    <button onClick={() => setConfirmDelete(null)} className="deft-icon-button" aria-label="Keep this agent">
                      <X size={12} />
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmDelete(emp.id)}
                    className="deft-icon-button"
                    title="Delete agent"
                    aria-label={`Delete ${emp.name}`}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
              ) : emp.management.owner_only ? (
                <span className="ml-11 flex-shrink-0 text-[11px] md:ml-0" style={{ color: 'var(--on-surface-variant)' }} title={OWNER_ONLY_AGENT_NOTE}>
                  Workspace owner only
                </span>
              ) : !membersOwn && ownsWithoutManaging(emp, user?.id) && (
                <Link
                  href={`/settings/agent-employees/${emp.id}/heartbeats`}
                  aria-label={`Usage for ${emp.name}`}
                  className="deft-btn deft-btn-secondary deft-btn-sm ml-11 self-start md:ml-0 md:self-auto"
                >
                  Usage
                </Link>
              )}
              {personalNote && (!emp.owner_left || membersOwn) && emp.management?.can_manage !== false && (
                <p className="ml-11 text-[11px] md:basis-full" style={{ color: 'var(--on-surface-variant)' }}>{personalNote}</p>
              )}
              {refusal?.id === emp.id && (
                <p role="alert" ref={bringIntoView} className="rounded-xl bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)] [overflow-wrap:anywhere] md:basis-full">
                  {refusal.reason}
                </p>
              )}
              {!membersOwn && <AgentOwnerLeft agent={emp} onChanged={fetchEmployees} className="md:basis-full" />}
            </div>
            );
          })}
        </div>
      )}
    </div>
    </div>
  );
}
