'use client';

// Task 5.7 — Task rules settings page. Lists workflow_rules for the org and a
// form to make or edit one: what starts it (a status, a new task, an
// assignment), in which project, and its steps.
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { useToast, withdrawToast } from '@/components/toast';
import ConfirmDialog from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { RuleWebAddress, WebAddressSecret, WhatIsSent } from '@/components/task-rule-web-address';
import { useAuth } from '@/lib/auth-context';
import { canWriteWorkflowRules, workflowRulesReadOnlyReason } from '@/lib/workflow-rules-access';
import {
  RULE_STARTS, TARGET_STATUSES, ruleGapText, ruleStartText, ruleSteps, ruleStepsText, SEND_STEP, stepsFitForm, type RuleStep, type TaskRule,
} from '@/lib/task-rules';
import { Bell, CheckSquare, Loader2, MessageSquare, Pencil, Plus, Tags, Trash2, Zap, X } from 'lucide-react';

type Label = { id: string; name: string; color: string };
type Member = { id: string; name: string; email: string };
type Project = { id: string; name: string };

type ActionKind = 'add_comment' | 'assign_to' | 'add_label' | 'notify';
/** The web address is kept with the rule's settings, not among its steps. */
type FormAction = ActionKind | typeof SEND_STEP;

/** A list a picker is filled from. Until it has come, an empty picker is not "there are none". */
type Lookup = 'loading' | 'ok' | { refused: boolean };

