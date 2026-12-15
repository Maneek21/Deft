'use client';

// Task 5.7 — Task rules settings page. Lists workflow_rules for the org
// and a minimal create form: trigger (status-changed + target status)
// and action checkboxes (add_comment / assign_to / add_label / notify).
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { useToast } from '@/components/toast';
import ConfirmDialog from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { useAuth } from '@/lib/auth-context';
import { canWriteWorkflowRules, workflowRulesReadOnlyReason } from '@/lib/workflow-rules-access';
import { Bell, CheckSquare, Loader2, MessageSquare, Plus, Tags, Trash2, Zap, X } from 'lucide-react';

type WorkflowRule = {
  id: string;
  name: string;
  trigger_type: string;
  trigger_config: Record<string, unknown>;
  action_type: string;
  action_config: Record<string, unknown>;
  is_active: boolean;
  created_at: string;
};

type Label = { id: string; name: string; color: string };
type Member = { id: string; name: string; email: string };

type ActionKind = 'add_comment' | 'assign_to' | 'add_label' | 'notify';

/** A list a picker is filled from. Until it has come, an empty picker is not "there are none". */
type Lookup = 'loading' | 'ok' | { refused: boolean };

const TARGET_STATUSES: Array<{ value: string; label: string }> = [
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'in_review', label: 'In Review' },
  { value: 'done', label: 'Done' },
  { value: 'cancelled', label: 'Cancelled' },
];

