/**
 * WidgetApiFacade
 *
 * A curated, stable surface that widgets consume instead of importing @/lib/api
 * directly. This is the boundary that lets us later:
 *   - sandbox third-party widgets (iframe/worker) — they talk to the facade
 *     over postMessage instead of calling fetch()
 *   - swap the underlying transport (REST → GraphQL → local state) without
 *     editing any widget
 *   - enforce permission scopes per widget when third-party widgets arrive
 *
 * Rule: if a widget needs a new API call, add it here first. Widgets must not
 * reach into @/lib/api on their own.
 */
import { api } from '@/lib/api';
import { getUserTimezone } from '@/lib/time';
import { actionFromApproval, type ApprovalAction } from '@/lib/approval-action';
import { postApprovalDecision, TaskChangedError } from '@/lib/approval-decision';
import { getApprovalMutationStatus, retryableApprovalMessage } from '@/lib/agent-action-presentation';
import { resolvePrepReportName } from './dashboard-helpers';

// ───── domain types (re-exported so widgets don't import from page.tsx) ─────

export type Task = {
  id: string; title: string; status: string;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  project_prefix: string; project_name: string; number: number;
  due_date: string | null;
  /** My Tasks does not list it. */
  is_subtask?: boolean;
};

export type UnreadSpace = {
  space_id: string; space_name: string; space_type: string;
  unread_count: number; last_message: string | null;
  last_message_by: string | null; last_message_at: string | null;
  /** In a direct message: what the other one is (`agent` or a person). */
  dm_kind?: string | null;
};

export type Project = {
  id: string; name: string; prefix: string; color: string | null;
  total_tasks: number; done_tasks: number; my_tasks: number;
};

export type Activity = {
  id: string; action: string; user_name: string | null; user_kind?: string | null;
  task_number: number | null; task_title: string | null;
  task_prefix: string | null; new_value: string | null; created_at: string;
};

export type Standup = {
  summary: string;
  date: string;
  generator?: 'agent' | 'fallback' | 'native';
  model?: string | null;
} | null;

export type HealthCard = {
  userId: string; name: string; status: 'green' | 'yellow' | 'red';
  insight: string; activeTasks: number; overdueTasks: number;
  messageCount: number; blockers: string[];
};

export type TeamHealth = {
  healthCards: HealthCard[];
  actionItems: unknown[];
  wins: string[];
  summary: string;
  created_at?: string | null;
};

/** Each person's tasks as they are now, most overdue first; the dates are the workspace's. */
export type TeamWorkload = {
  today: string; yesterday: string; week_end: string;
  people: { user_id: string; name: string; active: number; overdue: number; due_this_week: number }[];
};

export type OneOnePrep = {
  id: string;
  report_id: string;
  report_name: string;
  prep_content: Record<string, any>;
  created_at: string;
};

export type Insights = {
  activity: { messages_sent: number; tasks_completed: number; spaces_active: string[] };
  expertise: { topic: string; score: number }[];
  pace: { week: string; completed: number }[];
};

export type AgentActivity = {
  id: string; action: string; params: any; result: any;
  approval_status: string; executed_at: string | null;
  created_at: string; error: string | null; agent_employee_id: string | null;
  /** True when the viewer can approve or reject it in the Inbox. */
  viewer_can_review?: boolean;
} & Partial<Pick<ApprovalAction, 'review_level' | 'connected_tool' | 'content_withheld' | 'content_redacted' | 'target' | 'proposer' | 'receipt' | 'requested_by_name'>>;

export type AgentEmployeeBrief = { id: string; name: string };

export type DashboardAttention = {
  kind: 'overdue_task' | 'pending_agent_action' | 'failed_agent_action' | 'recent_decision' | string;
  severity: 'critical' | 'warning' | 'info' | string;
  title: string;
  href?: string;
  /** The row the item stands for, when it stands for one: an agent action, a task, a Knowledge page. */
  action_id?: string;
  task_id?: string;
  wiki_page_id?: string;
  /** A decision that no longer holds. */
  is_reversed?: boolean;
  at: string | null;
};

