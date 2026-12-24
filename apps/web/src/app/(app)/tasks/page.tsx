'use client';

import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import { useAuth } from '@/lib/auth-context';
import { api, isSameWebSession } from '@/lib/api';
import { isCurrentTaskRoute, taskFiltersFromSearch, taskProjectHref, taskSurfaceHref } from '@/lib/task-surface-url';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { rememberProject } from '@/lib/last-project';
import { moduleRecordReturnHrefFromTask } from '@/lib/module-list-context';
import { createPastedTaskKeys, PASTE_LIMIT, pastedLines, sendPastedTasks, type PastedTaskKeys } from '@/lib/pasted-tasks';
import { onProjectChange } from '@/lib/project-changes';
import { getSocket } from '@/lib/socket';
import { createCoalescedRefetch, taskEventConcernsList, taskEventIds, type TaskEventPayload } from '@/lib/task-event-refetch';
import { useSearchParams, useRouter } from 'next/navigation';
import { TaskBoard } from '@/components/task-board';
import { TaskTable } from '@/components/task-table';
import { TaskDetail } from '@/components/task-detail';
import { TaskFilters, type Filters } from '@/components/task-filters';
import { TaskQuickCreate, type TaskQuickCreateResult } from '@/components/task-quick-create';
import { registerOpenTaskQuickCreate } from '@/lib/quick-actions';
import { TaskCalendarView } from '@/components/task-calendar-view';
import { ProjectDocsTab } from '@/components/documents/project-docs-tab';
import { TASK_VIEW_PANEL_ID, TaskViewPills } from '@/components/documents/task-view-pills';
import { useProjectDocsEnabled } from '@/components/documents/linked-docs';
import { statusLabel } from '@/lib/task-status-labels';
import { useProjectResolvedConfig } from '@/hooks/use-project-resolved-config';
import {
  ChevronDown,
  LayoutGrid,
  List,
  Plus,
  Loader2,
  CheckSquare,
  CircleAlert,
  MousePointerSquareDashed,
  GanttChartSquare,
  CalendarDays,
  FileText,
  Settings,
  Archive,
} from 'lucide-react';
import { TaskBulkBar } from '@/components/task-bulk-bar';
import { segmentedTabId } from '@/components/segmented-tabs';
import { AnchoredOverlay, AppDialog, AppMenu } from '@/components/overlay-primitives';

const TaskTimeline = lazy(() => import('./timeline'));
import { EmptyState } from '@/components/empty-state';
import { FocusFirst } from '@/components/focus-first';
import { useToast } from '@/components/toast';
import { CreateProjectModal } from '@/components/create-project-modal';
import { ProjectSettingsModal } from '@/components/project-settings-modal';
import ConfirmDialog from '@/components/confirm-dialog';
import {
  DEFAULT_TASK_VIEW_CONFIG,
  normalizeTaskViewConfig,
  parseTaskSurfaceView,
  shouldApplyProjectDefaultView,
  type TaskSurfaceView,
  type TaskViewConfigV1,
} from '@/lib/task-view-config';
import { deletedProjectText, projectDeletedText } from '@/lib/deleted-project';
import { dueDateKey, dueDateMatches } from '@/lib/due-date';
import { getUserTimezone } from '@/lib/time';
import { taskCountNote } from '@/lib/task-count-note';

type Task = {
  id: string;
  number: number;
  title: string;
  description: string | null;
  // Kept as a string at the API boundary; the current product vocabulary is fixed.
  status: string;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
  /** What kind of account it is, so an agent is shown as one, also when it is paused or removed. */
  assignee_kind?: string | null;
  assignee_is_defty?: boolean;
  additional_assignees?: { user_id: string; user_name: string | null; user_avatar: string | null; user_kind?: string | null; user_is_defty?: boolean }[];
  created_by: string;
  creator_name: string | null;
  due_date: string | null;
  start_date: string | null;
  sort_order: number;
  source_message_id: string | null;
  is_deleted: boolean;
  project_id: string;
  project_prefix: string;
  project_name: string;
  project_color: string | null;
  labels: { id: string; name: string; color: string }[];
  parent_task_id: string | null;
  subtask_count: number;
  subtask_done_count: number;
  estimation?: string | null;
  created_at: string;
  updated_at: string;
};

type Project = {
  id: string;
  name: string;
  prefix: string;
  color: string | null;
  description: string | null;
  lead_id: string | null;
  task_counter: number;
  total_tasks: number;
  done_tasks: number;
  /** False where a guest sees the project only through a task (the API refuses a new one). */
  can_add_tasks?: boolean;
};

type TaskPatch = Partial<Pick<Task, 'title' | 'status' | 'priority' | 'assignee_id' | 'due_date' | 'start_date' | 'estimation' | 'sort_order'>> & {
  label_ids?: string[];
};

/** What the read of one task answers, as a row of the list. */
function taskFromDetail(detail: any, projects: Project[]): Task {
  const subtasks: Task[] = Array.isArray(detail.subtasks) ? detail.subtasks : [];
  return {
    ...detail,
    assignee_name: detail.assignee?.name ?? detail.assignee_name ?? null,
    assignee_avatar: detail.assignee?.avatar_url ?? detail.assignee_avatar ?? null,
    assignee_kind: detail.assignee_kind ?? detail.assignee?.kind ?? null,
    creator_name: detail.creator?.name ?? detail.creator_name ?? null,
    project_color: projects.find((project) => project.id === detail.project_id)?.color ?? null,
    labels: detail.labels ?? [],
    subtask_count: subtasks.length,
    subtask_done_count: subtasks.filter((task) => task.status === 'done').length,
  };
}

/** One page of the table: where it starts, and the starts of the pages before it. */
type TablePageAt = { cursor: string | null; trail: Array<string | null> };
const FIRST_TABLE_PAGE: TablePageAt = { cursor: null, trail: [] };

const PROJECT_MENU_ITEM = 'deft-menu-item mx-1 flex min-h-9 w-[calc(100%-0.5rem)] items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px]';

/** The shape of what is on its way, until the first answer. */
function TasksLoading({ board }: { board: boolean }) {
  const block = 'skeleton !rounded-[var(--radius-xl)]';
  return (
    <div role="status" aria-label="Loading tasks" className={`h-full overflow-hidden px-4 pt-3.5 md:px-6 md:pt-[18px] ${board ? 'flex gap-2.5' : 'flex flex-col gap-2'}`}>
      {board
        ? [3, 2, 2, 1].map((cards, column) => (
          <div key={column} className="flex min-w-[180px] max-w-[320px] flex-[1_1_180px] flex-col gap-2 pt-9">
            {Array.from({ length: cards }, (_, card) => <div key={card} className={`h-24 ${block}`} />)}
          </div>
        ))
        : Array.from({ length: 8 }, (_, row) => <div key={row} className={`h-9 flex-shrink-0 ${block}`} />)}
    </div>
  );
}

