'use client';

import { useMemo, useState } from 'react';
import useSWR from 'swr';
import { CONTROL_BUTTON, CONTROL_INPUT } from '@/components/control-sizes';
import { AppDialog } from '@/components/overlay-primitives';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey, sessionSWRPath } from '@/lib/session-cache';
import { moduleApiError, type ModuleCollection, type ModuleInstallation } from '@/lib/modules';
import {
  describeModuleStatusRule,
  moduleStatusRuleAssignees,
  moduleStatusRuleCreatePayload,
  moduleStatusRuleFields,
  normalizeModuleStatusRules,
  type ModuleStatusRule,
  type ModuleStatusRuleAction,
  type ModuleStatusRuleDraft,
} from '@/lib/module-status-rules';

const EMPTY_DRAFT: ModuleStatusRuleDraft = {
  triggerFieldKey: '',
  toValue: '',
  action: 'assign_to',
  targetFieldKey: '',
  assigneeUserId: '',
  onlyIfEmpty: false,
};

// Every control in the dialog is one height with 12px text (components/control-sizes.ts). A select fills its
// cell under its label, so the 16px text it gets under 768px makes it neither taller nor wider.
const selectClass = `${CONTROL_INPUT} mt-1 block w-full border border-[var(--ghost-border)]`;
const labelClass = 'block text-[12px] font-medium';
const controlStyle = { background: 'var(--surface-container-high)', color: 'var(--on-surface)' };
const quietButtonClass = `${CONTROL_BUTTON} border border-[var(--ghost-border)]`;

/**
 * Status rules for one record type. Mounted only for workspace owners and
 * admins; the API refuses everyone else.
 */