export type DashboardAgentActivity = {
  id: string;
  action: string;
  source: string | null;
  approval_tier: string;
  approval_status: string;
  created_at: string;
  executed_at: string | null;
  error: string | null;
  employee_name: string | null;
  employee_slug: string | null;
} & Partial<Pick<ApprovalAction, 'proposer' | 'requested_by_name'>>;

export type DashboardDecision = {
  id: string;
  title: string;
  slug: string;
  summary: string | null;
  updated_at: string;
};

export type DashboardCore = {
  greeting: string;
  standup: Standup;
  due_today: Task[]; due_this_week: Task[]; overdue: Task[];
  in_progress: Task[]; my_work: Task[];
  unread_spaces: UnreadSpace[];
  recent_activity: Activity[];
  projects: Project[];
  attention?: DashboardAttention[];
  agent_activity?: DashboardAgentActivity[];
  recent_decisions?: DashboardDecision[];
  calendar_events?: unknown[];
  github_activity?: unknown[];
};

export type CalendarPayload = {
  tasks: {
    id: string; title: string; status: string; priority: Task['priority'];
    project_prefix: string; project_color: string | null; number: number; due_date: string;
  }[];
  events: { id: string; title: string; event_type: string; url: string | null; timestamp: string; metadata: any; source: string }[];
  notes: { id: string; title: string; icon: string | null; created_at: string }[];
};

export type FetchResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

// ───── facade ─────

export type WidgetApiFacade = {
  getDashboardCore: () => Promise<DashboardCore | null>;
  getDashboardCoreResult: () => Promise<FetchResult<DashboardCore>>;
  getInsights: () => Promise<Insights | null>;
  getInsightsResult: () => Promise<FetchResult<Insights>>;
  getAgentActivity: () => Promise<AgentActivity[]>;
  getAgentActivityResult: () => Promise<FetchResult<AgentActivity[]>>;
  getAgentEmployees: () => Promise<AgentEmployeeBrief[]>;
  getTeamHealth: () => Promise<TeamHealth | null>;
  getTeamHealthResult: () => Promise<FetchResult<TeamHealth | null>>;
  getTeamWorkloadResult: () => Promise<FetchResult<TeamWorkload>>;
  getOneOnePreps: () => Promise<OneOnePrep[]>;
  getCalendar: (fromIso: string, toIso: string) => Promise<CalendarPayload | null>;
  getCalendarResult: (fromIso: string, toIso: string) => Promise<FetchResult<CalendarPayload>>;

  approveAgentAction: (id: string, mark?: string) => Promise<boolean>;
  rejectAgentAction: (id: string) => Promise<boolean>;
  generateStandup: () => Promise<Standup>;
  generateStandupResult: () => Promise<FetchResult<Standup>>;
};

async function fetchJson<T>(p: Promise<Response>, fallbackError: string): Promise<FetchResult<T>> {
  try {
    const res = await p;
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: unknown } | null;
      const msg = body && typeof body.error === 'string' && body.error.trim()
        ? body.error.trim()
        : fallbackError;
      return { ok: false, status: res.status, error: msg };
    }
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0, error: fallbackError };
  }
}

async function ok<T>(p: Promise<Response>): Promise<T | null> {
  const result = await fetchJson<T>(p, 'Request failed');
  return result.ok ? result.data : null;
}

