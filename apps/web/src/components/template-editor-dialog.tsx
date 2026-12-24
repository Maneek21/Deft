'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react';
import { descriptionToPlainText } from '@deft/shared/rich-text';
import { api } from '@/lib/api';
import { read } from '@/lib/settings-request';
import { MAX_TEMPLATE_TASKS, taskCount, type TaskTemplate, type TemplateSubtask, type TemplateTask } from '@/lib/task-templates';
import { STATUS_LABELS } from '@/lib/task-status-labels';
import { MenuSelect } from './controls/menu-select';
import { Callout } from './controls/callout';
import ConfirmDialog from './confirm-dialog';
import { AppDialog } from './overlay-primitives';
import { PriorityTag } from './priority-tag';
import { TaskLabelChip } from './task-label-chip';

type Label = { name: string; color: string };
/** `typedLabel` is in the label field but not added yet. `rest` is what is stored but not changed here: status and estimate. */
type Row = {
  key: string; title: string; description: string; priority: string; labels: string[]; typedLabel: string; days: string;
  rest: Pick<TemplateSubtask, 'status' | 'estimation'>; subtasks: Row[];
};

const PRIORITIES = ['p0', 'p1', 'p2', 'p3'].map((value) => ({ value, label: value.toUpperCase() }));
const MAX_DAYS = 3650;
let nextKey = 0;
const newRow = (): Row => ({ key: `row-${nextKey++}`, title: '', description: '', priority: 'p2', labels: [], typedLabel: '', days: '', rest: {}, subtasks: [] });
/** A template in an older shape can hold a status or priority that is no longer one: the first is dropped, the second is P2. */
const toRow = (task: TemplateTask): Row => ({
  ...newRow(),
  title: task.title,
  description: descriptionToPlainText(task.description),
  priority: PRIORITIES.find(({ value }) => value === task.priority)?.value ?? 'p2',
  labels: task.labels ?? [],
  days: typeof task.due_offset_days === 'number' ? String(task.due_offset_days) : '',
  rest: { ...(task.status && Object.hasOwn(STATUS_LABELS, task.status) ? { status: task.status } : {}), ...(task.estimation ? { estimation: task.estimation } : {}) },
  subtasks: (task.subtasks ?? []).map(toRow),
});
/** `names` with the typed one, once, spelled as the workspace's label when there is one. */
const withLabel = (names: string[], typed: string, known: Label[]) => {
  const name = typed.trim();
  const same = (one: string) => one.toLowerCase() === name.toLowerCase();
  return !name || names.some(same) ? names : [...names, known.find((label) => same(label.name))?.name ?? name];
};
const fromSubtask = (row: Row, known: Label[]): TemplateSubtask => ({
  title: row.title.trim(), description: row.description.trim() || null, priority: row.priority, labels: withLabel(row.labels, row.typedLabel, known),
  due_offset_days: row.days.trim() === '' ? null : Number(row.days), ...row.rest,
});
const fromRow = (row: Row, known: Label[]): TemplateTask => ({ ...fromSubtask(row, known), subtasks: row.subtasks.map((subtask) => fromSubtask(subtask, known)) });
const daysWrong = (days: string) => days.trim() !== '' && !(/^-?\d+$/.test(days.trim()) && Math.abs(Number(days)) <= MAX_DAYS);
const eachRow = (rows: Row[]) => rows.flatMap((row) => [row, ...row.subtasks]);

