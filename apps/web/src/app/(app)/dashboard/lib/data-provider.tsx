'use client';

/**
 * DashboardDataProvider
 *
 * One fetch at the top; widgets read via useDashboardData(). Keeps the single-
 * fetch pattern of the current dashboard while making widgets self-contained
 * at render time. Widgets that need widget-specific data (e.g. Calendar's
 * month range, agent action approvals) call the facade directly through
 * ctx.api; shared core data comes through this provider.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '@/lib/auth-context';
import { widgetApi } from './facade';
import type {
  DashboardCore, Insights, AgentActivity, AgentEmployeeBrief,
  TeamHealth, TeamWorkload, OneOnePrep, Standup,
} from './facade';
import { resolvePrepReportName } from './dashboard-helpers';
import { inOrder } from './in-order';
import type { WidgetContext } from './widget-types';

type DashboardState = {
  loading: boolean;
  core: DashboardCore | null;
  coreError: string | null;
  refreshCore: () => Promise<void>;
  insights: Insights | null;
  insightsLoading: boolean;
  insightsError: string | null;
  agentActivity: AgentActivity[];
  agentLoading: boolean;
  agentError: string | null;
  /** The recent actions shown may be out of date: they are being read again, or that failed. */
  agentBehind: boolean;
  agentEmployees: AgentEmployeeBrief[];
  teamHealth: TeamHealth | null;
  teamLoading: boolean;
  teamError: string | null;
  teamWorkload: TeamWorkload | null;
  teamWorkloadError: string | null;
  oneonePreps: OneOnePrep[];
  setStandup: (s: Standup) => void;
  requestStandup: () => void;
  setStandupHandler: (handler: (() => void) | null) => void;
  refreshAgentActivity: () => Promise<void>;
  widgetContext: WidgetContext;
};

const Ctx = createContext<DashboardState | null>(null);

const DEFAULT_TOKENS: WidgetContext['theme']['tokens'] = {
  textPrimary: 'var(--text-primary)',
  textSecondary: 'var(--text-secondary)',
  textTertiary: 'var(--text-tertiary)',
  bgPrimary: 'var(--bg-primary)',
  bgSurface: 'var(--bg-surface)',
  bgHover: 'var(--bg-hover)',
  borderDefault: 'var(--border-default)',
  borderStrong: 'var(--border-strong)',
  accent: 'var(--accent)',
  accentMuted: 'var(--accent-muted)',
  statusGreen: 'var(--status-green)',
  statusAmber: 'var(--status-amber)',
  statusRed: 'var(--status-red)',
  statusBlue: 'var(--status-blue)',
};

