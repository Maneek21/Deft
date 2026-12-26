'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { plainTextToHtml } from '@deft/shared/rich-text';
import { api } from '@/lib/api';
import { askForAccess, personFieldOption } from '@/lib/agent-access';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { useNativeMentionsCapability } from '@/lib/native-mentions';
import { X } from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { useProjectResolvedConfig } from '@/hooks/use-project-resolved-config';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { TemplatePickerModal } from './template-picker-modal';
import { AppDialog } from './overlay-primitives';
import { PersonAvatar } from './person-avatar';
import { StatusMark } from './status-mark';
import { PriorityTag } from './priority-tag';
import { TaskFieldMenu } from './task-field-menu';
import { taskDescriptionWithSource, type TaskSourceLink } from '@/lib/task-source-link';

export type TaskQuickCreateDraft = {title:string;description?:string;status?:string;priority?:string;assignee_id?:string;due_date?:string};
export type TaskQuickCreateNotice = { queued: false; reason: string; message: string };
export type TaskQuickCreateResult = {
  task?: Record<string, unknown>;
  agentDispatchNotice?: TaskQuickCreateNotice | null;
  /** Where the task went. */
  projectId?: string;
};
export type TaskQuickCreateProject = { id: string; name: string; prefix: string };

type Props = {
  /** Null only with `projects`: the person has to choose. */
  projectId: string | null;
  /** Shows the project the task goes to and lets the person change it, where no project is open. */
  projects?: TaskQuickCreateProject[];
  defaultStatus?: string;
  initialTitle?: string;
  initialDescription?: string;
  defaultDueDate?: string;
  defaultPriority?: string;
  defaultAssigneeId?: string | null;
  sourceMessageId?: string;
  sourceLink?: TaskSourceLink;
  beforeCreate?: () => Promise<void>;
  onReview?: (draft: TaskQuickCreateDraft) => void | Promise<void>;
  onClose: () => void;
  onCreated: (result?: TaskQuickCreateResult) => void;
};

const DEFAULT_STATUS_OPTIONS = [
  { value: 'backlog', label: statusLabel('backlog') },
  { value: 'todo', label: statusLabel('todo') },
  { value: 'in_progress', label: statusLabel('in_progress') },
  { value: 'in_review', label: statusLabel('in_review') },
];

const PRIORITY_OPTIONS = ['p0', 'p1', 'p2', 'p3'];
const CHOOSE_PROJECT = 'Choose a project for this task.';

