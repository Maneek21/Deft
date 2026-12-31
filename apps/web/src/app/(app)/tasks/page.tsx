'use client';

import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import useSWR from 'swr';
import { useAuth } from '@/lib/auth-context';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';
import { api } from '@/lib/api';
import { isSignedInStill } from '@/lib/session-writer';
import { isCurrentTaskRoute, taskFiltersFromSearch, taskProjectHref, taskSurfaceHref, taskViewPatch } from '@/lib/task-surface-url';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { rememberProject } from '@/lib/last-project';
import { moduleRecordReturnHrefFromTask } from '@/lib/module-list-context';
import { PASTE_LIMIT, pastedLines } from '@/lib/pasted-tasks';
import { createPastedTasks, pasteBoxKey, setPasteText, showPasteScreen, usePasteBox } from '@/lib/paste-boxes';
import { onProjectChange } from '@/lib/project-changes';
import { readProjectList, readProjectListAgain, type ListedProject as Project } from '@/lib/project-list';
import { getSocket } from '@/lib/socket';
import { taskEventConcernsList, taskEventIds, taskEventNeedsWholeList, taskEventTouches, taskOnlyMoved, type TaskEventPayload } from '@/lib/task-event-refetch';
import { byPlace, createTaskListChanges, createTaskMarks, TASK_CHANGES_WINDOW_MS, TASK_TABLE_WINDOW_MS, withChangedTasks } from '@/lib/task-list-changes';
import { boardsGeneration, forgetBoard, keepBoard, keepProjects, keptBoard, keptProjects, MY_TASKS_BOARD, onBoardsForgotten, personBoard } from '@/lib/task-board-memory';
import { useSearchParams, useRouter } from 'next/navigation';
import { TaskBoard } from '@/components/task-board';
import { TaskTable } from '@/components/task-table';
import { TaskDetail } from '@/components/task-detail';
import { TaskFilters, type Filters } from '@/components/task-filters';
import { TaskExportButton } from '@/components/task-export-button';
import { sortInProjects, taskTableParams } from '@/lib/task-table-query';
import { TaskQuickCreate, type TaskQuickCreateResult } from '@/components/task-quick-create';
import { placeTask, type PlacedTask } from '@deft/shared/task-place';
import { registerOpenTaskQuickCreate } from '@/lib/quick-actions';
import { TaskCalendarView } from '@/components/task-calendar-view';
import { ProjectDocsTab } from '@/components/documents/project-docs-tab';
import { TASK_VIEW_PANEL_ID, TaskViewPills } from '@/components/documents/task-view-pills';
import { HoursLink } from '@/components/hours-link';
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
  Clock,
  FileText,
  FileUp,
  FileStack,
  LayoutTemplate,
  Settings,
  Archive,
} from 'lucide-react';
import { TaskBulkBar } from '@/components/task-bulk-bar';
import { segmentedTabId } from '@/components/segmented-tabs';
import { AnchoredOverlay, AppDialog, AppMenu } from '@/components/overlay-primitives';

const TaskTimeline = lazy(() => import('./timeline'));
import { EmptyState } from '@/components/empty-state';
import { FocusFirst } from '@/components/focus-first';
import { useToast, withdrawToast } from '@/components/toast';
import { CreateProjectModal } from '@/components/create-project-modal';
import { TaskImportDialog } from '@/components/task-import-dialog';
import { ProjectSettingsModal } from '@/components/project-settings-modal';
import ConfirmDialog from '@/components/confirm-dialog';
import { OverflowMenu } from '@/components/overflow-menu';
import { SaveTemplateDialog } from '@/components/save-template-dialog';
import { TemplatePickerModal } from '@/components/template-picker-modal';
import { ProjectHealthPill, useProjectHealth } from '@/components/project-health';
import { ProjectUpdateLine } from '@/components/project-updates';
import {
  DEFAULT_TASK_VIEW_CONFIG,
  normalizeTaskViewConfig,
  parseTaskSurfaceView,
  shouldApplyProjectDefaultView,
  type TaskSurfaceView,
  type TaskViewConfigV1,
} from '@/lib/task-view-config';
import { bulkChangeText, countedTasks } from '@/lib/task-bulk-text';
import { mayBeSaved, sendTaskChange, taskRefusalText } from '@/lib/task-change';
import { changeOrder } from '@/lib/change-order';
import { isRefusedForGood, noticeOfRefusal, onTaskSaved, savedParts, startTaskChange, taskChangeSent, tasksRead, thingsOf, tryChangeAgain, type ExpectedValues, type TaskSave } from '@/lib/task-saves';
import { dueDateKey, taskMatchesDue } from '@/lib/due-date';
import { taskCountNote } from '@/lib/task-count-note';
import { blockedMark, tasksWaitingFor, type TaskBlocker } from '@/lib/task-blockers';
import type { SignOffMark } from '@/lib/task-sign-offs';

type Task = {
  id: string;
  number: number;
  title: string;
  /** Not in the lists: an open task reads its own. */
  description?: string | null;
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
  sign_off?: SignOffMark | null;
  recurrence?: 'daily' | 'weekly' | 'biweekly' | 'monthly' | null;
  /** What it waits for, finished or not (lib/task-blockers.ts). */
  blockers?: TaskBlocker[];
  created_at: string;
  updated_at: string;
};

type Member = { id: string; name: string; avatar_url: string | null; kind?: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null };
const NO_MEMBERS: Member[] = [];