/** Changes a template: its name, its description and the list of its tasks. */
export function TemplateEditorDialog({ template: opened, onClose, onSaved }: {
  template: TaskTemplate; onClose: () => void; onSaved: (template: TaskTemplate) => void;
}) {
  const [template, setTemplate] = useState(opened);
  const [name, setName] = useState(opened.name);
  const [description, setDescription] = useState(opened.description ?? '');
  const [rows, setRows] = useState<Row[]>(() => opened.tasks.map(toRow));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [behind, setBehind] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [said, setSaid] = useState('');
  const [labels, setLabels] = useState<Label[]>([]);
  const running = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Where the keyboard goes once the list is drawn again: the first of these that is there. */
  const focusNext = useRef<string[]>([]);
  const labelListId = useId();

  useEffect(() => {
    void read<Label[]>(api.get('/api/tasks/labels')).then((answer) => { if (answer.ok && Array.isArray(answer.data)) setLabels(answer.data); });
  }, []);
  useLayoutEffect(() => {
    const wanted = focusNext.current;
    focusNext.current = [];
    for (const id of wanted) {
      const element = list.current?.querySelector<HTMLElement>(`[data-focus-id="${id}"]:not(:disabled)`);
      if (element) { element.focus(); return; }
    }
  });

  const total = eachRow(rows).length;
  const full = total >= MAX_TEMPLATE_TASKS;
  const problem = !name.trim() ? 'Give the template a name.'
    : total === 0 ? 'A template needs at least one task.'
      : eachRow(rows).some((row) => !row.title.trim()) ? 'Every task needs a title.'
        : eachRow(rows).some((row) => daysWrong(row.days)) ? `Days from start is a whole number, up to ${MAX_DAYS}.` : null;

  /** Changes the list `parent` holds, or the tasks themselves. */
  const change = (parent: string | null, how: (rows: Row[]) => Row[]) => {
    setDirty(true);
    setRows((now) => (parent === null ? how(now) : now.map((row) => (row.key === parent ? { ...row, subtasks: how(row.subtasks) } : row))));
  };
  const edit = (parent: string | null, key: string, patch: Partial<Row>) => change(parent, (now) => now.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const add = (parent: string | null) => {
    const row = newRow();
    focusNext.current = [`${row.key}:title`];
    change(parent, (now) => [...now, row]);
  };
  const move = (parent: string | null, siblings: Row[], index: number, by: -1 | 1) => {
    const row = siblings[index]!;
    focusNext.current = by < 0 ? [`${row.key}:up`, `${row.key}:down`] : [`${row.key}:down`, `${row.key}:up`];
    setSaid(`${row.title || 'Task'} is now ${index + by + 1} of ${siblings.length}`);
    change(parent, (now) => {
      const next = [...now];
      next.splice(index + by, 0, ...next.splice(index, 1));
      return next;
    });
  };
  const remove = (parent: string | null, siblings: Row[], index: number) => {
    const near = siblings[index + 1] ?? siblings[index - 1];
    focusNext.current = [...(near ? [`${near.key}:title`] : []), parent ? `${parent}:add` : 'add'];
    setSaid(`${siblings[index]!.title || 'Task'} removed`);
    change(parent, (now) => now.filter((_, at) => at !== index));
  };

  const show = (next: TaskTemplate) => {
    setTemplate(next);
    setName(next.name);
    setDescription(next.description ?? '');
    setRows(next.tasks.map(toRow));
    setDirty(false); setChecked(false); setBehind(false); setError(null);
  };

  async function save() {
    setChecked(true);
    if (problem || running.current || !template.updated_at) return;
    running.current = true;
    setSaving(true);
    setError(null);
    try {
      const res = await api.patch(`/api/task-templates/${template.id}`, {
        expected_updated_at: template.updated_at, name: name.trim(), description: description.trim() || null, tasks: rows.map((row) => fromRow(row, labels)),
      });
      const body = await res.json().catch(() => null) as { template?: TaskTemplate; error?: string; code?: string } | null;
      if (res.ok && body?.template) { onSaved(body.template); return; }
      setBehind(body?.code === 'CONFLICT');
      setError(body?.error ?? 'The server could not save it. Try again.');
    } catch {
      setError('Check your connection and try again.');
    } finally {
      running.current = false;
      setSaving(false);
    }
  }

  async function loadLatest() {
    const answer = await read<{ template: TaskTemplate }>(api.get(`/api/task-templates/${template.id}`));
    if (answer.ok) show(answer.data.template);
    else setError(`The latest version could not be loaded. ${answer.reason}`);
  }

  const close = () => { if (saving) return; if (dirty) setDiscarding(true); else onClose(); };
  const listProps = { labels, labelListId, checked, full, saving, edit, add, move, remove };

  return (
    <>
      <AppDialog
        onClose={close}
        title="Edit template"
        width={680}
        initialFocusRef={nameRef}
        headerActions={<button type="button" onClick={close} disabled={saving} aria-label="Close" className="deft-icon-button"><X size={16} aria-hidden="true" /></button>}
        footer={
          <div className="flex flex-col gap-3">
            {error && (
              <Callout tone="error" urgent action={behind ? <button type="button" onClick={() => void loadLatest()} className="deft-btn deft-btn-secondary deft-btn-sm">Load the latest</button> : undefined}>
                {error}{behind && ' Loading the latest replaces what you typed here.'}
              </Callout>
            )}
            {!error && checked && problem && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{problem}</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="deft-num text-[12px] text-[var(--outline)]">{taskCount(total)}{full ? ', the most a template holds' : ''}</span>
              <div className="ml-auto flex gap-2">
                <button type="button" onClick={close} disabled={saving} className="deft-btn deft-btn-secondary">Cancel</button>
                <button type="button" onClick={() => void save()} disabled={saving || behind || !dirty} aria-busy={saving} className="deft-btn deft-btn-primary">{saving ? 'Saving…' : 'Save changes'}</button>
              </div>
            </div>
          </div>
        }
      >
        <div ref={list} className="flex flex-col gap-4">
          <label className="block">
            <span className="deft-label mb-1 block">Name</span>
            <input ref={nameRef} type="text" value={name} maxLength={200} disabled={saving} onChange={(event) => { setDirty(true); setName(event.target.value); }} className="deft-input" />
          </label>
          <label className="block">
            <span className="deft-label mb-1 block">Description (optional)</span>
            <textarea value={description} maxLength={2000} rows={2} disabled={saving} onChange={(event) => { setDirty(true); setDescription(event.target.value); }} className="deft-input resize-none" />
          </label>
          <div className="flex flex-col gap-2">
            <h3 className="deft-label">Tasks</h3>
            <RowList {...listProps} parent={null} rows={rows} />
            <button type="button" data-focus-id="add" onClick={() => add(null)} disabled={full || saving} className="deft-btn deft-btn-secondary deft-btn-sm self-start"><Plus size={14} aria-hidden="true" /> Add task</button>
          </div>
          <datalist id={labelListId}>{labels.map((label) => <option key={label.name} value={label.name} />)}</datalist>
          <p role="status" className="sr-only">{said}</p>
        </div>
      </AppDialog>
      {discarding && (
        <ConfirmDialog
          title="Leave without saving?"
          message={`Your changes to “${template.name}” will be lost.`}
          confirmLabel="Leave"
          cancelLabel="Keep editing"
          danger
          onConfirm={onClose}
          onCancel={() => setDiscarding(false)}
        />
      )}
    </>
  );
}

type ListProps = {
  labels: Label[]; labelListId: string; checked: boolean; full: boolean; saving: boolean;
  edit: (parent: string | null, key: string, patch: Partial<Row>) => void;
  add: (parent: string | null) => void;
  move: (parent: string | null, siblings: Row[], index: number, by: -1 | 1) => void;
  remove: (parent: string | null, siblings: Row[], index: number) => void;
};

function RowList({ parent, rows, ...props }: ListProps & { parent: string | null; rows: Row[] }) {
  const { checked, saving, full, edit, add, move, remove, labels, labelListId } = props;
  if (rows.length === 0) return null;
  return (
    <ol className="flex flex-col gap-2">
      {rows.map((row, index) => {
        const what = row.title.trim() || `${parent ? 'subtask' : 'task'} ${index + 1}`;
        const set = (patch: Partial<Row>) => edit(parent, row.key, patch);
        return (
          <li key={row.key} className={parent ? 'border-l border-[var(--ghost-border)] pl-3' : 'rounded-[var(--radius-md)] border border-[var(--ghost-border)] p-3'}>
            <fieldset disabled={saving} className="flex min-w-0 flex-col gap-2">
              <legend className="sr-only">{what}</legend>
              <div className="flex items-start gap-1 max-sm:flex-wrap">
                <input
                  type="text"
                  data-focus-id={`${row.key}:title`}
                  value={row.title}
                  onChange={(event) => set({ title: event.target.value })}
                  aria-label={parent ? 'Subtask title' : 'Task title'}
                  aria-invalid={checked && !row.title.trim() ? true : undefined}
                  placeholder={parent ? 'Subtask title' : 'Task title'}
                  className="deft-input min-w-0 flex-1 max-sm:basis-full"
                />
                <div className="ml-auto flex flex-shrink-0 gap-1">
                  <button type="button" data-focus-id={`${row.key}:up`} disabled={index === 0} onClick={() => move(parent, rows, index, -1)} aria-label={`Move ${what} up`} className="deft-icon-button"><ArrowUp size={15} aria-hidden="true" /></button>
                  <button type="button" data-focus-id={`${row.key}:down`} disabled={index === rows.length - 1} onClick={() => move(parent, rows, index, 1)} aria-label={`Move ${what} down`} className="deft-icon-button"><ArrowDown size={15} aria-hidden="true" /></button>
                  <button type="button" onClick={() => remove(parent, rows, index)} aria-label={`Remove ${what}`} className="deft-icon-button"><Trash2 size={15} aria-hidden="true" /></button>
                </div>
              </div>
              <textarea value={row.description} rows={row.description ? Math.min(6, row.description.split('\n').length + 1) : 1} onChange={(event) => set({ description: event.target.value })} aria-label={`Description of ${what}`} placeholder="Description" className="deft-input min-h-9 resize-y text-[13px]" />
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <MenuSelect value={row.priority} options={PRIORITIES} onChange={(priority) => set({ priority })} ariaLabel={`Priority of ${what}`} size="sm" menuWidth={140} disabled={saving} renderValue={(option) => <PriorityTag priority={option?.value ?? 'p2'} />} />
                <label className="flex items-center gap-1.5 text-[12px] text-[var(--on-surface-variant)]">
                  <input type="text" inputMode="numeric" value={row.days} onChange={(event) => set({ days: event.target.value })} aria-label={`Days from start for ${what}`} aria-invalid={daysWrong(row.days) ? true : undefined} placeholder="–" className="deft-input deft-num min-h-7 w-16 px-2 text-[13px]" />
                  <span aria-hidden="true">days from start</span>
                </label>
                <LabelNames names={row.labels} typed={row.typedLabel} known={labels} listId={labelListId} what={what} onChange={(names) => set({ labels: names })} onType={(typedLabel) => set({ typedLabel })} onAdd={() => set({ labels: withLabel(row.labels, row.typedLabel, labels), typedLabel: '' })} />
              </div>
              {parent === null && (
                <>
                  <RowList {...props} parent={row.key} rows={row.subtasks} />
                  <button type="button" data-focus-id={`${row.key}:add`} onClick={() => add(row.key)} disabled={full} aria-label={`Add subtask to ${what}`} className="deft-btn deft-btn-ghost deft-btn-sm self-start"><Plus size={14} aria-hidden="true" /> Add subtask</button>
                </>
              )}
            </fieldset>
          </li>
        );
      })}
    </ol>
  );
}

function LabelNames({ names, typed, known, listId, what, onChange, onType, onAdd }: {
  names: string[]; typed: string; known: Label[]; listId: string; what: string;
  onChange: (names: string[]) => void; onType: (typed: string) => void; onAdd: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const add = () => { if (typed) onAdd(); };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Safari ends the word first: the Enter that accepts it then has only this key code.
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    add();
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {names.map((name) => (
        <TaskLabelChip key={name} name={name} color={known.find((label) => label.name.toLowerCase() === name.toLowerCase())?.color ?? 'var(--outline)'}>
          <button type="button" onClick={() => { onChange(names.filter((one) => one !== name)); input.current?.focus(); }} aria-label={`Remove label ${name} from ${what}`} className="deft-slim -mr-1 inline-flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full"><X size={11} aria-hidden="true" /></button>
        </TaskLabelChip>
      ))}
      <input ref={input} type="text" list={listId} value={typed} maxLength={200} onChange={(event) => onType(event.target.value)} onKeyDown={onKeyDown} onBlur={add} aria-label={`Add a label to ${what}`} placeholder="Add label" className="deft-input min-h-7 w-28 px-2 text-[13px]" />
    </div>
  );
}