export default function TaskRulesPage() {
  const { user } = useAuth();
  // Only an owner or admin manages task rules (the API refuses everyone else).
  // A member reads them, with each rule's state as plain text and one line
  // saying who can change them; a guest is sent none.
  const canWrite = canWriteWorkflowRules(user?.role);
  const readOnlyReason = workflowRulesReadOnlyReason(user?.role);
  const [rules, setRules] = useState<WorkflowRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const toast = useToast();
  const [ruleToDelete, setRuleToDelete] = useState<WorkflowRule | null>(null);

  const [name, setName] = useState('');
  const [toStatus, setToStatus] = useState('done');
  const [selectedActions, setSelectedActions] = useState<Set<ActionKind>>(new Set());
  const [commentTemplate, setCommentTemplate] = useState('');
  const [assignToUserId, setAssignToUserId] = useState('');
  const [labelId, setLabelId] = useState('');
  const [notifyUserId, setNotifyUserId] = useState('');

  const [labels, setLabels] = useState<Label[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [labelsLookup, setLabelsLookup] = useState<Lookup>('loading');
  const [membersLookup, setMembersLookup] = useState<Lookup>('loading');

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

  const load = useCallback(async () => {
    setLoading(true);
    const [list] = await Promise.all([
      read<WorkflowRule[]>(api.get('/api/workflows')),
      loadLabels(),
      loadMembers(),
    ]);
    setLoadFailed(list.ok ? null : { refused: list.refused });
    if (list.ok) setRules(list.data);
    setLoading(false);
  }, [loadLabels, loadMembers]);

  useEffect(() => { load(); }, [load]);

  const resetForm = () => {
    setName('');
    setToStatus('done');
    setSelectedActions(new Set());
    setCommentTemplate('');
    setAssignToUserId('');
    setLabelId('');
    setNotifyUserId('');
  };

  const toggleAction = (kind: ActionKind) => {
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
  ].filter(Boolean);
  const firstOption = (lookup: Lookup, pick: string) => (lookup === 'ok' ? pick : lookup === 'loading' ? 'Loading...' : 'Not loaded');

  const handleCreate = async () => {
    if (!name.trim() || selectedActions.size === 0 || lookupMissing || unfilled.length > 0) return;
    const actions: Array<Record<string, unknown>> = [];
    for (const kind of selectedActions) {
      if (kind === 'add_comment') {
        actions.push({ kind: 'add_comment', template: commentTemplate.trim() });
      } else if (kind === 'assign_to') {
        actions.push({ kind: 'assign_to', user_id: assignToUserId });
      } else if (kind === 'add_label') {
        actions.push({ kind: 'add_label', label_id: labelId });
      } else if (kind === 'notify') {
        actions.push({ kind: 'notify', user_id: notifyUserId });
      }
    }

    const saved = await send(api.post('/api/workflows', {
      name: name.trim(),
      trigger_type: 'task.status_changed',
      trigger_config: { to_status: toStatus },
      action_type: actions.length === 1 ? actions[0].kind : 'composite',
      action_config: actions.length === 1 ? actions[0] : { actions },
      is_active: true,
    }));
    if (!saved.ok) toast({ message: `Could not create the task rule. ${saved.reason}`, tone: 'error' });
    else {
      resetForm();
      setCreating(false);
      await load();
    }
  };

  const handleToggleActive = async (rule: WorkflowRule) => {
    const changed = await send(api.patch(`/api/workflows/${rule.id}`, { is_active: !rule.is_active }));
    if (changed.ok) await load();
    else toast({ message: `Could not change ${rule.name}. ${changed.reason}`, tone: 'error' });
  };

  const handleDelete = async (rule: WorkflowRule) => {
    setRuleToDelete(null);
    const deleted = await send(api.delete(`/api/workflows/${rule.id}`));
    if (deleted.ok) setRules((prev) => prev.filter((r) => r.id !== rule.id));
    else toast({ message: `Could not delete ${rule.name}. ${deleted.reason}`, tone: 'error' });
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
              Run deterministic task automations for simple, repeatable handoffs.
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
          <WorkflowNote icon={CheckSquare} title="Task-triggered" body="Rules run when task status changes to a selected state." />
          <WorkflowNote icon={MessageSquare} title="Native actions" body="Add comments, labels, assignees, or notifications without leaving Deft." />
          <WorkflowNote icon={Bell} title="Quiet automation" body="Best for small operational nudges, not complex agent plans." />
        </div>

        {canWrite && creating && (
          <div className="deft-soft-card mb-6 p-4">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Zap size={14} className="text-[var(--primary)]" />
                <h3 className="text-[13px] font-semibold text-[var(--on-surface)]">
                  New task rule
                </h3>
              </div>
              <button onClick={() => { resetForm(); setCreating(false); }} className="deft-icon-button" aria-label="Close the new task rule">
                <X size={16} />
              </button>
            </div>

            <label className="deft-label block mb-1">Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Mark shipped on done"
              className="deft-input w-full mb-3" />

            <label className="deft-label block mb-1">
              Trigger
            </label>
            <div className="flex flex-wrap items-center gap-2 mb-4">
              <span className="text-[12px] text-[var(--on-surface)]">When task status changes to</span>
              <select value={toStatus} onChange={(e) => setToStatus(e.target.value)}
                aria-label="Status that starts the rule" className="deft-input w-auto">
                {TARGET_STATUSES.map((s) => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
            </div>

            <label className="deft-label block mb-2">
              Actions (pick one or more)
            </label>
            <div className="space-y-2">
              <ActionRow label="Add a comment" enabled={selectedActions.has('add_comment')}
                onToggle={() => toggleAction('add_comment')}>
                <input value={commentTemplate} onChange={(e) => setCommentTemplate(e.target.value)}
                  placeholder="Comment text..."
                  disabled={!selectedActions.has('add_comment')}
                  className="deft-input w-full" />
              </ActionRow>
              <ActionRow label="Assign to user" enabled={selectedActions.has('assign_to')}
                onToggle={() => toggleAction('assign_to')}>
                <select value={assignToUserId} onChange={(e) => setAssignToUserId(e.target.value)}
                  disabled={!selectedActions.has('assign_to') || membersLookup !== 'ok'}
                  className="deft-input w-full">
                  <option value="">{firstOption(membersLookup, 'Pick a user...')}</option>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.name || m.email}</option>)}
                </select>
              </ActionRow>
              <ActionRow label="Add label" enabled={selectedActions.has('add_label')}
                onToggle={() => toggleAction('add_label')}>
                <select value={labelId} onChange={(e) => setLabelId(e.target.value)}
                  disabled={!selectedActions.has('add_label') || labelsLookup !== 'ok'}
                  className="deft-input w-full">
                  <option value="">{firstOption(labelsLookup, 'Pick a label...')}</option>
                  {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </ActionRow>
              <ActionRow label="Notify user" enabled={selectedActions.has('notify')}
                onToggle={() => toggleAction('notify')}>
                <select value={notifyUserId} onChange={(e) => setNotifyUserId(e.target.value)}
                  disabled={!selectedActions.has('notify') || membersLookup !== 'ok'}
                  className="deft-input w-full">
                  <option value="">{firstOption(membersLookup, 'Pick a user...')}</option>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.name || m.email}</option>)}
                </select>
              </ActionRow>
            </div>

            {unfilled.length > 0 && (
              <p className="mt-3 text-[12px] text-[var(--on-surface-variant)]">To create the rule: {unfilled.join(', ')}.</p>
            )}
            {typeof membersLookup === 'object' && (
              <LoadFailed what="people" refused={membersLookup.refused} onRetry={() => void loadMembers()} className="mt-3" />
            )}
            {typeof labelsLookup === 'object' && (
              <LoadFailed what="labels" refused={labelsLookup.refused} onRetry={() => void loadLabels()} className="mt-3" />
            )}

            <div className="flex justify-end gap-2 mt-4">
              <button onClick={() => { resetForm(); setCreating(false); }}
                className="deft-btn deft-btn-ghost">
                Cancel
              </button>
              <button onClick={handleCreate}
                disabled={!name.trim() || selectedActions.size === 0 || lookupMissing || unfilled.length > 0}
                className="deft-btn deft-btn-primary">
                Create task rule
              </button>
            </div>
          </div>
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
              description={canWrite ? 'Start with a small rule like adding a label or notifying a lead when work moves to review.' : 'Rules run when task status changes to a selected state.'}
            />
          </div>
        ) : (
          <div className="space-y-2">
            {rules.map((rule) => {
              const toStatus = (rule.trigger_config as any)?.to_status ?? '—';
              const cfg = rule.action_config as any;
              const actions = Array.isArray(cfg?.actions) ? cfg.actions : [cfg];
              const actionSummary = actions
                .map((a: any) => a?.kind || rule.action_type)
                .join(', ');
              return (
                <div key={rule.id} className="deft-soft-card p-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium truncate text-[var(--on-surface)]">
                      {rule.name}
                    </div>
                    <div className="text-[11px] mt-0.5 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                      When status → <strong>{toStatus}</strong>, do <strong>{actionSummary}</strong>
                    </div>
                  </div>
                  {canWrite && (
                  <div className="flex items-center gap-2">
                    <button onClick={() => handleToggleActive(rule)} data-selected={rule.is_active} className="deft-chip">
                      {rule.is_active ? 'Active' : 'Paused'}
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
      <label className="flex items-center gap-2 min-w-[130px] flex-shrink-0 cursor-pointer">
        <input type="checkbox" checked={enabled} onChange={onToggle} />
        <span className="text-[12px] text-[var(--on-surface)]">{label}</span>
      </label>
      <div className="flex-1 min-w-[180px]">{children}</div>
    </div>
  );
}