export default function TaskRulesPage() {
  const { user } = useAuth();
  // Only an owner or admin manages task rules (the API refuses everyone else).
  // A member reads them, with each rule's state as plain text and one line
  // saying who can change them; a guest is sent none.
  const canWrite = canWriteWorkflowRules(user?.role);
  const readOnlyReason = workflowRulesReadOnlyReason(user?.role);
  const [rules, setRules] = useState<TaskRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const toast = useToast();
  const [ruleToDelete, setRuleToDelete] = useState<TaskRule | null>(null);

  const [name, setName] = useState('');
  /** The rule being edited; null while a new one is made. */
  const [editing, setEditing] = useState<TaskRule | null>(null);
  const [start, setStart] = useState<string>('task.status_changed');
  const [toStatus, setToStatus] = useState('done');
  const [projectId, setProjectId] = useState('');
  const [saving, setSaving] = useState(false);
  const [selectedActions, setSelectedActions] = useState<Set<FormAction>>(new Set());
  const [commentTemplate, setCommentTemplate] = useState('');
  const [assignToUserId, setAssignToUserId] = useState('');
  const [labelId, setLabelId] = useState('');
  const [notifyUserId, setNotifyUserId] = useState('');
  const [webAddress, setWebAddress] = useState('');
  /** A signing secret just made, until its reader has saved it. */
  const [newSecret, setNewSecret] = useState<{ ruleName: string; secret: string } | null>(null);

  const [labels, setLabels] = useState<Label[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [labelsLookup, setLabelsLookup] = useState<Lookup>('loading');
  const [membersLookup, setMembersLookup] = useState<Lookup>('loading');
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLookup, setProjectsLookup] = useState<Lookup>('loading');

  const loadLabels = useCallback(async () => {
    setLabelsLookup('loading');
    const answer = await read<Label[] | { labels?: Label[] }>(api.get('/api/tasks/labels'));
    if (answer.ok) setLabels(Array.isArray(answer.data) ? answer.data : (answer.data.labels || []));
    setLabelsLookup(answer.ok ? 'ok' : { refused: answer.refused });
  }, []);

  const loadMembers = useCallback(async () => {
    setMembersLookup('loading');
    const answer = await read<Member[] | { members?: Member[] }>(api.get('/api/members'));
    if (answer.ok) setMembers(Array.isArray(answer.data) ? answer.data : (answer.data.members || []));
    setMembersLookup(answer.ok ? 'ok' : { refused: answer.refused });
  }, []);

  const loadProjects = useCallback(async () => {
    setProjectsLookup('loading');
    const answer = await read<Project[] | { projects?: Project[] }>(api.get('/api/projects'));
    if (answer.ok) setProjects(Array.isArray(answer.data) ? answer.data : (answer.data.projects || []));
    setProjectsLookup(answer.ok ? 'ok' : { refused: answer.refused });
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    const [list] = await Promise.all([
      read<TaskRule[]>(api.get('/api/workflows')),
      loadLabels(),
      loadMembers(),
      loadProjects(),
    ]);
    setLoadFailed(list.ok ? null : { refused: list.refused });
    if (list.ok) setRules(list.data);
    setLoading(false);
  }, [loadLabels, loadMembers, loadProjects]);

  useEffect(() => { load(); }, [load]);

  const resetForm = () => {
    setEditing(null);
    setName('');
    setStart('task.status_changed');
    setToStatus('done');
    setProjectId('');
    setSelectedActions(new Set());
    setCommentTemplate('');
    setAssignToUserId('');
    setLabelId('');
    setNotifyUserId('');
    setWebAddress('');
  };

  const closeForm = () => { resetForm(); setCreating(false); };

  const editRule = (rule: TaskRule) => {
    resetForm();
    setEditing(rule);
    setName(rule.name);
    setStart(rule.trigger_type);
    setToStatus(typeof rule.trigger_config?.to_status === 'string' ? rule.trigger_config.to_status : '');
    setProjectId(rule.project_id ?? '');
    const steps = ruleSteps(rule);
    const valueOf = (kind: ActionKind, field: string) => {
      const value = steps.find((step) => step.kind === kind)?.[field];
      return typeof value === 'string' ? value : '';
    };
    setSelectedActions(new Set<FormAction>([
      ...(stepsFitForm(steps) ? steps.map((step) => step.kind as ActionKind) : []), ...(rule.web_address ? [SEND_STEP] as const : []),
    ]));
    setWebAddress(rule.web_address?.url ?? '');
    setCommentTemplate(valueOf('add_comment', 'template'));
    setAssignToUserId(valueOf('assign_to', 'user_id'));
    setLabelId(valueOf('add_label', 'label_id'));
    setNotifyUserId(valueOf('notify', 'user_id'));
    setCreating(true);
  };

  const toggleAction = (kind: FormAction) => {
    setSelectedActions((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  // A chosen action whose list has not come would be left out of the rule without a word.
  const lookupMissing = (selectedActions.has('add_label') && labelsLookup !== 'ok')
    || ((selectedActions.has('assign_to') || selectedActions.has('notify')) && membersLookup !== 'ok');
  // Every ticked action needs its value: one without it would be left out of the rule without a word.
  const unfilled = [
    selectedActions.has('add_comment') && !commentTemplate.trim() && 'write the comment',
    selectedActions.has('assign_to') && !members.some((m) => m.id === assignToUserId) && 'choose who to assign it to',
    selectedActions.has('add_label') && !labels.some((l) => l.id === labelId) && 'choose a label',
    selectedActions.has('notify') && !members.some((m) => m.id === notifyUserId) && 'choose who to notify',
    selectedActions.has(SEND_STEP) && !/^https:\/\/[^/\s]/i.test(webAddress.trim()) && 'enter a web address that starts with https://',
  ].filter(Boolean);
  /** Steps this form has no line for stay as they are. */
  const keepsSteps = editing !== null && !stepsFitForm(ruleSteps(editing));
  const ready = Boolean(name.trim()) && !saving && !lookupMissing && unfilled.length === 0 && (keepsSteps || selectedActions.size > 0);
  const firstOption = (lookup: Lookup, pick: string) => (lookup === 'ok' ? pick : lookup === 'loading' ? 'Loading...' : 'Not loaded');

  const handleSave = async () => {
    if (!ready) return;
    const before = editing ? ruleSteps(editing) : [];
    // What a step holds beside the form's value (a notice's own title) stays.
    const step = (kind: ActionKind, value: Record<string, string>): RuleStep => ({ ...before.find((one) => one.kind === kind), kind, ...value });
    const values: Record<ActionKind, Record<string, string>> = {
      add_comment: { template: commentTemplate.trim() }, assign_to: { user_id: assignToUserId },
      add_label: { label_id: labelId }, notify: { user_id: notifyUserId },
    };
    const actions = [...selectedActions].flatMap((kind) => kind === SEND_STEP ? [] : [step(kind, values[kind])]);
    const address = selectedActions.has(SEND_STEP) ? webAddress.trim() : null;
    const body = {
      name: name.trim(),
      trigger_type: start,
      trigger_config: start === 'task.status_changed' && toStatus ? { to_status: toStatus } : {},
      project_id: projectId || null,
      ...(keepsSteps ? {} : {
        action_type: actions.length === 0 ? SEND_STEP : actions.length === 1 ? actions[0]!.kind : 'composite',
        action_config: actions.length === 0 ? {} : actions.length === 1 ? actions[0] : { actions },
      }),
      // Sent only when it changes: what is left out stays.
      ...(address !== (editing?.web_address?.url ?? null) ? { web_address: address } : {}),
    };
    setSaving(true);
    const once = `rule-save:${editing?.id ?? 'new'}`;
    const saved = await read<{ web_address_secret?: string }>(editing ? api.patch(`/api/workflows/${editing.id}`, body) : api.post('/api/workflows', { ...body, is_active: true }));
    setSaving(false);
    if (!saved.ok) toast({ message: `Could not ${editing ? 'save' : 'create'} the task rule. ${saved.reason}`, tone: 'error', once });
    else {
      withdrawToast(once);
      const secret = saved.data.web_address_secret;
      setNewSecret(secret ? { ruleName: body.name, secret } : null);
      closeForm();
      await load();
    }
  };

  const handleToggleActive = async (rule: TaskRule) => {
    const changed = await send(api.patch(`/api/workflows/${rule.id}`, { is_active: !rule.is_active }));
    const once = `rule-active:${rule.id}`;
    if (!changed.ok) return toast({ message: `Could not change ${rule.name}. ${changed.reason}`, tone: 'error', once });
    withdrawToast(once);
    await load();
  };

  const handleDelete = async (rule: TaskRule) => {
    setRuleToDelete(null);
    const deleted = await send(api.delete(`/api/workflows/${rule.id}`));
    const once = `rule-delete:${rule.id}`;
    if (!deleted.ok) return toast({ message: `Could not delete ${rule.name}. ${deleted.reason}`, tone: 'error', once });
    for (const what of ['delete', 'active', 'save']) withdrawToast(`rule-${what}:${rule.id}`);
    setRules((prev) => prev.filter((r) => r.id !== rule.id));
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-[820px] mx-auto px-6 py-8">
        <div className="mb-6 flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
          <div>
            <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
              Task rules
            </h1>
            <p className="lede mt-0.5">
              Let Deft take a simple, repeatable step when a task is created, assigned or moved. A rule acts for the person who saved it last.
            </p>
            {readOnlyReason && (
              <p className="text-[12px] mt-2 text-[var(--on-surface-variant)]">
                {readOnlyReason}
              </p>
            )}
          </div>
          {canWrite && !creating && (
            <button onClick={() => setCreating(true)}
              className="deft-btn deft-btn-primary shrink-0">
              <Plus size={14} /> New task rule
            </button>
          )}
        </div>

        <div className="grid gap-3 md:grid-cols-3 mb-6">
          <WorkflowNote icon={CheckSquare} title="From any change" body="A rule starts when a task is created, assigned or moved to a status, by a person, an app or an agent." />
          <WorkflowNote icon={MessageSquare} title="Simple actions" body="Add a comment or label, assign the task, notify someone or send a message to a web address." />
          <WorkflowNote icon={Bell} title="Not from imports" body="Imported tasks and tasks from a template do not start rules. Neither do the steps of a rule." />
        </div>

        {canWrite && creating && (
          <section key={editing?.id ?? 'new'} ref={bringIntoView} aria-labelledby="task-rule-form-title" className="deft-soft-card mb-6 p-4">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Zap size={14} className="text-[var(--primary)]" />
                <h2 id="task-rule-form-title" className="text-[13px] font-semibold text-[var(--on-surface)]">
                  {editing ? 'Edit task rule' : 'New task rule'}
                </h2>
              </div>
              <button onClick={closeForm} className="deft-icon-button" aria-label={editing ? 'Close without saving' : 'Close the new task rule'}>
                <X size={16} />
              </button>
            </div>

            <label htmlFor="task-rule-name" className="deft-label block mb-1">Name</label>
            <input id="task-rule-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Mark shipped on done"
              className="deft-input w-full mb-3" />

            <label htmlFor="task-rule-start" className="deft-label block mb-1">When</label>
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <select id="task-rule-start" value={start} onChange={(e) => setStart(e.target.value)} className="deft-input w-auto max-w-full">
                {RULE_STARTS.map((one) => <option key={one.value} value={one.value}>{one.label}</option>)}
              </select>
              {start === 'task.status_changed' && (
                <select value={toStatus} onChange={(e) => setToStatus(e.target.value)}
                  aria-label="Status that starts the rule" className="deft-input w-auto">
                  {!TARGET_STATUSES.some((s) => s.value === toStatus) && (
                    <option value={toStatus}>{toStatus === 'backlog' ? 'Backlog' : 'Any status'}</option>
                  )}
                  {TARGET_STATUSES.map((s) => (
                    <option key={s.value} value={s.value}>{s.label}</option>
                  ))}
                </select>
              )}
            </div>

            <label htmlFor="task-rule-project" className="deft-label block mb-1">Project</label>
            <select id="task-rule-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}
              className="deft-input w-full sm:w-auto sm:min-w-[220px] max-w-full mb-4">
              <option value="">All projects</option>
              {editing?.project_id && !projects.some((p) => p.id === editing.project_id) && (
                <option value={editing.project_id}>{editing.project_name ?? 'This project'}{editing.project_deleted ? ' (deleted)' : ''}</option>
              )}
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>

            <p id="task-rule-steps" className="deft-label block mb-2">
              Actions (pick one or more)
            </p>
            {keepsSteps ? (
              <p className="text-[12px] text-[var(--on-surface-variant)]">This rule has actions that can’t be edited here. They stay as they are.</p>
            ) : (
            <div className="space-y-2" role="group" aria-labelledby="task-rule-steps">
              <ActionRow label="Add a comment" enabled={selectedActions.has('add_comment')}
                onToggle={() => toggleAction('add_comment')}>
                <input value={commentTemplate} aria-label="Comment text" onChange={(e) => setCommentTemplate(e.target.value)}
                  placeholder="Comment text..."
                  disabled={!selectedActions.has('add_comment')}
                  className="deft-input w-full" />
              </ActionRow>
              <ActionRow label="Assign to user" enabled={selectedActions.has('assign_to')}
                onToggle={() => toggleAction('assign_to')}>
                <select value={assignToUserId} aria-label="Who to assign it to" onChange={(e) => setAssignToUserId(e.target.value)}
                  disabled={!selectedActions.has('assign_to') || membersLookup !== 'ok'}
                  className="deft-input w-full">
                  <option value="">{firstOption(membersLookup, 'Pick a user...')}</option>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.name || m.email}</option>)}
                </select>
              </ActionRow>
              <ActionRow label="Add label" enabled={selectedActions.has('add_label')}
                onToggle={() => toggleAction('add_label')}>
                <select value={labelId} aria-label="Label to add" onChange={(e) => setLabelId(e.target.value)}
                  disabled={!selectedActions.has('add_label') || labelsLookup !== 'ok'}
                  className="deft-input w-full">
                  <option value="">{firstOption(labelsLookup, 'Pick a label...')}</option>
                  {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </ActionRow>
              <ActionRow label="Notify user" enabled={selectedActions.has('notify')}
                onToggle={() => toggleAction('notify')}>
                <select value={notifyUserId} aria-label="Who to notify" onChange={(e) => setNotifyUserId(e.target.value)}
                  disabled={!selectedActions.has('notify') || membersLookup !== 'ok'}
                  className="deft-input w-full">
                  <option value="">{firstOption(membersLookup, 'Pick a user...')}</option>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.name || m.email}</option>)}
                </select>
              </ActionRow>
            </div>
            )}
            <div className="mt-2">
              <ActionRow label="Send to a web address" enabled={selectedActions.has(SEND_STEP)}
                onToggle={() => toggleAction(SEND_STEP)}>
                <input type="url" inputMode="url" autoComplete="off" spellCheck={false} aria-label="Web address"
                  value={webAddress} onChange={(e) => setWebAddress(e.target.value)}
                  placeholder="https://..."
                  disabled={!selectedActions.has(SEND_STEP)}
                  className="deft-input w-full" />
              </ActionRow>
              {selectedActions.has(SEND_STEP) && <WhatIsSent />}
            </div>

            {unfilled.length > 0 && (
              <p className="mt-3 text-[12px] text-[var(--on-surface-variant)]">To {editing ? 'save' : 'create'} the rule: {unfilled.join(', ')}.</p>
            )}
            {typeof projectsLookup === 'object' && (
              <LoadFailed what="projects" refused={projectsLookup.refused} onRetry={() => void loadProjects()} className="mt-3" />
            )}
            {typeof membersLookup === 'object' && (
              <LoadFailed what="people" refused={membersLookup.refused} onRetry={() => void loadMembers()} className="mt-3" />
            )}
            {typeof labelsLookup === 'object' && (
              <LoadFailed what="labels" refused={labelsLookup.refused} onRetry={() => void loadLabels()} className="mt-3" />
            )}

            <div className="flex justify-end gap-2 mt-4">
              <button onClick={closeForm}
                className="deft-btn deft-btn-ghost">
                Cancel
              </button>
              <button onClick={() => void handleSave()}
                disabled={!ready}
                className="deft-btn deft-btn-primary">
                {editing ? 'Save task rule' : 'Create task rule'}
              </button>
            </div>
          </section>
        )}

        {canWrite && newSecret && (
          <WebAddressSecret key={newSecret.secret} {...newSecret} onDone={() => setNewSecret(null)} />
        )}

        {loading ? (
          <div className="flex items-center justify-center py-16" role="status" aria-label="Loading task rules">
            <Loader2 size={22} className="animate-spin text-[var(--on-surface-variant)]" />
          </div>
        ) : loadFailed ? (
          <LoadFailed what="task rules" refused={loadFailed.refused} onRetry={() => void load()} />
        ) : rules.length === 0 ? (
          <div className="deft-soft-card">
            <EmptyState
              icon={<Zap size={18} />}
              title="No task rules yet."
              description={canWrite ? 'Start with a small rule like adding a label or notifying a lead when work moves to review.' : 'Rules run when a task is created, assigned or moved.'}
            />
          </div>
        ) : (
          <div className="space-y-2">
            {rules.map((rule) => {
              const gap = canWrite ? ruleGapText(rule) : null;
              return (
                <div key={rule.id} className="deft-soft-card p-3">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="text-[13px] font-medium truncate text-[var(--on-surface)]">
                      {rule.name}
                    </div>
                    <div className="text-[11px] mt-0.5 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                      {ruleStartText(rule)}: {ruleStepsText(rule)}
                    </div>
                    {gap && <p className="mt-1 text-xs text-[var(--on-surface)] [overflow-wrap:anywhere]">{gap}</p>}
                  </div>
                  {canWrite && (
                  <div className="flex items-center gap-2">
                    <button onClick={() => handleToggleActive(rule)} data-selected={rule.is_active} className="deft-chip">
                      {rule.is_active ? 'Active' : 'Paused'}
                    </button>
                    <button onClick={() => editRule(rule)}
                      className="deft-icon-button" title="Edit" aria-label={`Edit ${rule.name}`}>
                      <Pencil size={13} />
                    </button>
                    <button onClick={() => setRuleToDelete(rule)}
                      className="deft-icon-button" title="Delete" aria-label={`Delete ${rule.name}`}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                  )}
                  {!canWrite && (
                    <span className="deft-chip" data-selected={rule.is_active}>
                      {rule.is_active ? 'Active' : 'Paused'}
                    </span>
                  )}
                  </div>
                  {canWrite && rule.web_address && (
                    <RuleWebAddress rule={rule} onChanged={() => void load()}
                      onSecret={(secret) => setNewSecret({ ruleName: rule.name, secret })} />
                  )}
                </div>
              );
            })}
          </div>
        )}
        {ruleToDelete && (
          <ConfirmDialog
            danger
            title="Delete task rule?"
            message={`"${ruleToDelete.name}" will be deleted and will stop running when tasks change.`}
            confirmLabel="Delete task rule"
            onCancel={() => setRuleToDelete(null)}
            onConfirm={() => void handleDelete(ruleToDelete)}
          />
        )}
      </div>
    </div>
  );
}

function WorkflowNote({
  icon: Icon,
  title,
  body,
}: {
  icon: typeof Tags;
  title: string;
  body: string;
}) {
  return (
    <div className="deft-soft-card p-4">
      <Icon size={16} strokeWidth={1.75} className="text-[var(--primary)]" />
      <p className="text-[13px] font-semibold mt-3 text-[var(--on-surface)]">{title}</p>
      <p className="text-[12px] leading-relaxed mt-1 text-[var(--on-surface-variant)]">{body}</p>
    </div>
  );
}

function ActionRow({
  label,
  enabled,
  onToggle,
  children,
}: {
  label: string;
  enabled: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 p-2 rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)]">
      <label className="flex items-center gap-2 min-w-[130px] flex-shrink-0 cursor-pointer max-[720px]:min-h-11 pointer-coarse:min-h-11">
        <input type="checkbox" checked={enabled} onChange={onToggle} />
        <span className="text-[12px] text-[var(--on-surface)]">{label}</span>
      </label>
      <div className="flex-1 min-w-[180px]">{children}</div>
    </div>
  );
}