/** Concrete facade built on the in-repo api client. Swap this impl later. */
export const widgetApi: WidgetApiFacade = {
  getDashboardCoreResult: () =>
    // Bucket "due today"/"overdue" in the viewer's timezone, not the server's.
    fetchJson<DashboardCore>(
      api.get(`/api/dashboard?tz=${encodeURIComponent(getUserTimezone())}`),
      'Couldn\u2019t load dashboard data.',
    ),
  getDashboardCore: async () => {
    const r = await widgetApi.getDashboardCoreResult();
    return r.ok ? r.data : null;
  },
  getInsightsResult: () =>
    fetchJson<Insights>(api.get('/api/dashboard/my-insights'), 'Couldn\u2019t load insights.'),
  getInsights: async () => {
    const r = await widgetApi.getInsightsResult();
    return r.ok ? r.data : null;
  },
  getAgentActivityResult: async () => {
    const r = await fetchJson<AgentActivity[]>(api.get('/api/dashboard/agent-activity'), 'Couldn\u2019t load agent activity.');
    return r.ok && Array.isArray(r.data)
      ? { ok: true, data: r.data.map((row) => ({ ...row, ...actionFromApproval(row) }) as AgentActivity) }
      : r;
  },
  getAgentActivity: async () => {
    const r = await widgetApi.getAgentActivityResult();
    return r.ok ? r.data : [];
  },
  getAgentEmployees: async () => {
    const d = await ok<{ id: string; name: string }[]>(api.get('/api/agent-employees'));
    return (d ?? []).map(e => ({ id: e.id, name: e.name }));
  },
  getTeamHealthResult: async () => {
    const r = await fetchJson<any>(api.get('/api/manager/team-health'), 'Couldn\u2019t load team health.');
    if (!r.ok) return r;
    const d = r.data;
    if (!d) return { ok: true, data: null };
    if (d.snapshot?.team_data) {
      return {
        ok: true,
        data: {
          ...(d.snapshot.team_data as TeamHealth),
          created_at: typeof d.snapshot.created_at === 'string' ? d.snapshot.created_at : null,
        },
      };
    }
    if (d.healthCards) return { ok: true, data: d as TeamHealth };
    return { ok: true, data: null };
  },
  getTeamHealth: async () => {
    const r = await widgetApi.getTeamHealthResult();
    return r.ok ? r.data : null;
  },
  getTeamWorkloadResult: () =>
    fetchJson<TeamWorkload>(api.get('/api/manager/team-workload'), 'Couldn\u2019t load the team\u2019s tasks.'),
  getOneOnePreps: async () => {
    const d = await ok<any>(api.get('/api/manager/oneone-preps'));
    const preps = d?.preps ?? d;
    if (!Array.isArray(preps)) return [];
    return preps.map((p: any) => ({
      id: p.id,
      report_id: p.report_id,
      report_name: resolvePrepReportName(p),
      prep_content: p.prep_content,
      created_at: p.created_at,
    }));
  },
  getCalendarResult: (fromIso, toIso) =>
    fetchJson<CalendarPayload>(
      api.get(`/api/calendar?from=${fromIso}&to=${toIso}&tz=${encodeURIComponent(getUserTimezone())}`),
      'Couldn\u2019t load calendar.',
    ),
  getCalendar: async (fromIso, toIso) => {
    const r = await widgetApi.getCalendarResult(fromIso, toIso);
    return r.ok ? r.data : null;
  },

  approveAgentAction: async (id, mark) => {
    const { response, body, error, sessionChanged } = await postApprovalDecision(id, 'approve', mark ? { task_change_mark: mark } : {});
    if (sessionChanged) throw new Error('Someone else is signed in now.');
    if (error) throw error;
    if (!response?.ok) {
      const failure = body && typeof body === 'object' ? body as { error?: unknown; code?: unknown; task_change_mark?: unknown } : null;
      if (typeof failure?.error !== 'string') return false;
      if (failure.code === 'TASK_CHANGED' && typeof failure.task_change_mark === 'string') {
        throw new TaskChangedError(failure.error, id, failure.task_change_mark);
      }
      throw new Error(failure.error);
    }
    // An approve that failed or left the action pending answers 200 too.
    const parsed = body ?? { status: 'approved' };
    return getApprovalMutationStatus(parsed, 'approved') === 'approved' && retryableApprovalMessage(parsed) === null;
  },
  rejectAgentAction: async id => {
    const { response, error, sessionChanged } = await postApprovalDecision(id, 'reject');
    if (sessionChanged) return false;
    if (error) throw error;
    return Boolean(response?.ok);
  },
  generateStandupResult: async () => {
    const r = await fetchJson<{ standup?: Standup }>(
      api.post('/api/dashboard/standup'),
      'Couldn\u2019t generate standup.',
    );
    if (!r.ok) return r;
    return { ok: true, data: r.data?.standup ?? null };
  },
  generateStandup: async () => {
    const r = await widgetApi.generateStandupResult();
    return r.ok ? r.data : null;
  },
};
