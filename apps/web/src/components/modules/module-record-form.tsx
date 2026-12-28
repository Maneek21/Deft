'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { AppDialog, getFocusable } from '@/components/overlay-primitives';
import { useModuleMembers } from '@/hooks/use-modules';
import { ModuleHeldNotice, useModulePageHold } from './module-page-hold';
import { ModuleRelationInput } from './module-relation-input';
import { initialModuleRelationValues, moduleFormRelationPatch } from '@/lib/module-form-relations';
import { mergeModuleRecordEdit, moduleFormChanged, moduleRecordFormValues, type ModuleRecordConflict } from '@/lib/module-record-conflict';
import { useLeaveQuestion } from '@/lib/use-leave-question';
import {
  diffModuleRecordUpdate,
  formatModuleFieldValue,
  getModuleCollectionFields,
  getModuleCreatePrimaryFields,
  initialModuleRecordValues,
  moduleRecordPayload,
  ModuleRequestError,
  selectableModuleMembers,
  validateModuleRecordValues,
  type ModuleCollection,
  type ModuleField,
  type ModuleMember,
  type ModuleRecord,
  type ModuleRelationGroup,
} from '@/lib/modules';

export function ModuleRecordFormDialog({
  open,
  collection,
  slug,
  collections,
  initialRelations = [],
  initialData,
  record,
  onClose,
  onSubmit,
  onReload,
}: {
  open: boolean;
  collection: ModuleCollection;
  slug: string;
  collections: ModuleCollection[];
  initialRelations?: ModuleRelationGroup[];
  initialData?: Record<string, unknown>;
  record?: ModuleRecord | null;
  onClose: () => void;
  /** `base` is the saved version that the change is against. */
  onSubmit: (data: Record<string, unknown>, idempotencyKey: string, unsetFields: string[], relations: Record<string, string[]>, base?: ModuleRecord) => Promise<void>;
  /** Reads the record as it is saved now, for when somebody else changed it meanwhile. */
  onReload?: () => Promise<ModuleRecord>;
}) {
  const memberState = useModuleMembers(collection.fields.some((field) => field.type === 'member'));
  const initialValues = useMemo(
    () => ({ ...initialModuleRecordValues(collection, record, initialData), ...initialModuleRelationValues(collection, record?.relations ?? initialRelations) }),
    [collection, record, initialRelations, initialData],
  );
  const [values, setValues] = useState<Record<string, unknown>>(initialValues);
  /** What the form holds when nothing is changed: as it was opened, or as somebody else saved it since. */
  const [unchanged, setUnchanged] = useState(initialValues);
  const [changedFields, setChangedFields] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** Lines of the error above the form that a choice has settled since. */
  const [settled, setSettled] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [optionalOpen, setOptionalOpen] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(createIntentKey);
  /** The version the edit is against: the one it was opened with, or a newer one after somebody else's change. */
  const [newest, setNewest] = useState<ModuleRecord | null>(null);
  const base = newest ?? record ?? null;
  const [conflicts, setConflicts] = useState<ModuleRecordConflict[]>([]);
  const [mergeNotice, setMergeNotice] = useState<string | null>(null);
  const [relationLabels, setRelationLabels] = useState<Record<string, string>>({});
  const heldReason = useModulePageHold(open);
  const formRef = useRef<HTMLFormElement>(null);
  // A number or a date that is only half typed ("-", a day without its month) has no value yet, but is not nothing.
  const [halfTyped, setHalfTyped] = useState(false);
  const lookForHalfTyped = () => setHalfTyped([...(formRef.current?.querySelectorAll('input') ?? [])].some((input) => input.validity.badInput));
  // Also when the form closes, or takes over a value from somebody else.
  useEffect(lookForHalfTyped, [open, values]);
  // Yours, or not chosen yet: still to be saved, also where the form shows the same text for both.
  const asks = open && (halfTyped || moduleFormChanged(collection, unchanged, values) || conflicts.some((conflict) => conflict.choice !== 'theirs'));
  // What happens after the form is closed: nothing more, or the way out that was taken (a link, Back).
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const letLeave = useLeaveQuestion(asks, useCallback((next: () => void) => setLeaving(() => next), []), 'record');
  const handleClose = () => { if (asks) setLeaving(() => () => undefined); else onClose(); };
  const lastField = useRef<HTMLElement>(null);
  // How often the form was left: the answer to a save from before is not about what is open now.
  const timesLeft = useRef(0);
  // What is in the form at this moment, for an answer that comes back while the person types on.
  const typedRef = useRef({ values, changedFields, conflicts, questioned: false });
  typedRef.current = { values, changedFields, conflicts, questioned: asks && leaving !== null };
  const wasOpenRef = useRef(false);
  const submitErrorRef = useRef<HTMLDivElement>(null);

  // Before the browser draws. The form stays mounted while it is closed, and would show what was thrown away for a moment.
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      setValues(initialValues);
      setUnchanged(initialValues);
      setErrors({});
      setSubmitError(null);
      setSettled([]);
      setChangedFields(new Set());
      setIdempotencyKey(createIntentKey());
      setOptionalOpen(false);
      setNewest(null);
      setConflicts([]);
      setMergeNotice(null);
      setRelationLabels({});
    }
    wasOpenRef.current = open;
  }, [initialValues, open]);

  // Saved while the question was open, by this person or with the same values by somebody else: nothing is left to ask.
  useEffect(() => { if (!asks) setLeaving(null); }, [asks]);

  useEffect(() => {
    if (!submitError && !mergeNotice) return;
    // Not from behind the question.
    if (!typedRef.current.questioned) submitErrorRef.current?.focus();
    submitErrorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [submitError, mergeNotice]);

  const fields = useMemo(() => {
    const configuredFields = getModuleCollectionFields(collection, 'form');
    const selected = (configuredFields.length > 0 ? configuredFields : collection.fields)
      .filter((field) => field.type !== 'resource_ref');
    const required = collection.fields.filter((field) => (
      field.type !== 'resource_ref'
      && field.required
      && !selected.some((candidate) => candidate.key === field.key)
    ));
    return [...selected, ...required];
  }, [collection]);

  const visibleFields = useMemo(() => {
    if (record) return fields;
    const essentialKeys = new Set(getModuleCreatePrimaryFields(fields).map((field) => field.key));
    if (collection.titleField) essentialKeys.add(collection.titleField);
    for (const key of Object.keys(initialData ?? {})) essentialKeys.add(key);
    for (const relation of initialRelations) essentialKeys.add(relation.fieldKey);
    return fields.filter((field) => field.required || essentialKeys.has(field.key));
  }, [collection.titleField, fields, initialData, initialRelations, record]);
  const optionalFields = record ? [] : fields.filter((field) => !visibleFields.some((visible) => visible.key === field.key));

  const setValue = (key: string, value: unknown) => {
    setValues((current) => ({ ...current, [key]: value }));
    setChangedFields((current) => new Set(current).add(key));
    // Typing on in a field that both changed is a choice for one's own value.
    setConflicts((current) => current.map((conflict) => conflict.key === key ? { ...conflict, mine: value, choice: 'mine' } : conflict));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const choose = (conflict: ModuleRecordConflict, choice: 'mine' | 'theirs') => {
    setConflicts((current) => current.map((item) => item.key === conflict.key ? { ...item, choice } : item));
    setValues((current) => ({ ...current, [conflict.key]: conflict[choice] }));
    setChangedFields((current) => {
      const next = new Set(current);
      if (choice === 'mine') next.add(conflict.key); else next.delete(conflict.key);
      return next;
    });
    // It was about the value that is no longer there.
    const said = errors[conflict.key];
    if (said) setSettled((current) => [...current, ...said.split('\n')]);
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== conflict.key)));
  };

  /** Somebody else saved first: bring the form up to their version, without losing or overwriting anything. */
  const takeNewest = async (from: ModuleRecord, reload: () => Promise<ModuleRecord>, left: () => boolean) => {
    let latest: ModuleRecord;
    try {
      latest = await reload();
    } catch (error) {
      if (left()) return;
      setSubmitError(`Someone else changed this record, and the newest version could not be loaded. What you typed is still here. ${error instanceof Error ? error.message : ''}`.trim());
      return;
    }
    if (left()) return;
    const typed = typedRef.current;
    const yours = new Set(typed.conflicts.filter((conflict) => conflict.choice === 'mine').map((conflict) => conflict.key));
    const merged = mergeModuleRecordEdit(collection, from, latest, typed.values, typed.changedFields, yours);
    const open = merged.conflicts.filter((conflict) => conflict.choice === null);
    const labels = (keys: string[]) => fields.filter((field) => keys.includes(field.key)).map((field) => field.label).join(', ');
    const updated = labels(merged.updated);
    setValues(merged.values);
    setUnchanged(moduleRecordFormValues(collection, latest));
    setChangedFields(merged.changed);
    setConflicts(merged.conflicts);
    setNewest(latest);
    setIdempotencyKey(createIntentKey());
    // The names of linked records may be known only from the version before.
    setRelationLabels((current) => ({ ...Object.fromEntries([from, latest].flatMap((item) => item.relations.flatMap((group) => group.records.map((row) => [row.id, row.label])))), ...current }));
    setMergeNotice([
      'Someone else changed this record while you were editing. What you typed is still here.',
      updated && `New values from them: ${updated}.`,
      open.length > 0
        ? `You both changed: ${labels(open.map((conflict) => conflict.key))}. Choose which value to keep, then save.`
        : 'Look it over, then save again.',
    ].filter(Boolean).join('\n'));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const open = conflicts.find((conflict) => conflict.choice === null);
    if (open) {
      document.getElementById(`module-conflict-${open.key}`)?.focus();
      return;
    }
    const validation = validateModuleRecordValues(collection, values);
    setErrors(validation);
    if (optionalFields.some((field) => field.key in validation)) setOptionalOpen(true);
    if (Object.keys(validation).length > 0) return;

    const payload = moduleRecordPayload(collection, values);
    const relations = moduleFormRelationPatch(collection, values, changedFields, Boolean(record));
    const update = base ? diffModuleRecordUpdate(base.data, payload, changedFields) : null;
    const outgoing = update?.patch ?? payload;
    if (record && Object.keys(outgoing).length === 0 && update?.unsetFields.length === 0 && Object.keys(relations).length === 0) {
      onClose();
      return;
    }

    setBusy(true);
    setSubmitError(null);
    setSettled([]);
    setMergeNotice(null);
    const before = timesLeft.current;
    const left = () => timesLeft.current !== before;
    try {
      await onSubmit(outgoing, idempotencyKey, update?.unsetFields ?? [], relations, base ?? undefined);
      if (!left()) onClose();
    } catch (error) {
      if (left()) return;
      if (base && onReload && error instanceof ModuleRequestError && error.code === 'MODULE_REVISION_CONFLICT') {
        await takeNewest(base, onReload, left);
        return;
      }
      if (error instanceof ModuleRequestError) {
        setErrors(error.fieldErrors);
        if (optionalFields.some((field) => field.key in error.fieldErrors)) setOptionalOpen(true);
      }
      setSubmitError(error instanceof Error ? error.message : 'Unable to save this record.');
    } finally {
      if (!left()) setBusy(false);
    }
  };

  const memberNames = new Map([
    ...(base?.members ?? []).flatMap((group) => group.members.map((member) => [member.id, member.label] as const)),
    ...memberState.members.map((member) => [member.id, member.name] as const),
  ]);
  /** A value of the form in words, as the record's page would show it. */
  const inWords = (field: ModuleField, value: unknown) => {
    const text = field.type === 'relation'
      ? (Array.isArray(value) ? value : []).map((id) => relationLabels[String(id)] ?? 'Selected record').join(', ')
      : formatModuleFieldValue(moduleRecordPayload(collection, { [field.key]: value })[field.key], field, memberNames);
    return text && text !== '—' ? text : 'Empty';
  };
  const linkedRecords = record ? [...(newest?.relations ?? []), ...record.relations] : initialRelations;
  const renderField = (field: ModuleField) => {
    const conflict = conflicts.find((candidate) => candidate.key === field.key);
    return (
      <div key={field.key}>
        {field.type === 'relation' ? (
          <ModuleRelationInput slug={slug} field={field} targetCollection={collections.find((candidate) => candidate.key === field.targetCollection)} value={values[field.key]}
            initial={[{ fieldKey: field.key, records: linkedRecords.filter((group) => group.fieldKey === field.key).flatMap((group) => group.records) }]}
            error={errors[field.key]} disabled={busy} onChange={(ids, labels) => { if (labels) setRelationLabels((current) => ({ ...current, ...labels })); setValue(field.key, ids); }} />
        ) : (
          <ModuleFieldInput
            field={field}
            value={values[field.key]}
            error={errors[field.key]}
            members={selectableModuleMembers(memberState.members, base?.data[field.key])}
            onChange={(value) => setValue(field.key, value)}
          />
        )}
        {conflict && (
          <fieldset className="mt-2 min-w-0 rounded-lg border px-3 pb-2" style={{ borderColor: 'var(--input-border)' }} disabled={busy}>
            <legend className="px-1 text-[0.75rem] font-medium" style={{ color: 'var(--on-surface)' }}>Which value of {field.label} should stay?</legend>
            {(['mine', 'theirs'] as const).map((choice) => (
              <label key={choice} className="flex min-h-11 cursor-pointer items-start gap-3 py-2 text-[0.8125rem]" style={{ color: 'var(--on-surface)' }}>
                <input
                  type="radio"
                  id={choice === 'mine' ? `module-conflict-${field.key}` : undefined}
                  name={`module-conflict-${field.key}`}
                  required
                  checked={conflict.choice === choice}
                  onChange={() => choose(conflict, choice)}
                  className="mt-1 h-4 w-4 shrink-0 accent-[var(--primary-container)]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{choice === 'mine' ? 'Yours' : 'Theirs'}</span>
                  <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap break-words" style={{ color: 'var(--on-surface-variant)' }}>{inWords(field, choice === 'theirs' && field.type === 'datetime' ? base?.data[field.key] : conflict[choice])}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
      </div>
    );
  };

  const shownError = submitError?.split('\n').filter((line) => !settled.includes(line)).join('\n');
  const title = record ? `Edit ${collection.singularName}` : `New ${collection.singularName}`;
  return (<>
    <AppDialog
      open={open}
      onClose={busy ? () => {} : handleClose}
      title={title}
      description={record ? `Update this ${collection.singularName.toLowerCase()}.` : `Create a new record in ${collection.name}.`}
      width={620}
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            className="deft-btn deft-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="module-record-form"
            disabled={busy}
            className="deft-btn deft-btn-primary"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            {record ? 'Save changes' : `Create ${collection.singularName.toLowerCase()}`}
          </button>
        </div>
      }
    >
      <form ref={formRef} id="module-record-form" className="space-y-4" onSubmit={handleSubmit} onFocus={(event) => { lastField.current = event.target; }}
        // A half typed date sends no input event, so the keys and leaving the field count too.
        onInput={lookForHalfTyped} onKeyUp={lookForHalfTyped} onBlur={lookForHalfTyped}>
        {heldReason && <ModuleHeldNotice>{`${heldReason} What you typed is still here.`}</ModuleHeldNotice>}
        {(shownError || mergeNotice) && (
          <div
            ref={submitErrorRef}
            role="alert"
            tabIndex={-1}
            className="whitespace-pre-line break-words rounded-lg px-3 py-2 text-[0.8125rem]"
            style={{ color: 'var(--on-surface)', background: shownError ? 'var(--danger-subtle)' : 'var(--surface-container-high)' }}
          >
            {shownError || mergeNotice}
          </div>
        )}
        {fields.length === 0 ? (
          <div className="rounded-lg px-4 py-5 text-[0.8125rem]" style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)' }}>
            This record type has no editable fields.
          </div>
        ) : visibleFields.map(renderField)}
        {optionalFields.length > 0 && (
          <details
            open={optionalOpen}
            onToggle={(event) => setOptionalOpen(event.currentTarget.open)}
            className="rounded-xl border px-3 py-2"
            style={{ borderColor: 'var(--outline-variant)' }}
          >
            <summary className="min-h-11 cursor-pointer py-2 text-[0.8125rem] font-medium" style={{ color: 'var(--on-surface)' }}>
              More details <span className="ml-1 text-[0.6875rem] font-normal" style={{ color: 'var(--on-surface-variant)' }}>Optional</span>
            </summary>
            <div className="space-y-4 pb-2">
              {optionalFields.map(renderField)}
            </div>
          </details>
        )}
      </form>
    </AppDialog>
    {open && leaving && (
      <ConfirmDialog
        title="Leave without saving?"
        message={busy ? `This ${collection.singularName.toLowerCase()} is still being saved. If that fails after you leave, what you filled in is lost.`
          : record ? `Your changes to this ${collection.singularName.toLowerCase()} will be lost.` : `What you filled in for this ${collection.singularName.toLowerCase()} will be lost.`}
        confirmLabel="Leave"
        cancelLabel="Keep editing"
        danger
        onConfirm={() => { timesLeft.current += 1; setBusy(false); letLeave(); onClose(); leaving(); }}
        // Back to the field, also after a press beside the window, which takes the cursor out of it.
        // Is that field gone (a link that was removed) or not to be used now, then to the first one that can be.
        onCancel={() => {
          setLeaving(null);
          lastField.current?.focus();
          if (document.activeElement !== lastField.current) getFocusable(formRef.current).find((control) => !control.matches(':disabled'))?.focus();
        }}
      />
    )}
  </>);
}

function createIntentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `module-write-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function ModuleFieldInput({
  field,
  value,
  error,
  members,
  onChange,
}: {
  field: ModuleField;
  value: unknown;
  error?: string;
  members: ModuleMember[];
  onChange: (value: unknown) => void;
}) {
  const inputId = `module-field-${field.key}`;
  const helpId = `${inputId}-help`;
  // The two boxes of ticks wear the field's edge and fill; a .deft-input takes them from its class.
  const boxClass = `border bg-[var(--input-bg)] ${error ? 'border-[var(--error)]' : 'border-[var(--input-border)]'}`;

  let control: ReactNode;
  if (field.type === 'long_text') {
    control = (
      <textarea
        id={inputId}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
        required={field.required}
        rows={5}
        aria-invalid={Boolean(error)}
        aria-describedby={field.description || error ? helpId : undefined}
        className="deft-input resize-y"
      />
    );
  } else if (field.type === 'boolean') {
    control = (
      <label
        htmlFor={inputId}
        className={`flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg px-3 ${boxClass}`}
      >
        <span className="text-[0.8125rem]" style={{ color: 'var(--on-surface-variant)' }}>
          {Boolean(value) ? 'Enabled' : 'Disabled'}
        </span>
        <input
          id={inputId}
          type="checkbox"
          checked={Boolean(value)}
          onChange={(event) => onChange(event.target.checked)}
          aria-invalid={Boolean(error)}
          aria-describedby={field.description || error ? helpId : undefined}
          className="h-4 w-4 accent-[var(--primary-container)]"
        />
      </label>
    );
  } else if (field.type === 'single_select') {
    control = (
      <select
        id={inputId}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
        required={field.required}
        aria-invalid={Boolean(error)}
        aria-describedby={field.description || error ? helpId : undefined}
        className="deft-input"
      >
        <option value="">Select an option</option>
        {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    );
  } else if (field.type === 'multi_select' || (field.type === 'member' && field.multiple)) {
    const selected = Array.isArray(value) ? value.map(String) : [];
    const options = field.type === 'member'
      ? members.map((member) => ({ value: member.id, label: member.name }))
      : field.options;
    control = (
      <div role="group" aria-label={field.label} aria-describedby={field.description || error ? helpId : undefined} className={`grid max-h-64 gap-2 overflow-y-auto rounded-lg p-2 sm:grid-cols-2 ${boxClass}`}>
        {options.length === 0 ? (
          <p className="px-2 py-1 text-[0.75rem] sm:col-span-2" style={{ color: 'var(--on-surface-variant)' }}>
            {field.type === 'member' ? 'No workspace members are available.' : 'No options are configured.'}
          </p>
        ) : options.map((option) => {
          const checked = selected.includes(option.value);
          return (
            <label
              key={option.value}
              className="flex min-h-10 max-[720px]:min-h-11! pointer-coarse:min-h-11! cursor-pointer items-center gap-2 rounded-md px-2 text-[0.8125rem]"
              style={{ background: checked ? 'var(--bg-active)' : 'transparent' }}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onChange(checked
                  ? selected.filter((entry) => entry !== option.value)
                  : [...selected, option.value])}
                className="h-4 w-4 accent-[var(--primary-container)]"
              />
              {option.label}
            </label>
          );
        })}
      </div>
    );
  } else if (field.type === 'member') {
    control = (
      <select
        id={inputId}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
        required={field.required}
        aria-invalid={Boolean(error)}
        aria-describedby={field.description || error ? helpId : undefined}
        className="deft-input"
      >
        <option value="">Select a member</option>
        {members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select>
    );
  } else if (field.type === 'tags') {
    const textValue = Array.isArray(value) ? value.map(String).join(', ') : typeof value === 'string' ? value : '';
    const tags = textValue.split(',').map((tag) => tag.trim()).filter(Boolean);
    control = (
      <div>
        <input
          id={inputId}
          type="text"
          value={textValue}
          onChange={(event) => onChange(event.target.value)}
          required={field.required}
          aria-invalid={Boolean(error)}
          aria-describedby={field.description || error ? helpId : undefined}
          placeholder="Add tags, separated by commas"
          className="deft-input"
        />
        {tags.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <span key={tag} className="rounded-full px-2 py-0.5 text-[0.6875rem]" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
                {tag}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  } else {
    const type = field.type === 'number'
      ? 'number'
      : field.type === 'date'
        ? 'date'
        : field.type === 'datetime'
          ? 'datetime-local'
          : field.type;
    control = (
      <input
        id={inputId}
        type={type}
        step={field.type === 'number' ? 'any' : undefined}
        value={typeof value === 'string' || typeof value === 'number' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
        required={field.required}
        aria-invalid={Boolean(error)}
        aria-describedby={field.description || error ? helpId : undefined}
        className="deft-input"
      />
    );
  }

  return (
    <div>
      <FieldLabel field={field} htmlFor={inputId} />
      {control}
      {(field.description || error) && (
        <p id={helpId} className="mt-1 text-[0.6875rem]" style={{ color: error ? 'var(--error)' : 'var(--outline)' }}>
          {error ?? field.description}
        </p>
      )}
    </div>
  );
}

function FieldLabel({ field, htmlFor }: { field: ModuleField; htmlFor: string }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-[0.75rem] font-medium" style={{ color: 'var(--on-surface-variant)' }}>
      {field.label}
      {field.required && <span aria-hidden className="ml-1" style={{ color: 'var(--error)' }}>*</span>}
    </label>
  );
}
