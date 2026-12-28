import { ownAgentKind } from './agent-bridge-setup';
import { accessModeOf } from './agent-posting-only';

export type AgentEmployeeHealth = {
  runtime_kind?: string | null;
  is_active?: boolean;
  unhealthy?: boolean;
  unhealthy_reason?: string | null;
  certification_status?: string | null;
  /** False when no key signs it in any more. Left out by an older server, and for somebody who may not use it. */
  has_key?: boolean;
  pending_action_count?: number;
  last_mcp_call_at?: string | null;
  last_heartbeat_at?: string | null;
  last_turn_at?: string | null;
  last_work_outcome_at?: string | null;
  channel_last_seen_at?: string | null;
  channel_status?: string | null;
  required_workspace_skill_installed?: boolean;
  disabled_tools?: string[] | null;
  program_status?: { state: string; title: string; detail: string };
  program_access?: 'private' | 'team' | 'workspace';
};

export type AgentEmployeeLifecycle = {
  label: string;
  detail: string;
  tone: 'green' | 'blue' | 'amber' | 'red' | 'gray' | 'purple';
};

function validTime(value?: string | null) {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestTime(...values: Array<string | null | undefined>) {
  return Math.max(0, ...values.map(validTime));
}

export function formatAgentAge(value?: string | null, now = Date.now()) {
  const timestamp = validTime(value);
  if (!timestamp) return 'never';
  const elapsedMinutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (elapsedMinutes < 1) return 'just now';
  if (elapsedMinutes < 60) return `${elapsedMinutes}m ago`;
  const hours = Math.floor(elapsedMinutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function latestAgentContact(emp: AgentEmployeeHealth) {
  if (ownAgentKind(emp.runtime_kind)) return emp.channel_last_seen_at ?? null;
  const values = [emp.last_mcp_call_at, emp.last_heartbeat_at, emp.channel_last_seen_at];
  const timestamp = latestTime(...values);
  if (!timestamp) return null;
  return values.find((value) => validTime(value) === timestamp) ?? null;
}

/** The server decides whether this viewer would get an answer. This page only formats that decision. */
const PROGRAM_LABELS = {
  removed: ['Removed', 'gray'],
  paused: ['Paused', 'gray'],
  stopped: ['Stopped', 'red'],
  posting_only: ['Post messages only', 'gray'],
  daily_limit: ['Daily limit reached', 'amber'],
  signed_out: ['Signed out', 'amber'],
  not_installed: ['Not installed', 'amber'],
  offline: ['Offline', 'gray'],
  setup_required: ['Not started', 'amber'],
  backlogged: ['Waiting', 'amber'],
  restricted: ['Private', 'gray'],
  working: ['Working', 'blue'],
  ready: ['Online', 'green'],
} as const satisfies Record<string, readonly [string, AgentEmployeeLifecycle['tone']]>;

export function programDisplay(agent: Pick<AgentEmployeeHealth, 'program_status' | 'program_access'>) {
  const state = agent.program_status?.state;
  if (state === 'restricted' && agent.program_access === 'team') return ['Team', 'gray'] as const;
  return state && Object.hasOwn(PROGRAM_LABELS, state) ? PROGRAM_LABELS[state as keyof typeof PROGRAM_LABELS] : null;
}

function ownAgentLifecycle(emp: AgentEmployeeHealth): AgentEmployeeLifecycle {
  const status = emp.program_status;
  const display = programDisplay(emp);
  if (!status || !display) return { label: 'Status unavailable', detail: 'Open the Developer page for details.', tone: 'gray' };
  const [label, tone] = display;
  const detail = status.state === 'backlogged' ? `${status.title}. ${status.detail}` : status.detail;
  return { label, detail, tone };
}

function approvalWaiting(count: number): AgentEmployeeLifecycle {
  return { label: 'Approval waiting', detail: `${count} action${count === 1 ? ' needs' : 's need'} review`, tone: 'amber' };
}

function working(workAt: number, now: number): AgentEmployeeLifecycle {
  return { label: 'Working', detail: `activity ${formatAgentAge(new Date(workAt).toISOString(), now)}`, tone: 'green' };
}

export const NEEDS_KEY = 'Needs a new key';

export function agentEmployeeLifecycle(emp: AgentEmployeeHealth, now = Date.now()): AgentEmployeeLifecycle {
  if (ownAgentKind(emp.runtime_kind)) return ownAgentLifecycle(emp);
  if (emp.unhealthy || emp.channel_status === 'error' || emp.channel_status === 'degraded') {
    return {
      label: 'Needs attention',
      // A guest is not told the reason.
      detail: emp.unhealthy_reason || (emp.unhealthy ? 'an admin has to look at it' : 'runtime health check failed'),
      tone: 'red',
    };
  }
  if (emp.is_active === false) return { label: 'Paused', detail: 'will not pick up new work', tone: 'gray' };
  // One that was never connected is a draft, below.
  if (emp.has_key === false && emp.certification_status && emp.certification_status !== 'draft') {
    return { label: NEEDS_KEY, detail: 'none of its keys works any more, so make a new one on its Developer page', tone: 'amber' };
  }
  // It is never given work, so neither the employee check nor a connection says anything about it.
  if (accessModeOf(emp.disabled_tools) === 'post_only') {
    if ((emp.pending_action_count ?? 0) > 0) return approvalWaiting(emp.pending_action_count!);
    const [label, tone] = PROGRAM_LABELS.posting_only;
    return { label, detail: 'It does not answer questions.', tone };
  }

  if (emp.channel_status === 'disconnected') {
    const contact = latestAgentContact(emp);
    return {
      label: 'Offline',
      detail: contact ? `last runtime contact ${formatAgentAge(contact, now)}` : 'runtime is not connected',
      tone: 'gray',
    };
  }

  if (emp.required_workspace_skill_installed === false) {
    return { label: 'Setup incomplete', detail: 'Deft Workspace skill is missing', tone: 'amber' };
  }

  if (emp.certification_status !== 'verified') {
    if (emp.certification_status === 'challenge_issued') {
      return { label: 'Certifying', detail: 'waiting for the end-to-end employee check', tone: 'amber' };
    }
    if (emp.certification_status === 'mcp_reachable') {
      return { label: 'Setup incomplete', detail: 'MCP works, but the employee check has not passed', tone: 'amber' };
    }
    if (emp.certification_status === 'token_issued') {
      return { label: 'Setup incomplete', detail: 'waiting for the first runtime call', tone: 'amber' };
    }
    return { label: 'Draft', detail: 'finish setup and certify the runtime', tone: 'gray' };
  }

  const contact = latestAgentContact(emp);
  const contactAt = validTime(contact);
  const workAt = latestTime(emp.last_work_outcome_at, emp.last_turn_at);
  const contactAge = contactAt ? Math.max(0, now - contactAt) : Number.POSITIVE_INFINITY;
  const workAge = workAt ? Math.max(0, now - workAt) : Number.POSITIVE_INFINITY;

  if (!contactAt) {
    if (emp.certification_status === 'verified') {
      return { label: 'Ready to connect', detail: 'certified, but no runtime contact yet', tone: 'purple' };
    }
  }

  if ((emp.pending_action_count ?? 0) > 0) return approvalWaiting(emp.pending_action_count!);
  if (workAge < 15 * 60_000) return working(workAt, now);
  if (contactAge < 5 * 60_000) {
    return { label: 'Online', detail: 'runtime connected and ready', tone: 'green' };
  }
  if (contactAge < 60 * 60_000) {
    return { label: 'Idle', detail: `runtime seen ${formatAgentAge(contact, now)}`, tone: 'blue' };
  }
  return { label: 'Offline', detail: `last runtime contact ${formatAgentAge(contact, now)}`, tone: 'gray' };
}

export function agentConnectionStatus(emp: AgentEmployeeHealth, now = Date.now()) {
  if (ownAgentKind(emp.runtime_kind)) return ownAgentLifecycle(emp);
  if (accessModeOf(emp.disabled_tools) === 'post_only') {
    const [label, tone] = PROGRAM_LABELS.posting_only;
    return { label, tone };
  }
  const contact = latestAgentContact(emp);
  if (emp.channel_status === 'disconnected') {
    return {
      label: contact ? `Disconnected - last seen ${formatAgentAge(contact, now)}` : 'Disconnected',
      tone: 'gray' as const,
    };
  }
  if (!contact) return { label: 'Never connected', tone: 'gray' as const };
  const elapsedMinutes = Math.max(0, Math.floor((now - validTime(contact)) / 60_000));
  if (elapsedMinutes < 5) return { label: 'Connected', tone: 'green' as const };
  return { label: `Last seen ${formatAgentAge(contact, now)}`, tone: elapsedMinutes < 60 ? 'amber' as const : 'gray' as const };
}
