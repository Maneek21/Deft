'use client';

// A live view of tasks inside a document (drives S4): the editor's view of
// @deft/doc-schema's `taskView` node.
//
// - The node stores only its settings (`config`, TaskViewConfigV1 from
//   @deft/shared). Rows are read for each viewer from
//   POST /api/task-views/rows and never written into the document, so
//   someone who can open the document but not a task never sees its title.
// - A project or label the viewer can't see answers no rows: the view says
//   there are no tasks to show, and never names the project.
// - Status and assignee change through the task routes (PATCH /api/tasks/:id)
//   and their permissions. A refused change leaves that row read-only.
//   People are named through the viewer's members list (the people rule).
// - Task events carry ids only. Any task event the viewer receives reads the
//   rows again (a task may have joined the view as well as changed), through
//   one coalesced, single-flight refresh. A viewer who loses access to a task
//   gets no event, so the rows are also read again every minute while the
//   page is visible, and on focus and reconnect (lib/task-view-refresh.ts).
// - Rows, refusals and read-only marks show only under the session scope
//   that produced them; nothing shows while there is no scope.
// - The settings (project, filters, sort, columns, how many) change the node
//   only while the editor is editable.
// - At phone width the secondary columns are dropped; only the title and
//   status stay in the row.

import { useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { TaskView } from '@deft/doc-schema/nodes/task-view';
import {
  DEFAULT_TASK_VIEW_CONFIG,
  TASK_VIEW_COLUMNS,
  TASK_VIEW_PRIORITIES,
  TASK_VIEW_SORT_FIELDS,
  TASK_VIEW_STATUSES,
  TaskViewConfigV1Schema,
  type TaskViewConfigV1 as DocumentTaskViewConfig,
  type TaskViewRow,
} from '@deft/shared/task-view-config';
import { api } from '@/lib/api';
import { askForAccess } from '@/lib/agent-access';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { onProjectChange } from '@/lib/project-changes';
import { readProjectList, useProjectList } from '@/lib/project-list';
import { getSocket } from '@/lib/socket';
import {
  TASK_VIEW_REFRESH_EVENTS, TASK_VIEW_REFRESH_MS, createSingleFlightRefetch, rowsForScope, taskViewAssigneeLabel, taskViewRefreshesOn,
  type ScopedRows,
} from '@/lib/task-view-refresh';
import { changeShownTask } from '@/lib/change-task';
import { changedMeanwhileText } from '@/lib/task-change';
import { chosenNow, taskChangeSent, tasksRead } from '@/lib/task-saves';
import { taskOnlyMoved, type TaskEventPayload } from '@/lib/task-event-refetch';
import { statusLabel } from '@/lib/task-status-labels';
import { priorityVisual } from '@/lib/task-visuals';
import { RecordKey } from '@/components/record-key';
import { StatusMark } from '@/components/status-mark';
import { MenuSelect, type MenuSelectOption } from '@/components/controls/menu-select';
import { Checkbox } from '@/components/controls/checkbox';
import { Callout } from '@/components/controls/callout';
import { fetchScopedJson, membersKey, type SessionScope } from './document-keys';

type Column = DocumentTaskViewConfig['columns'][number];
type Status = (typeof TASK_VIEW_STATUSES)[number];
type Member = { id: string; name: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null };
type Project = { id: string; name: string };
type Label = { id: string; name: string };

const COLUMN_LABELS: Record<Column, string> = {
  status: 'Status', assignee: 'Assignee', priority: 'Priority', due_date: 'Due date', project: 'Project',
};
const PRIORITY_WORDS: Record<string, string> = { p0: 'Urgent', p1: 'High', p2: 'Medium', p3: 'Low' };
const SORT_LABELS: Record<DocumentTaskViewConfig['sort']['by'], string> = {
  priority: 'Priority', due_date: 'Due date', updated_at: 'Last updated', status: 'Status',
};
const LIMITS = [5, 10, 20, 30, 50] as const;
const UNASSIGNED = '__unassigned';
const HIDDEN_ASSIGNEE = '__hidden';
const ANY = '__any';
const ME = 'me';

/** The node's settings, or the defaults when they're missing or can't be read. */
export function taskViewConfigOf(value: unknown): DocumentTaskViewConfig {
  const parsed = TaskViewConfigV1Schema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_TASK_VIEW_CONFIG;
}

const rowsKey = (scope: SessionScope, config: DocumentTaskViewConfig) =>
  scope ? ['task-view-rows', scope, JSON.stringify(config)] as const : null;

/** When the read of these rows began, among the changes sent from this page. */
const readBegan = new WeakMap<object, number>();

/** The rows for a key, tagged with the session scope that fetched them (rowsForScope shows them only under it). */
async function fetchRows([, scope, config]: readonly [string, string, string]): Promise<ScopedRows<TaskViewRow>> {
  const began = taskChangeSent();
  const res = await api.post('/api/task-views/rows', { config: JSON.parse(config) as unknown });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  const body = await res.json() as { rows?: TaskViewRow[] };
  const read = { scope, rows: Array.isArray(body.rows) ? body.rows : [] };
  readBegan.set(read, began);
  return read;
}

function formatDue(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function toggled<T>(list: readonly T[] | undefined, value: T, on: boolean): T[] {
  const current = list ?? [];
  return on ? [...new Set([...current, value])] : current.filter((item) => item !== value);
}

function TaskViewSettings({ config, onChange, scope, labels, members }: {
  config: DocumentTaskViewConfig; onChange: (next: DocumentTaskViewConfig) => void;
  scope: SessionScope; labels: Label[]; members: Member[];
}) {
  // The list that the side menu shows. After a change of one, or a lost connection, it is read again once for both.
  const projects: Project[] = useProjectList(scope).projects ?? [];
  useEffect(() => onProjectChange(() => { readProjectList(scope).catch(() => {}); }), [scope]);
  const projectOptions: MenuSelectOption<string>[] = [{ value: ANY, label: 'All projects' },
    ...projects.map((project) => ({ value: project.id, label: project.name }))];
  // A project the viewer can't see stays chosen, but is not named.
  if (config.project_id && !projects.some((project) => project.id === config.project_id)) {
    projectOptions.push({ value: config.project_id, label: 'A project you can’t see' });
  }
  const assignee = config.filters.assignee ?? ANY;
  const assigneeOptions: MenuSelectOption<string>[] = [{ value: ANY, label: 'Anyone' }, { value: ME, label: 'Me' },
    ...members.filter((member) => member.name).map((member) => ({ value: member.id, label: member.name! }))];
  if (assignee !== ANY && assignee !== ME && !members.some((member) => member.id === assignee)) {
    assigneeOptions.push({ value: assignee, label: 'Someone you can’t see' });
  }
  const filters = (patch: Partial<DocumentTaskViewConfig['filters']>) => {
    const next = { ...config.filters, ...patch };
    for (const key of ['status', 'priority', 'label_ids'] as const) if (next[key] && next[key]!.length === 0) delete next[key];
    onChange({ ...config, filters: next });
  };
  return (
    <div className="mt-2 flex flex-col gap-3 rounded-lg border p-3 text-[13px]" style={{ borderColor: 'var(--ghost-border)', background: 'var(--surface-container-low)' }}>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span style={{ color: 'var(--on-surface-variant)' }}>Project</span>
          <MenuSelect ariaLabel="Project" size="sm" value={config.project_id ?? ANY} options={projectOptions}
            onChange={(value) => onChange({ ...config, project_id: value === ANY ? null : value })} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span style={{ color: 'var(--on-surface-variant)' }}>Assigned to</span>
          <MenuSelect ariaLabel="Assigned to" size="sm" value={assignee} options={assigneeOptions}
            onChange={(value) => filters({ assignee: value === ANY ? null : value })} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span style={{ color: 'var(--on-surface-variant)' }}>Sort by</span>
          <MenuSelect ariaLabel="Sort by" size="sm" value={config.sort.by}
            options={TASK_VIEW_SORT_FIELDS.map((by) => ({ value: by, label: SORT_LABELS[by] }))}
            onChange={(by) => onChange({ ...config, sort: { ...config.sort, by } })} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span style={{ color: 'var(--on-surface-variant)' }}>Order</span>
          <MenuSelect ariaLabel="Order" size="sm" value={config.sort.dir}
            options={[{ value: 'asc', label: config.sort.by === 'priority' ? 'Most urgent first' : 'Earliest first' },
              { value: 'desc', label: config.sort.by === 'priority' ? 'Least urgent first' : 'Latest first' }]}
            onChange={(dir) => onChange({ ...config, sort: { ...config.sort, dir } })} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span style={{ color: 'var(--on-surface-variant)' }}>Show up to</span>
          <MenuSelect ariaLabel="Show up to" size="sm" value={String(config.limit)}
            options={[...new Set([...LIMITS, config.limit])].sort((a, b) => a - b).map((limit) => ({ value: String(limit), label: `${limit} tasks` }))}
            onChange={(value) => onChange({ ...config, limit: Number(value) })} />
        </div>
      </div>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1" style={{ color: 'var(--on-surface-variant)' }}>Status (none chosen shows every status)</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {TASK_VIEW_STATUSES.map((status) => (
            <Checkbox key={status} label={statusLabel(status)} checked={config.filters.status?.includes(status) ?? false}
              onChange={(on) => filters({ status: toggled(config.filters.status, status, on) })} />
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1" style={{ color: 'var(--on-surface-variant)' }}>Priority (none chosen shows every priority)</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {TASK_VIEW_PRIORITIES.map((priority) => (
            <Checkbox key={priority} label={`${priorityVisual(priority).label}, ${PRIORITY_WORDS[priority]}`} checked={config.filters.priority?.includes(priority) ?? false}
              onChange={(on) => filters({ priority: toggled(config.filters.priority, priority, on) })} />
          ))}
        </div>
      </fieldset>
      {labels.length > 0 && (
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1" style={{ color: 'var(--on-surface-variant)' }}>Labels (a task with any chosen label shows)</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {labels.map((label) => (
              <Checkbox key={label.id} label={label.name} checked={config.filters.label_ids?.includes(label.id) ?? false}
                onChange={(on) => filters({ label_ids: toggled(config.filters.label_ids, label.id, on) })} />
            ))}
          </div>
        </fieldset>
      )}
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1" style={{ color: 'var(--on-surface-variant)' }}>Columns</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {TASK_VIEW_COLUMNS.map((column) => (
            <Checkbox key={column} label={COLUMN_LABELS[column]} checked={config.columns.includes(column)}
              onChange={(on) => onChange({ ...config, columns: TASK_VIEW_COLUMNS.filter((c) => (c === column ? on : config.columns.includes(c))) })} />
          ))}
        </div>
      </fieldset>
    </div>
  );
}

