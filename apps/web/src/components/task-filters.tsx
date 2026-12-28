'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { Bookmark, Check, ChevronDown, ChevronLeft, ChevronRight, Save, X } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { STATUS_LABELS, statusLabel } from '@/lib/task-status-labels';
import type { PriorityVocab, ResolvedStatus, CanonicalPriority } from '@/hooks/use-project-resolved-config';
import { priorityFullLabel } from '@/hooks/use-project-resolved-config';
import { AnchoredOverlay, AppBottomSheet } from '@/components/overlay-primitives';
import ConfirmDialog from '@/components/confirm-dialog';
import { useToast, withdrawToast } from '@/components/toast';
import { send } from '@/lib/settings-request';
import { Checkbox } from '@/components/controls/checkbox';
import { DateField } from '@/components/controls/date-field';
import { MenuSelect } from '@/components/controls/menu-select';
import { FocusFirst } from '@/components/focus-first';
import { PersonAvatar } from '@/components/person-avatar';
import { StatusMark } from '@/components/status-mark';
import {
  isTaskTableColumnVisible,
  moveTaskTableColumn,
  normalizeTaskViewConfig,
  setTaskTableColumnVisibility,
  setTaskTableColumnWidth,
  taskTableColumnConfig,
  TASK_COLUMN_WIDTH,
  TASK_TABLE_COLUMNS,
  type TaskViewConfigV1,
} from '@/lib/task-view-config';
import { PRIORITY_VISUALS } from '@/lib/task-visuals';

export type Filters = {
  assigneeIds: string[];
  priorities: string[];
  status: string[];
  labels: string[];
  dueDate: 'overdue' | 'today' | 'this_week' | null;
  dateFrom: string | null;
  dateTo: string | null;
  projectId: string | null;
};

type Props = {
  filters: Filters;
  onChange: (filters: Filters) => void;
  /** Offers a filter by project: only for a list across them. */
  projects?: { id: string; name: string; prefix: string; color: string | null }[];
  /** Resolved project vocabulary drives status chips and priority labels. */
  statuses?: ResolvedStatus[];
  priorityVocab?: PriorityVocab;
  viewConfig: TaskViewConfigV1;
  onApplyViewConfig: (config: TaskViewConfigV1) => void;
  /** The view tabs: on the left of the row above the filters. Not shown on a phone, which gets `viewMenu`. */
  viewSwitcher?: ReactNode;
  /** The phone's view menu: first in its one row. */
  viewMenu?: ReactNode;
  /** Controls beside Views. */
  tools?: ReactNode;
  /** Exports what the filters leave: beside `tools`, and on a phone at the end of the row. */
  exportButton?: ReactNode;
};

type Member = { id: string; name: string; email: string | null; avatar_url: string | null; kind?: string | null };
type Label = { id: string; name: string; color: string };
type SavedView = { id: string; name: string; config: unknown; user_id: string; is_shared: boolean };

const DEFAULT_STATUS_OPTIONS = (Object.keys(STATUS_LABELS) as (keyof typeof STATUS_LABELS)[]).map(value => ({
  value: value as string,
  label: statusLabel(value),
}));

const DUE_DATE_OPTIONS = [
  { value: 'overdue', label: 'Overdue' },
  { value: 'today', label: 'Due today' },
  { value: 'this_week', label: 'This week' },
];

const GROUP_OPTIONS = [
  { value: '', label: 'None' },
  { value: 'status', label: 'Status' },
  { value: 'priority', label: 'Priority' },
  { value: 'assignee', label: 'Assignee' },
  { value: 'due_date', label: 'Due date' },
  { value: 'project', label: 'Project' },
  { value: 'labels', label: 'First label' },
];

type LoadName = 'members' | 'labels' | 'views';
type OpenMenu = 'assignee' | 'priority' | 'status' | 'labels' | 'project' | 'dueDate' | 'views';

