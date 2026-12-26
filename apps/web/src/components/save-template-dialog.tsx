'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '@/lib/api';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { read } from '@/lib/settings-request';
import { countTasks, MAX_TEMPLATE_TASKS, taskCount, WHO_SEES_TEMPLATES, type TaskTemplate, type TemplateTask } from '@/lib/task-templates';
import { statusLabel } from '@/lib/task-status-labels';
import { Callout } from './controls/callout';
import { Checkbox } from './controls/checkbox';
import { LoadFailed } from './load-failed';
import { AppDialog } from './overlay-primitives';
import { StatusMark } from './status-mark';
import { TemplateTaskList } from './template-task-list';
import { useToast } from './toast';

type SourceTask = { id: string; number: number; title: string; status: string; parent_task_id: string | null };
type Draft = { tasks: TemplateTask[]; start_date: string | null; restricted_count: number; fingerprint: string };

const FIRST_DAY = '1900-01-01';
const LAST_DAY = '2200-12-31';
/** False while a year is being typed by hand: 0002, 0020, 0202. */
const isStartDay = (day: string) => day >= FIRST_DAY && day <= LAST_DAY;

const isOpen = (task: SourceTask) => task.status !== 'done' && task.status !== 'cancelled';

/** Saves tasks of a project as a template: choose the tasks, look at what is stored, save. */
export function SaveTemplateDialog({ project, onClose }: { project: { id: string; name: string; prefix: string }; onClose: () => void }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState('');
  const [tasks, setTasks] = useState<SourceTask[] | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [draft, setDraft] = useState<Draft | null>(null);
  const [start, setStart] = useState('');
  const [busy, setBusy] = useState<'preview' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const running = useRef(false);
  const asked = useRef(0);
  const intent = useRef(createNativeCreateIntent(`save-template:${project.id}`));
  const toast = useToast();

  const load = useCallback(async (keep?: ReadonlySet<string>) => {
    setFailed(null);
    setTasks(null);
    const answer = await read<{ tasks: SourceTask[] }>(api.get(`/api/task-templates/projects/${project.id}/tasks`));
    if (!answer.ok) { setFailed({ refused: answer.refused }); return; }
    const inOrder = grouped(answer.data.tasks);
    setTasks(inOrder);
    setChosen(new Set(inOrder.filter(keep ? (task) => keep.has(task.id) : isOpen).slice(0, MAX_TEMPLATE_TASKS).map((task) => task.id)));
  }, [project.id]);
  useEffect(() => { void load(); }, [load]);
  // The step changed: the keyboard goes along.
  const step = draft ? 'preview' : 'choose';
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) { firstStep.current = false; return; }
    (step === 'preview' ? backRef : nameRef).current?.focus();
  }, [step]);

  const openCount = useMemo(() => tasks?.filter(isOpen).length ?? 0, [tasks]);
  const tooMany = chosen.size > MAX_TEMPLATE_TASKS;
  const taskIds = useMemo(() => (tasks ?? []).filter((task) => chosen.has(task.id)).map((task) => task.id), [tasks, chosen]);
  const close = () => { if (busy === 'save') return; intent.current.cancel(); onClose(); };

  const toggle = (task: SourceTask, on: boolean) => setChosen((now) => {
    const next = new Set(now);
    // A task takes its subtasks along; each can then be changed on its own.
    for (const one of (tasks ?? []).filter((candidate) => candidate.id === task.id || candidate.parent_task_id === task.id)) {
      if (on) next.add(one.id); else next.delete(one.id);
    }
    return next;
  });

  /** The tasks as they are now; `day` moves the start. The latest question wins. */
  async function preview(day?: string, says: string | null = null) {
    const ask = ++asked.current;
    setBusy('preview');
    setError(says);
    const answer = await read<Draft>(api.post('/api/task-templates/preview', { project_id: project.id, task_ids: taskIds, ...(day ? { start_date: day } : {}) }));
    if (ask !== asked.current) return;
    setBusy(null);
    if (answer.ok) { setDraft(answer.data); setStart(answer.data.start_date ?? ''); return; }
    if (draft && answer.code !== 'TASKS_CHANGED') {
      setError(says ?? answer.reason);
      setStart(draft.start_date ?? '');
      return;
    }
    // Back to the list as it is now: a task that is gone is no longer in it.
    setError(answer.reason);
    setDraft(null);
    void load(chosen);
  }

  function changeStart(day: string) {
    setStart(day);
    // An answer about the day before no longer counts.
    asked.current++;
    setBusy(null);
    if (isStartDay(day)) void preview(day);
  }

  async function save() {
    if (!draft || running.current) return;
    let changed: string | null = null;
    running.current = true;
    setBusy('save');
    setError(null);
    try {
      const body = {
        name: name.trim(), description: description.trim() || null, project_id: project.id, task_ids: taskIds,
        ...(draft.start_date ? { start_date: draft.start_date } : {}), fingerprint: draft.fingerprint,
      };
      const key = await intent.current.keyFor(body);
      const answer = await read<{ template: TaskTemplate }>(api.post('/api/task-templates', body, { headers: { 'Idempotency-Key': key } }));
      if (!answer.ok) {
        // After any other failure the preview stays, so a retry is the same request with the same key.
        if (answer.code === 'TASKS_CHANGED') changed = answer.reason; else setError(answer.reason);
        return;
      }
      intent.current.acknowledgeSuccess(key);
      toast({ message: `“${answer.data.template.name}” saved. It is in Settings, under Task templates.` });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The template could not be saved. Try again.');
    } finally {
      running.current = false;
      setBusy(null);
      // What is shown is what the next press stores.
      if (changed) void preview(draft.start_date ?? undefined, changed);
    }
  }

  return (
    <AppDialog
      onClose={close}
      title={draft ? 'Check the template' : 'Save as template'}
      width={600}
      initialFocusRef={nameRef}
      headerActions={<button type="button" onClick={close} disabled={busy === 'save'} aria-label="Close" className="deft-icon-button"><X size={16} aria-hidden="true" /></button>}
      footer={
        <div className="flex flex-col gap-3">
          {error && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span aria-live="polite" className={`deft-num text-[12px] ${tooMany ? 'text-[var(--danger)]' : 'text-[var(--outline)]'}`}>
              {draft ? taskCount(countTasks(draft.tasks)) : tooMany ? `${chosen.size} chosen. A template holds up to ${MAX_TEMPLATE_TASKS}.` : tasks ? `${chosen.size} of ${tasks.length} chosen` : ''}
            </span>
            <div className="ml-auto flex gap-2">
              {draft ? (
                <>
                  <button ref={backRef} type="button" onClick={() => { asked.current++; setBusy(null); setDraft(null); setError(null); }} disabled={busy === 'save'} className="deft-btn deft-btn-secondary">Back</button>
                  <button type="button" onClick={() => void save()} disabled={busy !== null || start !== (draft.start_date ?? '')} aria-busy={busy === 'save'} className="deft-btn deft-btn-primary">{busy === 'save' ? 'Saving…' : 'Save template'}</button>
                </>
              ) : (
                <>
                  <button type="button" onClick={close} className="deft-btn deft-btn-secondary">Cancel</button>
                  <button type="button" onClick={() => void preview()} disabled={!name.trim() || chosen.size === 0 || tooMany || busy !== null} aria-busy={busy === 'preview'} className="deft-btn deft-btn-primary">{busy === 'preview' ? 'Preparing…' : 'Preview'}</button>
                </>
              )}
            </div>
          </div>
        </div>
      }
    >
      {draft ? (
        <div className="flex flex-col gap-4">
          <div>
            <p className="text-[14px] font-medium leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere]">{name.trim()}</p>
            {description.trim() && <p className="mt-0.5 whitespace-pre-line text-[13px] leading-[18px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{description.trim()}</p>}
          </div>
          <Callout tone="info">
            <p>{WHO_SEES_TEMPLATES}</p>
            <p className="mt-1 text-[12px] text-[var(--on-surface-variant)]">This is all that is stored. People, comments, files, activity, dependencies and links are left out.</p>
          </Callout>
          {draft.restricted_count > 0 && (
            <Callout tone="warn">
              {draft.restricted_count === 1 ? '1 of these tasks is' : `${draft.restricted_count} of these tasks are`} only visible to some people now. In the template, more people will be able to read {draft.restricted_count === 1 ? 'it' : 'them'}.
            </Callout>
          )}
          {draft.start_date !== null ? (
            <label className="block">
              <span className="deft-label mb-1 block">Day the template starts</span>
              <input type="date" min={FIRST_DAY} max={LAST_DAY} value={start} disabled={busy === 'save'} onChange={(event) => changeStart(event.target.value)} className="deft-input deft-num w-[160px]" />
              <span className="mt-1 block text-[12px] leading-4 text-[var(--outline)]">Due dates are stored as days from this day.</span>
            </label>
          ) : <p className="text-[12px] leading-4 text-[var(--outline)]">None of these tasks has a due date, so the template has no due dates.</p>}
          <TemplateTaskList tasks={draft.tasks} />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <label className="block">
            <span className="deft-label mb-1 block">Name</span>
            <input ref={nameRef} type="text" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} className="deft-input" />
          </label>
          <label className="block">
            <span className="deft-label mb-1 block">Description (optional)</span>
            <textarea value={description} maxLength={2000} rows={2} onChange={(event) => setDescription(event.target.value)} className="deft-input resize-none" />
          </label>
          <fieldset className="min-w-0">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <legend className="deft-label float-left">Tasks</legend>
              {tasks && tasks.length > 0 && (
                <div className="flex gap-1">
                  <button type="button" onClick={() => setChosen(new Set(tasks.filter(isOpen).slice(0, MAX_TEMPLATE_TASKS).map((task) => task.id)))} className="deft-btn deft-btn-ghost deft-btn-sm">Open tasks</button>
                  <button type="button" onClick={() => setChosen(new Set())} className="deft-btn deft-btn-ghost deft-btn-sm">None</button>
                </div>
              )}
            </div>
            {failed ? <LoadFailed what="tasks" refused={failed.refused} onRetry={() => void load()} />
              : !tasks ? <p role="status" className="text-[13px] text-[var(--outline)]">Loading tasks…</p>
                : tasks.length === 0 ? <p className="text-[13px] text-[var(--on-surface-variant)]">This project has no tasks to save yet.</p>
                  : (
                    <>
                      {openCount > MAX_TEMPLATE_TASKS && <p className="mb-1 text-[12px] leading-4 text-[var(--outline)]">A template holds up to {MAX_TEMPLATE_TASKS} tasks. The first {MAX_TEMPLATE_TASKS} open ones are chosen.</p>}
                      <ul className="max-h-[320px] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--ghost-border)] p-1">
                        {tasks.map((task) => (
                          <li key={task.id} className={task.parent_task_id ? 'pl-6' : ''}>
                            <Checkbox
                              checked={chosen.has(task.id)}
                              onChange={(on) => toggle(task, on)}
                              className="w-full !justify-start px-2 py-1"
                              label={
                                <span className="flex min-w-0 flex-1 items-center gap-2 text-[13px] leading-[18px] text-[var(--on-surface)]">
                                  <StatusMark status={task.status} size={14} decorative />
                                  <span className="sr-only">{statusLabel(task.status)}: </span>
                                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{task.title}</span>
                                  <span className="deft-key text-[var(--outline)]">{project.prefix}-{task.number}</span>
                                </span>
                              }
                            />
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
          </fieldset>
        </div>
      )}
    </AppDialog>
  );
}

/** Each task followed by its subtasks. */
function grouped(tasks: SourceTask[]): SourceTask[] {
  const children = new Map<string, SourceTask[]>();
  for (const task of tasks) if (task.parent_task_id) children.set(task.parent_task_id, [...(children.get(task.parent_task_id) ?? []), task]);
  const out: SourceTask[] = [];
  const seen = new Set<string>();
  const add = (task: SourceTask) => {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    out.push(task);
    children.get(task.id)?.forEach(add);
  };
  tasks.filter((task) => !task.parent_task_id).forEach(add);
  tasks.forEach(add);
  return out;
}