export function DashboardDataProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const isManager = user?.role === 'owner' || user?.role === 'admin';

  const [core, setCore] = useState<DashboardCore | null>(null);
  const [coreError, setCoreError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(true);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [agentActivity, setAgentActivity] = useState<AgentActivity[]>([]);
  const [agentLoading, setAgentLoading] = useState(true);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [agentBehind, setAgentBehind] = useState(false);
  const [agentEmployees, setAgentEmployees] = useState<AgentEmployeeBrief[]>([]);
  const [teamHealth, setTeamHealth] = useState<TeamHealth | null>(null);
  const [teamLoading, setTeamLoading] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [teamWorkload, setTeamWorkload] = useState<TeamWorkload | null>(null);
  const [teamWorkloadError, setTeamWorkloadError] = useState<string | null>(null);
  const [rawOneonePreps, setRawOneonePreps] = useState<OneOnePrep[]>([]);

  const standupHandlerRef = useRef<(() => void) | null>(null);

  const loadCore = useCallback(async () => {
    setCoreError(null);
    const res = await widgetApi.getDashboardCoreResult();
    if (res.ok) {
      setCore(res.data);
      setCoreError(null);
    } else {
      setCoreError(res.error);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    let alive = true;
    widgetApi.getDashboardCoreResult().then((res) => {
      if (!alive) return;
      if (res.ok) {
        setCore(res.data);
        setCoreError(null);
      } else {
        setCoreError(res.error);
      }
      setLoading(false);
    });
    widgetApi.getInsightsResult().then((res) => {
      if (!alive) return;
      if (res.ok) {
        setInsights(res.data);
        setInsightsError(null);
      } else {
        setInsights(null);
        setInsightsError(res.error);
      }
      setInsightsLoading(false);
    });
    widgetApi.getAgentActivityResult().then((res) => {
      if (!alive) return;
      if (res.ok) {
        setAgentActivity(res.data);
        setAgentError(null);
      } else {
        setAgentError(res.error);
      }
      setAgentLoading(false);
    });
    widgetApi.getAgentEmployees().then((e) => {
      if (alive) setAgentEmployees(e);
    });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!isManager) return;
    let alive = true;
    setTeamLoading(true);
    setTeamError(null);
    widgetApi.getTeamHealthResult().then((res) => {
      if (!alive) return;
      if (res.ok) {
        setTeamHealth(res.data);
        setTeamError(null);
      } else {
        setTeamError(res.error);
      }
      setTeamLoading(false);
    });
    setTeamWorkloadError(null);
    widgetApi.getTeamWorkloadResult().then((res) => {
      if (!alive) return;
      if (res.ok) setTeamWorkload(res.data);
      else setTeamWorkloadError(res.error);
    });
    widgetApi.getOneOnePreps().then((p) => {
      if (alive) setRawOneonePreps(p);
    });
    return () => { alive = false; };
  }, [isManager]);

  const oneonePreps = useMemo(
    () =>
      rawOneonePreps.map((prep) => ({
        ...prep,
        report_name: resolvePrepReportName(prep, teamHealth?.healthCards),
      })),
    [rawOneonePreps, teamHealth?.healthCards],
  );

  // Read again in order. A read that fails keeps what is shown, and is tried again.
  const activityReads = useMemo(() => inOrder(
    () => widgetApi.getAgentActivityResult(),
    (res) => {
      setAgentActivity(res.data);
      setAgentError(null);
    },
    setAgentBehind,
  ), []);
  useEffect(() => activityReads.stop, [activityReads]);
  const refreshAgentActivity = activityReads.run;

  const setStandup = useCallback((s: Standup) => {
    setCore(prev => prev ? { ...prev, standup: s } : prev);
  }, []);

  const setStandupHandler = useCallback((handler: (() => void) | null) => {
    standupHandlerRef.current = handler;
  }, []);

  const requestStandup = useCallback(() => {
    standupHandlerRef.current?.();
  }, []);

  const widgetContext = useMemo<WidgetContext>(() => ({
    user: {
      id: user?.id ?? '',
      name: user?.name ?? '',
      role: user?.role ?? '',
    },
    theme: { tokens: DEFAULT_TOKENS },
    api: widgetApi,
  }), [user]);

  const value = useMemo<DashboardState>(() => ({
    loading,
    core,
    coreError,
    refreshCore: loadCore,
    insights,
    insightsLoading,
    insightsError,
    agentActivity,
    agentLoading,
    agentError,
    agentBehind,
    agentEmployees,
    teamHealth,
    teamLoading,
    teamError,
    teamWorkload,
    teamWorkloadError,
    oneonePreps,
    setStandup,
    requestStandup,
    setStandupHandler,
    refreshAgentActivity,
    widgetContext,
  }), [
    loading, core, coreError, loadCore,
    insights, insightsLoading, insightsError,
    agentActivity, agentLoading, agentError, agentBehind, agentEmployees,
    teamHealth, teamLoading, teamError, teamWorkload, teamWorkloadError, oneonePreps,
    setStandup, requestStandup, setStandupHandler, refreshAgentActivity, widgetContext,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDashboardData(): DashboardState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useDashboardData must be used inside DashboardDataProvider');
  return v;
}