/** A row on paper: one line, in the columns, sizes and words it has always had there. */
const PAPER = {
  row: 'print:flex print:min-h-[40px] print:items-center print:gap-2 print:border-[var(--outline-variant)] print:px-2 sm:print:gap-3',
  key: 'print:w-[72px] print:bg-transparent! print:p-0! print:text-[0.75rem]! print:leading-[inherit]! print:font-normal! print:[font-family:inherit]!',
  status: 'print:text-[0.78125rem] print:[color:inherit]! print:[&>svg]:hidden',
  cell: 'print:flex print:shrink-0 print:items-center print:text-[0.78125rem]',
} as const;

function TaskViewRowItem({ row, columns, members, readOnly, onStatus, onAssignee }: {
  row: TaskViewRow; columns: readonly Column[]; members: Member[]; readOnly: boolean;
  onStatus: (row: TaskViewRow, status: Status) => void; onAssignee: (row: TaskViewRow, assigneeId: string | null) => void;
}) {
  // A choice that is on its way shows already, so that the one before it can be picked again.
  const status = (chosenNow(row.id, 'status')?.value ?? row.status) as Status;
  const chosenAssignee = chosenNow(row.id, 'assignee_id') as { value: string | null } | undefined;
  const statusOptions: MenuSelectOption<Status>[] = [row.status, ...row.allowed_next_statuses]
    .filter((status, at, all) => all.indexOf(status) === at)
    .map((status) => ({ value: status, label: statusLabel(status) }));
  const assigneeOptions: MenuSelectOption<string>[] = [{ value: UNASSIGNED, label: 'Unassigned' },
    ...members.filter((member) => member.name).map((member) => ({ value: member.id, label: member.name!, disabled: Boolean(askForAccess(member)), description: askForAccess(member) }))];
  if (row.assignee && !members.some((member) => member.id === row.assignee!.id)) {
    assigneeOptions.push({ value: row.assignee.id, label: row.assignee.name });
  }
  // Someone the viewer may not see: "Assigned", never named.
  if (!row.assignee && row.assignee_hidden) assigneeOptions.push({ value: HIDDEN_ASSIGNEE, label: 'Assigned' });
  const show = (column: Column) => columns.includes(column);
  const priority = priorityVisual(row.priority);
  const due = formatDue(row.due_date);
  const facts = show('assignee') || show('priority') || show('project') || (show('due_date') && due !== '');
  const paperFacts = facts || show('due_date');
  return (
    // Two lines: what the task is and where it stands, then its other columns, which the reading width has no room for beside the title.
    // The list stands in the editor, whose own lists have a bullet, a margin and an indent: none of them here.
    // On touch the whole row opens the task (deft-row-link), and its menus sit above that.
    // On paper both lines dissolve into one row of columns in their order there: status, assignee, priority, due date, project.
    <li className={`relative min-w-0 not-print:[&&]:my-0! border-t border-[var(--ghost-border)] px-3 py-1 first:border-t-0 pointer-coarse:min-h-11 max-[720px]:min-h-11 ${PAPER.row}`}>
      <div className="flex min-h-[32px] min-w-0 items-center gap-2 print:contents">
        <RecordKey value={row.key} className={`hidden sm:inline-block print:inline-block ${PAPER.key}`} />
        <Link href={`/tasks?task=${encodeURIComponent(row.id)}`} className="deft-row-link min-w-0 flex-1 truncate text-[14px] leading-5 hover:underline print:text-[0.84375rem] print:leading-[inherit]" style={{ color: 'var(--on-surface)' }}>
          {row.title}
        </Link>
        {show('status') && (
          <span className="relative z-[1] shrink-0 text-[13px] print:order-1 print:[font-size:inherit] print:text-[var(--on-surface-variant)]">
            {readOnly || statusOptions.length < 2
              ? <StatusMark status={row.status} label className={PAPER.status} />
              : <MenuSelect ariaLabel={`Status of ${row.key}`} size="sm" variant="flat" value={status} options={statusOptions}
                  onChange={(status) => onStatus(row, status)} renderValue={() => <StatusMark status={status} label className={PAPER.status} />} />}
          </span>
        )}
      </div>
      {paperFacts && (
        <div className={`hidden min-w-0 flex-wrap items-center gap-x-3 text-[12px] leading-4 print:contents print:leading-[inherit] ${facts ? 'sm:flex' : ''}`} style={{ color: 'var(--on-surface-variant)' }}>
          {show('priority') && (
            <>
              <span title={PRIORITY_WORDS[row.priority]} className="shrink-0 rounded-sm px-[5px] py-px text-[11px] font-semibold print:hidden"
                style={{ background: priority.bg, color: priority.fg }}>{priority.label}</span>
              <span className={`hidden print:order-3 print:w-16 ${PAPER.cell}`}>{PRIORITY_WORDS[row.priority] ?? row.priority}</span>
            </>
          )}
          {show('due_date') && <span title="Due date" className={`deft-num shrink-0 print:order-4 print:[font-variant-numeric:normal]! print:w-16 ${due ? '' : 'hidden'} ${PAPER.cell}`}>{due}</span>}
          {show('project') && <span title={row.project.name} className={`min-w-0 max-w-[200px] truncate print:order-5 print:w-[120px] ${PAPER.cell}`}>{row.project.name}</span>}
          {show('assignee') && (
            <span className={`relative z-[1] min-w-0 print:order-2 print:w-[140px] ${PAPER.cell}`}>
              {readOnly
                ? <span className="block truncate">{taskViewAssigneeLabel(row)}</span>
                : <MenuSelect ariaLabel={`Assignee of ${row.key}`} size="sm" variant="flat"
                    value={chosenAssignee ? chosenAssignee.value ?? UNASSIGNED : row.assignee?.id ?? (row.assignee_hidden ? HIDDEN_ASSIGNEE : UNASSIGNED)} options={assigneeOptions}
                    renderValue={(option) => <span className="block max-w-[160px] truncate">{option?.label}</span>}
                    onChange={(value) => { if (value !== HIDDEN_ASSIGNEE) onAssignee(row, value === UNASSIGNED ? null : value); }} />}
            </span>
          )}
        </div>
      )}
    </li>
  );
}