export function TaskQuickCreate({ projectId: firstProjectId, projects, defaultStatus, initialTitle, initialDescription, defaultDueDate, defaultPriority, defaultAssigneeId, sourceMessageId, sourceLink, beforeCreate, onReview, onClose, onCreated }: Props) {
  const [title, setTitle] = useState(initialTitle || '');
  const [chosenId, setChosenId] = useState(firstProjectId);
  const projectId = projects ? chosenId : firstProjectId;
  const [status, setStatus] = useState(defaultStatus || 'backlog');
  const [priority, setPriority] = useState(defaultPriority || 'p2');
  const [assigneeId, setAssigneeId] = useState<string | null>(defaultAssigneeId ?? null);
  const [description, setDescription] = useState(initialDescription || '');
  const mentionsEnabled = useNativeMentionsCapability();
  const [dueDate, setDueDate] = useState(defaultDueDate || '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null);
  const [savedTaskId, setSavedTaskId] = useState<string | null>(null);
  const [members, setMembers] = useState<{ id: string; name: string; avatar_url: string | null; kind?: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null }[]>([]);
  const deftyId = useDeftyUserId();
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  // Task 4.11 — resolved skill config drives custom fields + status vocab.
  const { config: resolvedConfig } = useProjectResolvedConfig(projectId);
  const [metadata, setMetadata] = useState<Record<string, any>>({});
  const STATUS_OPTIONS = !onReview && resolvedConfig?.statuses && resolvedConfig.statuses.length > 0
    ? [...resolvedConfig.statuses]
        .filter((s) => s.id !== 'done' && s.id !== 'cancelled' && s.id !== 'won' && s.id !== 'lost')
        .sort((a, b) => a.order - b.order)
        .map((s) => ({ value: s.id, label: s.label }))
    : DEFAULT_STATUS_OPTIONS;
  const customFields = onReview ? [] : resolvedConfig?.custom_fields ?? [];

  // If the user hasn't explicitly picked a status and the current value is
  // not in the resolved-config list (e.g. Sales skill has 'new' instead of
  // 'backlog'), fall back to the first status.
  useEffect(() => {
    if (!resolvedConfig) return;
    if (!STATUS_OPTIONS.some((s) => s.value === status)) {
      setStatus(STATUS_OPTIONS[0]?.value || 'backlog');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedConfig]);

  const titleRef = useRef<HTMLInputElement>(null);
  const createIntentRef = useRef(createNativeCreateIntent(`task:${projectId}:quick-create`));
  const sourceCreateAttempted = useRef(false);
  const handleClose = useCallback(() => {
    if (submitting) return;
    // Keep the same Email transfer key when a create response was lost.
    if (!onReview && (!sourceLink || !sourceCreateAttempted.current)) createIntentRef.current.cancel();
    onClose();
  }, [onClose, submitting, sourceLink, onReview]);

  useEffect(() => {
    async function load() {
      const res = await api.get('/api/members');
      if (res.ok) setMembers(await res.json());
    }
    load();
  }, []);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || submitting || savedTaskId) return;
    if (!projectId) return setError(CHOOSE_PROJECT);

    setSubmitting(true);
    setError(null);

    try {
      const body: Record<string, any> = { title: title.trim() };
      // A review hands the words back to this form, so they stay as typed. A task keeps them as HTML that reads the same.
      if (description.trim()) body.description = onReview ? description.trim() : plainTextToHtml(description);
      if (sourceLink) body.description = taskDescriptionWithSource(description, sourceLink);
      if (status && status !== 'backlog') body.status = status;
      if (priority && priority !== 'p2') body.priority = priority;
      if (assigneeId) body.assignee_id = assigneeId;
      if (dueDate) body.due_date = dueDate;
      if (sourceMessageId) body.source_message_id = sourceMessageId;
      // Task 4.11 — include skill-defined custom fields.
      const filledMetadata: Record<string, any> = {};
      for (const [k, v] of Object.entries(metadata)) {
        if (v !== '' && v !== null && v !== undefined) filledMetadata[k] = v;
      }
      if (Object.keys(filledMetadata).length > 0) body.metadata = filledMetadata;
      // Strip any null/undefined values to avoid Zod validation issues
      for (const key of Object.keys(body)) {
        if (body[key] === null || body[key] === undefined) {
          delete body[key];
        }
      }
      if (onReview) { await onReview(body as TaskQuickCreateDraft); setSubmitting(false); return; }
      const intentKey = await createIntentRef.current.keyFor(projects ? { ...body, project_id: projectId } : body);
      await beforeCreate?.();
      sourceCreateAttempted.current = Boolean(sourceLink);
      const res = await api.post(`/api/projects/${projectId}/tasks`, body, {
        headers: { 'Idempotency-Key': intentKey },
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Failed to create task' }));
        throw new Error(data.error || 'Failed to create task');
      }

      const createdData = await res.json().catch(() => null) as Record<string, unknown> | null;
      createIntentRef.current.acknowledgeSuccess(intentKey);

      const rawNotice = createdData?.agent_dispatch_notice;
      const agentDispatchNotice: TaskQuickCreateNotice | null =
        rawNotice
        && typeof rawNotice === 'object'
        && (rawNotice as Record<string, unknown>).queued === false
        && typeof (rawNotice as Record<string, unknown>).message === 'string'
          ? {
              queued: false,
              reason: typeof (rawNotice as Record<string, unknown>).reason === 'string'
                ? String((rawNotice as Record<string, unknown>).reason)
                : 'enqueue_failed',
              message: String((rawNotice as Record<string, unknown>).message),
            }
          : null;

      if (agentDispatchNotice) {
        setSavedTaskId(typeof createdData?.id === 'string' ? createdData.id : 'saved');
        setDispatchNotice(agentDispatchNotice.message);
        setSubmitting(false);
      }

      onCreated({
        task: createdData ?? undefined,
        agentDispatchNotice,
        projectId,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
      setSubmitting(false);
    }
  };

  const assignee = assigneeId ? members.find((m) => m.id === assigneeId) : undefined;

  return (
    <>
      {/* Out of the way while a template is picked; what was typed stays. */}
      <AppDialog
        open={!templatePickerOpen}
        onClose={handleClose}
        title="New task"
        width={520}
        initialFocusRef={titleRef}
        headerActions={<button type="button" onClick={handleClose} className="deft-icon-button" aria-label="Close"><X size={16} aria-hidden="true" /></button>}
      >
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {/* Title and description */}
            <div className="flex flex-col gap-2">
              <input
                ref={titleRef}
                maxLength={onReview ? 512 : undefined}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Task title"
                aria-label="Task title"
                className="deft-input min-h-10 text-[14px] font-medium"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !isComposingKey(e)) {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
              />
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={onReview ? 20000 : undefined}
                placeholder="Add a description..."
                aria-label="Description"
                rows={3}
                className="deft-input resize-none"
              />
              {mentionsEnabled && /(?:^|\s)@/.test(description) && (
                <p role="status" className="text-[12px] leading-4 text-[var(--on-surface-variant)]">
                  A typed name won’t notify anyone here. After creating the task, type @ in its description and choose them from the list.
                </p>
              )}
              {sourceLink && <a href={sourceLink.href} target="_blank" rel="noopener noreferrer" className="w-fit text-[12px] leading-4 text-[var(--primary)] underline">{sourceLink.label}</a>}
            </div>

            {/* Fields */}
            <div className="flex flex-wrap items-center gap-2">
              {projects && (
                <TaskFieldMenu
                  label="Project"
                  width={260}
                  value={{ text: projects.find((project) => project.id === projectId)?.name ?? 'Choose a project' }}
                  items={projects.map((project) => ({ label: project.name, checked: project.id === projectId, onSelect: () => { setChosenId(project.id); setError((now) => (now === CHOOSE_PROJECT ? null : now)); } }))}
                />
              )}
              <TaskFieldMenu
                label="Status"
                value={{ text: STATUS_OPTIONS.find((s) => s.value === status)?.label ?? 'Status', show: <><StatusMark status={status} size={14} decorative />{STATUS_OPTIONS.find((s) => s.value === status)?.label}</> }}
                items={STATUS_OPTIONS.map((opt) => ({ label: opt.label, icon: <StatusMark status={opt.value} size={14} decorative />, checked: status === opt.value, onSelect: () => setStatus(opt.value) }))}
              />
              <TaskFieldMenu
                label="Priority"
                width={160}
                value={{ text: priority.toUpperCase(), show: <PriorityTag priority={priority} /> }}
                items={PRIORITY_OPTIONS.map((opt) => ({ label: opt.toUpperCase(), checked: priority === opt, onSelect: () => setPriority(opt) }))}
              />
              <TaskFieldMenu
                label="Assignee"
                width={240}
                value={{ text: assignee?.name || 'Assignee', show: assignee ? <><PersonAvatar name={assignee.name} avatarUrl={assignee.avatar_url} kind={assignee.kind} isDefty={assignee.id === deftyId} size={18} /><span className="min-w-0 truncate">{assignee.name}</span></> : undefined }}
                items={[
                  { label: 'Unassigned', checked: !assigneeId, onSelect: () => setAssigneeId(null) },
                  ...members.map((m) => ({ label: m.name, icon: <PersonAvatar name={m.name} avatarUrl={m.avatar_url} kind={m.kind} isDefty={m.id === deftyId} size={18} />, checked: assigneeId === m.id, unavailable: askForAccess(m), onSelect: () => setAssigneeId(m.id) })),
                ]}
              />

              {/* Due date */}
              <div className="relative">
                {!dueDate && (
                  <span aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[13px] text-[var(--on-surface-variant)]">
                    Set due date
                  </span>
                )}
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  aria-label="Due date"
                  className="deft-input deft-num min-h-7 w-[136px] px-2.5 text-[13px]"
                  style={{ color: dueDate ? undefined : 'transparent' }}
                />
              </div>
            </div>

            {/* Task 4.11 — Custom fields from the resolved skill config */}
            {customFields.length > 0 && (
              <div className="grid grid-cols-[100px_1fr] items-center gap-x-3 gap-y-2">
                {customFields.map((field) => {
                  const val = metadata[field.id] ?? '';
                  const setVal = (v: any) => setMetadata((m) => ({ ...m, [field.id]: v }));
                  const shared = { className: 'deft-input text-[13px]', 'aria-label': field.label };
                  let input: React.ReactNode;
                  if (field.type === 'textarea') {
                    input = <textarea value={val} onChange={(e) => setVal(e.target.value)} rows={2} {...shared} />;
                  } else if (field.type === 'select') {
                    input = (
                      <select value={val} onChange={(e) => setVal(e.target.value)} {...shared}>
                        <option value="">—</option>
                        {(field.options ?? []).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    );
                  } else if (field.type === 'date') {
                    input = <input type="date" value={val} onChange={(e) => setVal(e.target.value)} {...shared} />;
                  } else if (field.type === 'number' || field.type === 'currency') {
                    input = <input type="number" value={val} onChange={(e) => setVal(e.target.value === '' ? '' : Number(e.target.value))} {...shared} placeholder={field.type === 'currency' ? '0' : ''} />;
                  } else if (field.type === 'url') {
                    input = <input type="url" value={val} onChange={(e) => setVal(e.target.value)} {...shared} placeholder="https://…" />;
                  } else if (field.type === 'user') {
                    input = (
                      <select value={val} onChange={(e) => setVal(e.target.value)} {...shared}>
                        <option value="">Unassigned</option>
                        {members.map((m) => {
                          const option = personFieldOption(m);
                          return <option key={m.id} value={m.id} disabled={option.disabled}>{option.label}</option>;
                        })}
                      </select>
                    );
                  } else {
                    input = <input type="text" value={val} onChange={(e) => setVal(e.target.value)} {...shared} />;
                  }
                  return (
                    <div key={field.id} className="contents">
                      <span className="deft-label">{field.label}</span>
                      {input}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Agent handoff notice when task saved but agent was not queued */}
            {dispatchNotice && (
              <p role="status" className="rounded-md border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-3 py-2 text-[13px] leading-5 text-[var(--on-surface)]">
                {dispatchNotice}
              </p>
            )}

            {/* Error */}
            {error && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}

            {/* Footer: inside the form, so Enter and the button do the same thing */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ghost-border)] pt-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-[12px] leading-4 text-[var(--outline)] max-sm:hidden">
                  Press Enter to create
                </span>
                {!onReview && projectId && <button type="button" onClick={() => setTemplatePickerOpen(true)} className="deft-btn deft-btn-ghost deft-btn-sm">
                  + from template
                </button>}
              </div>
              <div className="ml-auto flex items-center gap-2">
                <button type="button" onClick={handleClose} className="deft-btn deft-btn-secondary">
                  {savedTaskId ? 'Close' : 'Cancel'}
                </button>
                <button type="submit" disabled={!title.trim() || submitting || Boolean(savedTaskId)} aria-busy={submitting} className="deft-btn deft-btn-primary">
                  {savedTaskId ? 'Task saved' : submitting ? (onReview ? 'Preparing review...' : 'Creating...') : (onReview ? 'Review audience' : 'Create task')}
                </button>
              </div>
            </div>
          </form>
      </AppDialog>

      {!onReview && projectId && templatePickerOpen && (
        <TemplatePickerModal
          projectId={projectId}
          onClose={() => setTemplatePickerOpen(false)}
          onApplied={(count) => {
            setTemplatePickerOpen(false);
            onCreated();
            // Board re-renders via WebSocket task:created events.
            // Inline success: close the quick-create modal too.
            void count;
          }}
        />
      )}
    </>
  );
}