type TaskPatch = Partial<Pick<Task, 'title' | 'status' | 'priority' | 'assignee_id' | 'due_date' | 'start_date' | 'estimation' | 'sort_order'>> & {
  label_ids?: string[];
  /** Puts the task after this one, where the two there leave no place between them. */
  after_task_id?: string;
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

/** What happens to the subtasks of a task that is deleted, after "Its" or "Their": some of their titles, or how many there are. */
function keptSubtasks(subtasks: string[] | number): string {
  const count = typeof subtasks === 'number' ? subtasks : subtasks.length;
  const titles = typeof subtasks === 'number' ? [] : subtasks.slice(0, 5).map((title) => `"${title}"`);
  const names = titles.length ? `: ${titles.join(', ')}${count > titles.length ? ` and ${count - titles.length} more` : ''}` : '';
  return `${count === 1 ? 'subtask stays and becomes a task' : `${count} subtasks stay and become tasks`} of ${count === 1 ? 'its' : 'their'} own${names}.`;
}

/** The order My Tasks comes in from the server; a project's is byPlace. */
const byLastChange = (a: Task, b: Task) => Date.parse(b.updated_at) - Date.parse(a.updated_at);

type Address = Pick<URLSearchParams, 'get'>;
/** The project an address opens: the one it names, the one of its task, or else the first. */
function projectOfAddress(projects: Project[], address: Address): Project | undefined {
  const [named, task] = [address.get('project'), address.get('task')];
  if (named) return projects.find((p) => p.id === named);
  if (!task) return projects[0];
  const prefix = task.match(/^(.+)-\d+$/)?.[1];
  return projects.find((p) => p.prefix === prefix);
}

/** A whole task as a row of the list, which holds no descriptions: neither its own nor those of its subtasks. */
function listRow<T extends object>(task: T): Omit<T, 'description' | 'subtasks'> {
  const { description: _description, subtasks: _subtasks, ...row } = task as T & { description?: unknown; subtasks?: unknown };
  return row;
}

/** The list on the screen, and whose it is: `board` is a project or My Tasks, `scope` the session it was read under. */
type ShownList = {
  scope: string | null;
  board: string | null;
  tasks: Task[];
  /** Every task of the board, and not a page of the table: only that is remembered. */
  whole: boolean;
  /** When the whole list was read (lib/task-board-memory.ts). */
  readIn: number;
  /** Only what was remembered, until the first answer. */
  remembered: boolean;
  load: 'loading' | 'ready' | 'error';
};

/** What a board opens with: what it showed last in this session, or nothing yet. A page of the table is the server's. */
function openBoard(scope: string | null, board: string | null, paged: boolean): ShownList {
  const kept = board === null || paged ? null : keptBoard<Task>(scope, board);
  return { scope, board, tasks: kept ?? [], whole: kept !== null, readIn: boardsGeneration(), remembered: kept !== null, load: kept ? 'ready' : 'loading' };
}

/** This person's changes of one task that are on their way: the row the server has, and what each adds to it, in order. */
type OwnChanges = { row: Task; adds: Array<Partial<Task>> };

/** Where the marks and the moves stood when a read began. */
type ReadBegan = { mark: number; sent: number };

/** One page of the table: where it starts, and the starts of the pages before it. */
type TablePageAt = { cursor: string | null; trail: Array<string | null> };
const FIRST_TABLE_PAGE: TablePageAt = { cursor: null, trail: [] };

/** The longest a list waits for the task of a link to be drawn. */
const LINKED_TASK_FIRST_MS = 2_000;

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
  const [projects, setProjects] = useState<Project[]>(() => keptProjects<Project>(sessionCacheScope));
  /** The server has said which projects there are; until then they are the remembered ones. */
  const [projectsKnown, setProjectsKnown] = useState(false);
  /** The session and role whose fresh /api/projects response produced `projects` (never a cached member list for a guest). */
  const [projectsPermissionsScope, setProjectsPermissionsScope] = useState<string | null>(null);
  const lastProjectsRoleRef = useRef<string | undefined>(undefined);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const selectedTaskRef = useRef(selectedTask);
  selectedTaskRef.current = selectedTask;
  /** The page was opened by a link to a task: that task is drawn before the list, which can take much longer. */
  const [taskFirst, setTaskFirst] = useState(() => Boolean(searchParams.get('task')));

  // Fix 1: derive view from URL (falls back to 'board')
  type View = TaskSurfaceView;
  const requestedView = searchParams.get('view');
  const isMyTasksView = requestedView === 'my';
  const view: View = parseTaskSurfaceView(isMyTasksView ? searchParams.get('layout') : requestedView) ?? 'board';
  /** A project's table is read page by page. My Tasks is read whole, whatever shows it. */
  const paged = view === 'table' && !isMyTasksView;

  // The address alone says which project is open, and the list on the screen is that board's or none: when the address
  // changes, the new board is taken before anything is drawn.
  const currentProjectId = searchParams.get('project');
  /** The list across projects is this person's, not the reader's own: a number on Home's Team card opens it. */
  const personId = isMyTasksView ? searchParams.get('person') || null : null;
  const selectedProject = useMemo(
    () => (isMyTasksView ? null : projectOfAddress(projects, searchParams) ?? null),
    [isMyTasksView, projects, searchParams],
  );
  const board = personId ? personBoard(personId) : isMyTasksView ? MY_TASKS_BOARD : selectedProject?.id ?? null;
  const [storedList, setList] = useState<ShownList>(() => openBoard(sessionCacheScope, board, paged));
  let list = storedList;
  if (list.board !== board || list.scope !== sessionCacheScope) {
    list = openBoard(sessionCacheScope, board, paged);
    setList(list);
  }
  const { tasks, load: taskLoad } = list;
  /** The person whose tasks the server did not give this reader. */
  const [refusedPerson, setRefusedPerson] = useState<string | null>(null);
  const listRef = useRef(list);
  listRef.current = list;
  /** Changes the list of `board` while that is still the one on the screen. */
  const changeList = useCallback((change: (now: ShownList) => Partial<ShownList> | null) => {
    setList((now) => {
      const next = now.board === board && now.scope === sessionCacheScope ? change(now) : null;
      return next ? { ...now, ...next } : now;
    });
  }, [board, sessionCacheScope]);
  const setTasks = useCallback((change: (now: Task[]) => Task[]) => setList((now) => {
    const next = change(now.tasks);
    return next === now.tasks ? now : { ...now, tasks: next };
  }), []);
  useEffect(() => {
    if (list.whole && list.board) keepBoard(list.scope, list.board, list.tasks, list.readIn);
  }, [list]);
  // A project that was only guessed goes into no address before the server has said that it is there.
  const addressProjectId = projectsKnown || currentProjectId ? selectedProject?.id : undefined;

  // Task 4.9 — once the user toggles the view manually, we stop auto-selecting
  // the resolved-config default so their preference wins.
  const [userSelectedView, setUserSelectedView] = useState(false);

  // Fix 1: helper to patch URL query params
  const setQuery = useCallback((patch: Record<string, string | null>) => {
    router.replace(taskSurfaceHref(searchParams, patch, addressProjectId));
  }, [searchParams, router, addressProjectId]);

  // What opened the task: the keyboard goes back there when it closes.
  const taskOpenerRef = useRef<{ taskId: string; element: HTMLElement | null } | null>(null);
  const closeTaskDetail = useCallback(() => {
    const moduleReturnHref = moduleRecordReturnHrefFromTask(searchParams);
    if (moduleReturnHref) {
      router.push(moduleReturnHref, { scroll: false });
      return;
    }
    // A task that a link opened has no opener: the keyboard goes to its card.
    if (selectedTaskRef.current) taskOpenerRef.current ??= { taskId: selectedTaskRef.current.id, element: null };
    setTaskFirst(false);
    setSelectedTask(null);
    router.push(taskSurfaceHref(searchParams, { task: null, module_return: null }, addressProjectId), { scroll: false });
  }, [router, searchParams, addressProjectId]);

  useEffect(() => {
    if (requestedView === 'list') setQuery({ view: 'table' });
    if (requestedView === 'pipeline') setQuery({ view: 'board' });
  }, [requestedView, setQuery]);

  // Reload and browser history reconstruct the same filters shown in the URL.
  const filters = useMemo(() => {
    const asked = taskFiltersFromSearch(searchParams);
    // Which project is a question of the list across projects only: an open one holds its own tasks.
    return isMyTasksView || asked.projectId === null ? asked : { ...asked, projectId: null };
  }, [searchParams, isMyTasksView]);
  const [layoutConfig, setLayoutConfig] = useState<TaskViewConfigV1>(() => ({
    ...DEFAULT_TASK_VIEW_CONFIG,
    view: 'table',
  }));
  const [loading, setLoading] = useState(projects.length === 0);
  // A failed read is an error with a Retry, never an empty workspace or an empty board.
  const [projectsAttempt, setProjectsAttempt] = useState(0);
  /** The last read of the projects that ended, and whether it brought them. */
  const [projectsRead, setProjectsRead] = useState({ attempt: -1, ok: true });
  const projectsAnswered = projectsRead.attempt >= 0;
  /** The project an address names that was not in the list, and the read that was asked for because of it. */
  const projectsAsked = useRef<{ name: string; attempt: number } | null>(null);
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  /** The project the paste window was opened for: it never shows over another one. */
  const [pasteProjectId, setPasteProjectId] = useState<string | null>(null);
  const [settingsProject, setSettingsProject] = useState<Project | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  /** An import made a project that neither this page nor the sidebar knows: both read it when the page loads again. */
  const importMadeProject = useRef(false);
  /** The opening project, session and role of the template picker: it never shows across a switch. */
  const [templatePickerScope, setTemplatePickerScope] = useState<string | null>(null);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [quickCreateStatus, setQuickCreateStatus] = useState<string | undefined>(undefined);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<(Pick<Task, 'id' | 'title'> & { /** Their titles, or how many there are. */ subtasks: string[] | number }) | null>(null);
  const [pendingBulkAction, setPendingBulkAction] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    updates?: Record<string, unknown>;
    danger?: boolean;
    /** For so many tasks that were changed. */
    success: (changed: number) => string;
  } | null>(null);
  // The list the app around this page reads too, so it is asked for once.
  const { data: orgMembers = NO_MEMBERS } = useSWR<Member[]>(membersKey(user ? sessionCacheScope : null), fetchScopedJson, { revalidateOnFocus: false, revalidateOnReconnect: false });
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
  // Guests can't make projects, add tasks only where can_add_tasks is true, and apply templates only once a fresh server list for this session and role confirms it.
  const projectPermissionScope = user ? `${sessionCacheScope ?? ''}:${user.id}:${user.role}` : null;
  const guestPermissionsFresh = projectPermissionScope !== null && projectsPermissionsScope === projectPermissionScope;
  const canCreateProject = user?.role !== 'guest';
  const canAddTo = (project: Project | null | undefined) =>
    user?.role === 'guest' ? project?.can_add_tasks === true : project?.can_add_tasks !== false;
  const canAddTasks = canAddTo(selectedProject);
  const canSaveTemplate = Boolean(user) && !isMyTasksView && Boolean(selectedProject) && user?.role !== 'guest';
  const canApplyTemplate =
    Boolean(user) &&
    !isMyTasksView &&
    Boolean(selectedProject) &&
    canAddTasks &&
    (user?.role !== 'guest' || guestPermissionsFresh);
  const currentTemplatePickerScope = selectedProject
    ? `${selectedProject.id}:${sessionCacheScope ?? ''}:${user?.role ?? ''}`
    : null;
  const pasteOpen = pasteProjectId !== null && pasteProjectId === selectedProject?.id;
  const templatePickerOpen =
    canApplyTemplate && currentTemplatePickerScope !== null && templatePickerScope === currentTemplatePickerScope;
  // Another project was chosen: a window opened for the one before is closed for good, and does not open by itself when the person comes back.
  useEffect(() => { setPasteProjectId(null); }, [selectedProject?.id]);
  useEffect(() => { setSaveTemplateOpen(false); }, [currentTemplatePickerScope, canSaveTemplate]);
  useEffect(() => { setTemplatePickerScope(null); }, [currentTemplatePickerScope, canApplyTemplate]);
  const pasteKey = selectedProject ? pasteBoxKey(sessionCacheScope, selectedProject.id) : null;
  const pasteBox = usePasteBox(pasteKey);
  const pastedTaskTitles = useMemo(() => pastedLines(pasteBox.text), [pasteBox.text]);
  const pasteTooMany = pastedTaskTitles.length > PASTE_LIMIT;
  const viewMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const projectButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineCreateIntentRef = useRef<{ projectId: string; intent: ReturnType<typeof createNativeCreateIntent> } | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  // The address names a project or a task that is not there for this viewer (`missing`) or could not be read (`failed`).
  const linkAddress = `${searchParams.get('project') ?? ''} ${searchParams.get('task') ?? ''}`;
  const [linkNotice, setLinkNotice] = useState<{ address: string; kind: 'missing' | 'failed' } | null>(null);
  const [linkAttempt, setLinkAttempt] = useState(0);
  const linkProblem = linkNotice?.address === linkAddress ? linkNotice.kind : null;
  useEffect(() => {
    if (selectedTask) return;
    const opener = taskOpenerRef.current;
    taskOpenerRef.current = null;
    if (!opener || (document.activeElement && document.activeElement !== document.body)) return;
    const element = opener.element?.isConnected ? opener.element
      : [document.querySelector<HTMLElement>(`[data-task-card="${CSS.escape(opener.taskId)}"] button[aria-label^="Open"]`), projectButtonRef.current,
        viewMenuButtonRef.current, document.getElementById(segmentedTabId(TASK_VIEW_PANEL_ID, view))].find((control) => control && control.getClientRects().length > 0);
    element?.focus({ preventScroll: true });
  }, [selectedTask]); // eslint-disable-line react-hooks/exhaustive-deps

  const listWaits = taskFirst && Boolean(searchParams.get('task')) && linkProblem === null;
  const listReady = tasks.length > 0 || taskLoad !== 'loading';
  useEffect(() => {
    if (!taskFirst) return;
    if (!listWaits) { setTaskFirst(false); return; }
    if (!listReady) return;
    const limit = setTimeout(() => setTaskFirst(false), LINKED_TASK_FIRST_MS);
    return () => clearTimeout(limit);
  }, [taskFirst, listWaits, listReady]);
  /** The linked task is there, or says why not. The list follows once that is on the screen. */
  const handleTaskShown = useCallback(() => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTaskFirst(false)));
  }, []);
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

  // A project's Docs tab (?view=docs): behind the server's switch, and only with a project open.
  const projectDocsEnabled = useProjectDocsEnabled(sessionCacheScope);
  const projectHealth = useProjectHealth(sessionCacheScope);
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
    if (!user) {
      lastProjectsRoleRef.current = undefined;
      setProjectsPermissionsScope(null);
      return;
    }
    let active = true;
    const session = api.getAccessToken();
    const readIn = boardsGeneration();
    const requestedScope = projectPermissionScope;
    const roleChanged = lastProjectsRoleRef.current !== undefined && lastProjectsRoleRef.current !== user.role;
    lastProjectsRoleRef.current = user.role;
    async function loadProjects() {
      let data: Project[] | null = null;
      try {
        // The side menu may have read the list a moment ago, except after a role change.
        data = roleChanged
          ? await readProjectListAgain(sessionCacheScope)
          : await readProjectList(sessionCacheScope, projectsAttempt === 0);
      } catch { /* refused, or no connection: shown as the same error */ }
      if (!active || !isSignedInStill(session)) return;
      if (data) {
        keepProjects(sessionCacheScope, data, readIn);
        setProjects(data);
        setProjectsKnown(true);
        if (readIn === boardsGeneration()) setProjectsPermissionsScope(requestedScope);
      }
      setProjectsRead({ attempt: projectsAttempt, ok: data !== null });
      setLoading(false);
    }
    void loadProjects();
    return () => { active = false; };
  }, [user, projectsAttempt, sessionCacheScope, projectPermissionScope]);

  // A project was changed in its settings, here or in the side menu. One that is archived or deleted leaves at once, and
  // the page goes on to the first project when it was the open one.
  useEffect(() => onProjectChange(({ id, action }) => {
    if (action !== 'updated') {
      setProjects((now) => now.filter((project) => project.id !== id));
      setTasks((now) => now.filter((task) => task.project_id !== id));
      for (const gone of [id, MY_TASKS_BOARD]) forgetBoard(sessionCacheScope, gone);
      if (new URLSearchParams(routeRef.current).get('project') === id) router.replace('/tasks');
    }
    setProjectsAttempt((attempt) => attempt + 1);
  }), [router, setTasks, sessionCacheScope]);

  // What this person may see has changed (lib/task-board-memory.ts): the projects are read again, and the list below.
  useEffect(() => onBoardsForgotten(() => {
    setProjectsPermissionsScope(null);
    setProjectsAttempt((n) => n + 1);
  }), []);

  // A task that was opened from another project's task stays open, one of the project before it does not.
  useEffect(() => {
    if (selectedProject) setSelectedTask((open) => (open && open.project_id !== selectedProject.id ? null : open));
  }, [selectedProject?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // An address that names no project gets the one it opens; one that names a project that is not here says so.
  useEffect(() => {
    if (isMyTasksView) return;
    // Without any project only an address that names one goes on: it can be the first, made a moment ago in the side menu.
    if (projects.length === 0 && (!currentProjectId || projectsRead.attempt < 0 || !projectsRead.ok)) return;
    const taskParam = searchParams.get('task');
    const taskPrefix = taskParam?.match(/^(.+)-\d+$/)?.[1];
    // An unresolved/unavailable task or explicit project must never select an
    // unrelated first project. UUID task links resolve through their own read.
    if (!selectedProject) {
      // The task this address names may have opened while the projects were read.
      setSelectedTask((open) => (open && taskParam && (taskParam === `${open.project_prefix}-${open.number}` || taskParam.endsWith(open.id)) ? open : null));
      // The project can be newer than the list that was read here, so the list is read once more before anything is said.
      const named = currentProjectId ?? taskPrefix;
      if (named && projectsAsked.current?.name !== named) {
        projectsAsked.current = { name: named, attempt: projectsAttempt + 1 };
        setProjectsAttempt(projectsAttempt + 1);
        return;
      }
      const answered = projectsRead.attempt >= (projectsAsked.current?.attempt ?? 0);
      if (!taskParam && answered) setLinkNotice({ address: linkAddress, kind: projectsRead.ok ? 'missing' : 'failed' });
      return;
    }
    // The initial default project only names itself in the address. A
    // history update, which Next.js syncs with useSearchParams, so
    // currentProjectId follows and loadTasks runs; router.replace here was a
    // router navigation that read the session again (164 SPEED-003).
    // Choosing a project still navigates with the router.
    if (!currentProjectId && projectsKnown) window.history.replaceState(null, '', taskSurfaceHref(searchParams, { project: selectedProject.id }));
  }, [currentProjectId, projects, searchParams, isMyTasksView, selectedProject, projectsKnown, linkAddress, linkAttempt, projectsAttempt, projectsRead]);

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
  /** The last whole read, ended or not, and the board it brought. */
  const listReadRef = useRef<Promise<string | null>>(Promise.resolve(null));
  /** Deletions and this person's own changes, for the answers of reads that began before them. */
  const [marks] = useState(createTaskMarks);
  const ownChanges = useRef(new Map<string, OwnChanges>());
  /** Tasks whose answer was left aside for a change of this person that is still on its way. */
  const asideRef = useRef(new Set<string>());
  /**
   * Moves of this person that are under way. `places`: by task, the place the server gave last, and the number of the
   * move it came with. The board shows the cards where they were put until the last of these moves ends.
   */
  const moves = useRef({ open: 0, sent: 0, overlapped: false, places: new Map<string, { place: number; from: number }>() });
  const placeKnown = useCallback((id: string, place: number, from: number) => {
    const { places } = moves.current;
    if ((places.get(id)?.from ?? 0) <= from) places.set(id, { place, from });
  }, []);
  const readAllRef = useRef(() => {});
  const readAgainRef = useRef<(ids: string[]) => void>(() => {});
  const readAgain = useCallback((ids: string[]) => {
    for (const id of ids) if (marks.isChanging(id)) asideRef.current.add(id);
    const now = ids.filter((id) => !marks.isChanging(id));
    if (now.length > 0) readAgainRef.current(now);
  }, [marks]);
  /** Taken when a read begins: what was changed, and which moves were sent, before it. */
  const beginRead = useCallback((): ReadBegan => ({ mark: marks.begin(), sent: moves.current.sent }), [marks]);
  /** The rows of a read as they may be shown over `shown`: while moves are under way, their cards keep their places. */
  const rowsOver = useCallback((began: ReadBegan, shown: readonly Task[], rows: readonly Task[]) => {
    const { places } = moves.current;
    const put = new Map(shown.filter((task) => places.has(task.id)).map((task) => [task.id, task.sort_order]));
    return marks.rows(began.mark, shown, rows).map((row) => (put.has(row.id) ? { ...row, sort_order: put.get(row.id)! } : row));
  }, [marks]);
  /** The rows of a read were shown, except those this person changed since it began. */
  const rowsShown = useCallback((began: ReadBegan, rows: readonly Task[]) => {
    const again = marks.again(began.mark, rows);
    for (const row of rows) if (moves.current.places.has(row.id) && !again.includes(row.id)) placeKnown(row.id, row.sort_order, began.sent);
    readAgain(again);
  }, [marks, placeKnown, readAgain]);
  /** What changed since the last read was told to nobody here: there was no connection. */
  const lostRef = useRef(false);
  // An address without a project waits for the list of projects. When that cannot be read, the remembered board is read.
  const readable = isMyTasksView || (board !== null && (currentProjectId === board || (!currentProjectId && !projectsKnown && projectsAnswered)));
  const personQuery = personId ? `&person=${encodeURIComponent(personId)}` : '';
  /** True when a list was applied, false when the read failed, null when its answer no longer matters. */
  const readTasks = useCallback(async (at: TablePageAt, move: boolean): Promise<boolean | null> => {
    const requestedRoute = routeRef.current;
    const session = api.getAccessToken();
    if (!readable || board === null) return null;
    // Only the latest list read may apply, so an earlier response that
    // arrives late cannot replace newer task data.
    const request = ++taskLoadSeqRef.current;
    requestedTablePageRef.current = at;
    const began = beginRead();
    const readIn = boardsGeneration();
    const place = taskChangeSent();
    const token = localStorage.getItem('deft-access-token');
    if (token && !getSocket(token).connected) lostRef.current = true;
    const show = (rows: Task[], whole: boolean) => {
      changeList((now) => ({ tasks: rowsOver(began, now.tasks, rows), whole, readIn, remembered: false, load: 'ready' }));
      tasksRead(rows.map((row) => row.id), place);
      rowsShown(began, rows);
    };
    const current = () => request === taskLoadSeqRef.current
      && isCurrentTaskRoute(requestedRoute, routeRef.current)
      && isSignedInStill(session);
    if (paged) {
      let target = at;
      const requestPage = (pageAt: TablePageAt) => {
        const params = taskTableParams({ mine: false, projectId: board, filters, layout: layoutConfig });
        if (pageAt.cursor) params.set('cursor', pageAt.cursor);
        params.set('page_size', isMobile ? '50' : '200');
        params.set('without', 'description');
        return api.get(`/api/tasks/table?${params}`);
      };

      setTablePage((current) => ({ ...current, loading: true }));
      let tableResponse = await requestPage(target);
      if (!current()) return null;
      // A cursor that is no longer valid restarts cleanly from page one.
      if (!tableResponse.ok && target.cursor !== null && tableResponse.status === 400) {
        const body = await tableResponse.json().catch(() => null);
        if (!current()) return null;
        if (body?.code === 'INVALID_CURSOR') {
          target = FIRST_TABLE_PAGE;
          requestedTablePageRef.current = FIRST_TABLE_PAGE;
          tableResponse = await requestPage(target);
          if (!current()) return null;
        }
      }
      if (tableResponse.ok) {
        const page = await tableResponse.json();
        if (!current()) return null;
        show(page.data, false);
        setTablePage((current) => ({
          ...current,
          serverBacked: true,
          total: page.total,
          cursor: target.cursor,
          nextCursor: page.next_cursor,
          previousCursors: target.trail,
          loading: false,
          failed: null,
        }));
        shownTablePageRef.current = target;
        return true;
      }
      // Another page that did not load leaves the rows and the page number as they are.
      if (move || target.cursor !== null) return false;
      // Keep the pre-Loop-3 loader as a safe rollback path.
      shownTablePageRef.current = FIRST_TABLE_PAGE;
      setTablePage((current) => ({ ...current, serverBacked: false, loading: false, failed: null }));
    }
    // Every task of the project, or every one assigned to this person.
    const res = await api.get(`${isMyTasksView ? '/api/tasks/my' : `/api/projects/${board}/tasks`}?without=description${personQuery}`);
    if (!current()) return null;
    if (res.status === 403 || res.status === 404) {
      // Not this person's to see any more: nothing of it stays on the screen or in memory.
      forgetBoard(sessionCacheScope, board);
      changeList(() => ({ tasks: [], whole: false, load: 'loading' }));
    }
    setRefusedPerson(res.status === 403 || res.status === 404 ? personId : null);
    if (!res.ok) return false;
    const data = await res.json();
    if (!current()) return null;
    show(data, true);
    return true;
  }, [board, readable, routeIdentity, isMyTasksView, personId, personQuery, paged, filters, layoutConfig.sort, layoutConfig.groupBy, isMobile, sessionCacheScope, changeList, beginRead, rowsOver, rowsShown]);

  const loadTasks = useCallback(async (at: TablePageAt = FIRST_TABLE_PAGE, move = false) => {
    const reading = readTasks(at, move);
    listReadRef.current = reading.then((applied) => (applied ? board : null), () => null);
    const request = taskLoadSeqRef.current;
    const applied = await reading.catch(() => (request === taskLoadSeqRef.current ? false : null));
    if (applied === null) return;
    if (applied) return;
    // A list that was read stays when a later read fails. A remembered one does not: nothing would say that it is old.
    changeList((now) => (now.remembered ? { tasks: [], whole: false, remembered: false, load: 'error' } : { load: now.load === 'ready' ? 'ready' : 'error' }));
    if (move) requestedTablePageRef.current = shownTablePageRef.current;
    setTablePage((now) => ({ ...now, loading: false, failed: move ? at : now.failed }));
  }, [readTasks, board, changeList]);

  useEffect(() => {
    loadTasks();
  }, [loadTasks]);

  /**
   * Reads only these tasks of the list again (lib/task-list-changes.ts). A task that is not answered is not in the list
   * any more, or not for this viewer. False when they could not be read.
   */
  const changedReadRef = useRef<{ board: string | null; last: Promise<unknown> }>({ board: null, last: Promise.resolve() });
  const readChangedTasks = useCallback((ids: string[]): Promise<boolean> => {
    const read = async (): Promise<boolean> => {
      // A whole read under way may be older than these changes: they come after it.
      const brought = await listReadRef.current;
      const { board: onScreen, whole } = listRef.current;
      if (paged || board === null || (brought !== board && !(whole && onScreen === board))) return false;
      const wholeRead = taskLoadSeqRef.current;
      const session = api.getAccessToken();
      const began = beginRead();
      const place = taskChangeSent();
      // A whole read that began meanwhile has the changes too.
      const current = () => wholeRead === taskLoadSeqRef.current && isSignedInStill(session);
      const path = isMyTasksView ? '/api/tasks/my' : `/api/projects/${board}/tasks`;
      try {
        const res = await api.get(`${path}?without=description&ids=${ids.map(encodeURIComponent).join(',')}${personQuery}`);
        if (!current()) return true;
        if (!res.ok) return false;
        const rows = await res.json() as Task[];
        if (!current()) return true;
        changeList((now) => {
          const next = withChangedTasks(now.tasks, ids, rowsOver(began, now.tasks, rows), isMyTasksView ? byLastChange : byPlace);
          return next === now.tasks ? null : { tasks: next };
        });
        tasksRead(rows.map((row) => row.id), place);
        rowsShown(began, rows);
        return true;
      } catch {
        return !current();
      }
    };
    // One after the other, so that an answer is never older than the one before it.
    const before = changedReadRef.current.board === board ? changedReadRef.current.last : Promise.resolve();
    const reading = before.then(read);
    changedReadRef.current = { board, last: reading };
    return reading;
  }, [board, isMyTasksView, personQuery, paged, changeList, beginRead, rowsOver, rowsShown]);
  /** One task was made, copied or refused here: its row, or the whole list where that is not enough. */
  const loadTask = async (id: unknown) => {
    if (typeof id !== 'string' || !(await readChangedTasks([id]))) await loadTasks();
  };

  // Socket: live updates for the task list. Task events carry ids only; the
  // changed rows are read through the audience-checked list endpoint: a single
  // change at once, more of them once a second. The table reads its page again: its order, filters and
  // count are the server's.
  const shownTaskIdsRef = useRef<ReadonlySet<string>>(new Set());
  const countsSubtasksRef = useRef(false);
  const signedTaskIdsRef = useRef<ReadonlySet<string>>(new Set());
  const shownTasksRef = useRef(tasks);
  useEffect(() => {
    shownTasksRef.current = tasks;
    shownTaskIdsRef.current = new Set(tasks.map((task) => task.id));
    countsSubtasksRef.current = tasks.some((task) => task.subtask_count > 0);
    signedTaskIdsRef.current = new Set(tasks.filter((task) => task.sign_off).map((task) => task.id));
  }, [tasks]);

  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);

    const changes = createTaskListChanges({
      readChanged: readChangedTasks,
      readAll: () => {
        if (!paged) return loadTasks();
        const asked = requestedTablePageRef.current;
        return loadTasks(asked, asked.cursor !== shownTablePageRef.current.cursor);
      },
    }, paged ? TASK_TABLE_WINDOW_MS : TASK_CHANGES_WINDOW_MS);
    readAllRef.current = changes.everything;
    readAgainRef.current = (ids) => { if (paged) changes.everything(); else changes.changed(ids); };
    const stopForgotten = onBoardsForgotten(() => changes.everything());
    const scope = () => ({
      projectId: selectedProject?.id ?? null,
      dependsOnTaskFields: isMyTasksView,
      shownIds: shownTaskIdsRef.current,
      countsSubtasks: countsSubtasksRef.current,
    });
    /** The shown tasks that wait for one of these: the event of a task does not name them. */
    const readWaiting = (payload: TaskEventPayload) => {
      const waiting = paged ? [] : tasksWaitingFor(shownTasksRef.current, taskEventIds(payload));
      if (waiting.length > 0) changes.changed(waiting);
    };
    const onTaskEvent = (payload: TaskEventPayload) => {
      if (taskEventTouches(payload, ['status'])) readWaiting(payload);
      if (!taskEventConcernsList(payload, scope())) return;
      // The table does not show the place on the board.
      if (paged && taskOnlyMoved(payload)) return;
      if (paged || taskEventNeedsWholeList(payload, scope())) changes.everything();
      else changes.changed(taskEventIds(payload));
    };
    // No list shows a description, but the mark of a sign-off says whether it changed.
    const onDescription = (payload: TaskEventPayload) => {
      if (taskEventIds(payload).some((id) => signedTaskIdsRef.current.has(id))) onTaskEvent(payload);
    };
    const onDeleted = (payload: TaskEventPayload) => {
      const ids = new Set(taskEventIds(payload));
      if (ids.size === 0) return;
      marks.deleted(ids);
      readWaiting(payload);
      setTasks((prev) => (prev.some((t) => ids.has(t.id)) ? prev.filter((t) => !ids.has(t.id)) : prev));
      changes.deleted(ids);
      // TaskDetail handles the same event and stays open when there is a draft to copy.
      if (paged) changes.everything();
    };
    // What changed while the connection was lost was told to nobody here. The server says `presence:init` once this
    // connection hears the workspace again.
    const onLost = () => { lostRef.current = true; };
    const onBack = () => {
      if (!lostRef.current) return;
      lostRef.current = false;
      changes.everything();
    };

    socket.on('task:created', onTaskEvent);
    socket.on('task:updated', onTaskEvent);
    socket.on('task:bulk_updated', onTaskEvent);
    socket.on('task:description_changed', onDescription);
    socket.on('task:deleted', onDeleted);
    socket.on('disconnect', onLost);
    socket.on('presence:init', onBack);

    return () => {
      changes.cancel();
      readAllRef.current = () => {};
      readAgainRef.current = () => {};
      stopForgotten();
      socket.off('disconnect', onLost);
      socket.off('presence:init', onBack);
      socket.off('task:created', onTaskEvent);
      socket.off('task:updated', onTaskEvent);
      socket.off('task:bulk_updated', onTaskEvent);
      socket.off('task:description_changed', onDescription);
      socket.off('task:deleted', onDeleted);
    };
  }, [selectedProject?.id, isMyTasksView, loadTasks, readChangedTasks, paged, marks, setTasks]);

  const readLabels = useCallback(async () => {
    const res = await api.get('/api/tasks/labels');
    if (res.ok) setOrgLabels(await res.json());
  }, []);
  useEffect(() => { if (user) void readLabels(); }, [user, readLabels]);

  // Fetch rolling velocity for selected project
  useEffect(() => {
    setVelocity(null);
    if (!selectedProject) return;
    let overtaken = false;
    api.get(`/api/projects/${selectedProject.id}/velocity`).then(async res => {
      if (!res.ok) return;
      const figure = await res.json();
      if (!overtaken) setVelocity(figure);
    }).catch(() => {});
    return () => { overtaken = true; };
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

  const queueBulkUpdate = (title: string, change: string, updates: Record<string, unknown>, success: (changed: number) => string) => {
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
      const { add_label_ids: added = [], remove_label_ids: removed = [], ...fields } = (pendingBulkAction.updates ?? {}) as Record<string, unknown> & { add_label_ids?: string[]; remove_label_ids?: string[] };
      const things = [...thingsOf(fields), ...[...added, ...removed].map((id) => `label.${id}`)];
      const made = things.length > 0 ? ids.map((id) => startTaskChange(id, things)) : [];
      const session = api.getAccessToken();
      const order = changeOrder();
      const once = `tasks-change:${pendingBulkAction.danger ? 'delete' : [...things].sort()}:${[...ids].sort()}`;
      let res: Response | null = null;
      try {
        await Promise.all(made.map((change) => change.turn));
        if (!isSignedInStill(session)) return;
        res = await (pendingBulkAction.danger
          ? api.post('/api/tasks/bulk-delete', { task_ids: ids })
          : api.patch('/api/tasks/bulk', { task_ids: ids, updates: pendingBulkAction.updates, order })).catch(() => null);
        if (res?.ok) for (const change of made) change.saved();
      } finally {
        // However it ends, the next change of these tasks does not wait for it. After `saved` this does nothing.
        for (const change of made) change.failed(!res || res.status >= 500);
      }
      if (res?.ok) {
        withdrawToast(once);
        const bulkData = await res.json().catch(() => null) as {
          updated?: number;
          deleted?: number;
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
          toast({ message: pendingBulkAction.danger ? pendingBulkAction.success(bulkData?.deleted ?? ids.length)
            : bulkChangeText(pendingBulkAction.success, bulkData?.updated ?? ids.length, ids.length) });
        }
      } else {
        const reason = res ? taskRefusalText(res.status, await res.json().catch(() => null)) : 'Check your connection and try again.';
        toast({ message: `${pendingBulkAction.danger ? 'The tasks were not deleted.' : 'The change was not saved.'} ${reason}`, tone: 'error', once });
      }
    } finally {
      bulkRunning.current = false;
      setPendingBulkAction(null);
    }
  };

  const handleBulkStatusChange = (status: string) => {
    queueBulkUpdate('Change task status', `Move them to ${statusLabel(status)}`, { status }, (changed) => `${countedTasks(changed)} moved to ${statusLabel(status)}`);
  };

  const handleBulkAssigneeChange = (assigneeId: string | null) => {
    const name = orgMembers.find((member) => member.id === assigneeId)?.name ?? 'selected owner';
    if (assigneeId) queueBulkUpdate('Change task owner', `Assign them to ${name}`, { assignee_id: assigneeId }, (changed) => `${countedTasks(changed)} assigned to ${name}`);
    else queueBulkUpdate('Change task owner', 'Unassign them', { assignee_id: null }, (changed) => `${countedTasks(changed)} unassigned`);
  };

  const handleBulkPriorityChange = (priority: string) => {
    queueBulkUpdate('Change task priority', `Set priority to ${priority.toUpperCase()}`, { priority }, (changed) => `${countedTasks(changed)} set to ${priority.toUpperCase()}`);
  };

  const handleBulkDelete = () => {
    const count = selectedTaskIds.size;
    const chosen = tasks.filter((task) => selectedTaskIds.has(task.id));
    // A subtask that is selected itself goes too, and is not one that stays.
    const subtasks = chosen.reduce((sum, task) => sum + task.subtask_count - (task.parent_task_id && selectedTaskIds.has(task.parent_task_id) ? 1 : 0), 0);
    setPendingBulkAction({
      title: count === 1 ? 'Delete the selected task?' : `Delete ${count} tasks?`,
      message: [
        count === 1 ? 'It will be deleted for everyone.' : 'They will be deleted for everyone.',
        ...(subtasks > 0 ? [`${count === 1 ? 'Its' : 'Their'} ${keptSubtasks(subtasks)}`] : []),
        'This cannot be undone.',
      ].join(' '),
      confirmLabel: count === 1 ? 'Delete task' : 'Delete tasks',
      danger: true,
      success: (deleted) => `${countedTasks(deleted)} deleted`,
    });
  };

  // Lines that are being made end on whatever screen is there by then (lib/paste-boxes.ts).
  useEffect(() => showPasteScreen({ key: pasteKey, open: pasteOpen, close: () => setPasteProjectId(null), reload: loadTasks }), [pasteKey, pasteOpen, loadTasks]);
  /** Closes the window; what is in the box stays for this project, and lines that are being made go on. */
  const closePaste = () => setPasteProjectId(null);
  /** Empties the box as well, except while its lines are being made (setPasteText). */
  const cancelPaste = () => {
    if (pasteKey !== null) setPasteText(pasteKey, '');
    closePaste();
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
    // The project of a task is guessed from the projects too: it waits for their list, unless that cannot be read.
    if (!currentProjectId && !isMyTasksView && !projectsAnswered) return;
    let active = true;
    const requestedRoute = searchParams.toString();
    const session = api.getAccessToken();
    const current = () => active && isCurrentTaskRoute(requestedRoute, routeRef.current)
      && isSignedInStill(session);
    const selectTask = (task: Task) => {
      if (!current()) return;
      setLinkNotice(null);
      // First the address names the project, then the task opens in it. Opened before that, it would be cleared again,
      // because the address still names no project.
      const project = projects.find((p) => p.id === task.project_id);
      if (project && projectsKnown && !isMyTasksView && currentProjectId !== project.id) { setQuery({ project: project.id }); return; }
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
          if (project && projectsKnown && !isMyTasksView && currentProjectId !== project.id) {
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
  }, [tasks, searchParams, projects, projectsKnown, projectsAnswered, currentProjectId, isMyTasksView, setQuery, linkAddress, linkAttempt]);

  // Filter tasks
  const filteredTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (task.is_deleted) return false;
      if (filters.assigneeIds.length > 0 && !filters.assigneeIds.includes(task.assignee_id || '')) return false;
      if (filters.priorities.length > 0 && !filters.priorities.includes(task.priority)) return false;
      if (filters.status.length > 0 && !filters.status.includes(task.status)) return false;
      if (filters.labels.length > 0 && !task.labels.some((l) => filters.labels.includes(l.id))) return false;
      if (filters.projectId && task.project_id !== filters.projectId) return false;
      if (filters.dueDate || filters.dateFrom || filters.dateTo) {
        // A due date is a calendar date, compared with the viewer's local today (lib/due-date.ts).
        const dueKey = dueDateKey(task.due_date);
        if (!dueKey) return false;
        // The same rule as the server's table.
        if (filters.dueDate && !taskMatchesDue(task, filters.dueDate)) return false;
        if (filters.dateFrom && dueKey < filters.dateFrom.slice(0, 10)) return false;
        if (filters.dateTo && dueKey > filters.dateTo.slice(0, 10)) return false;
      }
      return true;
    }).map((task) => {
      const kind = (id: string | null) => orgMembers.find((member) => member.id === id)?.kind ?? null;
      const isDefty = (id: string | null) => deftyUserId !== null && id === deftyUserId;
      return {
        ...task,
        ...blockedMark(task),
        assignee_kind: task.assignee_kind ?? kind(task.assignee_id),
        assignee_is_defty: isDefty(task.assignee_id),
        additional_assignees: task.additional_assignees?.map((person) => ({ ...person, user_kind: person.user_kind ?? kind(person.user_id), user_is_defty: isDefty(person.user_id) })),
      };
    });
  }, [tasks, filters, orgMembers, deftyUserId]);

  /** The list across projects names the assignee by id alone. */
  const withAssignee = useCallback((task: Task): Task => {
    const member = task.assignee_name ? undefined : orgMembers.find((candidate) => candidate.id === task.assignee_id);
    return member ? { ...task, assignee_name: member.name, assignee_avatar: member.avatar_url } : task;
  }, [orgMembers]);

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
      map.get(task.project_id)!.tasks.push(withAssignee(task));
    });
    return Array.from(map.values());
  }, [filteredTasks, projects, withAssignee]);

  const givePlaces = (places: ReadonlyMap<string, number>) => {
    if (places.size > 0) setTasks((prev) => prev.map((row) => (places.has(row.id) ? { ...row, sort_order: places.get(row.id)! } : row)));
  };

  /** `tryAgain`: from the message about it, which goes when this is saved. `replaces`: the values that the message named, or that an older change left, and the only ones that may go. */
  const handleTaskPatch = async (taskId: string, patch: TaskPatch, tryAgain = false, replaces?: ExpectedValues): Promise<boolean> => {
    const previousTask = tasks.find((task) => task.id === taskId);
    if (!previousTask) return false;

    const member = patch.assignee_id !== undefined
      ? orgMembers.find((candidate) => candidate.id === patch.assignee_id)
      : null;
    const { after_task_id: afterId, ...fields } = patch;
    // The tasks that move on to make room for this one: shown at once, as the server will do it.
    const column = afterId === undefined ? []
      : tasks.filter((task) => task.id !== taskId && task.project_id === previousTask.project_id && task.status === (patch.status ?? previousTask.status)).sort(byPlace);
    const after = column.findIndex((task) => task.id === afterId);
    const placed = after < 0 ? null : placeTask(column, after + 1);
    const add: Partial<Task> = {
      ...fields,
      ...(placed ? { sort_order: placed.place } : {}),
      ...(patch.assignee_id !== undefined ? {
        assignee_name: member?.name ?? null,
        assignee_avatar: member?.avatar_url ?? null,
        assignee_kind: member?.kind ?? null,
      } : {}),
      ...(patch.label_ids ? { labels: orgLabels.filter((label) => patch.label_ids!.includes(label.id)) } : {}),
    };
    // Changes of one task go one after the other (lib/task-saves.ts), each on the version the one before it left.
    // Until the last is answered the row shows all of them, and no read puts an older one in its place.
    const own: OwnChanges = ownChanges.current.get(taskId) ?? { row: previousTask, adds: [] };
    ownChanges.current.set(taskId, own);
    own.adds.push(add);
    const arrived = marks.changing(taskId);
    const { label_ids: labelIds, ...values } = fields;
    const before = previousTask.labels.map((label) => label.id);
    const things = [...thingsOf(values), ...(afterId === undefined ? [] : ['sort_order']), ...(labelIds ? [...before.filter((id) => !labelIds.includes(id)), ...labelIds.filter((id) => !before.includes(id))].map((id) => `label.${id}`) : [])];
    const made = startTaskChange(taskId, things, {
      change: values, shown: own.row, replaces, again: (replaces) => void handleTaskPatchRef.current(taskId, values, false, replaces),
    });
    const show = () => {
      const { sort_order: put, ...row }: Task = Object.assign({}, own.row, { sort_order: undefined }, ...own.adds);
      setTasks((prev) => prev.map((task) => (task.id === taskId ? { ...row, sort_order: put ?? task.sort_order } : task)));
      setSelectedTask((open) => (open?.id === taskId ? { ...row, sort_order: put ?? open.sort_order } : open));
    };
    // The table shows no places, and reads its page after every change.
    const move = !paged && (patch.status !== undefined || add.sort_order !== undefined);
    if (move) {
      const now = moves.current;
      now.open += 1;
      if (now.open > 1) now.overlapped = true;
      const shifted = new Set([taskId, ...(placed?.moved ?? []).map((task) => task.id)]);
      for (const task of tasks) if (shifted.has(task.id) && !now.places.has(task.id)) placeKnown(task.id, task.sort_order, 0);
    }
    show();
    if (placed) givePlaces(new Map(placed.moved.map((task) => [task.id, task.sort_order])));
    const session = api.getAccessToken();
    let sent = 0;
    const answer = await made.send(async () => {
      if (move) sent = ++moves.current.sent;
      // By the values the person saw, so that another field somebody else changed meanwhile is no reason to refuse it.
      // A place and a set of labels are no such values: those go by the version of the whole task.
      const expected = labelIds ? undefined : made.expected();
      const res = isSignedInStill(session)
        ? await api.patch(`/api/tasks/${taskId}`, { ...patch, ...(expected ? { expected } : { expected_updated_at: own.row.updated_at }), order: made.order }, { keepalive: true }).catch(() => null)
        : null;
      const body = await res?.json().catch(() => null) as any;
      // The task has these values already.
      const same = body?.code === 'NO_CHANGE';
      return { res, body, same, updated: res?.ok ? body ?? {} : same ? {} : null };
    });
    const { res, updated, same } = answer ?? { res: null, updated: null, same: false };
    if (updated) {
      const { moved: _moved, ...row } = updated;
      own.row = { ...own.row, ...add, ...listRow(row) };
      // One made before it that is still on its way is not shown any more.
      for (const earlier of own.adds.slice(0, own.adds.indexOf(add))) for (const field of Object.keys(add)) delete earlier[field as keyof Task];
    }
    own.adds.splice(own.adds.indexOf(add), 1);
    show();
    const overlapped = move && moves.current.overlapped;
    if (move && updated) {
      const moved: PlacedTask[] = updated.moved ?? [];
      for (const { id } of moved) marks.changed(id);
      for (const { id, sort_order } of [{ id: taskId, sort_order: own.row.sort_order }, ...moved]) placeKnown(id, sort_order, sent);
    }
    arrived();
    if (own.adds.length === 0) {
      ownChanges.current.delete(taskId);
      if (asideRef.current.delete(taskId)) readAgain([taskId]);
    }
    const told = updated ? made.saved(undefined, tryAgain, { row: updated, unchanged: same }) : made.failed(mayBeSaved({ status: res?.status ?? 0, code: answer?.body?.code }));
    if (move && (moves.current.open -= 1) === 0) {
      givePlaces(new Map([...moves.current.places].map(([id, { place }]) => [id, place])));
      moves.current = { ...moves.current, overlapped: false, places: new Map() };
      // Each answer knows only its own move: the order after all of them is the server's to say.
      if (overlapped) readAllRef.current();
    }
    // Not sent: a later change of the same counts.
    if (!answer) return true;
    if (updated) {
      showAgentDispatchNotice(updated);
      if (same) void loadTask(taskId);
      return true;
    }

    const body = answer.body as { code?: unknown; current?: { title?: unknown }; current_task?: { title?: unknown } | null } | null | undefined;
    const code = body?.code;
    if (code === 'CHANGED_LATER') {
      // What came after it was made in another tab: this page has yet to see it.
      if (told) void loadTask(taskId);
      return true;
    }
    if (patch.title !== undefined) {
      // The box keeps the words, so nothing was put back; the message goes once a title was saved.
      const now = code === 'FIELD_CHANGED' ? body?.current?.title : code === 'TASK_STALE' ? body?.current_task?.title : undefined;
      const newer = typeof now === 'string' && (code === 'FIELD_CHANGED' || now !== previousTask.title) ? now : null;
      // What it may replace is settled now: a title that somebody else gives it before "Try again" is asked about then.
      const mayReplace = replaces ?? made.expected(true);
      const say = () => toast({
        message: newer !== null ? `The title was changed to “${newer}” meanwhile, so “${patch.title}” was not saved.`
          : `The title “${patch.title}” was not saved. ${res ? taskRefusalText(res.status, body) : 'Check your connection and try again.'}`,
        tone: 'error',
        once: noticeOfRefusal(taskId, 'title', code),
        ...(!isRefusedForGood(code) && { action: {
          label: newer !== null ? 'Use mine' : 'Try again',
          run: tryChangeAgain(taskId, 'title', async () => { await handleTaskPatchRef.current(taskId, patch, true, typeof now === 'string' ? { title: [now] } : mayReplace); return null; }),
        } }),
      });
      // Once the message that asked has gone.
      if (tryAgain) setTimeout(say); else say();
    } else toast(code === 'TASK_STALE'
      ? { message: 'This task changed elsewhere. The latest version is being loaded.' }
      : { message: !res ? 'Not saved. Check your connection and try again.' : code === 'PROJECT_DELETED' || code === 'PAUSED' ? taskRefusalText(res.status, body)
        : res.status >= 500 ? 'Update failed. Your previous value was restored.' : `Not saved. ${taskRefusalText(res.status, body)}`, tone: 'error',
        // The same change made again and saved takes it away.
        once: noticeOfRefusal(taskId, things[0] ?? '', code) });
    if ((code === 'TASK_STALE' || code === 'FIELD_CHANGED') && !overlapped) await (afterId === undefined ? loadTask(taskId) : loadTasks());
    return false;
  };

  /** As it is now, for a message that sends a change again much later. */
  const handleTaskPatchRef = useRef(handleTaskPatch);
  handleTaskPatchRef.current = handleTaskPatch;

  const handleTaskClick = (task: Task) => {
    const focused = document.activeElement;
    taskOpenerRef.current = { taskId: task.id, element: focused instanceof HTMLElement && focused !== document.body ? focused : null };
    setSelectedTask(task);
    const params = new URLSearchParams(searchParams.toString());
    params.set('task', task.project_prefix + '-' + task.number);
    router.push('/tasks?' + params.toString(), { scroll: false });
  };

  /** Shows what is saved of a task. The changes of it made in the list that are on their way stay on top. */
  const showSaved = (id: string, parts: (task: Task) => any) => {
    marks.changed(id);
    const own = ownChanges.current.get(id);
    const adds: Partial<Task> = Object.assign({}, ...(own?.adds ?? []));
    if (own) own.row = { ...own.row, ...listRow(parts(own.row)) };
    // While cards are being moved, each stays where it was put.
    const moving = moves.current.places.has(id);
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...listRow(parts(t)), ...(moving ? { sort_order: t.sort_order } : {}), ...adds } : t)));
    // As it is now: the answer may come after another task was opened, or this one closed.
    setSelectedTask((open) => (open?.id === id ? { ...open, ...parts(open), ...adds } : open));
  };
  const handleTaskUpdated = (updatedTask: any) => showSaved(updatedTask.id, () => updatedTask);
  // What an open task saved, also one that is closed by now.
  const showSave = (save: TaskSave) => {
    showSaved(save.id, (task) => savedParts(task, save));
    if (save.again) readAgain([save.id]);
  };
  const showSaveRef = useRef(showSave);
  showSaveRef.current = showSave;
  useEffect(() => onTaskSaved((save) => showSaveRef.current(save)), []);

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
      // One that names no project shows My Tasks its way, and does not leave it.
      ...taskViewPatch(isMyTasksView && config.projectId === null, config.view),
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
  }, [setQuery, isMyTasksView]);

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
    void loadTask(result?.task?.id);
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
    if (!res.ok) return `Task was not created. ${taskRefusalText(res.status, await res.json().catch(() => null))}`;
    const createdData = await res.json().catch(() => null) as Record<string, unknown> | null;
    intent.acknowledgeSuccess(intentKey);
    await loadTasks();
    showAgentDispatchNotice(createdData);
    return true;
  };

  const handleDuplicate = async (taskId: string) => {
    const answer = await sendTaskChange(() => api.post(`/api/tasks/${taskId}/duplicate`));
    if (answer.ok) {
      withdrawToast(`task-copy:${taskId}`);
      const copy = answer.data as Record<string, unknown> | null;
      await loadTask(copy?.id);
      showAgentDispatchNotice(copy);
      return;
    }
    toast({ message: `The task was not copied. ${answer.reason}`, tone: 'error', once: `task-copy:${taskId}` });
  };

  /** Tasks whose question before deleting is on its way. */
  const asking = useRef(new Set<string>());
  /** Tasks whose delete is on its way or done: a second one would only be refused. */
  const deleting = useRef(new Set<string>());
  const handleDeleteTask = async (taskId: string) => {
    if (asking.current.has(taskId) || deleting.current.has(taskId)) return;
    asking.current.add(taskId);
    const task = tasks.find((t) => t.id === taskId) ?? (selectedTask?.id === taskId ? selectedTask : null);
    // Read now: someone may have added one since the list was read.
    const detail = await api.fetch(`/api/tasks/${taskId}`, { once: true }).then((res) => (res.ok ? res.json() : null)).catch(() => null) as { subtasks?: Array<{ title: string }> } | null;
    asking.current.delete(taskId);
    setPendingDelete({ id: taskId, title: task?.title ?? '', subtasks: detail?.subtasks?.map((subtask) => subtask.title) ?? task?.subtask_count ?? 0 });
  };

  const runPendingDelete = async () => {
    if (!pendingDelete) return;
    const taskId = pendingDelete.id;
    setPendingDelete(null);
    if (deleting.current.has(taskId)) return;
    deleting.current.add(taskId);
    const res = await api.delete(`/api/tasks/${taskId}`).catch(() => null);
    if (!res?.ok) {
      deleting.current.delete(taskId);
      const reason = res ? taskRefusalText(res.status, await res.json().catch(() => null)) : 'Check your connection and try again.';
      toast({ message: `The task was not deleted. ${reason}`, tone: 'error', once: `task-delete:${taskId}` });
      return;
    }
    withdrawToast(`task-delete:${taskId}`);
    marks.deleted([taskId]);
    setTasks(prev => prev.filter(t => t.id !== taskId));
    if (selectedTask?.id === taskId) {
      setSelectedTask(null);
      // Its address would name a task that is not there any more.
      setQuery({ task: null });
      toast({ message: `${selectedTask.project_prefix}-${selectedTask.number} was deleted.` });
    }
  };

  const handleColumnAdd = (status: string) => {
    setQuickCreateStatus(status);
    setQuickCreateDueDate(undefined);
    setQuickCreateOpen(true);
  };

  const handleSelectProject = (project: Project) => {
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

  const importProjects = projects.filter(canAddTo);
  const canImport = canCreateProject || importProjects.length > 0;
  const importDialog = importOpen && canImport && (
    <TaskImportDialog
      projects={importProjects}
      projectId={!isMyTasksView && selectedProject && canAddTo(selectedProject) ? selectedProject.id : null}
      canCreateProject={canCreateProject}
      onClose={() => { setImportOpen(false); if (importMadeProject.current) window.location.reload(); }}
      onChanged={(projectId) => {
        if (!projects.some((project) => project.id === projectId)) importMadeProject.current = true;
        void loadTasks();
        void readLabels();
      }}
      onShow={(projectId) => {
        const address = `/tasks?project=${encodeURIComponent(projectId)}`;
        if (importMadeProject.current) { window.location.assign(address); return; }
        setImportOpen(false);
        if (!isMyTasksView && projectId === selectedProject?.id) return;
        setUserSelectedView(false);
        router.push(address);
      }}
    />
  );

  if (projects.length === 0 && !isMyTasksView) {
    return (
      <div className="relative h-full">
        {importDialog}
        {/* Guests can't create projects (the API refuses with 403): they see the projects they lead and those of their tasks. */}
        <EmptyState
          icon={<CheckSquare size={20} strokeWidth={1.5} aria-hidden="true" />}
          title={user?.role === 'guest' ? 'No projects shared with you yet' : 'Create a project to start tracking work'}
          description={user?.role === 'guest'
            ? "Guests can't create projects. Ask a member to assign you a task or make you the lead of a project."
            : 'Projects organize your tasks into manageable workstreams.'}
          action={user?.role === 'guest' ? undefined : { label: 'Create project', onClick: () => setCreateProjectOpen(true) }}
          second={canImport ? { label: 'Import tasks from CSV', onClick: () => setImportOpen(true) } : undefined}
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

  const personName = personId && orgMembers.find((member) => member.id === personId)?.name;
  const personTitle = personName ? `${personName}’s tasks` : 'Tasks of one person';
  const total = paged && tablePage.serverBacked ? tablePage.total : filteredTasks.length;
  const filtered = filters.assigneeIds.length + filters.priorities.length + filters.status.length + filters.labels.length > 0
    || Boolean(filters.projectId || filters.dueDate || filters.dateFrom || filters.dateTo);
  // No project is open: the address names none that can be, or an open task belongs to one that is not in the list.
  const noProject = !isMyTasksView && !selectedProject && (linkProblem !== null || selectedTask !== null);
  const retryLink = () => { projectsAsked.current = null; setLinkNotice(null); setLinkAttempt((attempt) => attempt + 1); };
  const personRefused = taskLoad === 'error' && personId !== null && refusedPerson === personId;
  const note = noProject || personRefused ? '' : taskLoad === 'error' ? 'Tasks could not load'
    : taskLoad === 'loading' ? 'Loading tasks'
      : `${taskCountNote(filteredTasks, total, undefined, Boolean(filters.dateFrom || filters.dateTo))}${filtered ? ', filtered' : ''}`;
  const hasProjectMenu = canSaveTemplate || (isMobile && canApplyTemplate);
  // On a phone the header has room for the icon alone, and beside the project's menu for none: it is in that menu there.
  const importInMenu = isMobile && hasProjectMenu;
  const importButton = (
    <button type="button" onClick={() => setImportOpen(true)} aria-label="Import CSV" title="Import CSV" className="deft-btn deft-btn-secondary flex-shrink-0">
      <FileUp size={15} aria-hidden="true" className="md:hidden" />
      <span className="max-md:hidden">Import CSV</span>
    </button>
  );
  const openQuickCreate = () => {
    setQuickCreateStatus(undefined);
    setQuickCreateDueDate(undefined);
    setQuickCreateOpen(true);
  };
  const openTemplatePicker = () => {
    if (canApplyTemplate && currentTemplatePickerScope) setTemplatePickerScope(currentTemplatePickerScope);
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
              <h1 className="deft-page-title flex items-center text-[var(--on-surface)] [@media(pointer:coarse)]:min-h-12">{personId ? <span className="truncate" title={personTitle}>{personTitle}</span> : 'My Tasks'}</h1>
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
                {projects.map((project) => { const mark = projectHealth.get(project.id); return (
                  <button
                    key={project.id}
                    type="button"
                    aria-current={selectedProject?.id === project.id ? 'true' : undefined}
                    onClick={() => handleSelectProject(project)}
                    className={`deft-menu-item mx-1 flex min-h-9 w-[calc(100%-0.5rem)] items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px] ${selectedProject?.id === project.id ? 'bg-[var(--bg-active)] font-semibold' : ''}`}
                  >
                    <span aria-hidden="true" className="h-3 w-3 flex-shrink-0 rounded-[4px]" style={{ background: project.color || 'var(--outline)' }} />
                    <span className="min-w-0 flex-1 truncate" title={project.name}>{project.name}</span>
                    {mark && <ProjectHealthPill health={mark.health} since={mark.created_at} short />}
                    <span className="deft-key text-[var(--outline)]">{project.prefix}</span>
                  </button>
                ); })}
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

          {isMyTasksView && !personId && canImport && importButton}
          {!isMyTasksView && (
            <div className="flex flex-shrink-0 items-center gap-2 pt-0.5">
              {canApplyTemplate && (
                <button type="button" onClick={openTemplatePicker} className="deft-btn deft-btn-secondary max-md:hidden">
                  Templates
                </button>
              )}
              {canImport && canAddTasks && !importInMenu && importButton}
              {canAddTasks && <button type="button" disabled={noProject} onClick={() => setPasteProjectId(selectedProject?.id ?? null)} className="deft-btn deft-btn-secondary max-md:hidden">Paste tasks</button>}
              {canAddTasks && <button type="button" disabled={noProject} onClick={openQuickCreate} className="deft-btn deft-btn-primary">
                <Plus size={15} aria-hidden="true" />
                New task
              </button>}
              {hasProjectMenu && (
                <OverflowMenu label="Project actions" items={[
                  ...(importInMenu && canImport && canAddTasks ? [{ label: 'Import CSV', icon: <FileUp size={15} aria-hidden="true" />, onClick: () => setImportOpen(true) }] : []),
                  ...(isMobile && canApplyTemplate ? [{ label: 'Apply a template', icon: <LayoutTemplate size={15} aria-hidden="true" />, onClick: openTemplatePicker }] : []),
                  ...(canSaveTemplate ? [{ label: 'Save as template', icon: <FileStack size={15} aria-hidden="true" />, onClick: () => setSaveTemplateOpen(true) }] : []),
                ]} />
              )}
            </div>
          )}
        </header>

        {selectedProject && !isMyTasksView && (
          <ProjectUpdateLine key={selectedProject.id} sessionScope={sessionCacheScope} projectId={selectedProject.id}
            openList={searchParams.get('updates') === 'open'} onListClosed={() => { if (searchParams.has('updates')) setQuery({ updates: null }); }} />
        )}

        {/* Views and filters */}
        <TaskFilters
          filters={filters}
          onChange={handleFiltersChange}
          projects={isMyTasksView ? projects : undefined}
          statuses={resolvedConfig?.statuses}
          priorityVocab={resolvedConfig?.priority_vocab}
          viewConfig={currentViewConfig}
          onApplyViewConfig={handleApplyViewConfig}
          viewSwitcher={
            <div className="flex min-w-0 items-center gap-1.5">
              <TaskViewPills options={primaryViewOptions} view={view} docsView={docsView} docsOffered={docsTabOffered}
                onSelect={(value) => { setQuery(taskViewPatch(isMyTasksView, value)); setUserSelectedView(true); }} />
              <HoursLink />
            </div>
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
                    setQuery(taskViewPatch(isMyTasksView, option.value));
                    setUserSelectedView(true);
                  },
                })), ...(docsTabOffered ? [{
                  label: 'Docs',
                  icon: <FileText size={14} />,
                  onSelect: () => {
                    setQuery({ view: 'docs' });
                    setUserSelectedView(true);
                  },
                }] : []), ...(user && user.role !== 'guest' ? [{
                  label: 'Hours',
                  icon: <Clock size={14} />,
                  separatorBefore: true,
                  onSelect: () => router.push('/tasks/hours'),
                }] : [])]}
              />
            </>
          }
          exportButton={(isMyTasksView || (view === 'table' && selectedProject && !docsView)) && (
            <TaskExportButton params={() => taskTableParams({
              mine: isMyTasksView,
              personId,
              projectId: isMyTasksView ? filters.projectId : selectedProject?.id ?? null,
              filters,
              // My Tasks is shown by project, and so is its file. In each, its table has an order; the other views have none.
              layout: isMyTasksView ? { sort: view === 'table' ? sortInProjects(layoutConfig) : [], groupBy: { field: 'project', direction: 'asc' } } : layoutConfig,
            })} />
          )}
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
            <ProjectDocsTab sessionScope={sessionCacheScope} projectId={selectedProject.id} projectName={selectedProject.name} canLink={canAddTasks} />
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
          ) : personRefused ? (
            <div role="alert" className="h-full">
              <EmptyState
                icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />}
                title="These tasks are not available to you"
                description="Owners and admins can open the tasks of people in the workspace."
                action={{ label: 'Open My Tasks', onClick: () => router.push('/tasks?view=my') }}
              />
            </div>
          ) : taskLoad === 'error' ? (
            <div role="alert" className="h-full">
              <EmptyState
                icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />}
                title="Tasks could not load"
                description="Nothing is lost. Check your connection and try again."
                action={{ label: 'Retry', onClick: () => { changeList(() => ({ load: 'loading' })); void loadTasks(); } }}
              />
            </div>
          ) : listWaits || (taskLoad === 'loading' && tasks.length === 0) ? (
            // Before the first answer there is nothing to count: no column says 0, and no list says it is empty.
            <div className="h-full" aria-busy="true"><TasksLoading board={view === 'board'} /></div>
          ) : isMyTasksView && (view === 'board' || view === 'table' || groupedByProject.length === 0) ? (
            /* My Tasks: grouped by project, but for its timeline and calendar, which are one for all */
            <div className="h-full overflow-y-auto">
              {groupedByProject.length === 0 && taskLoad === 'ready' && (
                <EmptyState
                  icon={<CheckSquare size={20} strokeWidth={1.5} aria-hidden="true" />}
                  title={filtered ? 'No tasks match these filters' : personId ? 'No tasks you can see' : 'No tasks assigned to you'}
                  description={filtered ? 'Take a filter off to see more.' : personId ? 'Tasks assigned to this person show up here.' : 'Tasks from every project show up here once they are yours.'}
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
            /* One canonical renderer per task view */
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
                tasks={isMyTasksView ? filteredTasks.map(withAssignee) : filteredTasks}
                projectPrefix={selectedProject?.prefix || ''}
                hidePrefixIds={resolvedConfig?.hide_prefix_ids}
                onTaskClick={handleTaskClick}
                onAddOnDate={selectedProject && canAddTasks ? (iso) => {
                  setQuickCreateStatus(undefined);
                  setQuickCreateDueDate(iso);
                  setQuickCreateOpen(true);
                } : undefined}
                onTaskReschedule={(taskId, dueDate) => handleTaskPatch(taskId, { due_date: dueDate })}
              />
            ) : (
              view === 'timeline' && (selectedProject || isMyTasksView) && (
                <Suspense fallback={<div role="status" aria-label="Loading the timeline" className="flex items-center justify-center py-12 text-[var(--outline)]"><Loader2 size={20} className="animate-spin" aria-hidden="true" /></div>}>
                  <TaskTimeline
                    tasks={filteredTasks}
                    onTaskClick={(taskId) => {
                      const task = filteredTasks.find((candidate) => candidate.id === taskId);
                      if (task) handleTaskClick(task);
                    }}
                    onTaskPatch={handleTaskPatch}
                    projectPrefix={selectedProject?.prefix || ''}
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
          onShown={taskFirst ? handleTaskShown : undefined}
          onClose={closeTaskDetail}
          onUpdated={handleTaskUpdated}
          onDuplicate={handleDuplicate}
          canAddTasks={canAddTo(projects.find((project) => project.id === selectedTask.project_id))}
          onDelete={handleDeleteTask}
          deletedHere={(id) => deleting.current.has(id)}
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

      {saveTemplateOpen && canSaveTemplate && selectedProject && (
        <SaveTemplateDialog
          key={currentTemplatePickerScope ?? selectedProject.id}
          project={selectedProject}
          onClose={() => setSaveTemplateOpen(false)}
        />
      )}

      {templatePickerOpen && selectedProject && templatePickerScope && (
        <TemplatePickerModal
          key={templatePickerScope}
          projectId={selectedProject.id}
          onClose={() => setTemplatePickerScope(null)}
          onApplied={() => {
            setTemplatePickerScope(null);
            void loadTasks();
            void readLabels();
          }}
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

      {importDialog}

      {settingsProject && <ProjectSettingsModal project={settingsProject} onClose={() => setSettingsProject(null)} />}

      {pasteOpen && selectedProject && pasteKey !== null && (
        <AppDialog
          open
          onClose={closePaste}
          title="Paste task titles"
          description={`One title per line. Each line becomes a task, in this order, up to ${PASTE_LIMIT} at once.`}
          width={520}
          footer={
            <div className="flex items-center justify-between gap-3">
              {pasteBox.running ? (
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                  <span role="progressbar" aria-label="Creating tasks" aria-valuemin={0} aria-valuemax={pasteBox.running.total} aria-valuenow={pasteBox.running.done}
                    className="h-1.5 min-w-8 max-w-40 flex-1 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
                    <span className="block h-full bg-[var(--accent-fill)]" style={{ width: `${(pasteBox.running.done / pasteBox.running.total) * 100}%` }} />
                  </span>
                  <span className="deft-num text-[12px] text-[var(--outline)]">{pasteBox.running.done} of {pasteBox.running.total}</span>
                  {pasteBox.running.waiting !== null && <span className="deft-num text-[12px] text-[var(--outline)]">Too many requests. Goes on in {pasteBox.running.waiting} s.</span>}
                </span>
              ) : (
                <span className="deft-num text-[12px] text-[var(--outline)]" aria-live="polite">
                  {pastedTaskTitles.length} task{pastedTaskTitles.length === 1 ? '' : 's'}
                </span>
              )}
              <div className="flex gap-2">
                <button type="button" onClick={pasteBox.running ? closePaste : cancelPaste} className="deft-btn deft-btn-secondary">{pasteBox.running ? 'Close' : 'Cancel'}</button>
                <button type="button" disabled={pastedTaskTitles.length === 0 || pasteTooMany || pasteBox.running !== null} aria-busy={pasteBox.running !== null || undefined} onClick={() => void createPastedTasks(pasteKey, selectedProject, toast)} className="deft-btn deft-btn-primary">
                  {pasteBox.running ? 'Creating...' : pasteTooMany ? 'Create' : `Create ${pastedTaskTitles.length}`}
                </button>
              </div>
            </div>
          }
        >
          <textarea
            autoFocus
            value={pasteBox.text}
            readOnly={pasteBox.running !== null}
            onChange={(event) => setPasteText(pasteKey, event.target.value)}
            placeholder={'Confirm sample count\nDraft buyer update\nSchedule launch review'}
            aria-label="Task titles, one on each line"
            aria-invalid={pasteTooMany || undefined}
            className="deft-input h-40 resize-y"
          />
          {pasteTooMany && (
            <p role="alert" className="mt-2 text-[13px] leading-5 text-[var(--danger)]">
              {pastedTaskTitles.length - PASTE_LIMIT} line{pastedTaskTitles.length - PASTE_LIMIT === 1 ? '' : 's'} over the limit of {PASTE_LIMIT} tasks.
            </p>
          )}
          {pasteBox.problem && <p role="alert" className="mt-2 text-[13px] leading-5 text-[var(--danger)] [overflow-wrap:anywhere]">{pasteBox.problem}</p>}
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
          message={[
            ...(pendingDelete.title ? [`"${pendingDelete.title}" will be deleted for everyone.`] : []),
            ...((typeof pendingDelete.subtasks === 'number' ? pendingDelete.subtasks : pendingDelete.subtasks.length) > 0 ? [`Its ${keptSubtasks(pendingDelete.subtasks)}`] : []),
            'This cannot be undone.',
          ].join(' ')}
          confirmLabel="Delete task"
          danger
          onConfirm={() => void runPendingDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}