function TaskViewNodeView({ node, editor, updateAttributes }: NodeViewProps) {
  const { sessionCacheScope: scope } = useAuth();
  const config = useMemo(() => taskViewConfigOf(node.attrs.config), [node.attrs.config]);
  // No keepPreviousData: rows never carry over to another key, and so never to another scope.
  const rows = useSWR(rowsKey(scope, config), fetchRows, {
    refreshInterval: TASK_VIEW_REFRESH_MS, refreshWhenHidden: false, revalidateOnFocus: true, revalidateOnReconnect: true,
    onSuccess: (read) => tasksRead(read.rows.map((row) => row.id), readBegan.get(read) ?? 0),
  });
  const shown = rowsForScope(rows.data, scope);
  const members = useSWR<Member[]>(membersKey(scope), fetchScopedJson, { revalidateOnFocus: false });
  const [editing, setEditing] = useState(false);
  // Kept with the scope they came from, and shown only under it.
  const [readOnly, setReadOnly] = useState<{ scope: string; ids: ReadonlySet<string> } | null>(null);
  const [problemState, setProblemState] = useState<{ scope: string; text: string } | null>(null);
  const readOnlyIds = readOnly && readOnly.scope === scope ? readOnly.ids : null;
  const problem = problemState && problemState.scope === scope ? problemState.text : null;
  const setProblem = useCallback((text: string | null) => {
    setProblemState(text && scope ? { scope, text } : null);
  }, [scope]);
  const [editable, setEditable] = useState(editor.isEditable);
  const labels = useSWR<Label[]>(editing && scope ? sessionSWRKey(scope, '/api/tasks/labels') : null, fetchScopedJson, { revalidateOnFocus: false });
  const memberList = Array.isArray(members.data) ? members.data : [];
  const revalidate = rows.mutate;

  useEffect(() => {
    const update = () => setEditable(editor.isEditable);
    editor.on('update', update);
    editor.on('transaction', update);
    return () => { editor.off('update', update); editor.off('transaction', update); };
  }, [editor]);

  // Any task event but a move on the board may change which tasks belong here: one coalesced, single-flight refresh,
  // whatever task it names.
  useEffect(() => {
    if (!scope) return;
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);
    const refetch = createSingleFlightRefetch(() => revalidate());
    const handlers = TASK_VIEW_REFRESH_EVENTS.map((event) => {
      const handler = (payload?: TaskEventPayload) => { if (taskViewRefreshesOn(event) && !taskOnlyMoved(payload)) refetch.schedule(); };
      socket.on(event, handler);
      return [event, handler] as const;
    });
    return () => {
      refetch.cancel();
      for (const [event, handler] of handlers) socket.off(event, handler);
    };
  }, [scope, revalidate]);

  const [, redraw] = useReducer((count: number) => count + 1, 0);
  /** `shown`: the value as the person saw it, unless it may not be named to them. `words`: a value as it is read. */
  const change = useCallback((row: TaskViewRow, field: 'status' | 'assignee_id', value: string | null, shown: string | null | undefined, name: string, words: (value: string) => string, failure: string) => {
    setProblem(null);
    void changeShownTask(row.id, { [field]: value }, shown === undefined ? undefined : { [field]: shown }, ({ row: saved, refusal }) => {
      const notice = (saved?.agent_dispatch_notice as { message?: unknown } | undefined)?.message;
      if (typeof notice === 'string') setProblem(notice);
      if (refusal?.status === 403 || refusal?.status === 404) {
        if (scope) setReadOnly((current) => ({ scope, ids: new Set([...(current && current.scope === scope ? current.ids : []), row.id]) }));
        setProblem(`You can’t change ${row.key}.`);
      } else if (refusal?.current) {
        const now = refusal.current[field];
        setProblem(changedMeanwhileText(name, now ? words(String(now)) : null, value === null ? null : words(value)));
      } else if (refusal?.status === 0) {
        setProblem('Could not reach the server. Check your connection and try again.');
      } else if (refusal) {
        setProblem(refusal.error?.trim() ? refusal.error : failure);
      }
      // What was chosen stays on the screen until the rows are read again.
      void revalidate().catch(() => undefined).then(redraw);
    });
    redraw();
  }, [revalidate, scope, setProblem]);

  const onStatus = useCallback((row: TaskViewRow, status: Status) => {
    change(row, 'status', status, row.status, 'Status', statusLabel, `Couldn’t change the status of ${row.key}.`);
  }, [change]);
  const onAssignee = useCallback((row: TaskViewRow, assigneeId: string | null) => {
    const nameOf = (id: string) => (Array.isArray(members.data) ? members.data : []).find((member) => member.id === id)?.name || 'someone else';
    change(row, 'assignee_id', assigneeId, row.assignee_hidden ? undefined : row.assignee?.id ?? null, 'Assignee', nameOf, `Couldn’t change who ${row.key} is assigned to.`);
  }, [change, members.data]);
  const onConfig = useCallback((next: DocumentTaskViewConfig) => {
    const parsed = TaskViewConfigV1Schema.safeParse(next);
    if (parsed.success && editor.isEditable) updateAttributes({ config: parsed.data });
  }, [editor, updateAttributes]);

  const list = shown ?? [];
  return (
    <NodeViewWrapper className="my-3 min-w-0 max-w-full" data-task-view="" contentEditable={false}>
      <div className="min-w-0 rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container)] print:rounded-[0.75rem] print:border-[var(--outline-variant)] print:bg-[var(--surface)]">
        <div className="flex min-h-[40px] items-center justify-between gap-2 px-3 py-1">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Tasks</span>
          {editable && (
            <button type="button" data-print-hide="" className="deft-btn deft-btn-ghost deft-btn-sm print:hidden"
              aria-expanded={editing} onClick={() => setEditing((open) => !open)}>
              {editing ? 'Done' : 'Edit view'}
            </button>
          )}
        </div>
        {editing && editable && (
          <div data-print-hide="" className="px-3 pb-3 print:hidden">
            <TaskViewSettings config={config} onChange={onConfig} members={memberList}
              scope={scope} labels={Array.isArray(labels.data) ? labels.data : []} />
          </div>
        )}
        {problem && <div className="px-3 pb-2"><Callout tone="warn" onClose={() => setProblem(null)} closeLabel="Dismiss">{problem}</Callout></div>}
        {rows.error && shown === undefined && scope ? (
          <div className="px-3 pb-3">
            <Callout tone="error" action={<button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void revalidate(); }}>Try again</button>}>
              These tasks couldn’t be loaded.
            </Callout>
          </div>
        ) : shown === undefined ? (
          <p role="status" className="px-3 pb-3 text-[13px] print:text-[0.78125rem]" style={{ color: 'var(--on-surface-variant)' }}>Loading tasks…</p>
        ) : list.length === 0 ? (
          <p className="px-3 pb-3 text-[13px] print:text-[0.78125rem]" style={{ color: 'var(--on-surface-variant)' }}>No tasks to show.</p>
        ) : (
          <ul className="min-w-0 list-none! border-t border-[var(--ghost-border)] not-print:[&&]:my-0! not-print:[&&]:pl-0! print:border-[var(--outline-variant)]">
            {list.map((row) => (
              <TaskViewRowItem key={row.id} row={row} columns={config.columns} members={memberList}
                readOnly={readOnlyIds?.has(row.id) ?? false} onStatus={onStatus} onAssignee={onAssignee} />
            ))}
          </ul>
        )}
      </div>
    </NodeViewWrapper>
  );
}

/** TaskView with the view above; same name (`taskView`), attributes and HTML. */
export const TaskViewWithView = TaskView.extend({
  addNodeView() {
    return ReactNodeViewRenderer(TaskViewNodeView);
  },
});