export function ModuleStatusRulesDialog({ installedModule, collection }: { installedModule: ModuleInstallation; collection: ModuleCollection }) {
  const { sessionCacheScope } = useAuth();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<ModuleStatusRuleDraft>(EMPTY_DRAFT);
  const base = `/api/modules/${encodeURIComponent(installedModule.slug)}/status-rules`;
  const fields = useMemo(() => moduleStatusRuleFields(collection), [collection]);

  const fetcher = async (key: string) => {
    const response = await api.get(sessionSWRPath(key));
    if (!response.ok) throw new Error(await moduleApiError(response, 'Unable to load status rules.'));
    return response.json() as Promise<unknown>;
  };
  const rulesState = useSWR<unknown>(
    sessionSWRKey(sessionCacheScope, open ? `${base}?collection_key=${encodeURIComponent(collection.key)}` : null),
    fetcher,
    { revalidateOnFocus: true },
  );
  const membersState = useSWR<unknown>(sessionSWRKey(sessionCacheScope, open ? '/api/members' : null), fetcher, { revalidateOnFocus: false });
  const rules = useMemo(() => normalizeModuleStatusRules(rulesState.data), [rulesState.data]);
  const people = useMemo(() => moduleStatusRuleAssignees(membersState.data), [membersState.data]);

  const trigger = fields.triggers.find((field) => field.key === draft.triggerFieldKey) ?? null;
  const targets = draft.action === 'assign_to' ? fields.people : fields.dates;
  const canAdd = fields.triggers.length > 0 && (fields.people.length > 0 || fields.dates.length > 0);

  const run = async (id: string, request: () => Promise<Response>, fallback: string, done?: () => void) => {
    setBusy(id); setError(null);
    try {
      const response = await request();
      if (!response.ok) throw new Error(await moduleApiError(response, fallback));
      done?.();
      await rulesState.mutate();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : fallback);
    } finally {
      setBusy(null);
    }
  };

  const add = () => {
    const result = moduleStatusRuleCreatePayload(collection.key, draft);
    if ('error' in result) { setError(result.error); return; }
    void run('new', () => api.post(base, result.payload), 'Unable to add this rule.', () => setDraft(EMPTY_DRAFT));
  };
  const toggle = (rule: ModuleStatusRule) => void run(
    rule.id,
    () => api.patch(`${base}/${encodeURIComponent(rule.id)}`, { is_enabled: !rule.isEnabled }),
    'Unable to change this rule.',
  );
  const remove = (rule: ModuleStatusRule) => void run(
    rule.id,
    () => api.delete(`${base}/${encodeURIComponent(rule.id)}`),
    'Unable to delete this rule.',
  );
  const setAction = (action: ModuleStatusRuleAction) => setDraft((current) => ({ ...current, action, targetFieldKey: '', assigneeUserId: '' }));

  return <>
    <button type="button" className="min-h-11 rounded-lg px-3 text-sm font-medium" style={{ background: 'var(--surface-container-high)' }} onClick={() => setOpen(true)}>Status rules</button>
    <AppDialog
      open={open}
      onClose={() => { if (!busy) setOpen(false); }}
      width={640}
      title={`Status rules for ${collection.name.toLowerCase()}`}
      footer={<button type="button" className={quietButtonClass} style={controlStyle} disabled={Boolean(busy)} onClick={() => setOpen(false)}>Close</button>}
    >
      <div className="space-y-5">
        <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
          A rule runs when a person or an agent changes the status of one record. It does not run when records are created, imported or merged. A value filled in during the same save is kept.
        </p>
        {(error || rulesState.error) && (
          <p role="alert" className="rounded-lg p-3 text-sm" style={{ background: 'var(--danger-subtle)' }}>
            {error ?? (rulesState.error instanceof Error ? rulesState.error.message : 'Unable to load status rules.')}
          </p>
        )}
        {rulesState.isLoading ? <p role="status" className="text-sm">Loading rules…</p> : rules.length === 0 && !rulesState.error ? (
          <p className="text-sm">No rules yet.</p>
        ) : (
          <ul className="space-y-2">
            {rules.map((rule) => (
              <li key={rule.id} className="rounded-lg border border-[var(--ghost-border)] p-3">
                <p className="break-words text-sm" style={{ color: 'var(--on-surface)', opacity: rule.isEnabled ? 1 : 0.6 }}>
                  {describeModuleStatusRule(rule, collection)}{rule.isEnabled ? '' : ' Turned off.'}
                </p>
                {rule.problem && (
                  <p className="mt-1 break-words text-xs font-medium" style={{ color: 'var(--error)' }}>Needs attention: {rule.problem}</p>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={quietButtonClass} style={controlStyle} disabled={Boolean(busy)} onClick={() => toggle(rule)}>
                    {busy === rule.id ? 'Saving…' : rule.isEnabled ? 'Turn off' : 'Turn on'}
                  </button>
                  <button type="button" className={quietButtonClass} style={{ ...controlStyle, color: 'var(--error)' }} disabled={Boolean(busy)} onClick={() => remove(rule)}>
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {!canAdd ? (
          <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
            Rules need a single-choice status field, and a person or date field to fill in. This record type does not have both.
          </p>
        ) : (
          <form className="space-y-3 rounded-lg border border-[var(--ghost-border)] p-3" onSubmit={(event) => { event.preventDefault(); add(); }}>
            <h3 className="text-sm font-semibold">Add a rule</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className={labelClass}>When this field
                <select className={selectClass} style={controlStyle} value={draft.triggerFieldKey}
                  onChange={(event) => setDraft((current) => ({ ...current, triggerFieldKey: event.target.value, toValue: '' }))}>
                  <option value="">Choose a status field</option>
                  {fields.triggers.map((field) => <option key={field.key} value={field.key}>{field.label}</option>)}
                </select>
              </label>
              <label className={labelClass}>becomes
                <select className={selectClass} style={controlStyle} value={draft.toValue} disabled={!trigger}
                  onChange={(event) => setDraft((current) => ({ ...current, toValue: event.target.value }))}>
                  <option value="">Choose a value</option>
                  {trigger?.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label className={labelClass}>do this
                <select className={selectClass} style={controlStyle} value={draft.action}
                  onChange={(event) => setAction(event.target.value === 'set_date_today' ? 'set_date_today' : 'assign_to')}>
                  <option value="assign_to" disabled={fields.people.length === 0}>Assign a person</option>
                  <option value="set_date_today" disabled={fields.dates.length === 0}>Set a date to the current day</option>
                </select>
              </label>
              <label className={labelClass}>in this field
                <select className={selectClass} style={controlStyle} value={draft.targetFieldKey}
                  onChange={(event) => setDraft((current) => ({ ...current, targetFieldKey: event.target.value }))}>
                  <option value="">{draft.action === 'assign_to' ? 'Choose a person field' : 'Choose a date field'}</option>
                  {targets.map((field) => <option key={field.key} value={field.key}>{field.label}</option>)}
                </select>
              </label>
              {draft.action === 'assign_to' && (
                <label className={`${labelClass} sm:col-span-2`}>Person to assign
                  <select className={selectClass} style={controlStyle} value={draft.assigneeUserId}
                    onChange={(event) => setDraft((current) => ({ ...current, assigneeUserId: event.target.value }))}>
                    <option value="">{membersState.isLoading ? 'Loading people…' : 'Choose a person'}</option>
                    {people.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
                  </select>
                </label>
              )}
            </div>
            <label className="flex h-9 items-center gap-2 text-[12px]">
              <input type="checkbox" checked={draft.onlyIfEmpty} onChange={(event) => setDraft((current) => ({ ...current, onlyIfEmpty: event.target.checked }))} />
              Only when the field is empty
            </label>
            <button type="submit" className={CONTROL_BUTTON} style={{ background: 'var(--accent-fill)', color: 'white' }} disabled={Boolean(busy)}>
              {busy === 'new' ? 'Adding…' : 'Add rule'}
            </button>
          </form>
        )}
      </div>
    </AppDialog>
  </>;
}