export default function TasksPage() {
  const { user, org, sessionCacheScope } = useAuth();
  const deftyUserId = org?.defty_user_id ?? null;
  const searchParams = useSearchParams();
  const router = useRouter();
  const routeIdentity = searchParams.toString();
  const routeRef = useRef(routeIdentity);
  routeRef.current = routeIdentity;
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const selectedTaskRef = useRef(selectedTask);
  selectedTaskRef.current = selectedTask;

  // Fix 1: derive view from URL (falls back to 'board')
  type View = TaskSurfaceView;
  const requestedView = searchParams.get('view');
  const view: View = parseTaskSurfaceView(requestedView) ?? 'board';

  // Task 4.9 — once the user toggles the view manually, we stop auto-selecting
  // the resolved-config default so their preference wins.
  const [userSelectedView, setUserSelectedView] = useState(false);

  // Fix 1: helper to patch URL query params
  const setQuery = useCallback((patch: Record<string, string | null>) => {
    router.replace(taskSurfaceHref(searchParams, patch, selectedProject?.id));
  }, [searchParams, router, selectedProject?.id]);

  const closeTaskDetail = useCallback(() => {
    const moduleReturnHref = moduleRecordReturnHrefFromTask(searchParams);
    if (moduleReturnHref) {
      router.push(moduleReturnHref, { scroll: false });
      return;
    }
    setSelectedTask(null);
    router.push(taskSurfaceHref(searchParams, { task: null, module_return: null }, selectedProject?.id), { scroll: false });
  }, [router, searchParams, selectedProject?.id]);

  useEffect(() => {
    if (requestedView === 'list') setQuery({ view: 'table' });
    if (requestedView === 'pipeline') setQuery({ view: 'board' });
  }, [requestedView, setQuery]);

  // Reload and browser history reconstruct the same filters shown in the URL.
  const filters = useMemo(() => taskFiltersFromSearch(searchParams), [searchParams]);
  const [layoutConfig, setLayoutConfig] = useState<TaskViewConfigV1>(() => ({
    ...DEFAULT_TASK_VIEW_CONFIG,
    view: 'table',
  }));
  const [loading, setLoading] = useState(true);
  // A failed read is an error with a Retry, never an empty workspace or an empty board.
  const [projectsAttempt, setProjectsAttempt] = useState(0);
  /** The last read of the projects that ended, and whether it brought them. */
  const [projectsRead, setProjectsRead] = useState({ attempt: -1, ok: true });
  /** The project an address names that was not in the list, and the read that was asked for because of it. */
  const projectsAsked = useRef<{ name: string; attempt: number } | null>(null);
  const [taskLoad, setTaskLoad] = useState<'loading' | 'ready' | 'error'>('loading');
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [pasteCreateOpen, setPasteCreateOpen] = useState(false);
  const [pasteTaskText, setPasteTaskText] = useState('');
  /** How many of the pasted lines have had their answer, while they are being made. */
  const [pasteDone, setPasteDone] = useState<number | null>(null);
  const pasteCreating = pasteDone !== null;
  const [pasteProblem, setPasteProblem] = useState<string | null>(null);
  const [settingsProject, setSettingsProject] = useState<Project | null>(null);
  const [templatesDropdownOpen, setTemplatesDropdownOpen] = useState(false);
  const [quickCreateStatus, setQuickCreateStatus] = useState<string | undefined>(undefined);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<Pick<Task, 'id' | 'title'> | null>(null);
  const [pendingBulkAction, setPendingBulkAction] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    updates?: Record<string, unknown>;
    danger?: boolean;
    success: string;
  } | null>(null);
  const [orgMembers, setOrgMembers] = useState<{ id: string; name: string; avatar_url: string | null; kind?: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null }[]>([]);
  const [orgLabels, setOrgLabels] = useState<{ id: string; name: string; color: string }[]>([]);
  const toast = useToast();
  const [velocity, setVelocity] = useState<{ average: number } | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [quickCreateDueDate, setQuickCreateDueDate] = useState<string | undefined>();
  const [tablePage, setTablePage] = useState({
    serverBacked: false,
    total: 0,
    cursor: null as string | null,
    nextCursor: null as string | null,
    previousCursors: [] as Array<string | null>,
    loading: false,
    /** The page Next or Previous asked for, when it did not load. */
    failed: null as TablePageAt | null,
  });
  const pastedTaskTitles = useMemo(() => pastedLines(pasteTaskText), [pasteTaskText]);
  const pasteTooMany = pastedTaskTitles.length > PASTE_LIMIT;
  const viewMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const projectButtonRef = useRef<HTMLButtonElement | null>(null);
  const templatesButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineCreateIntentRef = useRef<{ projectId: string; intent: ReturnType<typeof createNativeCreateIntent> } | null>(null);
  /** By project: the keys of the pasted lines that are not known to be made. Kept while the page is open, as the text in the box is. */
  const pastedKeysRef = useRef(new Map<string, PastedTaskKeys>());
  const pasteRunning = useRef(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  // The address names a project or a task that is not there for this viewer (`missing`) or could not be read (`failed`).
  const linkAddress = `${searchParams.get('project') ?? ''} ${searchParams.get('task') ?? ''}`;
  const [linkNotice, setLinkNotice] = useState<{ address: string; kind: 'missing' | 'failed' } | null>(null);
  const [linkAttempt, setLinkAttempt] = useState(0);
  const linkProblem = linkNotice?.address === linkAddress ? linkNotice.kind : null;
  // What opened the task: the keyboard goes back there when it closes.
  const taskOpenerRef = useRef<{ taskId: string; element: HTMLElement | null } | null>(null);
  useEffect(() => {
    if (selectedTask) return;
    const opener = taskOpenerRef.current;
    taskOpenerRef.current = null;
    if (!opener || (document.activeElement && document.activeElement !== document.body)) return;
    const element = opener.element?.isConnected ? opener.element
      : document.querySelector<HTMLElement>(`[data-task-card="${CSS.escape(opener.taskId)}"] button[aria-label^="Open"]`);
    element?.focus({ preventScroll: true });
  }, [selectedTask]);
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const primaryViewOptions = useMemo(() => [
    { value: 'board' as View, label: 'Board', icon: <LayoutGrid size={14} /> },
    { value: 'table' as View, label: 'Table', icon: <List size={14} /> },
    { value: 'timeline' as View, label: 'Timeline', icon: <GanttChartSquare size={14} /> },
    { value: 'calendar' as View, label: 'Calendar', icon: <CalendarDays size={14} /> },
  ], []);

  const activeViewOption = primaryViewOptions.find((option) => option.value === view) ?? primaryViewOptions[0]!;

  const currentProjectId = searchParams.get('project');
  const isMyTasksView = searchParams.get('view') === 'my';
  // A project's Docs tab (?view=docs): behind the server's switch, and only with a project open.
  const projectDocsEnabled = useProjectDocsEnabled(sessionCacheScope);
  const docsTabOffered = projectDocsEnabled && Boolean(selectedProject) && !isMyTasksView;
  const docsView = docsTabOffered && requestedView === 'docs';

  // Central project defaults keep status labels and view behavior consistent.
  const { config: resolvedConfig } = useProjectResolvedConfig(selectedProject?.id ?? null);

  // Auto-select the project's default view once unless the user picked one.
  useEffect(() => {
    if (!resolvedConfig || !shouldApplyProjectDefaultView({ requestedView, userSelectedView, isMyTasksView })) return;
    const dv = resolvedConfig.default_view;
    if (dv && dv !== view && (dv === 'board' || dv === 'list' || dv === 'timeline' || dv === 'calendar' || dv === 'pipeline')) {
      setQuery({ view: dv === 'list' ? 'table' : dv === 'pipeline' ? 'board' : dv });
    }
  }, [resolvedConfig, requestedView, userSelectedView, isMyTasksView, view, setQuery]);

  // Load projects
  useEffect(() => {
    if (!user) return;
    let active = true;
    const session = api.getAccessToken();
    async function loadProjects() {
      let data: Project[] | null = null;
      try {
        const res = await api.get('/api/projects');
        if (res.ok) data = await res.json();
      } catch { /* no connection: shown as the same error */ }
      if (!active || !isSameWebSession(session, api.getAccessToken())) return;
      if (data) setProjects(data);
      setProjectsRead({ attempt: projectsAttempt, ok: data !== null });
      setLoading(false);
    }
    void loadProjects();
    return () => { active = false; };
  }, [user, projectsAttempt]);

  // A project was changed in its settings, here or in the side menu. One that is archived or deleted leaves at once, and
  // the page goes on to the first project when it was the open one.
  useEffect(() => onProjectChange(({ id, action }) => {
    if (action !== 'updated') {
      setProjects((now) => now.filter((project) => project.id !== id));
      setTasks((now) => now.filter((task) => task.project_id !== id));
      if (new URLSearchParams(routeRef.current).get('project') === id) router.replace('/tasks');
    }
    setProjectsAttempt((attempt) => attempt + 1);
  }), [router]);

  // Sync selectedProject when URL changes
  useEffect(() => {
    if (isMyTasksView) { setSelectedProject(null); return; }
    // Without any project only an address that names one goes on: it can be the first, made a moment ago in the side menu.
    if (projects.length === 0 && (!currentProjectId || projectsRead.attempt < 0 || !projectsRead.ok)) return;
    const taskParam = searchParams.get('task');
    const taskPrefix = taskParam?.match(/^(.+)-\d+$/)?.[1];
    const urlProject = currentProjectId
      ? projects.find((p) => p.id === currentProjectId)
      : taskParam ? projects.find((p) => p.prefix === taskPrefix) : projects[0];
    // An unresolved/unavailable task or explicit project must never select an
    // unrelated first project. UUID task links resolve through their own read.
    if (!urlProject) {
      setSelectedProject(null); setTasks([]);
      // The task this address names may have opened while the projects were read.
      setSelectedTask((open) => (open && taskParam && (taskParam === `${open.project_prefix}-${open.number}` || taskParam.endsWith(open.id)) ? open : null));
      // The project can be newer than the list that was read here, so the list is read once more before anything is said.
      const named = currentProjectId ?? taskPrefix;
      if (named && projectsAsked.current?.name !== named) {
        projectsAsked.current = { name: named, attempt: projectsAttempt + 1 };
        setProjectsAttempt(projectsAttempt + 1);
        setTaskLoad('loading');
        return;
      }
      const answered = projectsRead.attempt >= (projectsAsked.current?.attempt ?? 0);
      if (!taskParam && answered) setLinkNotice({ address: linkAddress, kind: projectsRead.ok ? 'missing' : 'failed' });
      return;
    }
    if (urlProject.id !== selectedProject?.id) {
      setSelectedProject(urlProject);
      // A task that was opened from another project's task stays open.
      setSelectedTask((open) => (open?.project_id === urlProject.id ? open : null));
      setTasks([]);
      setTaskLoad('loading');
    } else if (selectedProject && (['name', 'color', 'description', 'lead_id'] as const).some((field) => urlProject[field] !== selectedProject[field])) {
      setSelectedProject(urlProject);
    }
    // The initial default project only names itself in the address. A
    // history update, which Next.js syncs with useSearchParams, so
    // currentProjectId follows and loadTasks runs; router.replace here was a
    // router navigation that read the session again (164 SPEED-003).
    // Choosing a project still navigates with the router.
    if (!currentProjectId) window.history.replaceState(null, '', taskSurfaceHref(searchParams, { project: urlProject.id }));
  }, [currentProjectId, projects, searchParams, isMyTasksView, selectedProject?.id, linkAddress, linkAttempt, projectsAttempt, projectsRead]);

  // A task made from a chat starts on the project that was open last.
  useEffect(() => {
    if (selectedProject && user && org) rememberProject({ orgId: org.id, userId: user.id }, selectedProject.id);
  }, [selectedProject?.id, user?.id, org?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load tasks when project changes (or for My Tasks view)
  const taskLoadSeqRef = useRef(0);
  // The table page being read or shown, so an event reload asks for the
  // page the user navigated to, not the one shown before it.
  const requestedTablePageRef = useRef<TablePageAt>(FIRST_TABLE_PAGE);
  const shownTablePageRef = useRef<TablePageAt>(FIRST_TABLE_PAGE);
  /** True when a list was applied, false when the read failed, null when its answer no longer matters. */
  const readTasks = useCallback(async (at: TablePageAt, move: boolean): Promise<boolean | null> => {
    const requestedRoute = routeRef.current;
    const session = api.getAccessToken();
    if (!isMyTasksView && currentProjectId !== selectedProject?.id) return null;
    // Only the latest list read may apply, so an earlier response that
    // arrives late cannot replace newer task data.
    const request = ++taskLoadSeqRef.current;
    requestedTablePageRef.current = at;
    const current = () => request === taskLoadSeqRef.current
      && isCurrentTaskRoute(requestedRoute, routeRef.current)
      && isSameWebSession(session, api.getAccessToken());
    if (view === 'table') {
      const params = new URLSearchParams();
      if (isMyTasksView) params.set('mine', 'true');
      const projectId = isMyTasksView ? filters.projectId : selectedProject?.id;
      // Project state resolves after the URL on first paint. Do not send an
      // invalid unscoped table request while that selection is still loading.
      if (!isMyTasksView && !projectId) return null;
      if (projectId) params.set('project_id', projectId);
      if (filters.assigneeIds.length) params.set('assignee', filters.assigneeIds.join(','));
      if (filters.priorities.length) params.set('priority', filters.priorities.join(','));
      if (filters.status.length) params.set('status', filters.status.join(','));
      if (filters.labels.length) params.set('labels', filters.labels.join(','));
      if (filters.dueDate) params.set('due', filters.dueDate);
      if (filters.dateFrom) params.set('date_from', filters.dateFrom);
      if (filters.dateTo) params.set('date_to', filters.dateTo);
      if (layoutConfig.sort.length) {
        params.set('sort', layoutConfig.sort.slice(0, 3).map((sort) => `${sort.field}:${sort.direction}:${sort.nulls}`).join(','));
      }
      if (layoutConfig.groupBy) params.set('group', `${layoutConfig.groupBy.field}:${layoutConfig.groupBy.direction}`);
      if (at.cursor) params.set('cursor', at.cursor);
      // Overdue / Today / Next 7 days are the viewer's days.
      params.set('tz', getUserTimezone());
      params.set('page_size', isMobile ? '50' : '200');

      setTablePage((current) => ({ ...current, loading: true }));
      const tableResponse = await api.get(`/api/tasks/table?${params}`);
      if (!current()) return null;
      if (tableResponse.ok) {
        const page = await tableResponse.json();
        if (!current()) return null;
        setTasks(page.data);
        setTablePage((current) => ({
          ...current,
          serverBacked: true,
          total: page.total,
          cursor: at.cursor,
          nextCursor: page.next_cursor,
          previousCursors: at.trail,
          loading: false,
          failed: null,
        }));
        shownTablePageRef.current = at;
        return true;
      }
      // Another page that did not load leaves the rows and the page number as they are.
      if (move || at.cursor !== null) return false;
      // Keep the pre-Loop-3 loader as a safe rollback path.
      shownTablePageRef.current = FIRST_TABLE_PAGE;
      setTablePage((current) => ({ ...current, serverBacked: false, loading: false, failed: null }));
    }
    if (isMyTasksView) {
      // Load all tasks assigned to the current user across all projects
      const res = await api.get('/api/tasks/my');
      if (!current()) return null;
      if (!res.ok) return false;
      const data = await res.json();
      if (!current()) return null;
      setTasks(data);
      return true;
    }
    if (!selectedProject) return null;
    const res = await api.get(`/api/projects/${selectedProject.id}/tasks`);
    if (!current()) return null;
    if (!res.ok) return false;
    const data = await res.json();
    if (!current()) return null;
    setTasks(data);
    return true;
  }, [selectedProject, currentProjectId, routeIdentity, isMyTasksView, view, filters, layoutConfig.sort, layoutConfig.groupBy, isMobile]);

  const loadTasks = useCallback(async (at: TablePageAt = FIRST_TABLE_PAGE, move = false) => {
    const reading = readTasks(at, move);
    const request = taskLoadSeqRef.current;
    const applied = await reading.catch(() => (request === taskLoadSeqRef.current ? false : null));
    if (applied === null) return;
    // A list already on the screen stays when a later read fails.
    setTaskLoad((now) => (applied || now === 'ready' ? 'ready' : 'error'));
    if (applied) return;
    if (move) requestedTablePageRef.current = shownTablePageRef.current;
    setTablePage((now) => ({ ...now, loading: false, failed: move ? at : now.failed }));
  }, [readTasks]);

  useEffect(() => {
    loadTasks();
  }, [loadTasks]);

  // Socket: live updates for the task list. Task events carry ids only; the
  // list reloads through the audience-checked list endpoint, coalesced so a
  // burst of events (bulk edits, agent writes) causes a single request.
  const shownTaskIdsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    shownTaskIdsRef.current = new Set(tasks.map((task) => task.id));
  }, [tasks]);

  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);

    const refetch = createCoalescedRefetch(() => {
      if (view !== 'table') return void loadTasks();
      const asked = requestedTablePageRef.current;
      void loadTasks(asked, asked.cursor !== shownTablePageRef.current.cursor);
    });
    const scope = () => ({
      projectId: selectedProject?.id ?? null,
      dependsOnTaskFields: isMyTasksView || view === 'table',
      shownIds: shownTaskIdsRef.current,
    });
    const onTaskEvent = (payload: TaskEventPayload) => {
      if (taskEventConcernsList(payload, scope())) refetch.schedule();
    };
    const onDeleted = (payload: TaskEventPayload) => {
      const ids = new Set(taskEventIds(payload));
      if (ids.size === 0) return;
      setTasks((prev) => (prev.some((t) => ids.has(t.id)) ? prev.filter((t) => !ids.has(t.id)) : prev));
      // TaskDetail handles the same event and stays open when there is a draft to copy.
      if (view === 'table') refetch.schedule();
    };

    socket.on('task:created', onTaskEvent);
    socket.on('task:updated', onTaskEvent);
    socket.on('task:bulk_updated', onTaskEvent);
    socket.on('task:deleted', onDeleted);

    return () => {
      refetch.cancel();
      socket.off('task:created', onTaskEvent);
      socket.off('task:updated', onTaskEvent);
      socket.off('task:bulk_updated', onTaskEvent);
      socket.off('task:deleted', onDeleted);
    };
  }, [selectedProject, isMyTasksView, loadTasks, view]);

  // Load org members for assignee dropdown in bulk actions
  useEffect(() => {
    if (!user) return;
    api.get('/api/members').then(async (res) => {
      if (res.ok) {
        const data = await res.json();
        const list = data.members || data || [];
        setOrgMembers(list);
      }
    });
  }, [user]);

  useEffect(() => {
    if (!user) return;
    api.get('/api/tasks/labels').then(async (res) => {
      if (res.ok) setOrgLabels(await res.json());
    });
  }, [user]);

  // Fetch rolling velocity for selected project
  useEffect(() => {
    if (!selectedProject) return;
    api.get(`/api/projects/${selectedProject.id}/velocity`).then(async res => {
      if (res.ok) setVelocity(await res.json());
    }).catch(() => {});
  }, [selectedProject?.id]);

  // Clear selection when leaving selection mode
  useEffect(() => {
    if (!selectionMode) {
      setSelectedTaskIds(new Set());
    }
  }, [selectionMode]);

  const handleToggleSelect = useCallback((taskId: string) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
      } else {
        next.add(taskId);
      }
      return next;
    });
  }, []);

  const queueBulkUpdate = (title: string, change: string, updates: Record<string, unknown>, success: string) => {
    const count = selectedTaskIds.size;
    setPendingBulkAction({
      title,
      message: `${change} for ${count} selected task${count === 1 ? '' : 's'}?`,
      confirmLabel: 'Apply change',
      updates,
      success,
    });
  };

  // One answer, one request: until it ends the question takes no second press, and does not close.
  const bulkRunning = useRef(false);
  const runPendingBulkAction = async () => {
    if (!pendingBulkAction || bulkRunning.current) return;
    bulkRunning.current = true;
    try {
      const ids = Array.from(selectedTaskIds);
      const res = await (pendingBulkAction.danger
        ? api.post('/api/tasks/bulk-delete', { task_ids: ids })
        : api.patch('/api/tasks/bulk', { task_ids: ids, updates: pendingBulkAction.updates })).catch(() => null);
      if (res?.ok) {
        const bulkData = await res.json().catch(() => null) as {
          agent_dispatch_notices?: Array<{ task_id?: string; message?: string }>;
        } | null;
        setSelectedTaskIds(new Set());
        setSelectionMode(false);
        await loadTasks();
        const notices = Array.isArray(bulkData?.agent_dispatch_notices) ? bulkData.agent_dispatch_notices : [];
        if (notices.length > 0) {
          const firstMessage = notices[0]?.message || 'The agent was not told about this task. Try again.';
          toast({
            message: notices.length === 1
              ? firstMessage
              : `${notices.length} tasks were assigned. ${firstMessage}`,
            tone: 'error',
          });
        } else {
          toast({ message: pendingBulkAction.success });
        }
      } else {
        const error = await res?.json().catch(() => null) as { error?: string } | null | undefined;
        toast({ message: error?.error ?? 'Bulk action failed', tone: 'error' });
      }
    } finally {
      bulkRunning.current = false;
      setPendingBulkAction(null);
    }
  };

  const handleBulkStatusChange = (status: string) => {
    queueBulkUpdate('Change task status', `Move them to ${statusLabel(status)}`, { status }, `${selectedTaskIds.size} tasks moved to ${statusLabel(status)}`);
  };

  const handleBulkAssigneeChange = (assigneeId: string | null) => {
    const name = assigneeId ? orgMembers.find((member) => member.id === assigneeId)?.name ?? 'selected owner' : 'Unassigned';
    queueBulkUpdate('Change task owner', `Assign them to ${name}`, { assignee_id: assigneeId }, `${selectedTaskIds.size} tasks assigned to ${name}`);
  };

  const handleBulkPriorityChange = (priority: string) => {
    queueBulkUpdate('Change task priority', `Set priority to ${priority.toUpperCase()}`, { priority }, `${selectedTaskIds.size} tasks set to ${priority.toUpperCase()}`);
  };

  const handleBulkDelete = () => {
    const count = selectedTaskIds.size;
    setPendingBulkAction({
      title: 'Delete selected tasks?',
      message: `Soft-delete ${count} selected task${count === 1 ? '' : 's'}? Their history will be preserved.`,
      confirmLabel: 'Delete tasks',
      danger: true,
      success: `${count} task${count === 1 ? '' : 's'} deleted`,
    });
  };

  const createPastedTasks = async () => {
    if (!selectedProject || pastedTaskTitles.length === 0 || pasteTooMany || pasteRunning.current) return;
    const projectId = selectedProject.id;
    const total = pastedTaskTitles.length;
    const keys = pastedKeysRef.current.get(projectId) ?? createPastedTaskKeys();
    pastedKeysRef.current.set(projectId, keys);
    const session = api.getAccessToken();
    pasteRunning.current = true;
    setPasteDone(0);
    setPasteProblem(null);
    try {
      const { made, left, message } = await sendPastedTasks({
        titles: pastedTaskTitles, keys, onProgress: setPasteDone,
        send: async (title, key) => {
          // The lines are this person's: none is sent once someone else has signed in here.
          if (!isSameWebSession(session, api.getAccessToken())) return { made: false, stop: true };
          const response = await api.post(`/api/projects/${projectId}/tasks`, { title }, { headers: { 'Idempotency-Key': key } });
          if (response.ok) return { made: true };
          // Signed out, not allowed, gone or too many requests: the next line would hear the same.
          return { made: false, stop: [401, 403, 404, 409, 429].includes(response.status), forget: response.status === 404, message: await deletedProjectText(response) };
        },
      });
      setPasteTaskText(left.join('\n'));
      if (left.length === 0) {
        setPasteCreateOpen(false);
        toast({ message: `${made} task${made === 1 ? '' : 's'} created` });
      } else {
        const count = `${made} of ${total} task${total === 1 ? '' : 's'} created.`;
        setPasteProblem(message ? `${count} ${message}` : `${count} The lines still in the box were not: press Create to try them again.`);
      }
      await loadTasks();
    } finally {
      pasteRunning.current = false;
      setPasteDone(null);
    }
  };

  const closePaste = () => {
    if (pasteRunning.current) return;
    setPasteProblem(null);
    setPasteCreateOpen(false);
  };

  // External callers (command palette, etc.) can request the quick-create
  // dialog two ways: a module-level callback for in-page calls, and the
  // `?new=1` URL param for cross-page navigation (avoids a mount-time race).
  useEffect(() => {
    return registerOpenTaskQuickCreate(() => {
      setQuickCreateStatus(undefined);
      setQuickCreateDueDate(undefined);
      setQuickCreateOpen(true);
    });
  }, []);
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setQuickCreateStatus(undefined);
      setQuickCreateDueDate(undefined);
      setQuickCreateOpen(true);
      // Strip the param so reloads don't keep re-opening it.
      const params = new URLSearchParams(searchParams.toString());
      params.delete('new');
      router.replace(`/tasks${params.toString() ? `?${params.toString()}` : ''}`);
    }
  }, [searchParams, router]);

  // Keyboard shortcut: 'c' to quick-create
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement;
      const isEditing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
      // An open dialog or menu has the keyboard: Escape closes it, not the task behind it.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"], .deft-menu-surface')) return;
      if (e.key === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // Without an open project there is nothing to add to: the form would wait and open with the next one.
        if (isEditing || !selectedProject) return;
        e.preventDefault();
        setQuickCreateStatus(undefined);
        setQuickCreateDueDate(undefined);
        setQuickCreateOpen(true);
      }
      if (e.key === 'Escape') {
        if (isEditing) return;
        // If in selection mode, clear selection first
        if (selectedTaskIds.size > 0) {
          setSelectedTaskIds(new Set());
          return;
        }
        if (selectionMode) {
          setSelectionMode(false);
          return;
        }
        if (selectedTask) {
          closeTaskDetail();
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [closeTaskDetail, selectedProject, selectedTask, selectionMode, selectedTaskIds]);

  // Resolve the selected task under the current URL/session only. A resolved
  // project becomes explicit so close/view/reload retain the same task scope.
  useEffect(() => {
    const taskParam = searchParams.get('task');
    if (!taskParam) { setSelectedTask(null); return; }
    if (projects.length === 0) return;
    let active = true;
    const requestedRoute = searchParams.toString();
    const session = api.getAccessToken();
    const current = () => active && isCurrentTaskRoute(requestedRoute, routeRef.current)
      && isSameWebSession(session, api.getAccessToken());
    const selectTask = (task: Task) => {
      if (!current()) return;
      setLinkNotice(null);
      // First the address names the project, then the task opens in it. Opened before that, it would be cleared again,
      // because the address still names no project.
      const project = projects.find((p) => p.id === task.project_id);
      if (project && !isMyTasksView && currentProjectId !== project.id) { setQuery({ project: project.id }); return; }
      setSelectedTask(task);
    };
    const unresolved = (kind: 'missing' | 'failed') => { if (current()) setLinkNotice({ address: linkAddress, kind }); };
    const notRead = (res: Response) => unresolved(res.status === 404 || res.status === 403 ? 'missing' : 'failed');
    const rawTaskId = taskParam.startsWith('task:') ? taskParam.slice('task:'.length) : taskParam;
    const looksLikeId = /^[0-9a-fA-F-]{20,}$/.test(rawTaskId) && !rawTaskId.includes('--');
    const isNamed = (task: Task) => looksLikeId ? task.id === rawTaskId
      : `${task.project_prefix}-${task.number}` === taskParam;
    // The list does not hold every task (subtasks, other pages): one that is open already stays open when the list is
    // read again, with what is being written in it.
    const open = selectedTaskRef.current;
    const existing = tasks.find(isNamed) ?? (open && isNamed(open) ? open : undefined);
    if (existing) selectTask(existing);
    else {
      setSelectedTask(null);
      const resolve = async () => {
        let id = rawTaskId;
        if (!looksLikeId) {
          const prefix = taskParam.match(/^(.+)-\d+$/)?.[1];
          if (!prefix) return unresolved('missing');
          const project = projects.find((p) => p.prefix === prefix);
          if (project && !isMyTasksView && currentProjectId !== project.id) {
            if (current()) setQuery({ project: project.id });
            return;
          }
          // Search knows every task this person can open, also the subtasks no list holds.
          const res = await api.get(`/api/tasks/search?q=${encodeURIComponent(taskParam)}`);
          if (!res.ok) return notRead(res);
          const found: Array<{ id: string; number: number; project_prefix: string }> = await res.json();
          if (!current()) return;
          const task = found.find((row) => `${row.project_prefix}-${row.number}` === taskParam);
          if (!task) return unresolved('missing');
          id = task.id;
        }
        const res = await api.get(`/api/tasks/${id}`);
        if (!res.ok) return notRead(res);
        const detail = await res.json();
        selectTask(taskFromDetail(detail, projects));
      };
      resolve().catch(() => unresolved('failed'));
    }
    return () => { active = false; };
  }, [tasks, searchParams, projects, currentProjectId, isMyTasksView, setQuery, linkAddress, linkAttempt]);

  // Filter tasks
  const filteredTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (task.is_deleted) return false;
      if (isMyTasksView) {
        // In My Tasks view, only show tasks assigned to the current user
        if (task.assignee_id !== user?.id) return false;
      }
      if (filters.assigneeIds.length > 0 && !filters.assigneeIds.includes(task.assignee_id || '')) return false;
      if (filters.priorities.length > 0 && !filters.priorities.includes(task.priority)) return false;
      if (filters.status.length > 0 && !filters.status.includes(task.status)) return false;
      if (filters.labels.length > 0 && !task.labels.some((l) => filters.labels.includes(l.id))) return false;
      if (filters.projectId && task.project_id !== filters.projectId) return false;
      if (filters.dueDate || filters.dateFrom || filters.dateTo) {
        // A due date is a calendar date, compared with the viewer's local today (lib/due-date.ts).
        const dueKey = dueDateKey(task.due_date);
        if (!dueKey) return false;
        // The same rule as the server's table: this week is today through the next 7 days.
        if (filters.dueDate && !dueDateMatches(task.due_date, filters.dueDate as 'overdue' | 'today' | 'this_week')) return false;
        if (filters.dateFrom && dueKey < filters.dateFrom.slice(0, 10)) return false;
        if (filters.dateTo && dueKey > filters.dateTo.slice(0, 10)) return false;
      }
      return true;
    }).map((task) => {
      const kind = (id: string | null) => orgMembers.find((member) => member.id === id)?.kind ?? null;
      const isDefty = (id: string | null) => deftyUserId !== null && id === deftyUserId;
      return {
        ...task,
        assignee_kind: task.assignee_kind ?? kind(task.assignee_id),
        assignee_is_defty: isDefty(task.assignee_id),
        additional_assignees: task.additional_assignees?.map((person) => ({ ...person, user_kind: person.user_kind ?? kind(person.user_id), user_is_defty: isDefty(person.user_id) })),
      };
    });
  }, [tasks, filters, user?.id, isMyTasksView, orgMembers, deftyUserId]);

  // Group tasks by project (for My Tasks view)
  const groupedByProject = useMemo(() => {
    const map = new Map<string, { name: string; prefix: string; color: string; tasks: Task[] }>();
    filteredTasks.forEach(task => {
      if (!map.has(task.project_id)) {
        map.set(task.project_id, {
          name: task.project_name,
          prefix: task.project_prefix,
          color: projects.find((project) => project.id === task.project_id)?.color || task.project_color || 'var(--outline)',
          tasks: [],
        });
      }
      map.get(task.project_id)!.tasks.push(task);
    });
    return Array.from(map.values());
  }, [filteredTasks, projects]);

  const handleTaskPatch = async (taskId: string, patch: TaskPatch): Promise<boolean> => {
    const previousTask = tasks.find((task) => task.id === taskId);
    if (!previousTask) return false;

    const member = patch.assignee_id !== undefined
      ? orgMembers.find((candidate) => candidate.id === patch.assignee_id)
      : null;
    const optimistic: Task = {
      ...previousTask,
      ...patch,
      ...(patch.assignee_id !== undefined ? {
        assignee_name: member?.name ?? null,
        assignee_avatar: member?.avatar_url ?? null,
        assignee_kind: member?.kind ?? null,
      } : {}),
      ...(patch.label_ids ? { labels: orgLabels.filter((label) => patch.label_ids!.includes(label.id)) } : {}),
    };

    setTasks((prev) => prev.map((task) => task.id === taskId ? optimistic : task));
    if (selectedTask?.id === taskId) {
      setSelectedTask(optimistic);
    }
    const res = await api.patch(`/api/tasks/${taskId}`, {
      ...patch,
      expected_updated_at: previousTask.updated_at,
    }).catch(() => null);

    if (res?.ok) {
      const updated = await res.json();
      setTasks((prev) => prev.map((task) => task.id === taskId ? { ...optimistic, ...updated } : task));
      if (selectedTask?.id === taskId) {
        setSelectedTask({ ...optimistic, ...updated });
      }
      showAgentDispatchNotice(updated);
      return true;
    }

    setTasks((prev) => prev.map((task) => task.id === taskId ? previousTask : task));
    if (selectedTask?.id === taskId) setSelectedTask(previousTask);

    let projectDeleted: string | null = null;
    let code = '';
    try {
      const body = await res?.json();
      code = typeof body?.code === 'string' ? body.code : '';
      projectDeleted = projectDeletedText(body);
    } catch {}

    toast(code === 'TASK_STALE'
      ? { message: 'This task changed elsewhere. The latest version is being loaded.' }
      : { message: projectDeleted ?? 'Update failed. Your previous value was restored.', tone: 'error' });
    if (code === 'TASK_STALE') await loadTasks();
    return false;
  };

  const handleTaskClick = (task: Task) => {
    const focused = document.activeElement;
    taskOpenerRef.current = { taskId: task.id, element: focused instanceof HTMLElement && focused !== document.body ? focused : null };
    setSelectedTask(task);
    const params = new URLSearchParams(searchParams.toString());
    params.set('task', task.project_prefix + '-' + task.number);
    router.push('/tasks?' + params.toString(), { scroll: false });
  };

  const handleTaskUpdated = (updatedTask: any) => {
    setTasks((prev) => prev.map((t) => (t.id === updatedTask.id ? updatedTask : t)));
    if (selectedTask?.id === updatedTask.id) {
      setSelectedTask(updatedTask);
    }
  };

  // Fix 1: sync filter changes to URL
  const handleFiltersChange = useCallback((next: Filters) => {
    setQuery({
      assignee: next.assigneeIds.length > 0 ? next.assigneeIds.join(',') : null,
      priority: next.priorities.length > 0 ? next.priorities.join(',') : null,
      status: next.status.length > 0 ? next.status.join(',') : null,
      labels: next.labels.length > 0 ? next.labels.join(',') : null,
      dueDate: next.dueDate || null,
      dateFrom: next.dateFrom || null,
      dateTo: next.dateTo || null,
      filterProject: next.projectId || null,
    });
  }, [setQuery]);

  const currentViewConfig = useMemo<TaskViewConfigV1>(() => ({
    ...layoutConfig,
    view,
    filters,
    projectId: selectedProject?.id ?? null,
  }), [layoutConfig, view, filters, selectedProject?.id]);

  const handleTableNextPage = useCallback(async () => {
    if (!tablePage.nextCursor || tablePage.loading) return;
    await loadTasks({ cursor: tablePage.nextCursor, trail: [...tablePage.previousCursors, tablePage.cursor] }, true);
  }, [tablePage.nextCursor, tablePage.cursor, tablePage.previousCursors, tablePage.loading, loadTasks]);

  const handleTablePreviousPage = useCallback(async () => {
    if (!tablePage.previousCursors.length || tablePage.loading) return;
    await loadTasks({ cursor: tablePage.previousCursors.at(-1) ?? null, trail: tablePage.previousCursors.slice(0, -1) }, true);
  }, [tablePage.previousCursors, tablePage.loading, loadTasks]);

  const handleApplyViewConfig = useCallback((input: TaskViewConfigV1) => {
    const config = normalizeTaskViewConfig(input);
    setLayoutConfig(config);
    setUserSelectedView(true);
    setQuery({
      view: config.view,
      project: config.projectId,
      assignee: config.filters.assigneeIds.length ? config.filters.assigneeIds.join(',') : null,
      priority: config.filters.priorities.length ? config.filters.priorities.join(',') : null,
      status: config.filters.status.length ? config.filters.status.join(',') : null,
      labels: config.filters.labels.length ? config.filters.labels.join(',') : null,
      dueDate: config.filters.dueDate,
      dateFrom: config.filters.dateFrom,
      dateTo: config.filters.dateTo,
      filterProject: config.filters.projectId,
    });
  }, [setQuery]);

  const showAgentDispatchNotice = (createdData?: Record<string, unknown> | null, explicitNotice?: { message: string } | null) => {
    const rawNotice = explicitNotice ?? (createdData?.agent_dispatch_notice as { queued?: unknown; message?: unknown } | null | undefined);
    const noticeMessage = rawNotice && typeof rawNotice.message === 'string' && rawNotice.message.trim()
      ? rawNotice.message.trim()
      : null;
    if (!noticeMessage) return;
    const createdTaskId = typeof createdData?.id === 'string' ? createdData.id : null;
    toast({
      message: noticeMessage,
      tone: 'error',
      ...(createdTaskId
        ? {
            action: {
              label: 'Open task',
              run: async () => {
                const detailRes = await api.get(`/api/tasks/${createdTaskId}`);
                if (!detailRes.ok) return;
                const detail = taskFromDetail(await detailRes.json(), projects);
                setSelectedTask(detail);
                setQuery({ task: `${detail.project_prefix}-${detail.number}` });
              },
            },
          }
        : {}),
    });
  };

  const handleTaskCreated = (result?: TaskQuickCreateResult) => {
    loadTasks();
    setQuickCreateOpen(false);
    showAgentDispatchNotice(result?.task, result?.agentDispatchNotice ?? null);
  };

  const handleInlineCreate = async (title: string, defaults: Record<string, unknown>) => {
    if (!selectedProject) return false;
    if (inlineCreateIntentRef.current?.projectId !== selectedProject.id) {
      inlineCreateIntentRef.current = { projectId: selectedProject.id, intent: createNativeCreateIntent(`task:${selectedProject.id}:inline`) };
    }
    const body = { title, ...defaults };
    const intent = inlineCreateIntentRef.current.intent;
    const intentKey = await intent.keyFor(body);
    const res = await api.post(`/api/projects/${selectedProject.id}/tasks`, body, { headers: { 'Idempotency-Key': intentKey } });
    if (!res.ok) return await deletedProjectText(res) ?? false;
    const createdData = await res.json().catch(() => null) as Record<string, unknown> | null;
    intent.acknowledgeSuccess(intentKey);
    await loadTasks();
    showAgentDispatchNotice(createdData);
    return true;
  };

  const handleDuplicate = async (taskId: string) => {
    const res = await api.post(`/api/tasks/${taskId}/duplicate`);
    if (res.ok) {
      const copy = await res.json().catch(() => null) as Record<string, unknown> | null;
      await loadTasks(); // refresh
      showAgentDispatchNotice(copy);
      return;
    }
    const projectDeleted = await deletedProjectText(res);
    if (projectDeleted) toast({ message: projectDeleted, tone: 'error' });
  };

  const handleDeleteTask = (taskId: string) => {
    const task = tasks.find((t) => t.id === taskId) ?? (selectedTask?.id === taskId ? selectedTask : null);
    setPendingDelete({ id: taskId, title: task?.title ?? '' });
  };

  const runPendingDelete = async () => {
    if (!pendingDelete) return;
    const taskId = pendingDelete.id;
    setPendingDelete(null);
    const res = await api.delete(`/api/tasks/${taskId}`).catch(() => null);
    if (!res?.ok) { toast({ message: await deletedProjectText(res) ?? 'The task was not deleted. Try again.', tone: 'error' }); return; }
    setTasks(prev => prev.filter(t => t.id !== taskId));
    if (selectedTask?.id === taskId) {
      setSelectedTask(null);
      // Its address would name a task that is not there any more.
      setQuery({ task: null });
    }
  };

  const handleColumnAdd = (status: string) => {
    setQuickCreateStatus(status);
    setQuickCreateDueDate(undefined);
    setQuickCreateOpen(true);
  };

  const handleSelectProject = (project: Project) => {
    setSelectedProject(project);
    setProjectDropdownOpen(false);
    setSelectedTask(null);
    // Let the newly selected project apply its default view once.
    setUserSelectedView(false);
    router.push(taskProjectHref(searchParams, project.id));
  };

  if (loading) {
    return (
      <div role="status" aria-label="Loading tasks" className="flex h-full items-center justify-center text-[var(--outline)]">
        <Loader2 size={24} className="animate-spin" aria-hidden="true" />
      </div>
    );
  }

  if (!projectsRead.ok && projects.length === 0 && !isMyTasksView) {
    return (
      <div role="alert" className="h-full">
        <EmptyState
          icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />}
          title="Projects could not load"
          description="Nothing is lost. Check your connection and try again."
          action={{ label: 'Retry', onClick: () => { setLoading(true); setProjectsAttempt((n) => n + 1); } }}
        />
      </div>
    );
  }

  if (projects.length === 0 && !isMyTasksView) {
    return (
      <div className="relative h-full">
        {/* Guests can't create projects (the API refuses with 403): they see the projects they lead and those of their tasks. */}
        <EmptyState
          icon={<CheckSquare size={20} strokeWidth={1.5} aria-hidden="true" />}
          title={user?.role === 'guest' ? 'No projects shared with you yet' : 'Create a project to start tracking work'}
          description={user?.role === 'guest'
            ? "Guests can't create projects. Ask a member to assign you a task or make you the lead of a project."
            : 'Projects organize your tasks into manageable workstreams.'}
          action={user?.role === 'guest' ? undefined : { label: 'Create project', onClick: () => setCreateProjectOpen(true) }}
        />
        {/* The only project may be archived or deleted: the way back to it. */}
        {user?.role !== 'guest' && (
          <button type="button" onClick={() => router.push('/settings/projects')} className="deft-btn deft-btn-ghost absolute inset-x-0 bottom-6 mx-auto w-fit">Archived and deleted projects</button>
        )}
        {createProjectOpen && (
          <CreateProjectModal
            onClose={() => setCreateProjectOpen(false)}
            onCreated={() => {
              setCreateProjectOpen(false);
              window.location.reload();
            }}
          />
        )}
      </div>
    );
  }

  const total = view === 'table' && tablePage.serverBacked && !isMyTasksView ? tablePage.total : filteredTasks.length;
  const filtered = filters.assigneeIds.length + filters.priorities.length + filters.status.length + filters.labels.length > 0
    || Boolean(filters.projectId || filters.dueDate || filters.dateFrom || filters.dateTo);
  // No project is open: the address names none that can be, or an open task belongs to one that is not in the list.
  const noProject = !isMyTasksView && !selectedProject && (linkProblem !== null || selectedTask !== null);
  const retryLink = () => { projectsAsked.current = null; setLinkNotice(null); setLinkAttempt((attempt) => attempt + 1); };
  const note = noProject ? '' : taskLoad === 'error' ? 'Tasks could not load'
    : taskLoad === 'loading' ? 'Loading tasks'
      : `${taskCountNote(filteredTasks, total)}${filtered ? ', filtered' : ''}`;
  const canAddTo = (project: Project | null | undefined) => project?.can_add_tasks !== false;
  const canAddTasks = canAddTo(selectedProject);
  const openQuickCreate = () => {
    setQuickCreateStatus(undefined);
    setQuickCreateDueDate(undefined);
    setQuickCreateOpen(true);
  };
  const applyTemplate = async (template: { id: string; name: string }) => {
    if (!selectedProject) return;
    const res = await api.post(`/api/projects/${selectedProject.id}/apply-template`, { template_id: template.id });
    if (res.ok) {
      const data = await res.json();
      await loadTasks();
      toast({ message: `${data.count} task${data.count === 1 ? '' : 's'} created from "${template.name}"` });
    } else {
      toast({ message: await deletedProjectText(res) ?? 'Failed to apply template', tone: 'error' });
    }
  };

  return (
    // A container: an open task sits beside the list while the list keeps 640px, and lies over it when there is less room.
    // Not on a phone: some browsers pin what is fixed inside a container to the container, and the open task fills the screen.
    <div className="relative flex h-full overflow-hidden md:@container">
      {/* On a phone the open task covers the list, which is then out of reach for the keyboard too. */}
      <div className="flex-1 flex flex-col min-w-0" inert={isMobile && selectedTask !== null}>
        {/* Where you are, and what you can add */}
        <header className="flex flex-shrink-0 items-start justify-between gap-3 px-4 pb-3 pt-2.5 md:pl-6 md:pr-[18px] md:pt-4">
          <div className="min-w-0 flex-1">
            {isMyTasksView ? (
              // By touch, as much room around it as the project's name has.
              <h1 className="deft-page-title flex items-center text-[var(--on-surface)] [@media(pointer:coarse)]:min-h-12">My Tasks</h1>
            ) : (
              <h1 className="deft-place-title min-w-0 text-[var(--on-surface)]">
                <button
                  ref={projectButtonRef}
                  type="button"
                  onClick={() => setProjectDropdownOpen((open) => !open)}
                  aria-haspopup="dialog"
                  aria-expanded={projectDropdownOpen}
                  title={selectedProject?.name}
                  className="-mx-1.5 flex max-w-[calc(100%+0.75rem)] items-center gap-2 rounded-[var(--radius-md)] px-1.5 text-left hover:bg-[var(--surface-container-high)] [@media(pointer:coarse)]:min-h-11"
                >
                  <span className="min-w-0 truncate">{selectedProject?.name || 'Select project'}</span>
                  <ChevronDown size={16} aria-hidden="true" className="mt-1 flex-shrink-0 text-[var(--on-surface-variant)]" />
                </button>
              </h1>
            )}
            <p className="text-[12px] leading-4 text-[var(--outline)]" aria-live="polite">
              {note}
              {!isMyTasksView && velocity && velocity.average > 0 && (
                <span className="max-md:hidden" title="Finished in a usual week">, ~{velocity.average} {velocity.average === 1 ? 'task' : 'tasks'}/week</span>
              )}
            </p>
            <AnchoredOverlay open={projectDropdownOpen} onClose={() => setProjectDropdownOpen(false)} anchorRef={projectButtonRef} width={280} align="start" ariaLabel="Choose a project">
              <FocusFirst>
                {projects.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    aria-current={selectedProject?.id === project.id ? 'true' : undefined}
                    onClick={() => handleSelectProject(project)}
                    className={`deft-menu-item mx-1 flex min-h-9 w-[calc(100%-0.5rem)] items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px] ${selectedProject?.id === project.id ? 'bg-[var(--bg-active)] font-semibold' : ''}`}
                  >
                    <span aria-hidden="true" className="h-3 w-3 flex-shrink-0 rounded-[4px]" style={{ background: project.color || 'var(--outline)' }} />
                    <span className="min-w-0 flex-1 truncate" title={project.name}>{project.name}</span>
                    <span className="deft-key text-[var(--outline)]">{project.prefix}</span>
                  </button>
                ))}
                {user?.role !== 'guest' && (
                  <div className="mt-1 border-t border-[var(--ghost-border)] pt-1">
                    {selectedProject && (
                      <button type="button" onClick={() => { setProjectDropdownOpen(false); setSettingsProject(selectedProject); }} className={PROJECT_MENU_ITEM}>
                        <Settings size={14} aria-hidden="true" />
                        Project settings
                      </button>
                    )}
                    <button type="button" onClick={() => { setProjectDropdownOpen(false); router.push('/settings/projects'); }} className={PROJECT_MENU_ITEM}>
                      <Archive size={14} aria-hidden="true" />
                      Archived and deleted projects
                    </button>
                  </div>
                )}
              </FocusFirst>
            </AnchoredOverlay>
          </div>

          {!isMyTasksView && (
            <div className="flex flex-shrink-0 items-center gap-2 pt-0.5">
              {selectedProject && canAddTasks && (resolvedConfig?.task_templates?.length ?? 0) > 0 && (
                <>
                  <button ref={templatesButtonRef} type="button" aria-haspopup="menu" aria-expanded={templatesDropdownOpen} onClick={() => setTemplatesDropdownOpen((open) => !open)} className="deft-btn deft-btn-secondary max-md:hidden">
                    Templates
                    <ChevronDown size={13} aria-hidden="true" />
                  </button>
                  <AppMenu
                    open={templatesDropdownOpen}
                    onClose={() => setTemplatesDropdownOpen(false)}
                    anchorRef={templatesButtonRef}
                    width={264}
                    ariaLabel="Templates"
                    items={[
                      ...resolvedConfig!.task_templates.map((template) => ({
                        label: template.name,
                        description: `${template.tasks.length} task${template.tasks.length === 1 ? '' : 's'}`,
                        onSelect: () => applyTemplate(template),
                      })),
                      { label: 'See task templates', separatorBefore: true, onSelect: () => router.push('/settings/library') },
                      { label: 'Automations', onSelect: () => router.push('/settings/workflows') },
                      { label: 'Project recovery', onSelect: () => router.push('/settings/projects') },
                    ]}
                  />
                </>
              )}
              {canAddTasks && <button type="button" disabled={noProject} onClick={() => setPasteCreateOpen(true)} className="deft-btn deft-btn-secondary max-md:hidden">Paste tasks</button>}
              {canAddTasks && <button type="button" disabled={noProject} onClick={openQuickCreate} className="deft-btn deft-btn-primary">
                <Plus size={15} aria-hidden="true" />
                New task
              </button>}
            </div>
          )}
        </header>

        {/* Views and filters */}
        <TaskFilters
          filters={filters}
          onChange={handleFiltersChange}
          projects={projects}
          statuses={resolvedConfig?.statuses}
          priorityVocab={resolvedConfig?.priority_vocab}
          viewConfig={currentViewConfig}
          onApplyViewConfig={handleApplyViewConfig}
          viewSwitcher={
            <TaskViewPills options={primaryViewOptions} view={view} docsView={docsView} docsOffered={docsTabOffered}
              onSelect={(value) => { setQuery({ view: value }); setUserSelectedView(true); }} />
          }
          viewMenu={
            <>
              <button
                ref={viewMenuButtonRef}
                type="button"
                onClick={() => setViewMenuOpen((open) => !open)}
                className="deft-btn flex-shrink-0 bg-[var(--surface-container-high)] font-semibold text-[var(--on-surface)]"
                aria-label={`Task view: ${docsView ? 'Docs' : activeViewOption.label}`}
                aria-haspopup="menu"
                aria-expanded={viewMenuOpen}
              >
                {docsView ? <FileText size={14} aria-hidden="true" /> : activeViewOption.icon}
                <span>{docsView ? 'Docs' : activeViewOption.label}</span>
                <ChevronDown size={12} aria-hidden="true" />
              </button>
              <AppMenu
                open={viewMenuOpen}
                onClose={() => setViewMenuOpen(false)}
                anchorRef={viewMenuButtonRef}
                ariaLabel="Task view"
                items={[...primaryViewOptions.map((option) => ({
                  label: option.label,
                  icon: option.icon,
                  onSelect: () => {
                    setQuery({ view: option.value });
                    setUserSelectedView(true);
                  },
                })), ...(docsTabOffered ? [{
                  label: 'Docs',
                  icon: <FileText size={14} />,
                  onSelect: () => {
                    setQuery({ view: 'docs' });
                    setUserSelectedView(true);
                  },
                }] : [])]}
              />
            </>
          }
          tools={
            <button type="button" onClick={() => setSelectionMode(!selectionMode)} aria-pressed={selectionMode} className="deft-pill" data-active={selectionMode ? 'true' : undefined}>
              <MousePointerSquareDashed size={13} aria-hidden="true" />
              Select
            </button>
          }
        />

        {linkProblem && !noProject && taskLoad !== 'error' && (
          <div role="alert" className="flex flex-shrink-0 items-center gap-3 border-t border-[var(--ghost-border)] px-4 py-2 text-[13px] leading-5 text-[var(--on-surface-variant)] md:px-6">
            <CircleAlert size={14} aria-hidden="true" className="flex-shrink-0" />
            <span className="min-w-0 flex-1">
              {linkProblem === 'missing' ? 'This project or task is not here, or you may not have access.' : 'The task in this link could not load.'}
            </span>
            {linkProblem === 'failed' && <button type="button" onClick={retryLink} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>}
            <button type="button" onClick={() => setQuery({ task: null })} className="deft-btn deft-btn-ghost deft-btn-sm">Dismiss</button>
          </div>
        )}

        {/* Primary and secondary task views */}
        <div
          id={TASK_VIEW_PANEL_ID}
          role={isMobile ? undefined : 'tabpanel'}
          aria-labelledby={isMobile ? undefined : segmentedTabId(TASK_VIEW_PANEL_ID, docsView ? 'docs' : view)}
          className="min-h-0 flex-1 overflow-hidden bg-[var(--surface-container-low)]"
        >
          {docsView && selectedProject ? (
            <ProjectDocsTab sessionScope={sessionCacheScope} projectId={selectedProject.id} projectName={selectedProject.name} />
          ) : noProject ? (
            <div role={linkProblem ? 'alert' : undefined} className="h-full">
              {linkProblem === 'failed' ? (
                <EmptyState
                  icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />}
                  title={`The ${searchParams.get('task') ? 'task' : 'project'} in this link could not load`}
                  description="Nothing is lost. Check your connection and try again."
                  action={{ label: 'Retry', onClick: retryLink }}
                />
              ) : (
                <EmptyState
                  icon={<CheckSquare size={20} strokeWidth={1.5} aria-hidden="true" />}
                  title={linkProblem ? 'This project or task is not here, or you may not have access' : 'The project of this task is not in your list'}
                  description="Choose a project to see its tasks."
                  action={{ label: 'Choose a project', onClick: () => setProjectDropdownOpen(true) }}
                />
              )}
            </div>
          ) : taskLoad === 'error' ? (
            <div role="alert" className="h-full">
              <EmptyState
                icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />}
                title="Tasks could not load"
                description="Nothing is lost. Check your connection and try again."
                action={{ label: 'Retry', onClick: () => { setTaskLoad('loading'); void loadTasks(); } }}
              />
            </div>
          ) : taskLoad === 'loading' && tasks.length === 0 ? (
            // Before the first answer there is nothing to count: no column says 0, and no list says it is empty.
            <TasksLoading board={view === 'board'} />
          ) : isMyTasksView ? (
            /* My Tasks: grouped by project */
            <div className="h-full overflow-y-auto">
              {groupedByProject.length === 0 && taskLoad === 'ready' && (
                <EmptyState
                  icon={<CheckSquare size={20} strokeWidth={1.5} aria-hidden="true" />}
                  title={filtered ? 'No tasks match these filters' : 'No tasks assigned to you'}
                  description={filtered ? 'Take a filter off to see more.' : 'Tasks from every project show up here once they are yours.'}
                />
              )}
              {groupedByProject.map((group) => (
                <section key={group.prefix} aria-label={group.name} className="mb-6 pt-4">
                  <div className="flex items-center gap-2 px-4 md:px-6">
                    <span aria-hidden="true" className="h-3 w-3 flex-shrink-0 rounded-[4px]" style={{ background: group.color }} />
                    <h2 className="deft-section-title min-w-0 truncate text-[var(--on-surface)]" title={group.name}>{group.name}</h2>
                    <span className="deft-num flex-shrink-0 text-[12px] leading-4 text-[var(--outline)]">
                      {group.tasks.length} {group.tasks.length === 1 ? 'task' : 'tasks'}
                    </span>
                  </div>
                  {view === 'board' ? (
                    <TaskBoard
                      tasks={group.tasks}
                      projectPrefix={group.prefix}
                      onTaskClick={handleTaskClick}
                      onMove={handleTaskPatch}
                      selectedTaskId={selectedTask?.id || null}
                      onDuplicate={canAddTo(projects.find((project) => project.prefix === group.prefix)) ? handleDuplicate : undefined}
                      onDelete={handleDeleteTask}
                      selectionMode={selectionMode}
                      selectedTaskIds={selectedTaskIds}
                      onToggleSelect={handleToggleSelect}
                    />
                  ) : (
                    <TaskTable
                      tasks={group.tasks}
                      projectPrefix={group.prefix}
                      onTaskClick={handleTaskClick}
                      onTaskPatch={handleTaskPatch}
                      members={orgMembers}
                      availableLabels={orgLabels}
                      selectedTaskId={selectedTask?.id || null}
                      selectionMode={selectionMode}
                      selectedTaskIds={selectedTaskIds}
                      onToggleSelect={handleToggleSelect}
                      allowedTransitions={resolvedConfig?.allowed_transitions}
                      viewConfig={currentViewConfig}
                      onViewConfigChange={setLayoutConfig}
                    />
                  )}
                </section>
              ))}
            </div>
          ) : (
            /* Project view: one canonical renderer per task view */
            <div className="flex flex-col h-full">
              <div className="min-h-0 flex-1 overflow-hidden">
            {view === 'board' ? (
              <TaskBoard
                tasks={filteredTasks}
                projectPrefix={selectedProject?.prefix || ''}
                onTaskClick={handleTaskClick}
                onMove={handleTaskPatch}
                onColumnAdd={canAddTasks ? handleColumnAdd : undefined}
                selectedTaskId={selectedTask?.id || null}
                onDuplicate={canAddTasks ? handleDuplicate : undefined}
                onDelete={handleDeleteTask}
                selectionMode={selectionMode}
                selectedTaskIds={selectedTaskIds}
                onToggleSelect={handleToggleSelect}
                statuses={resolvedConfig?.statuses}
                hidePrefixIds={resolvedConfig?.hide_prefix_ids}
              />
            ) : view === 'table' ? (
              <TaskTable
                tasks={filteredTasks}
                projectPrefix={selectedProject?.prefix || ''}
                onTaskClick={handleTaskClick}
                onTaskPatch={handleTaskPatch}
                members={orgMembers}
                availableLabels={orgLabels}
                selectedTaskId={selectedTask?.id || null}
                selectionMode={selectionMode}
                selectedTaskIds={selectedTaskIds}
                onToggleSelect={handleToggleSelect}
                statuses={resolvedConfig?.statuses}
                allowedTransitions={resolvedConfig?.allowed_transitions}
                hidePrefixIds={resolvedConfig?.hide_prefix_ids}
                priorityVocab={resolvedConfig?.priority_vocab}
                viewConfig={currentViewConfig}
                onViewConfigChange={setLayoutConfig}
                onInlineCreate={canAddTasks ? handleInlineCreate : undefined}
                pagination={tablePage.serverBacked ? {
                  page: tablePage.previousCursors.length + 1,
                  total: tablePage.total,
                  hasPrevious: tablePage.previousCursors.length > 0,
                  hasNext: Boolean(tablePage.nextCursor),
                  loading: tablePage.loading,
                  failed: tablePage.failed !== null,
                  onRetry: () => { if (tablePage.failed) void loadTasks(tablePage.failed, true); },
                  onPrevious: handleTablePreviousPage,
                  onNext: handleTableNextPage,
                } : undefined}
              />
            ) : view === 'calendar' ? (
              <TaskCalendarView
                tasks={filteredTasks}
                projectPrefix={selectedProject?.prefix || ''}
                hidePrefixIds={resolvedConfig?.hide_prefix_ids}
                onTaskClick={handleTaskClick}
                onAddOnDate={canAddTasks ? (iso) => {
                  setQuickCreateStatus(undefined);
                  setQuickCreateDueDate(iso);
                  setQuickCreateOpen(true);
                } : undefined}
                onTaskReschedule={(taskId, dueDate) => handleTaskPatch(taskId, { due_date: dueDate })}
              />
            ) : (
              view === 'timeline' && selectedProject && (
                <Suspense fallback={<div role="status" aria-label="Loading the timeline" className="flex items-center justify-center py-12 text-[var(--outline)]"><Loader2 size={20} className="animate-spin" aria-hidden="true" /></div>}>
                  <TaskTimeline
                    tasks={filteredTasks}
                    onTaskClick={(taskId) => {
                      const task = filteredTasks.find((candidate) => candidate.id === taskId);
                      if (task) handleTaskClick(task);
                    }}
                    onTaskPatch={handleTaskPatch}
                    projectPrefix={selectedProject.prefix}
                  />
                </Suspense>
              )
            )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Detail panel */}
      {selectedTask && (
        <TaskDetail
          taskId={selectedTask.id}
          projectPrefix={isMyTasksView ? selectedTask.project_prefix : selectedProject?.prefix || ''}
          unlisted={tasks.some((task) => task.id === selectedTask.id) ? undefined : tasks}
          onClose={closeTaskDetail}
          onUpdated={handleTaskUpdated}
          onDuplicate={handleDuplicate}
          canAddTasks={canAddTo(projects.find((project) => project.id === selectedTask.project_id))}
          onDelete={handleDeleteTask}
          onTaskNavigate={async (navTaskId: string) => {
            // Navigate to another task in the detail panel (subtask, parent, dependency)
            const res = await api.get(`/api/tasks/${navTaskId}`);
            if (!res.ok) return;
            const next = taskFromDetail(await res.json(), projects);
            setSelectedTask(next);
            const params = new URLSearchParams(searchParams.toString());
            params.set('task', next.project_prefix + '-' + next.number);
            if (!isMyTasksView && projects.some((project) => project.id === next.project_id)) params.set('project', next.project_id);
            router.push('/tasks?' + params.toString(), { scroll: false });
          }}
        />
      )}

      {/* Quick create modal */}
      {quickCreateOpen && selectedProject && canAddTasks && !isMyTasksView && (
        <TaskQuickCreate
          projectId={selectedProject.id}
          defaultStatus={quickCreateStatus}
          defaultDueDate={quickCreateDueDate}
          onClose={() => setQuickCreateOpen(false)}
          onCreated={handleTaskCreated}
        />
      )}

      {selectionMode && (
        <TaskBulkBar
          count={selectedTaskIds.size}
          members={orgMembers}
          deftyUserId={deftyUserId}
          labels={orgLabels}
          onStatus={handleBulkStatusChange}
          onAssignee={handleBulkAssigneeChange}
          onPriority={handleBulkPriorityChange}
          onChange={queueBulkUpdate}
          onDelete={handleBulkDelete}
          onCancel={() => { setSelectedTaskIds(new Set()); setSelectionMode(false); }}
        />
      )}

      {settingsProject && <ProjectSettingsModal project={settingsProject} onClose={() => setSettingsProject(null)} />}

      {pasteCreateOpen && selectedProject && (
        <AppDialog
          open
          onClose={closePaste}
          title="Paste task titles"
          description={`One title per line. Each line becomes a task, in this order, up to ${PASTE_LIMIT} at once.`}
          width={520}
          footer={
            <div className="flex items-center justify-between gap-3">
              {pasteCreating ? (
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span role="progressbar" aria-label="Creating tasks" aria-valuemin={0} aria-valuemax={pastedTaskTitles.length} aria-valuenow={pasteDone ?? 0}
                    className="h-1.5 min-w-0 max-w-40 flex-1 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
                    <span className="block h-full bg-[var(--accent-fill)]" style={{ width: `${((pasteDone ?? 0) / pastedTaskTitles.length) * 100}%` }} />
                  </span>
                  <span className="deft-num flex-shrink-0 text-[12px] text-[var(--outline)]">{pasteDone} of {pastedTaskTitles.length}</span>
                </span>
              ) : (
                <span className="deft-num text-[12px] text-[var(--outline)]" aria-live="polite">
                  {pastedTaskTitles.length} task{pastedTaskTitles.length === 1 ? '' : 's'}
                </span>
              )}
              <div className="flex gap-2">
                <button type="button" disabled={pasteCreating} onClick={closePaste} className="deft-btn deft-btn-secondary">Cancel</button>
                <button type="button" disabled={pastedTaskTitles.length === 0 || pasteTooMany || pasteCreating} aria-busy={pasteCreating || undefined} onClick={() => void createPastedTasks()} className="deft-btn deft-btn-primary">
                  {pasteCreating ? 'Creating...' : pasteTooMany ? 'Create' : `Create ${pastedTaskTitles.length}`}
                </button>
              </div>
            </div>
          }
        >
          <textarea
            autoFocus
            value={pasteTaskText}
            readOnly={pasteCreating}
            onChange={(event) => { setPasteProblem(null); setPasteTaskText(event.target.value); }}
            placeholder={'Confirm sample count\nDraft buyer update\nSchedule launch review'}
            aria-label="Task titles, one on each line"
            aria-invalid={pasteTooMany || undefined}
            className="deft-input h-40 resize-y"
          />
          {pasteTooMany && (
            <p role="alert" className="mt-2 text-[13px] leading-5 text-[var(--danger)]">
              {pastedTaskTitles.length} lines are {pastedTaskTitles.length - PASTE_LIMIT} too many. You can create up to {PASTE_LIMIT} tasks at once.
            </p>
          )}
          {pasteProblem && <p role="alert" className="mt-2 text-[13px] leading-5 text-[var(--danger)]">{pasteProblem}</p>}
          {pastedTaskTitles.length > 0 && !pasteTooMany && (
            <ol className="mt-3 max-h-36 overflow-y-auto rounded-[var(--radius-md)] bg-[var(--surface-container-low)] p-2 text-[13px] leading-5 text-[var(--on-surface)]">
              {pastedTaskTitles.map((title, index) => (
                <li key={`${title}-${index}`} className="flex gap-2 py-0.5">
                  <span className="deft-num text-[var(--outline)]">{index + 1}.</span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
                </li>
              ))}
            </ol>
          )}
        </AppDialog>
      )}

      {pendingBulkAction && (
        <ConfirmDialog
          title={pendingBulkAction.title}
          message={pendingBulkAction.message}
          confirmLabel={pendingBulkAction.confirmLabel}
          danger={pendingBulkAction.danger}
          onConfirm={() => void runPendingBulkAction()}
          onCancel={() => { if (!bulkRunning.current) setPendingBulkAction(null); }}
        />
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Delete this task?"
          message={`${pendingDelete.title ? `"${pendingDelete.title}" will be deleted. ` : ''}This cannot be undone.`}
          confirmLabel="Delete task"
          danger
          onConfirm={() => void runPendingDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}
