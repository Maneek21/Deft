'use client';

import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import { useAuth } from '@/lib/auth-context';
import { api, isSameWebSession } from '@/lib/api';
import { isCurrentTaskRoute, taskFiltersFromSearch, taskProjectHref, taskSurfaceHref } from '@/lib/task-surface-url';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { moduleRecordReturnHrefFromTask } from '@/lib/module-list-context';
import { getSocket } from '@/lib/socket';
import { createCoalescedRefetch, taskEventConcernsList, taskEventIds, type TaskEventPayload } from '@/lib/task-event-refetch';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { TaskBoard } from '@/components/task-board';
import { TaskTable } from '@/components/task-table';
import { TaskDetail } from '@/components/task-detail';
import { TaskFilters, type Filters } from '@/components/task-filters';
import { TaskQuickCreate } from '@/components/task-quick-create';
import { registerOpenTaskQuickCreate } from '@/lib/quick-actions';
import { TaskCalendarView } from '@/components/task-calendar-view';
import { ProjectDocsTab } from '@/components/documents/project-docs-tab';
import { useProjectDocsEnabled } from '@/components/documents/linked-docs';
import { statusLabel } from '@/lib/task-status-labels';
import { useProjectResolvedConfig } from '@/hooks/use-project-resolved-config';
import {
  ChevronDown,
  LayoutGrid,
  List,
  Plus,
  Loader2,
  FolderKanban,
  CheckSquare,
  User,
  MousePointerSquareDashed,
  X,
  Trash2,
  GanttChartSquare,
  CalendarDays,
  FileText,
  ArrowRight,
  Flag,
  MoreHorizontal,
} from 'lucide-react';
import { TabStrip } from '@/components/tab-strip';
import { AppDialog, AppMenu } from '@/components/overlay-primitives';

const TaskTimeline = lazy(() => import('./timeline'));
import { EmptyState } from '@/components/empty-state';
import { CreateProjectModal } from '@/components/create-project-modal';
import { PersonAvatar } from '@/components/person-avatar';
import ConfirmDialog from '@/components/confirm-dialog';
import {
  DEFAULT_TASK_VIEW_CONFIG,
  normalizeTaskViewConfig,
  parseTaskSurfaceView,
  shouldApplyProjectDefaultView,
  type TaskSurfaceView,
  type TaskViewConfigV1,
} from '@/lib/task-view-config';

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
  task_counter: number;
  total_tasks: number;
  done_tasks: number;
};

type TaskPatch = Partial<Pick<Task, 'title' | 'status' | 'priority' | 'assignee_id' | 'due_date' | 'start_date' | 'estimation'>> & {
  label_ids?: string[];
};

const STATUS_OPTIONS = [
  { value: 'backlog', label: statusLabel('backlog') },
  { value: 'todo', label: statusLabel('todo') },
  { value: 'in_progress', label: statusLabel('in_progress') },
  { value: 'in_review', label: statusLabel('in_review') },
  { value: 'done', label: statusLabel('done') },
];

const PRIORITY_OPTIONS = [
  { value: 'p0', label: 'P0 — Urgent' },
  { value: 'p1', label: 'P1 — High' },
  { value: 'p2', label: 'P2 — Medium' },
  { value: 'p3', label: 'P3 — Low' },
];