/** One filter: its pill, and its choices in a menu, or on a phone in a sheet. */
function FilterMenu({ name, label = name, icon, count = 0, active, open, isMobile, width = 240, align = 'start', onOpen, onClose, children }: {
  /** Names the menu, and the pill unless `label` differs. */
  name: string;
  label?: string;
  icon?: ReactNode;
  count?: number;
  active?: boolean;
  open: boolean;
  isMobile: boolean;
  width?: number;
  align?: 'start' | 'end';
  onOpen: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="deft-pill"
        data-active={active ? 'true' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={open ? onClose : onOpen}
      >
        {icon}
        {label}
        {count > 0 && <span className="deft-count">{count}</span>}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {isMobile ? (
        <AppBottomSheet open={open} onClose={onClose} title={name}>{children}</AppBottomSheet>
      ) : (
        <AnchoredOverlay open={open} onClose={onClose} anchorRef={anchor} width={width} align={align} ariaLabel={name}>
          <FocusFirst>{children}</FocusFirst>
        </AnchoredOverlay>
      )}
    </>
  );
}

/** One choice in a filter's menu: on or off. */
function Choice({ on, onToggle, single = false, children }: { on: boolean; onToggle: () => void; single?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      role={single ? 'radio' : 'checkbox'}
      aria-checked={on}
      onClick={onToggle}
      className="deft-menu-item mx-1 flex min-h-8 w-[calc(100%-0.5rem)] items-center gap-2 px-2 py-1.5 text-left text-[13px] leading-5"
    >
      <span
        aria-hidden="true"
        className={`flex h-4 w-4 flex-shrink-0 items-center justify-center border ${single ? 'rounded-full' : 'rounded-[5px]'}`}
        style={{ borderColor: on ? 'var(--primary-container)' : 'var(--input-border)', background: on ? 'var(--accent-fill)' : 'transparent' }}
      >
        {on && <Check size={11} strokeWidth={3} style={{ color: 'var(--on-primary-container)' }} />}
      </span>
      {children}
    </button>
  );
}

/** A filter that is on, with a button to take it off. */
function ActiveFilter({ name, onRemove, children }: { name: string; onRemove: () => void; children?: ReactNode }) {
  return (
    <span className="deft-chip max-w-[220px] !pr-1">
      {children}
      <span className="min-w-0 truncate">{name}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove filter: ${name}`}
        className="flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full text-[var(--outline)] hover:bg-[var(--surface-container-highest)] hover:text-[var(--on-surface)]"
      >
        <X size={11} aria-hidden="true" />
      </button>
    </span>
  );
}

const Dot = ({ color, square = false }: { color: string; square?: boolean }) => (
  <span aria-hidden="true" className={`flex-shrink-0 ${square ? 'h-3 w-3 rounded-[4px]' : 'h-2 w-2 rounded-full'}`} style={{ background: color }} />
);

const MenuNote = ({ children }: { children: ReactNode }) => <p className="px-3 py-2 text-[12px] leading-4 text-[var(--outline)]">{children}</p>;
const MenuSearch = ({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) => (
  <div className="px-2 pb-1.5 pt-0.5">
    <input value={value} onChange={(event) => onChange(event.target.value)} placeholder={label} aria-label={label} className="deft-input px-2.5 text-[13px]" />
  </div>
);
/** The width of a column: used when the typing ends (Enter, leaving the field or the menu), never on the way there. Escape drops it. */
function WidthField({ label, value, onCommit }: { label: string; value: number; onCommit: (width: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const leave = useRef(() => {});
  const finish = () => {
    if (draft === null) return;
    leave.current = () => {};
    setDraft(null);
    const width = Math.round(Number(draft));
    if (draft.trim() && Number.isFinite(width) && width !== value) onCommit(width);
  };
  useEffect(() => { leave.current = finish; });
  // A click outside closes the menu before the field is left.
  useEffect(() => () => leave.current(), []);
  return (
    <input
      type="number"
      min={TASK_COLUMN_WIDTH.min}
      max={TASK_COLUMN_WIDTH.max}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={finish}
      onKeyDown={(event) => { if (event.key === 'Enter') finish(); else if (event.key === 'Escape') leave.current = () => {}; }}
      aria-label={label}
      title={`${TASK_COLUMN_WIDTH.min} to ${TASK_COLUMN_WIDTH.max} pixels`}
      className="deft-input min-h-7 w-[68px] flex-none px-1.5 text-[12px]"
    />
  );
}
const Line = () => <div role="separator" className="my-1.5 h-px bg-[var(--outline-variant)]" />;

export function TaskFilters({ filters, onChange, projects, statuses, priorityVocab, viewConfig, onApplyViewConfig, viewSwitcher, viewMenu, exportButton, tools }: Props) {
  const { user, org } = useAuth();
  // Sharing a saved view is for owners and admins (the API refuses anyone else).
  const canShareViews = user?.role === 'owner' || user?.role === 'admin';
  const PRIORITY_OPTIONS = (['p0', 'p1', 'p2', 'p3'] as CanonicalPriority[]).map((value) => ({
    value,
    label: priorityFullLabel(value, priorityVocab),
    color: PRIORITY_VISUALS[value].fg,
  }));
  const STATUS_OPTIONS = statuses && statuses.length > 0
    ? [...statuses].sort((a, b) => a.order - b.order).map((s) => ({ value: s.id, label: s.label }))
    : DEFAULT_STATUS_OPTIONS;
  const [openDropdown, setOpenDropdown] = useState<OpenMenu | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [memberSearch, setMemberSearch] = useState('');
  const [availableLabels, setAvailableLabels] = useState<Label[]>([]);
  const [labelSearch, setLabelSearch] = useState('');
  const [savedViews, setSavedViews] = useState<SavedView[]>([]);
  const [saveViewName, setSaveViewName] = useState('');
  const [showSaveInput, setShowSaveInput] = useState(false);
  const [saveShared, setSaveShared] = useState(false);
  const [activeSavedViewId, setActiveSavedViewId] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [failed, setFailed] = useState<ReadonlySet<LoadName>>(() => new Set());
  const [viewError, setViewError] = useState<string | null>(null);
  const [viewToDelete, setViewToDelete] = useState<SavedView | null>(null);
  const toast = useToast();

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const close = useCallback(() => {
    setOpenDropdown(null);
    setMemberSearch('');
    setLabelSearch('');
    setShowSaveInput(false);
    setViewError(null);
  }, []);

  // A list that could not be read says so, with a way to try again: an empty one means there is nothing.
  const load = useCallback(async (name: LoadName) => {
    const read = async <T,>(path: string, set: (value: T) => void) => {
      const res = await api.get(path);
      if (!res.ok) throw new Error(path);
      set(await res.json());
    };
    try {
      if (name === 'members') await read<Member[]>('/api/members', setMembers);
      else if (name === 'labels') await read<Label[]>('/api/tasks/labels', setAvailableLabels);
      else await read<SavedView[]>('/api/tasks/saved-views', setSavedViews);
      setFailed((now) => { const next = new Set(now); next.delete(name); return next; });
    } catch {
      setFailed((now) => new Set(now).add(name));
    }
  }, []);

  useEffect(() => {
    void load('members');
    void load('labels');
    void load('views');
  }, [load]);

  const handleSaveView = async () => {
    if (!saveViewName.trim()) return;
    const res = await api.post('/api/tasks/saved-views', {
      name: saveViewName.trim(),
      config: viewConfig,
      project_id: viewConfig.projectId,
      is_shared: canShareViews && saveShared,
    });
    if (res.ok) {
      const view = await res.json();
      setSavedViews(prev => [view, ...prev]);
      setSaveViewName('');
      setShowSaveInput(false);
      setSaveShared(false);
      setActiveSavedViewId(view.id);
      setViewError(null);
    } else setViewError('The view was not saved. Try again.');
  };

  const handleLoadView = (view: SavedView) => {
    onApplyViewConfig(normalizeTaskViewConfig(view.config));
    setActiveSavedViewId(view.user_id === user?.id ? view.id : null);
    close();
  };

  const handleUpdateView = async () => {
    if (!activeSavedViewId) return;
    const res = await api.patch(`/api/tasks/saved-views/${activeSavedViewId}`, {
      config: viewConfig,
      project_id: viewConfig.projectId,
    });
    if (!res.ok) { setViewError('The view was not updated. Try again.'); return; }
    setViewError(null);
    const updated = await res.json();
    setSavedViews((current) => current.map((view) => view.id === updated.id ? updated : view));
  };

  /** Views whose delete is on its way or done: a second one would only be refused. */
  const deleting = useRef(new Set<string>());
  const handleDeleteView = async (id: string) => {
    setViewToDelete(null);
    if (deleting.current.has(id)) return;
    deleting.current.add(id);
    const deleted = await send(api.delete(`/api/tasks/saved-views/${id}`));
    if (deleted.ok) {
      withdrawToast(`view-delete:${id}`);
      setSavedViews(prev => prev.filter(v => v.id !== id));
      if (activeSavedViewId === id) setActiveSavedViewId(null);
      setViewError(null);
    } else {
      deleting.current.delete(id);
      toast({ message: `The view was not deleted. ${deleted.reason}`, tone: 'error', once: `view-delete:${id}` });
    }
  };

  const hasActive =
    filters.assigneeIds.length > 0 ||
    filters.priorities.length > 0 ||
    filters.status.length > 0 ||
    filters.labels.length > 0 ||
    filters.dueDate !== null ||
    filters.dateFrom !== null ||
    filters.dateTo !== null ||
    filters.projectId !== null;
  const canSaveCurrent = hasActive || viewConfig.view === 'table';

  const clearAll = () => {
    onChange({ assigneeIds: [], priorities: [], status: [], labels: [], dueDate: null, dateFrom: null, dateTo: null, projectId: null });
  };

  const togglePriority = (p: string) => {
    const next = filters.priorities.includes(p)
      ? filters.priorities.filter((x) => x !== p)
      : [...filters.priorities, p];
    onChange({ ...filters, priorities: next });
  };

  const toggleStatus = (s: string) => {
    const next = filters.status.includes(s)
      ? filters.status.filter((x) => x !== s)
      : [...filters.status, s];
    onChange({ ...filters, status: next });
  };

  const toggleAssignee = (id: string) => {
    const next = filters.assigneeIds.includes(id)
      ? filters.assigneeIds.filter(x => x !== id)
      : [...filters.assigneeIds, id];
    onChange({ ...filters, assigneeIds: next });
  };

  const toggleLabel = (id: string) => {
    const next = filters.labels.includes(id)
      ? filters.labels.filter(x => x !== id)
      : [...filters.labels, id];
    onChange({ ...filters, labels: next });
  };

  const filteredMembers = members.filter(m =>
    m.name.toLowerCase().includes(memberSearch.toLowerCase()) ||
    // A guest receives no email addresses (null) for other people.
    (m.email ?? '').toLowerCase().includes(memberSearch.toLowerCase())
  );

  const filteredLabels = availableLabels.filter(l =>
    l.name.toLowerCase().includes(labelSearch.toLowerCase())
  );

  const couldNotLoad = (name: LoadName, what: string) => (
    <div className="flex items-center justify-between gap-2 px-3 py-2 text-[12px] leading-4 text-[var(--on-surface-variant)]">
      <span>{what} could not load.</span>
      <button type="button" onClick={() => void load(name)} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>
    </div>
  );
  const menu = (id: OpenMenu) => ({ open: openDropdown === id, isMobile, onOpen: () => setOpenDropdown(id), onClose: close });
  const customRange = filters.dateFrom !== null || filters.dateTo !== null;
  const choosesDue = filters.dueDate !== null || customRange;

  const filterMenus = (
    <>
      <FilterMenu name="Assignee" count={filters.assigneeIds.length} active={filters.assigneeIds.length > 0} {...menu('assignee')}>
        {user && <Choice on={filters.assigneeIds.includes(user.id)} onToggle={() => toggleAssignee(user.id)}>My tasks</Choice>}
        <Line />
        {failed.has('members') ? couldNotLoad('members', 'Members') : (
          <>
            <MenuSearch value={memberSearch} onChange={setMemberSearch} label="Search members..." />
            <div className="max-h-60 overflow-y-auto">
              {filteredMembers.length === 0 && <MenuNote>No members match</MenuNote>}
              {filteredMembers.map((m) => (
                <Choice key={m.id} on={filters.assigneeIds.includes(m.id)} onToggle={() => toggleAssignee(m.id)}>
                  <PersonAvatar name={m.name} avatarUrl={m.avatar_url} kind={m.kind} isDefty={Boolean(org?.defty_user_id) && m.id === org?.defty_user_id} size={20} />
                  <span className="min-w-0 truncate" title={m.name}>{m.name}</span>
                </Choice>
              ))}
            </div>
          </>
        )}
      </FilterMenu>

      <FilterMenu name="Priority" count={filters.priorities.length} active={filters.priorities.length > 0} width={200} {...menu('priority')}>
        {PRIORITY_OPTIONS.map((opt) => (
          <Choice key={opt.value} on={filters.priorities.includes(opt.value)} onToggle={() => togglePriority(opt.value)}>
            <Dot color={opt.color} />
            {opt.label}
          </Choice>
        ))}
      </FilterMenu>

      <FilterMenu name="Status" count={filters.status.length} active={filters.status.length > 0} width={200} {...menu('status')}>
        {STATUS_OPTIONS.map((opt) => (
          <Choice key={opt.value} on={filters.status.includes(opt.value)} onToggle={() => toggleStatus(opt.value)}>
            <StatusMark status={opt.value} size={14} decorative />
            {opt.label}
          </Choice>
        ))}
      </FilterMenu>

      <FilterMenu name="Labels" count={filters.labels.length} active={filters.labels.length > 0} {...menu('labels')}>
        {failed.has('labels') ? couldNotLoad('labels', 'Labels')
          : availableLabels.length === 0 ? <MenuNote>No labels yet. Create one from a task.</MenuNote>
            : (
              <>
                <MenuSearch value={labelSearch} onChange={setLabelSearch} label="Search labels..." />
                <div className="max-h-60 overflow-y-auto">
                  {filteredLabels.length === 0 && <MenuNote>No labels match</MenuNote>}
                  {filteredLabels.map((l) => (
                    <Choice key={l.id} on={filters.labels.includes(l.id)} onToggle={() => toggleLabel(l.id)}>
                      <Dot color={l.color} />
                      <span className="min-w-0 truncate" title={l.name}>{l.name}</span>
                    </Choice>
                  ))}
                </div>
              </>
            )}
      </FilterMenu>

      {projects && projects.length > 0 && (
        <FilterMenu name="Project" active={filters.projectId !== null} {...menu('project')}>
          <div role="radiogroup" aria-label="Project" className="max-h-72 overflow-y-auto">
            <Choice single on={!filters.projectId} onToggle={() => { onChange({ ...filters, projectId: null }); close(); }}>All projects</Choice>
            {projects.map((p) => (
              <Choice single key={p.id} on={filters.projectId === p.id} onToggle={() => { onChange({ ...filters, projectId: p.id }); close(); }}>
                <Dot square color={p.color || 'var(--outline)'} />
                <span className="min-w-0 flex-1 truncate" title={p.name}>{p.name}</span>
                {p.prefix && <span className="deft-key text-[var(--outline)]">{p.prefix}</span>}
              </Choice>
            ))}
          </div>
        </FilterMenu>
      )}

      <FilterMenu
        name="Due date"
        label={filters.dueDate ? DUE_DATE_OPTIONS.find((d) => d.value === filters.dueDate)?.label : 'Due date'}
        active={choosesDue}
        width={280}
        {...menu('dueDate')}
      >
        {DUE_DATE_OPTIONS.map((opt) => (
          <Choice
            key={opt.value}
            on={filters.dueDate === opt.value}
            onToggle={() => {
              onChange({ ...filters, dueDate: filters.dueDate === opt.value ? null : opt.value as Filters['dueDate'], dateFrom: null, dateTo: null });
              close();
            }}
          >
            {opt.label}
          </Choice>
        ))}
        <Line />
        <div className="px-3 pb-1.5">
          <p className="deft-label mb-1.5">Custom range</p>
          <div className="flex gap-1.5">
            <DateField live aria-label="From" value={filters.dateFrom || ''} onCommit={(date) => onChange({ ...filters, dateFrom: date, dueDate: null })} className="deft-input flex-1 px-2 text-[12px]" />
            <DateField live aria-label="To" value={filters.dateTo || ''} onCommit={(date) => onChange({ ...filters, dateTo: date, dueDate: null })} className="deft-input flex-1 px-2 text-[12px]" />
          </div>
        </div>
      </FilterMenu>
    </>
  );

  const viewsMenu = (
    <FilterMenu name="Views" icon={<Bookmark size={13} aria-hidden="true" />} count={savedViews.length} width={340} align="end" {...menu('views')}>
      {failed.has('views') ? couldNotLoad('views', 'Saved views')
        : savedViews.length === 0 ? <MenuNote>No saved views yet.</MenuNote>
          : savedViews.map((v) => (
            <div key={v.id} className="mx-1 flex items-center gap-1">
              <button type="button" onClick={() => handleLoadView(v)} className="deft-menu-item flex min-h-8 min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-[13px] leading-5">
                <span className="min-w-0 truncate" title={v.name}>{v.name}</span>
                {v.is_shared && <span className="flex-shrink-0 text-[12px] text-[var(--outline)]">Shared</span>}
              </button>
              {v.user_id === user?.id && (
                <button type="button" onClick={() => { close(); if (!deleting.current.has(v.id)) setViewToDelete(v); }} className="deft-icon-button" aria-label={`Delete ${v.name}`} title={`Delete ${v.name}`}>
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          ))}

      {!isMobile && viewConfig.view === 'table' && (
        <>
          <Line />
          <div className="space-y-2.5 px-3 py-1">
            <div className="flex items-center justify-between gap-2">
              <span className="deft-label">Density</span>
              <div className="flex gap-1">
                {(['comfortable', 'compact'] as const).map((density) => (
                  <button key={density} type="button" aria-pressed={viewConfig.density === density} data-active={viewConfig.density === density ? 'true' : undefined} onClick={() => onApplyViewConfig({ ...viewConfig, density })} className="deft-pill capitalize">
                    {density}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="deft-label">Group rows</span>
              <MenuSelect
                size="sm"
                ariaLabel="Group rows"
                value={viewConfig.groupBy?.field ?? ''}
                options={GROUP_OPTIONS}
                onChange={(field) => onApplyViewConfig({ ...viewConfig, groupBy: field ? { field, direction: 'asc' } : null })}
              />
            </div>
            <div>
              <span className="deft-label">Columns</span>
              <div className="mt-1">
                {TASK_TABLE_COLUMNS.map((column) => {
                  const required = 'required' in column && Boolean(column.required);
                  return (
                    <div key={column.id} className="flex items-center gap-0.5 text-[13px] text-[var(--on-surface)]">
                      <Checkbox
                        className="min-w-0 flex-1 !justify-start"
                        checked={isTaskTableColumnVisible(viewConfig, column.id)}
                        disabled={required}
                        onChange={(checked) => onApplyViewConfig(setTaskTableColumnVisibility(viewConfig, column.id, checked))}
                        label={<span className="min-w-0 truncate">{column.label}</span>}
                      />
                      <button type="button" disabled={required} onClick={() => onApplyViewConfig(moveTaskTableColumn(viewConfig, column.id, -1))} aria-label={`Move ${column.label} left`} className="deft-icon-button"><ChevronLeft size={14} aria-hidden="true" /></button>
                      <button type="button" disabled={required} onClick={() => onApplyViewConfig(moveTaskTableColumn(viewConfig, column.id, 1))} aria-label={`Move ${column.label} right`} className="deft-icon-button"><ChevronRight size={14} aria-hidden="true" /></button>
                      <WidthField
                        label={`${column.label} width`}
                        value={taskTableColumnConfig(viewConfig, column.id).width ?? (column.width.endsWith('px') ? parseInt(column.width, 10) : 280)}
                        onCommit={(width) => onApplyViewConfig(setTaskTableColumnWidth(viewConfig, column.id, width))}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
            {activeSavedViewId && (
              <button type="button" onClick={() => void handleUpdateView()} className="deft-btn deft-btn-secondary deft-btn-sm">Update saved view</button>
            )}
          </div>
        </>
      )}

      <Line />
      <div className="px-3 pb-1.5 pt-0.5">
        {viewError && <p role="alert" className="mb-1.5 text-[12px] leading-4 text-[var(--danger)]">{viewError}</p>}
        {!canSaveCurrent ? (
          <p className="text-[12px] leading-4 text-[var(--outline)]">Apply a filter to save a view.</p>
        ) : !showSaveInput ? (
          <button type="button" onClick={() => setShowSaveInput(true)} className="deft-btn deft-btn-secondary deft-btn-sm">Save current view as...</button>
        ) : (
          <div className="space-y-1">
            <div className="flex gap-1.5">
              <input
                value={saveViewName}
                onChange={(e) => setSaveViewName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !isComposingKey(e)) void handleSaveView(); }}
                placeholder="View name..."
                aria-label="View name"
                className="deft-input flex-1 px-2.5 text-[13px]"
                autoFocus
              />
              <button type="button" onClick={() => void handleSaveView()} disabled={!saveViewName.trim()} aria-label="Save view" title="Save view" className="deft-icon-button">
                <Save size={15} aria-hidden="true" />
              </button>
            </div>
            {canShareViews && (
              <Checkbox className="!justify-start text-[12px] text-[var(--on-surface-variant)]" checked={saveShared} onChange={setSaveShared} label="Share with workspace" />
            )}
          </div>
        )}
      </div>
    </FilterMenu>
  );

  const deleteView = viewToDelete && (
    <ConfirmDialog
      title="Delete this view?"
      message={`"${viewToDelete.name}" will be deleted${viewToDelete.is_shared ? ' for everyone' : ''}. The tasks in it stay. This cannot be undone.`}
      confirmLabel="Delete view"
      danger
      onConfirm={() => void handleDeleteView(viewToDelete.id)}
      onCancel={() => setViewToDelete(null)}
    />
  );

  const clear = hasActive && (
    <button type="button" onClick={clearAll} className="deft-btn deft-btn-ghost deft-btn-sm flex-shrink-0">Clear all</button>
  );

  // A phone: the view, then every filter, in one row that scrolls sideways.
  if (isMobile) {
    return (
      <div className="no-scrollbar flex flex-shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--ghost-border)] px-4 pb-2.5 pt-1 max-[721px]:pt-1.5 pointer-coarse:pt-1.5">
        {viewMenu}
        {filterMenus}
        {viewsMenu}
        {deleteView}
        {exportButton}
        {clear}
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-6 pb-3">
        <div className="min-w-0 max-w-full">{viewSwitcher}</div>
        <div className="flex items-center gap-1.5">
          {exportButton}
          {tools}
          {viewsMenu}
          {deleteView}
        </div>
      </div>
      <div className="flex flex-shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--ghost-border)] px-6 pb-3.5 pt-0.5">
        {filterMenus}

        {/* Each filter that is on, to take off on its own */}
        {filters.assigneeIds.map((id) => <ActiveFilter key={id} name={members.find((m) => m.id === id)?.name || 'Unknown'} onRemove={() => toggleAssignee(id)} />)}
        {filters.priorities.map((p) => {
          const opt = PRIORITY_OPTIONS.find((o) => o.value === p);
          return <ActiveFilter key={p} name={opt?.label.split(' ')[0] ?? p.toUpperCase()} onRemove={() => togglePriority(p)}><Dot color={opt?.color ?? 'var(--outline)'} /></ActiveFilter>;
        })}
        {filters.status.map((s) => <ActiveFilter key={s} name={statusLabel(s)} onRemove={() => toggleStatus(s)}><StatusMark status={s} size={12} decorative /></ActiveFilter>)}
        {filters.labels.map((id) => {
          const l = availableLabels.find((x) => x.id === id);
          return <ActiveFilter key={id} name={l?.name || 'Label'} onRemove={() => toggleLabel(id)}><Dot color={l?.color || 'var(--outline)'} /></ActiveFilter>;
        })}
        {filters.projectId && projects && (
          <ActiveFilter name={projects.find((p) => p.id === filters.projectId)?.name || 'Project'} onRemove={() => onChange({ ...filters, projectId: null })} />
        )}
        {filters.dueDate && (
          <ActiveFilter name={DUE_DATE_OPTIONS.find((d) => d.value === filters.dueDate)?.label ?? 'Due date'} onRemove={() => onChange({ ...filters, dueDate: null })} />
        )}
        {customRange && (
          <ActiveFilter name={`${filters.dateFrom || '...'} to ${filters.dateTo || '...'}`} onRemove={() => onChange({ ...filters, dateFrom: null, dateTo: null })} />
        )}
        {clear}
      </div>
    </>
  );
}