export default function TasksPage() {
  const { user, sessionCacheScope } = useAuth();
  const searchParams = useSearchParams();
  const router = useRouter();
  const routeIdentity = searchParams.toString();
  const routeRef = useRef(routeIdentity);
  routeRef.current = routeIdentity;
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);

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
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [pasteCreateOpen, setPasteCreateOpen] = useState(false);
  const [pasteTaskText, setPasteTaskText] = useState('');
  const [pasteCreating, setPasteCreating] = useState(false);
  const [templatesDropdownOpen, setTemplatesDropdownOpen] = useState(false);
  const [quickCreateStatus, setQuickCreateStatus] = useState<string | undefined>(undefined);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set());
  const [bulkActionDropdown, setBulkActionDropdown] = useState<string | null>(null);
  const [bulkDueDate, setBulkDueDate] = useState('');
  const [bulkStartDate, setBulkStartDate] = useState('');
  const [bulkEstimate, setBulkEstimate] = useState('');
  const [pendingBulkAction, setPendingBulkAction] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    updates?: Record<string, unknown>;
    danger?: boolean;
    success: string;
  } | null>(null);
  const [orgMembers, setOrgMembers] = useState<{ id: string; name: string; avatar_url: string | null }[]>([]);
  const [orgLabels, setOrgLabels] = useState<{ id: string; name: string; color: string }[]>([]);
  const [toast, setToast] = useState<string | null>(null);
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
  });
  const pastedTaskTitles = useMemo(() => pasteTaskText.split(/\r?\n/).map((title) => title.trim()).filter(Boolean).slice(0, 50), [pasteTaskText]);
  const viewMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineCreateIntentRef = useRef<{ projectId: string; intent: ReturnType<typeof createNativeCreateIntent> } | null>(null);
  const pastedCreateIntentRefs = useRef(new Map<string, { intent: ReturnType<typeof createNativeCreateIntent>; key?: string }>());
  const pastedCreateBatchRef = useRef<{ projectId: string; identity: string; completed: Set<string> } | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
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
  const mobileViewOptions = primaryViewOptions;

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
      const res = await api.get('/api/projects');
      if (res.ok) {
        const data = await res.json();
        if (!active || !isSameWebSession(session, api.getAccessToken())) return;
        setProjects(data);
      }
      if (active && isSameWebSession(session, api.getAccessToken())) setLoading(false);
    }
    void loadProjects();
    return () => { active = false; };
  }, [user]);

  // Sync selectedProject when URL changes
  useEffect(() => {
    if (isMyTasksView) { setSelectedProject(null); return; }
    if (projects.length === 0) return;
    const taskParam = searchParams.get('task');
    const taskPrefix = taskParam?.match(/^(.+)-\d+$/)?.[1];
    const urlProject = currentProjectId
      ? projects.find((p) => p.id === currentProjectId)
      : taskParam ? projects.find((p) => p.prefix === taskPrefix) : projects[0];
    // An unresolved/unavailable task or explicit project must never select an
    // unrelated first project. UUID task links resolve through their own read.
    if (!urlProject) { setSelectedProject(null); setSelectedTask(null); setTasks([]); return; }
    if (urlProject.id !== selectedProject?.id) {
      setSelectedProject(urlProject);
      setSelectedTask(null);
      setTasks([]);
    }
    // The initial default project only names itself in the address. A
    // history update, which Next.js syncs with useSearchParams, so
    // currentProjectId follows and loadTasks runs; router.replace here was a
    // router navigation that read the session again (164 SPEED-003).
    // Choosing a project still navigates with the router.
    if (!currentProjectId) window.history.replaceState(null, '', taskSurfaceHref(searchParams, { project: urlProject.id }));
  }, [currentProjectId, projects, searchParams, isMyTasksView, selectedProject?.id]);

  // Load tasks when project changes (or for My Tasks view)
  const taskLoadSeqRef = useRef(0);
  // The table page being read or shown, so an event reload asks for the
  // page the user navigated to, not the one shown before it.
  const requestedTableCursorRef = useRef<string | null>(null);
  const loadTasks = useCallback(async (cursor: string | null = null) => {
    const requestedRoute = routeRef.current;
    const session = api.getAccessToken();
    if (!isMyTasksView && currentProjectId !== selectedProject?.id) return;
    // Only the latest list read may apply, so an earlier response that
    // arrives late cannot replace newer task data.
    const request = ++taskLoadSeqRef.current;
    requestedTableCursorRef.current = cursor;
    const current = () => request === taskLoadSeqRef.current
      && isCurrentTaskRoute(requestedRoute, routeRef.current)
      && isSameWebSession(session, api.getAccessToken());
    if (view === 'table') {
      const params = new URLSearchParams();
      if (isMyTasksView) params.set('mine', 'true');
      const projectId = isMyTasksView ? filters.projectId : selectedProject?.id;
      // Project state resolves after the URL on first paint. Do not send an
      // invalid unscoped table request while that selection is still loading.
      if (!isMyTasksView && !projectId) return;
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
      if (cursor) params.set('cursor', cursor);
      // Overdue / Today / Next 7 days are the viewer's days, in this browser's timezone.
      params.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone);
      params.set('page_size', isMobile ? '50' : '200');

      setTablePage((current) => ({ ...current, loading: true }));
      const tableResponse = await api.get(`/api/tasks/table?${params}`);
      if (!current()) return;
      if (tableResponse.ok) {
        const page = await tableResponse.json();
        if (!current()) return;
        setTasks(page.data);
        setTablePage((current) => ({
          ...current,
          serverBacked: true,
          total: page.total,
          cursor,
          nextCursor: page.next_cursor,
          previousCursors: cursor === null ? [] : current.previousCursors,
          loading: false,
        }));
        return;
      }
      // Keep the pre-Loop-3 loader as a safe rollback path.
      setTablePage((current) => ({ ...current, serverBacked: false, loading: false }));
    }
    if (isMyTasksView) {
      // Load all tasks assigned to the current user across all projects
      const res = await api.get('/api/tasks/my');
      if (res.ok) {
        const data = await res.json();
        if (!current()) return;
        setTasks(data);
      }
      return;
    }
    if (!selectedProject) return;
    const res = await api.get(`/api/projects/${selectedProject.id}/tasks`);
    if (res.ok) {
      const data = await res.json();
      if (!current()) return;
      setTasks(data);
    }
  }, [selectedProject, currentProjectId, routeIdentity, isMyTasksView, view, filters, layoutConfig.sort, layoutConfig.groupBy, isMobile]);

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
      void loadTasks(view === 'table' ? requestedTableCursorRef.current : undefined);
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
      setSelectedTask((prev) => (prev && ids.has(prev.id) ? null : prev));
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
      setBulkActionDropdown(null);
    }
  }, [selectionMode]);

  // Auto-dismiss toast
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), 3000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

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
    setBulkActionDropdown(null);
    setPendingBulkAction({
      title,
      message: `${change} for ${count} selected task${count === 1 ? '' : 's'}?`,
      confirmLabel: 'Apply change',
      updates,
      success,
    });
  };

  const runPendingBulkAction = async () => {
    if (!pendingBulkAction) return;
    const ids = Array.from(selectedTaskIds);
    const res = pendingBulkAction.danger
      ? await api.post('/api/tasks/bulk-delete', { task_ids: ids })
      : await api.patch('/api/tasks/bulk', { task_ids: ids, updates: pendingBulkAction.updates });
    if (res.ok) {
      setSelectedTaskIds(new Set());
      setSelectionMode(false);
      setBulkActionDropdown(null);
      await loadTasks();
      setToast(pendingBulkAction.success);
    } else {
      const error = await res.json().catch(() => null) as { error?: string } | null;
      setToast(error?.error ?? 'Bulk action failed');
    }
    setPendingBulkAction(null);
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
    if (!selectedProject || pastedTaskTitles.length === 0 || pasteCreating) return;
    setPasteCreating(true);
    const identity = pastedTaskTitles.join('\n');
    if (pastedCreateBatchRef.current?.projectId !== selectedProject.id || pastedCreateBatchRef.current.identity !== identity) {
      pastedCreateIntentRefs.current.forEach((entry) => entry.intent.cancel());
      pastedCreateIntentRefs.current.clear();
      pastedCreateBatchRef.current = { projectId: selectedProject.id, identity, completed: new Set() };
    }
    const batch = pastedCreateBatchRef.current;
    try {
      await Promise.allSettled(pastedTaskTitles.map(async (title, index) => {
        const scope = `${selectedProject.id}:${index}`;
        if (batch.completed.has(scope)) return;
        const entry = pastedCreateIntentRefs.current.get(scope) ?? { intent: createNativeCreateIntent(`task:${selectedProject.id}:paste:${index}`) };
        pastedCreateIntentRefs.current.set(scope, entry);
        const body = { title };
        const intentKey = entry.key ?? await entry.intent.keyFor(body);
        entry.key = intentKey;
        const response = await api.post(`/api/projects/${selectedProject.id}/tasks`, body, { headers: { 'Idempotency-Key': intentKey } });
        if (response.ok) batch.completed.add(scope);
      }));
      const created = batch.completed.size;
      if (created === pastedTaskTitles.length) {
        pastedCreateIntentRefs.current.forEach((entry) => {
          if (entry.key) entry.intent.acknowledgeSuccess(entry.key);
        });
        // A complete batch is acknowledged by the server; release every key
        // only now so a partial retry cannot recreate a successful row.
        pastedCreateIntentRefs.current.clear();
        pastedCreateBatchRef.current = null;
        setPasteCreateOpen(false);
        setPasteTaskText('');
      }
      await loadTasks();
      setToast(created === pastedTaskTitles.length
        ? `${created} tasks created`
        : `${created} of ${pastedTaskTitles.length} tasks created; retry to finish`);
    } finally {
      setPasteCreating(false);
    }
  };

  const clearPastedTaskBatch = () => {
    pastedCreateIntentRefs.current.forEach((entry) => entry.intent.cancel());
    pastedCreateIntentRefs.current.clear();
    pastedCreateBatchRef.current = null;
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
      if (e.key === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isEditing) return;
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
  }, [closeTaskDetail, selectedTask, selectionMode, selectedTaskIds]);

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
      const project = projects.find((p) => p.id === task.project_id);
      if (project && !isMyTasksView) setSelectedProject(project);
      setSelectedTask(task);
      if (project && !isMyTasksView && currentProjectId !== project.id) setQuery({ project: project.id });
    };
    const rawTaskId = taskParam.startsWith('task:') ? taskParam.slice('task:'.length) : taskParam;
    const looksLikeId = /^[0-9a-fA-F-]{20,}$/.test(rawTaskId) && !rawTaskId.includes('--');
    const existing = tasks.find((task) => looksLikeId ? task.id === rawTaskId
      : `${task.project_prefix}-${task.number}` === taskParam);
    if (existing) selectTask(existing);
    else {
      setSelectedTask(null);
      const resolve = async () => {
        if (looksLikeId) {
          const res = await api.get(`/api/tasks/${rawTaskId}`);
          if (!res.ok || !current()) return;
          const detail = await res.json();
          if (!current()) return;
          const project = projects.find((p) => p.id === detail.project_id);
          selectTask({
            ...detail,
            assignee_name: detail.assignee?.name ?? detail.assignee_name ?? null,
            assignee_avatar: detail.assignee?.avatar_url ?? detail.assignee_avatar ?? null,
            creator_name: detail.creator?.name ?? detail.creator_name ?? null,
            project_color: project?.color ?? null,
            labels: detail.labels ?? [],
            subtask_count: Array.isArray(detail.subtasks) ? detail.subtasks.length : 0,
            subtask_done_count: Array.isArray(detail.subtasks) ? detail.subtasks.filter((task: Task) => task.status === 'done').length : 0,
          });
          return;
        }
        const identifier = taskParam.match(/^(.+)-(\d+)$/);
        const project = identifier && projects.find((p) => p.prefix === identifier[1]);
        if (!project || !identifier) return;
        if (!isMyTasksView && currentProjectId !== project.id) {
          if (current()) setQuery({ project: project.id });
          return;
        }
        const res = await api.get(`/api/projects/${project.id}/tasks`);
        if (!res.ok || !current()) return;
        const allTasks: Task[] = await res.json();
        if (!current()) return;
        const task = allTasks.find((candidate) => candidate.project_id === project.id && candidate.number === Number(identifier[2]));
        if (task) selectTask(task);
      };
      void resolve();
    }
    return () => { active = false; };
  }, [tasks, searchParams, projects, currentProjectId, isMyTasksView, setQuery]);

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
        if (!task.due_date) return false;
        const due = new Date(task.due_date);
        if (filters.dueDate) {
          const now = new Date();
          const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
          const endOfWeek = new Date(today);
          endOfWeek.setDate(today.getDate() + (7 - today.getDay()));
          if (filters.dueDate === 'overdue' && due >= today) return false;
          if (filters.dueDate === 'today' && (due < today || due >= new Date(today.getTime() + 86400000))) return false;
          if (filters.dueDate === 'this_week' && (due < today || due > endOfWeek)) return false;
        }
        if (filters.dateFrom && due < new Date(filters.dateFrom)) return false;
        if (filters.dateTo && due > new Date(filters.dateTo + 'T23:59:59')) return false;
      }
      return true;
    });
  }, [tasks, filters, user?.id, isMyTasksView]);

  // Group tasks by project (for My Tasks view)
  const groupedByProject = useMemo(() => {
    const map = new Map<string, { name: string; prefix: string; color: string; tasks: Task[] }>();
    filteredTasks.forEach(task => {
      if (!map.has(task.project_id)) {
        map.set(task.project_id, {
          name: task.project_name,
          prefix: task.project_prefix,
          color: task.project_color || '#6B7280',
          tasks: [],
        });
      }
      map.get(task.project_id)!.tasks.push(task);
    });
    return Array.from(map.values());
  }, [filteredTasks]);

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
    });

    if (res.ok) {
      const updated = await res.json();
      setTasks((prev) => prev.map((task) => task.id === taskId ? { ...optimistic, ...updated } : task));
      if (selectedTask?.id === taskId) {
        setSelectedTask({ ...optimistic, ...updated });
      }
      return true;
    }

    setTasks((prev) => prev.map((task) => task.id === taskId ? previousTask : task));
    if (selectedTask?.id === taskId) setSelectedTask(previousTask);

    let code = '';
    try {
      const body = await res.json();
      code = typeof body?.code === 'string' ? body.code : '';
    } catch {}

    setToast(code === 'TASK_STALE'
      ? 'This task changed elsewhere. The latest version is being loaded.'
      : 'Update failed. Your previous value was restored.');
    if (code === 'TASK_STALE') await loadTasks();
    return false;
  };

  const handleStatusChange = async (taskId: string, newStatus: string) => {
    await handleTaskPatch(taskId, { status: newStatus });
  };

  const handleReorder = async (taskId: string, newSortOrder: number) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === taskId ? { ...t, sort_order: newSortOrder } : t))
    );
    await api.patch(`/api/tasks/${taskId}`, { sort_order: newSortOrder });
  };

  const handleTaskClick = (task: Task) => {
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
    const next = tablePage.nextCursor;
    setTablePage((current) => ({
      ...current,
      previousCursors: [...current.previousCursors, current.cursor],
    }));
    await loadTasks(next);
  }, [tablePage.nextCursor, tablePage.loading, loadTasks]);

  const handleTablePreviousPage = useCallback(async () => {
    if (!tablePage.previousCursors.length || tablePage.loading) return;
    const previous = tablePage.previousCursors.at(-1) ?? null;
    setTablePage((current) => ({
      ...current,
      previousCursors: current.previousCursors.slice(0, -1),
    }));
    await loadTasks(previous);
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

  const handleTaskCreated = () => {
    loadTasks();
    setQuickCreateOpen(false);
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
    if (!res.ok) return false;
    intent.acknowledgeSuccess(intentKey);
    await loadTasks();
    return true;
  };

  const handleDuplicate = async (taskId: string) => {
    const res = await api.post(`/api/tasks/${taskId}/duplicate`);
    if (res.ok) {
      await loadTasks(); // refresh
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!confirm('Delete this task? This cannot be undone.')) return;
    const res = await api.delete(`/api/tasks/${taskId}`);
    if (res.ok) {
      setTasks(prev => prev.filter(t => t.id !== taskId));
      if (selectedTask?.id === taskId) setSelectedTask(null);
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
      <div className="flex items-center justify-center h-full" style={{ color: 'var(--muted)' }}>
        <Loader2 size={24} className="animate-spin" />
      </div>
    );
  }

  if (projects.length === 0 && !isMyTasksView) {
    return (
      <>
        {/* Guests can't create projects (the API refuses with 403): they see the projects connected to their rooms and tasks. */}
        <EmptyState
          icon={<CheckSquare size={20} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />}
          title={user?.role === 'guest' ? 'No projects shared with you yet' : 'Create a project to start tracking work'}
          description={user?.role === 'guest'
            ? "Guests can't create projects; ask a member to share a project's room or a task with you."
            : 'Projects organize your tasks into manageable workstreams.'}
          action={user?.role === 'guest' ? undefined : { label: 'Create project', onClick: () => setCreateProjectOpen(true) }}
        />
        {createProjectOpen && (
          <CreateProjectModal
            onClose={() => setCreateProjectOpen(false)}
            onCreated={() => {
              setCreateProjectOpen(false);
              window.location.reload();
            }}
          />
        )}
      </>
    );
  }

  return (
    <div className="flex h-full overflow-hidden">
      <div className="flex-1 flex flex-col min-w-0">
        {/* Header bar */}
        <div
          className="flex items-center justify-between px-3 md:px-6 min-h-[52px] flex-shrink-0 gap-2"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-2 md:gap-4 flex-shrink-0">
            {isMyTasksView ? (
              /* My Tasks header */
              <div className="flex items-center gap-2 px-3 py-1.5">
                <User size={16} style={{ color: 'var(--accent)' }} />
                <span
                  style={{
                    color: 'var(--foreground)',
                    fontFamily: 'var(--font-heading)',
                    fontSize: '14px',
                    fontWeight: 600,
                  }}
                >
                  My Tasks
                </span>
              </div>
            ) : (
              /* Project selector */
              <div className="relative z-50">
                <button
                  onClick={() => setProjectDropdownOpen(!projectDropdownOpen)}
                  className="deft-pill min-h-[33px] min-w-0 max-w-[48vw] justify-start px-3 md:max-w-none"
                  style={{
                    color: 'var(--foreground)',
                    fontFamily: 'var(--font-heading)',
                    fontSize: '14px',
                    fontWeight: 600,
                    background: projectDropdownOpen ? 'var(--accent-subtle)' : 'var(--surface-container-low)',
                    transition: 'background 150ms',
                  }}
                >
                  {selectedProject?.color && (
                    <div
                      className="w-3 h-3 rounded-sm flex-shrink-0"
                      style={{ background: selectedProject.color }}
                    />
                  )}
                  <span className="min-w-0 truncate">{selectedProject?.name || 'Select project'}</span>
                  <ChevronDown size={14} style={{ color: 'var(--muted)' }} />
                </button>
                {!isMobile && velocity && velocity.average > 0 && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full ml-2"
                    style={{ background: 'var(--surface-container-low)', color: 'var(--muted)' }}>
                    ~{velocity.average} {velocity.average === 1 ? 'task' : 'tasks'}/week
                  </span>
                )}
                {projectDropdownOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setProjectDropdownOpen(false)} />
                    <div
                      className="absolute top-full left-0 mt-1 w-56 rounded-lg py-1 z-50"
                      style={{
                        background: 'var(--card-bg)',
                        border: '1px solid var(--border)',
                        boxShadow: 'var(--shadow-lg)',
                      }}
                    >
                      {projects.map((project) => (
                        <button
                          key={project.id}
                          onClick={() => handleSelectProject(project)}
                          className="w-full text-left px-3 py-2 flex items-center gap-2.5 text-[13px]"
                          style={{
                            color: selectedProject?.id === project.id ? 'var(--accent)' : 'var(--foreground)',
                            fontFamily: 'var(--font-body)',
                            background: selectedProject?.id === project.id ? 'var(--accent-subtle)' : 'transparent',
                          }}
                          onMouseEnter={(e) => {
                            if (selectedProject?.id !== project.id) {
                              e.currentTarget.style.background = 'var(--hover-tint)';
                            }
                          }}
                          onMouseLeave={(e) => {
                            if (selectedProject?.id !== project.id) {
                              e.currentTarget.style.background = 'transparent';
                            }
                          }}
                        >
                          {project.color && (
                            <div className="w-3 h-3 rounded-sm flex-shrink-0" style={{ background: project.color }} />
                          )}
                          <span className="truncate">{project.name}</span>
                          <span style={{ color: 'var(--muted)' }} className="ml-auto text-[11px]">
                            {project.prefix}
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* View toggle */}
            <div className="md:hidden">
              <button
                ref={viewMenuButtonRef}
                onClick={() => setViewMenuOpen((open) => !open)}
                className="deft-pill min-h-[36px] px-3"
                style={{
                  color: 'var(--foreground-secondary)',
                  fontFamily: 'var(--font-heading)',
                }}
                aria-haspopup="menu"
                aria-expanded={viewMenuOpen}
              >
                {docsView ? <FileText size={14} /> : activeViewOption.icon}
                <span>{docsView ? 'Docs' : activeViewOption.label}</span>
                <ChevronDown size={12} style={{ color: 'var(--muted)' }} />
              </button>
              <AppMenu
                open={viewMenuOpen}
                onClose={() => setViewMenuOpen(false)}
                anchorRef={viewMenuButtonRef}
                ariaLabel="Task view"
                items={[...mobileViewOptions.map((option) => ({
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
            </div>
            <TabStrip
              role="group"
              aria-label="Task view"
              className="hidden md:flex items-center"
              style={{}}
            >
              {primaryViewOptions.map((option) => (
                <button
                  key={option.value}
                  aria-label={`${option.label} view`}
                  aria-pressed={view === option.value}
                  onClick={() => { setQuery({ view: option.value }); setUserSelectedView(true); }}
                  className="deft-pill"
                  data-active={!docsView && view === option.value}
                  style={{
                    background: !docsView && view === option.value ? 'var(--accent-fill)' : 'transparent',
                    color: !docsView && view === option.value ? 'white' : 'var(--muted)',
                    fontFamily: 'var(--font-heading)',
                  }}
                >
                  {option.icon}
                  <span className="hidden md:inline">{option.label}</span>
                </button>
              ))}
              {docsTabOffered && (
                <button
                  aria-label="Docs view"
                  onClick={() => { setQuery({ view: 'docs' }); setUserSelectedView(true); }}
                  className="deft-pill"
                  data-active={docsView}
                  style={{
                    background: docsView ? 'var(--accent-fill)' : 'transparent',
                    color: docsView ? 'white' : 'var(--muted)',
                    fontFamily: 'var(--font-heading)',
                  }}
                >
                  <FileText size={14} />
                  <span className="hidden md:inline">Docs</span>
                </button>
              )}
            </TabStrip>

            {/* Select toggle */}
            {!isMobile && (
              <button
                onClick={() => setSelectionMode(!selectionMode)}
                className="deft-pill"
                data-active={selectionMode}
                style={{
                  background: selectionMode ? 'var(--accent-subtle)' : 'transparent',
                  color: selectionMode ? 'var(--accent)' : 'var(--muted)',
                  border: `1px solid ${selectionMode ? 'var(--accent)' : 'var(--border)'}`,
                  fontFamily: 'var(--font-heading)',
                  transition: 'all 150ms',
                }}
              >
                <MousePointerSquareDashed size={13} />
                Select
              </button>
            )}
          </div>

          {!isMyTasksView && (
            <div className="hidden md:flex items-center gap-2">
              {selectedProject && (resolvedConfig?.task_templates?.length ?? 0) > 0 && (
                <div className="relative">
                  <button
                    onClick={() => setTemplatesDropdownOpen((v) => !v)}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[13px] font-medium"
                    style={{
                      background: 'var(--surface)',
                      color: 'var(--foreground-secondary)',
                      border: '1px solid var(--border)',
                      fontFamily: 'var(--font-heading)',
                    }}
                  >
                    <FileText size={13} />
                    Templates
                    <ChevronDown size={12} />
                  </button>
                  {templatesDropdownOpen && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setTemplatesDropdownOpen(false)} />
                      <div
                        className="absolute right-0 top-full mt-1 w-64 rounded-lg py-1 z-20"
                        style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                      >
                        {resolvedConfig!.task_templates.map((tpl) => (
                          <button
                            key={tpl.id}
                            onClick={async () => {
                              setTemplatesDropdownOpen(false);
                              const res = await api.post(
                                `/api/projects/${selectedProject.id}/apply-template`,
                                { template_id: tpl.id },
                              );
                              if (res.ok) {
                                const data = await res.json();
                                await loadTasks();
                                setToast(`${data.count} task${data.count === 1 ? '' : 's'} created from "${tpl.name}"`);
                              } else {
                                setToast('Failed to apply template');
                              }
                            }}
                            className="w-full text-left px-3 py-2 text-[12px]"
                            style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                          >
                            <div className="font-medium">{tpl.name}</div>
                            <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                              {tpl.tasks.length} task{tpl.tasks.length === 1 ? '' : 's'}
                            </div>
                          </button>
                        ))}
                        <div className="mt-1 border-t px-2 pt-1" style={{ borderColor: 'var(--border)' }}>
                          <Link href="/settings/library" className="block rounded-md px-2 py-2 text-[11px] font-medium hover:bg-[var(--hover-tint)]" style={{ color: 'var(--accent)' }}>Manage task templates</Link>
                          <Link href="/settings/workflows" className="block rounded-md px-2 py-2 text-[11px] hover:bg-[var(--hover-tint)]" style={{ color: 'var(--muted)' }}>Automations</Link>
                          <Link href="/settings/projects" className="block rounded-md px-2 py-2 text-[11px] hover:bg-[var(--hover-tint)]" style={{ color: 'var(--muted)' }}>Project recovery</Link>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
              <button
                onClick={() => setPasteCreateOpen(true)}
                className="deft-pill min-h-[36px] px-3 text-[13px]"
                style={{ color: 'var(--foreground)', border: '1px solid var(--border)' }}
              >
                <FileText size={14} />
                Paste tasks
              </button>
              <button
                onClick={() => {
                  setQuickCreateStatus(undefined);
                  setQuickCreateDueDate(undefined);
                  setQuickCreateOpen(true);
                }}
                className="deft-pill deft-pill-active min-h-[36px] px-4 text-[13px]"
                style={{
                  background: 'var(--accent-fill)',
                  fontFamily: 'var(--font-heading)',
                }}
              >
                <Plus size={14} />
                New task
              </button>
            </div>
          )}
        </div>

        {/* Filter bar */}
        <TaskFilters
          filters={filters}
          onChange={handleFiltersChange}
          projects={projects}
          statuses={resolvedConfig?.statuses}
          priorityVocab={resolvedConfig?.priority_vocab}
          viewConfig={currentViewConfig}
          onApplyViewConfig={handleApplyViewConfig}
        />

        {/* Primary and secondary task views */}
        <div className="flex-1 overflow-hidden">
          {docsView && selectedProject ? (
            <ProjectDocsTab sessionScope={sessionCacheScope} projectId={selectedProject.id} projectName={selectedProject.name} />
          ) : isMyTasksView ? (
            /* My Tasks: grouped by project */
            <div className="h-full overflow-y-auto">
              {groupedByProject.length === 0 && (
                <div className="flex items-center justify-center py-16" style={{ color: 'var(--muted)' }}>
                  <p className="text-[14px]" style={{ fontFamily: 'var(--font-body)' }}>No tasks assigned to you</p>
                </div>
              )}
              {groupedByProject.map((group) => (
                <div key={group.prefix} className="mb-6">
                  {/* Project section header */}
                  <div className="flex items-center gap-2 px-6 py-2" style={{ borderBottom: '1px solid var(--border)' }}>
                    <div
                      className="w-3 h-3 rounded-sm flex-shrink-0"
                      style={{ background: group.color }}
                    />
                    <span
                      className="text-[13px] font-semibold"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}
                    >
                      {group.name}
                    </span>
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      {group.tasks.length} {group.tasks.length === 1 ? 'task' : 'tasks'}
                    </span>
                  </div>
                  {view === 'board' ? (
                    <TaskBoard
                      tasks={group.tasks}
                      projectPrefix={group.prefix}
                      onTaskClick={handleTaskClick}
                      onStatusChange={handleStatusChange}
                      onReorder={handleReorder}
                      onColumnAdd={handleColumnAdd}
                      selectedTaskId={selectedTask?.id || null}
                      onDuplicate={handleDuplicate}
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
                </div>
              ))}
            </div>
          ) : (
            /* Project view: one canonical renderer per task view */
            <div className="flex flex-col h-full">
              {/* Fix 2: scope label so users always know what they're seeing */}
              {!isMobile && (
                <div className="flex items-center gap-2 px-6 py-1.5 flex-shrink-0" style={{ borderBottom: '1px solid var(--border)' }}>
                  <span className="text-[11px]" style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}>
                    Showing{' '}
                    <span style={{ color: 'var(--foreground-secondary)', fontWeight: 500 }}>
                      {view === 'table' && tablePage.serverBacked ? tablePage.total : filteredTasks.length}{' '}
                      {(view === 'table' && tablePage.serverBacked ? tablePage.total : filteredTasks.length) === 1 ? 'task' : 'tasks'}
                    </span>
                    {selectedProject ? (
                      <> in <span style={{ color: 'var(--foreground-secondary)', fontWeight: 500 }}>{selectedProject.name}</span></>
                    ) : null}
                    {filters.priorities.length > 0 && <> · Priority filtered</>}
                    {filters.assigneeIds.length > 0 && <> · Assignee filtered</>}
                    {filters.status.length > 0 && <> · Status filtered</>}
                  </span>
                </div>
              )}
              <div className="flex-1 overflow-hidden">
            {view === 'board' ? (
              <TaskBoard
                tasks={filteredTasks}
                projectPrefix={selectedProject?.prefix || ''}
                onTaskClick={handleTaskClick}
                onStatusChange={handleStatusChange}
                onReorder={handleReorder}
                onColumnAdd={handleColumnAdd}
                selectedTaskId={selectedTask?.id || null}
                onDuplicate={handleDuplicate}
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
                onInlineCreate={handleInlineCreate}
                pagination={tablePage.serverBacked ? {
                  page: tablePage.previousCursors.length + 1,
                  total: tablePage.total,
                  hasPrevious: tablePage.previousCursors.length > 0,
                  hasNext: Boolean(tablePage.nextCursor),
                  loading: tablePage.loading,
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
                onAddOnDate={(iso) => {
                  setQuickCreateStatus(undefined);
                  setQuickCreateDueDate(iso);
                  setQuickCreateOpen(true);
                }}
                onTaskReschedule={(taskId, dueDate) => handleTaskPatch(taskId, { due_date: dueDate })}
              />
            ) : (
              view === 'timeline' && selectedProject && (
                <Suspense fallback={<div className="flex items-center justify-center py-12"><Loader2 size={20} className="animate-spin" /></div>}>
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
          onClose={closeTaskDetail}
          onUpdated={handleTaskUpdated}
          onDuplicate={handleDuplicate}
          onDelete={handleDeleteTask}
          onTaskNavigate={async (navTaskId: string) => {
            // Navigate to another task in the detail panel (subtask, parent, dependency)
            const res = await api.get(`/api/tasks/${navTaskId}`);
            if (res.ok) {
              const data = await res.json();
              // Build a minimal Task object for selectedTask
              const navTask: Task = {
                id: data.id,
                number: data.number,
                title: data.title,
                description: data.description,
                status: data.status,
                priority: data.priority,
                assignee_id: data.assignee?.id || null,
                assignee_name: data.assignee?.name || null,
                assignee_avatar: data.assignee?.avatar_url || null,
                created_by: data.created_by,
                creator_name: data.creator?.name || null,
                due_date: data.due_date,
                start_date: data.start_date || null,
                sort_order: data.sort_order,
                source_message_id: data.source_message_id,
                is_deleted: data.is_deleted,
                project_id: data.project_id,
                project_prefix: data.project_prefix,
                project_name: data.project_name,
                project_color: null,
                labels: data.labels || [],
                parent_task_id: data.parent_task_id || null,
                subtask_count: data.subtasks?.length || 0,
                subtask_done_count: data.subtasks?.filter((s: any) => s.status === 'done').length || 0,
                created_at: data.created_at,
                updated_at: data.updated_at,
              };
              setSelectedTask(navTask);
              const params = new URLSearchParams(searchParams.toString());
              params.set('task', data.project_prefix + '-' + data.number);
              router.push('/tasks?' + params.toString(), { scroll: false });
            }
          }}
        />
      )}

      {/* Quick create modal */}
      {quickCreateOpen && selectedProject && !isMyTasksView && (
        <TaskQuickCreate
          projectId={selectedProject.id}
          defaultStatus={quickCreateStatus}
          defaultDueDate={quickCreateDueDate}
          onClose={() => setQuickCreateOpen(false)}
          onCreated={handleTaskCreated}
        />
      )}

      {/* Mobile FAB */}
      {isMobile && !isMyTasksView && !selectedTask && (
        <button
          onClick={() => { setQuickCreateStatus(undefined); setQuickCreateDueDate(undefined); setQuickCreateOpen(true); }}
          aria-label="Create task"
          title="Create task"
          className="fixed z-30 w-12 h-12 rounded-full flex items-center justify-center text-white shadow-lg"
          style={{
            background: 'var(--accent-fill)',
            bottom: 'calc(env(safe-area-inset-bottom, 0px) + 80px)',
            right: '16px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
          }}
        >
          <Plus size={22} />
        </button>
      )}

      {/* Selection mode active indicator (shown when in select mode but nothing chosen yet) */}
      {selectionMode && selectedTaskIds.size === 0 && (
        <div
          className="fixed bottom-20 md:bottom-5 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-3 py-2 rounded-full"
          style={{
            background: 'var(--card-bg)',
            border: '1px solid var(--border)',
            boxShadow: 'var(--shadow-lg)',
          }}
        >
          <span
            className="text-[13px] font-medium"
            style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
          >
            Select tasks to edit together
          </span>
          <button
            onClick={() => setSelectionMode(false)}
            className="text-[12px] px-2 py-1 rounded"
            style={{ color: 'var(--accent)', fontFamily: 'var(--font-heading)' }}
          >
            Cancel
          </button>
        </div>
      )}

      {/* Floating bulk action bar */}
      {selectedTaskIds.size > 0 && (
        <>
          {bulkActionDropdown && (
            <div className="fixed inset-0 z-40" onClick={() => setBulkActionDropdown(null)} />
          )}
          <div
            className="fixed bottom-20 md:bottom-5 left-1/2 -translate-x-1/2 z-50 w-[min(760px,calc(100vw-1rem))] rounded-lg p-2"
            style={{
              background: 'var(--card-bg)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-lg)',
            }}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap">
              <div className="flex shrink-0 items-center gap-2 px-2" style={{ color: 'var(--foreground)' }}>
                <span className="grid h-7 w-7 place-items-center rounded-full" style={{ background: 'var(--accent-subtle)', color: 'var(--accent)' }}>
                  <CheckSquare size={14} />
                </span>
                <span className="text-[13px] font-semibold whitespace-nowrap" style={{ fontFamily: 'var(--font-heading)' }}>
                  {selectedTaskIds.size} selected
                </span>
              </div>
              <div className="hidden h-6 w-px shrink-0 md:block" style={{ background: 'var(--border)' }} />
              <div className="order-3 grid w-full grid-cols-2 gap-1.5 pt-1 md:order-none md:flex md:min-w-0 md:flex-1 md:items-center md:pt-0.5">

            {/* Status dropdown */}
            <div className="relative min-w-0 md:flex-none">
              <button
                onClick={() => setBulkActionDropdown(bulkActionDropdown === 'status' ? null : 'status')}
                className="flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-full text-[12px] font-medium whitespace-nowrap md:w-auto"
                style={{
                  background: bulkActionDropdown === 'status' ? 'var(--hover-tint)' : 'var(--surface)',
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-heading)',
                  border: '1px solid var(--border)',
                }}
              >
                <ArrowRight size={13} />
                Status
                <ChevronDown size={12} />
              </button>
              {bulkActionDropdown === 'status' && (
                <div
                  className="absolute bottom-full left-0 mb-2 w-44 rounded-lg py-1 z-50"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                >
                  {STATUS_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => handleBulkStatusChange(opt.value)}
                      className="w-full text-left px-3 py-1.5 text-[12px]"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Assignee dropdown */}
            <div className="relative min-w-0 md:flex-none">
              <button
                onClick={() => setBulkActionDropdown(bulkActionDropdown === 'assignee' ? null : 'assignee')}
                className="flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-full text-[12px] font-medium whitespace-nowrap md:w-auto"
                style={{
                  background: bulkActionDropdown === 'assignee' ? 'var(--hover-tint)' : 'var(--surface)',
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-heading)',
                  border: '1px solid var(--border)',
                }}
              >
                <User size={13} />
                Assignee
                <ChevronDown size={12} />
              </button>
              {bulkActionDropdown === 'assignee' && (
                <div
                  className="absolute bottom-full left-0 mb-2 w-48 rounded-lg py-1 z-50 max-h-56 overflow-y-auto"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                >
                  <button
                    onClick={() => handleBulkAssigneeChange(null)}
                    className="w-full text-left px-3 py-1.5 text-[12px]"
                    style={{ color: 'var(--muted)', fontFamily: 'var(--font-body)' }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    Unassign
                  </button>
                  {orgMembers.map((member) => (
                    <button
                      key={member.id}
                      onClick={() => handleBulkAssigneeChange(member.id)}
                      className="w-full text-left px-3 py-1.5 text-[12px] flex items-center gap-2"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <PersonAvatar name={member.name} avatarUrl={member.avatar_url} size={16} fontSize={9} />
                      <span className="truncate">{member.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Priority dropdown */}
            <div className="relative min-w-0 md:flex-none">
              <button
                onClick={() => setBulkActionDropdown(bulkActionDropdown === 'priority' ? null : 'priority')}
                className="flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-full text-[12px] font-medium whitespace-nowrap md:w-auto"
                style={{
                  background: bulkActionDropdown === 'priority' ? 'var(--hover-tint)' : 'var(--surface)',
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-heading)',
                  border: '1px solid var(--border)',
                }}
              >
                <Flag size={13} />
                Priority
                <ChevronDown size={12} />
              </button>
              {bulkActionDropdown === 'priority' && (
                <div
                  className="absolute bottom-full left-0 mb-2 w-44 rounded-lg py-1 z-50"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                >
                  {PRIORITY_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => handleBulkPriorityChange(opt.value)}
                      className="w-full text-left px-3 py-1.5 text-[12px]"
                      style={{ color: 'var(--foreground)', fontFamily: 'var(--font-body)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--hover-tint)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Dates, estimate, and labels */}
            <div className="relative min-w-0 md:flex-none">
              <button
                onClick={() => setBulkActionDropdown(bulkActionDropdown === 'more' ? null : 'more')}
                className="flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-full text-[12px] font-medium whitespace-nowrap md:w-auto"
                style={{
                  background: bulkActionDropdown === 'more' ? 'var(--hover-tint)' : 'var(--surface)',
                  color: 'var(--foreground)',
                  fontFamily: 'var(--font-heading)',
                  border: '1px solid var(--border)',
                }}
              >
                <MoreHorizontal size={14} />
                More
                <ChevronDown size={12} />
              </button>
              {bulkActionDropdown === 'more' && (
                <div
                  className="absolute bottom-full right-0 mb-2 w-72 rounded-lg p-3 z-50 space-y-3 max-h-[60vh] overflow-y-auto"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-lg)' }}
                  onClick={(event) => event.stopPropagation()}
                >
                  <label className="block text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                    Due date
                    <div className="mt-1 flex gap-1">
                      <input
                        type="date"
                        value={bulkDueDate}
                        onChange={(event) => setBulkDueDate(event.target.value)}
                        className="min-w-0 flex-1 rounded-md px-2 py-1.5 text-[12px]"
                        style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
                      />
                      <button
                        disabled={!bulkDueDate}
                        onClick={() => queueBulkUpdate('Set due date', `Set due date to ${bulkDueDate}`, { due_date: bulkDueDate }, `${selectedTaskIds.size} task due dates updated`)}
                        className="rounded-md px-2 text-[11px] disabled:opacity-40"
                        style={{ background: 'var(--accent-fill)', color: 'white' }}
                      >Set</button>
                      <button
                        onClick={() => queueBulkUpdate('Clear due date', 'Remove their due dates', { due_date: null }, `${selectedTaskIds.size} task due dates cleared`)}
                        className="rounded-md px-2 text-[11px]"
                        style={{ color: 'var(--muted)', border: '1px solid var(--border)' }}
                      >Clear</button>
                    </div>
                  </label>
                  <label className="block text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                    Start date
                    <div className="mt-1 flex gap-1">
                      <input
                        type="date"
                        value={bulkStartDate}
                        onChange={(event) => setBulkStartDate(event.target.value)}
                        className="min-w-0 flex-1 rounded-md px-2 py-1.5 text-[12px]"
                        style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
                      />
                      <button
                        disabled={!bulkStartDate}
                        onClick={() => queueBulkUpdate('Set start date', `Set start date to ${bulkStartDate}`, { start_date: bulkStartDate }, `${selectedTaskIds.size} task start dates updated`)}
                        className="rounded-md px-2 text-[11px] disabled:opacity-40"
                        style={{ background: 'var(--accent-fill)', color: 'white' }}
                      >Set</button>
                      <button
                        onClick={() => queueBulkUpdate('Clear start date', 'Remove their start dates', { start_date: null }, `${selectedTaskIds.size} task start dates cleared`)}
                        className="rounded-md px-2 text-[11px]"
                        style={{ color: 'var(--muted)', border: '1px solid var(--border)' }}
                      >Clear</button>
                    </div>
                  </label>
                  <label className="block text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                    Estimate
                    <div className="mt-1 flex gap-1">
                      <input
                        value={bulkEstimate}
                        onChange={(event) => setBulkEstimate(event.target.value)}
                        placeholder="e.g. 2h"
                        className="min-w-0 flex-1 rounded-md px-2 py-1.5 text-[12px]"
                        style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
                      />
                      <button
                        disabled={!bulkEstimate.trim()}
                        onClick={() => queueBulkUpdate('Set estimate', `Set estimate to ${bulkEstimate.trim()}`, { estimation: bulkEstimate.trim() }, `${selectedTaskIds.size} task estimates updated`)}
                        className="rounded-md px-2 text-[11px] disabled:opacity-40"
                        style={{ background: 'var(--accent-fill)', color: 'white' }}
                      >Set</button>
                      <button
                        onClick={() => queueBulkUpdate('Clear estimate', 'Remove their estimates', { estimation: null }, `${selectedTaskIds.size} task estimates cleared`)}
                        className="rounded-md px-2 text-[11px]"
                        style={{ color: 'var(--muted)', border: '1px solid var(--border)' }}
                      >Clear</button>
                    </div>
                  </label>
                  {orgLabels.length > 0 && (
                    <div>
                      <div className="text-[11px] font-medium mb-1" style={{ color: 'var(--muted)' }}>Labels</div>
                      <div className="space-y-1">
                        {orgLabels.map((label) => (
                          <div key={label.id} className="flex items-center gap-2 text-[12px]">
                            <span className="h-2 w-2 rounded-full" style={{ background: label.color }} />
                            <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--foreground)' }}>{label.name}</span>
                            <button
                              onClick={() => queueBulkUpdate('Add label', `Add ${label.name}`, { add_label_ids: [label.id] }, `${label.name} added to selected tasks`)}
                              className="px-2 py-1 rounded-md"
                              style={{ color: 'var(--accent)', border: '1px solid var(--border)' }}
                            >Add</button>
                            <button
                              onClick={() => queueBulkUpdate('Remove label', `Remove ${label.name}`, { remove_label_ids: [label.id] }, `${label.name} removed from selected tasks`)}
                              className="px-2 py-1 rounded-md"
                              style={{ color: 'var(--muted)', border: '1px solid var(--border)' }}
                            >Remove</button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="pt-2" style={{ borderTop: '1px solid var(--border)' }}>
                    <button
                      onClick={handleBulkDelete}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[12px] font-medium"
                      style={{ color: 'var(--danger)' }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(220, 38, 38, 0.08)')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    >
                      <Trash2 size={13} />
                      Delete selected tasks
                    </button>
                  </div>
                </div>
              )}
            </div>
              </div>

            {/* Clear selection */}
            <button
              onClick={() => {
                setSelectedTaskIds(new Set());
                setSelectionMode(false);
              }}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full"
              style={{ color: 'var(--muted)' }}
              onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--foreground)')}
              onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--muted)')}
              title="Clear selection"
            >
              <X size={15} />
            </button>
            </div>
          </div>
        </>
      )}

      {pasteCreateOpen && selectedProject && (
        <AppDialog
          open
          onClose={() => { if (!pasteCreating) { clearPastedTaskBatch(); setPasteCreateOpen(false); } }}
          title="Paste task titles"
          description="One title per line. Review the list before creating up to 50 tasks."
          width={520}
          footer={
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px]" style={{ color: 'var(--muted)' }}>
                {pastedTaskTitles.length} task{pastedTaskTitles.length === 1 ? '' : 's'}
              </span>
              <div className="flex gap-2">
                <button
                  disabled={pasteCreating}
                  onClick={() => { clearPastedTaskBatch(); setPasteCreateOpen(false); }}
                  className="rounded-lg px-4 py-2 text-[13px]"
                  style={{ color: 'var(--foreground)', border: '1px solid var(--border)' }}
                >Cancel</button>
                <button
                  disabled={pastedTaskTitles.length === 0 || pasteCreating}
                  onClick={() => void createPastedTasks()}
                  className="rounded-lg px-4 py-2 text-[13px] text-white disabled:opacity-40"
                  style={{ background: 'var(--accent-fill)' }}
                >{pasteCreating ? 'Creating...' : `Create ${pastedTaskTitles.length}`}</button>
              </div>
            </div>
          }
        >
          <textarea
            autoFocus
            value={pasteTaskText}
            onChange={(event) => { clearPastedTaskBatch(); setPasteTaskText(event.target.value); }}
            placeholder={'Confirm sample count\nDraft buyer update\nSchedule launch review'}
            className="h-40 w-full resize-y rounded-lg p-3 text-[13px] outline-none"
            style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
          />
          {pastedTaskTitles.length > 0 && (
            <div className="mt-3 max-h-36 overflow-y-auto rounded-lg p-2" style={{ background: 'var(--surface)' }}>
              {pastedTaskTitles.map((title, index) => (
                <div key={`${title}-${index}`} className="flex gap-2 py-1 text-[12px]" style={{ color: 'var(--foreground)' }}>
                  <span style={{ color: 'var(--muted)' }}>{index + 1}.</span>
                  <span>{title}</span>
                </div>
              ))}
            </div>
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
          onCancel={() => setPendingBulkAction(null)}
        />
      )}

      {/* Toast notification */}
      {toast && (
        <div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-lg text-[13px] font-medium"
          style={{
            background: 'var(--foreground)',
            color: 'var(--background)',
            fontFamily: 'var(--font-body)',
            boxShadow: 'var(--shadow-lg)',
          }}
        >
          {toast}
        </div>
      )}
    </div>
  );
}
