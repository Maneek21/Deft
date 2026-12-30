'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { AlertTriangle, Bell, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import useSWR from 'swr';
import ConfirmDialog from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { ModuleHeldNotice } from '@/components/modules/module-page-hold';
import { ModuleGoneState } from '@/components/modules/module-primitives';
import { useModule } from '@/hooks/use-modules';
import { api } from '@/lib/api';
import {
  choiceFields, dateFields, datedCollections, namesNowText, personFields, reminderProblems, reminderSentences, remindersPath,
  type NamesNow, type Reminder, type ReminderInput, type ReminderList, type ReminderPerson,
} from '@/lib/app-date-reminders';
import { useAuth } from '@/lib/auth-context';
import { isModuleGoneError, modulePageTrouble, moduleRequestError, type ModuleManifest } from '@/lib/modules';
import { sessionSWRKey, sessionSWRPath } from '@/lib/session-cache';
import { read, send } from '@/lib/settings-request';

const muted = { color: 'var(--on-surface-variant)' };

async function load(key: string): Promise<ReminderList> {
  const response = await api.get(sessionSWRPath(key)).catch(() => { throw new Error('Check your connection and try again.'); });
  if (!response.ok) throw await moduleRequestError(response, 'The server could not do it. Try again.');
  return await response.json() as ReminderList;
}

/** Settings of one app: whom to remind of the dates in its records, and when. */
export function AppDateReminders({ slug }: { slug: string }) {
  const { user, sessionCacheScope } = useAuth();
  const canManage = user?.role === 'owner' || user?.role === 'admin';
  const { module, isLoading, error, mutate } = useModule(canManage ? slug : '');
  const path = remindersPath(slug);
  const list = useSWR<ReminderList>(sessionSWRKey(sessionCacheScope, canManage ? path : null), load);
  /** The reminder being edited, 'new', or nothing. */
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Reminder | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed?: boolean } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Either answer can be the first to say that the app is gone.
  const trouble = [error, list.error].find(isModuleGoneError) ?? error ?? list.error;
  const gone = editing === null && isModuleGoneError(trouble);

  const shell = (content: ReactNode) => (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-3 md:px-6">
      <div className="mx-auto max-w-3xl space-y-5">
        <Link href="/settings/apps" className="deft-btn deft-btn-secondary">← All apps</Link>
        {!gone && <header>
          <h1 ref={heading} tabIndex={-1} className="deft-page-title [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)', outline: 'none' }}>
            Reminders{module ? ` for ${module.manifest.name}` : ''}
          </h1>
          <p className="mt-1 text-[0.875rem]" style={muted}>
            At 9:00 where they are, the person gets one notice in their Inbox that names the records whose date is near.
          </p>
        </header>}
        <div role="status" aria-live="polite" className={said && !said.failed ? 'rounded-lg px-3 py-2 text-[0.8125rem]' : 'sr-only'} style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}>{said && !said.failed ? said.text : ''}</div>
        {said?.failed && <p role="alert" className="rounded-lg px-3 py-2 text-[0.8125rem] [overflow-wrap:anywhere]" style={{ background: 'var(--danger-subtle)', color: 'var(--on-surface)' }}>{said.text}</p>}
        {content}
      </div>
    </div>
  );

  if (user && !canManage) return shell(<p className="text-[0.875rem]">Only owners and admins can set reminders.</p>);
  if (gone) return shell(<ModuleGoneState />);
  // An open form is not taken away: what was chosen in it stays to be read.
  const held = trouble && editing !== null && module && list.data ? `${modulePageTrouble(trouble)} What you chose is still here.` : null;
  if (trouble && !held) {
    return shell(<EmptyState icon={<Bell size={20} />} title="Reminders did not load" description={trouble instanceof Error ? trouble.message : 'Try again.'} action={{ label: 'Try again', onClick: () => { void mutate(); void list.mutate(); } }} />);
  }
  if (isLoading || !module || !list.data) return shell(<div className="flex min-h-40 items-center justify-center"><Loader2 className="animate-spin" role="img" aria-label="Loading reminders" /></div>);

  const { reminders, people, max } = list.data;
  const { manifest } = module;
  // Without a date field the form of a reminder cannot be saved.
  const dated = datedCollections(manifest).length > 0;

  const change = async (request: Promise<Response>, done: string) => {
    setBusy(true);
    setSaid(null);
    const answer = await send(request);
    if (answer.ok) await list.mutate().catch(() => undefined);
    setSaid(answer.ok ? { text: done } : { text: answer.reason, failed: true });
    setBusy(false);
    return answer.ok;
  };
  const save = async (input: ReminderInput, id: string | null) => {
    const answer = await read(id ? api.patch(`${path}/${id}`, input) : api.post(path, input));
    if (!answer.ok) return answer.reason;
    await list.mutate().catch(() => undefined);
    setEditing(null);
    setSaid({ text: 'Reminder saved. It starts at the next 9:00.' });
    heading.current?.focus();
    return null;
  };
  const close = () => {
    const back = editing;
    setEditing(null);
    requestAnimationFrame(() => document.getElementById(back === 'new' ? 'reminder-add' : `reminder-edit-${back}`)?.focus());
  };
  const form = (reminder: Reminder | null) => <ReminderForm key={reminder?.id ?? 'new'} manifest={manifest} people={people} path={path} reminder={reminder} onSave={(input) => save(input, reminder?.id ?? null)} onCancel={close} />;

  if (!dated && reminders.length === 0) {
    return shell(<EmptyState icon={<Bell size={20} />} title="No dates in this app" description="Its records have no date field, so there is nothing to remind of." />);
  }
  // Of an app that is off, reminders can only be deleted.
  const locked = busy || !module.enabled;
  return shell(
    <>
      {held && <ModuleHeldNotice>{held}</ModuleHeldNotice>}
      {!module.enabled && <p className="rounded-lg px-3 py-2 text-[0.8125rem]" style={{ background: 'var(--warning-subtle)', color: 'var(--on-surface)' }}>This app is off, so nobody is reminded. You can delete its reminders. Turn it on to change them.</p>}
      {reminders.length === 0 && editing !== 'new' && <p className="text-[0.875rem]" style={muted}>No reminders yet.</p>}
      {reminders.length > 0 && (
        <ul className="space-y-3" aria-label="Reminders">
          {reminders.map((reminder) => {
            const { title, lines } = reminderSentences(reminder, manifest, people);
            const problems = reminderProblems(reminder, dated);
            return (
              <li key={reminder.id} className="deft-soft-card p-4">
                {editing === reminder.id ? form(reminder) : <>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 id={`reminder-${reminder.id}`} className="text-[0.875rem] font-semibold [overflow-wrap:anywhere]">{title}</h2>
                      {lines.map((line) => <p key={line} className="mt-1 text-[0.8125rem] [overflow-wrap:anywhere]">{line}</p>)}
                    </div>
                    <button type="button" role="switch" aria-checked={reminder.is_on} aria-label={`On: ${title}`} disabled={locked}
                      onClick={() => void change(api.patch(`${path}/${reminder.id}`, { is_on: !reminder.is_on }), reminder.is_on ? 'Reminder is off.' : 'Reminder is on. It starts at the next 9:00.')}
                      className="deft-control deft-control-sm flex shrink-0 items-center justify-center max-[720px]:min-h-11 max-[720px]:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
                      <span className="deft-switch relative block h-5 w-9 rounded-full border" style={{ background: reminder.is_on ? 'var(--accent-fill)' : 'var(--outline)', borderColor: reminder.is_on ? 'var(--primary-container)' : 'var(--input-border)' }}>
                        <span className="deft-switch-thumb absolute h-4 w-4 rounded-full bg-white" style={{ top: 1, left: 1, transform: reminder.is_on ? 'translateX(16px)' : 'translateX(0)' }} />
                      </span>
                    </button>
                  </div>
                  {problems.map((problem) => (
                    <p key={problem} className="mt-3 flex items-start gap-2 rounded-lg px-3 py-2 text-[0.8125rem]" style={{ background: 'var(--warning-subtle)', color: 'var(--on-surface)' }}>
                      <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden /> <span className="min-w-0">{problem}</span>
                    </p>
                  ))}
                  {reminder.missing.length === 0 && (module.enabled || !reminder.is_on) && <p className="mt-2 text-[0.75rem] [overflow-wrap:anywhere]" style={muted}>{reminder.is_on ? namesNowText(reminder.names_now) : 'Off. Nobody is reminded.'}</p>}
                  <div className="mt-3 flex flex-wrap gap-2">
                    {dated && <button type="button" id={`reminder-edit-${reminder.id}`} aria-describedby={`reminder-${reminder.id}`} disabled={locked || editing !== null} onClick={() => { setSaid(null); setEditing(reminder.id); }} className="deft-btn deft-btn-secondary"><Pencil size={14} aria-hidden /> Edit</button>}
                    <button type="button" aria-describedby={`reminder-${reminder.id}`} disabled={busy || editing !== null} onClick={() => setDeleting(reminder)} className="deft-btn deft-btn-secondary"><Trash2 size={14} aria-hidden /> Delete</button>
                  </div>
                </>}
              </li>
            );
          })}
        </ul>
      )}
      {editing === 'new' ? <section aria-label="New reminder" className="deft-soft-card p-4">{form(null)}</section>
        : reminders.length >= max ? <p className="text-[0.8125rem]" style={muted}>An app can have {max} reminders. Delete one to add another.</p>
          : dated && <button id="reminder-add" type="button" disabled={locked || editing !== null} onClick={() => { setSaid(null); setEditing('new'); }} className="deft-btn deft-btn-primary"><Plus size={14} aria-hidden /> Add a reminder</button>}
      {deleting && (
        <ConfirmDialog danger title="Delete this reminder?" message="Nobody is reminded by it any more. The records stay." confirmLabel="Delete"
          onCancel={() => setDeleting(null)}
          onConfirm={() => { const { id } = deleting; setDeleting(null); void change(api.delete(`${path}/${id}`), 'Reminder deleted.').then(() => heading.current?.focus()); }} />
      )}
    </>,
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (ids: { id: string; describedBy?: string }) => ReactNode }) {
  const id = useId();
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-[0.8125rem] font-medium">{label}</label>
      {children({ id, ...(hint ? { describedBy: `${id}-hint` } : {}) })}
      {hint && <p id={`${id}-hint`} className="mt-1 text-[0.75rem]" style={muted}>{hint}</p>}
    </div>
  );
}

function ReminderForm({ manifest, people, path, reminder, onSave, onCancel }: {
  manifest: ModuleManifest;
  people: ReminderPerson[];
  path: string;
  reminder: Reminder | null;
  /** Resolves to why it was not saved, or null. */
  onSave: (input: ReminderInput) => Promise<string | null>;
  onCancel: () => void;
}) {
  const dated = datedCollections(manifest);
  const start = dated.find(({ key }) => key === reminder?.collection_key) ?? dated[0];
  const has = (id: string | null | undefined) => people.some((person) => person.id === id);
  const keep = <T extends { key: string }>(fields: T[], key: string | null | undefined) => fields.find((field) => field.key === key)?.key;
  const [collectionKey, setCollectionKey] = useState(start?.key ?? '');
  const collection = manifest.collections.find(({ key }) => key === collectionKey);
  const [dateField, setDateField] = useState(keep(dateFields(start), reminder?.date_field) ?? (reminder ? '' : dateFields(start)[0]?.key ?? ''));
  const [days, setDays] = useState(String(reminder?.days_before ?? 7));
  // "field:owner" or "person:<id>".
  const [who, setWho] = useState(() => {
    if (!reminder) return personFields(start)[0] ? `field:${personFields(start)[0]!.key}` : '';
    if (reminder.recipient_field !== null) return keep(personFields(start), reminder.recipient_field) ? `field:${reminder.recipient_field}` : '';
    return has(reminder.recipient_user_id) ? `person:${reminder.recipient_user_id}` : '';
  });
  const [standIn, setStandIn] = useState(has(reminder?.stand_in_user_id) ? reminder!.stand_in_user_id! : '');
  const [skipField, setSkipField] = useState(keep(choiceFields(start), reminder?.skip_field) ?? '');
  const choice = choiceFields(collection).find(({ key }) => key === skipField);
  const [skipValue, setSkipValue] = useState(choice?.options.some(({ value }) => value === reminder?.skip_value) ? reminder!.skip_value! : '');
  const [names, setNames] = useState<{ text: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const first = useRef<HTMLFormElement>(null);
  useEffect(() => { first.current?.querySelector<HTMLElement>('select, input')?.focus(); }, []);

  const daysNumber = /^\d{1,2}$/.test(days.trim()) && Number(days) <= 30 ? Number(days) : null;
  const complete = Boolean(collectionKey && dateField && daysNumber !== null && who && standIn && (!skipField || skipValue));
  const input: ReminderInput | null = !complete ? null : {
    collection_key: collectionKey, date_field: dateField, days_before: daysNumber!,
    recipient_field: who.startsWith('field:') ? who.slice(6) : null,
    recipient_user_id: who.startsWith('person:') ? who.slice(7) : null,
    stand_in_user_id: standIn, skip_field: skipField || null, skip_value: skipField ? skipValue : null,
  };
  const asked = input ? JSON.stringify(input) : '';
  // What was said of the last try is over once something changes.
  useEffect(() => { setProblem(null); }, [asked, days, who, standIn]);
  useEffect(() => {
    setNames(null);
    if (!asked) return undefined;
    let current = true;
    const timer = window.setTimeout(() => {
      void read<{ names_now: NamesNow }>(api.post(`${path}/preview`, JSON.parse(asked))).then((answer) => {
        if (current) setNames({ text: answer.ok ? namesNowText(answer.data.names_now, true) : answer.reason });
      });
    }, 300);
    return () => { current = false; window.clearTimeout(timer); };
  }, [asked, path]);

  const chooseCollection = (key: string) => {
    const next = manifest.collections.find((candidate) => candidate.key === key);
    setCollectionKey(key);
    setDateField(dateFields(next)[0]?.key ?? '');
    setWho((current) => current.startsWith('person:') ? current : personFields(next)[0] ? `field:${personFields(next)[0]!.key}` : '');
    setSkipField(''); setSkipValue('');
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (!input) {
      setProblem(daysNumber === null ? 'Give a number of days from 0 to 30.' : 'Choose a date, who to remind, and who to remind when there is nobody.');
      return;
    }
    setSaving(true); setProblem(null);
    const reason = await onSave(input);
    if (reason) { setProblem(reason); setSaving(false); }
  };

  return (
    <form ref={first} onSubmit={(event) => void submit(event)} noValidate className="space-y-4" onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); onCancel(); } }}>
      <h2 className="text-[0.875rem] font-semibold">{reminder ? 'Edit reminder' : 'New reminder'}</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {dated.length > 1 && <Field label="Records">{({ id }) => (
          <select id={id} value={collectionKey} onChange={(event) => chooseCollection(event.target.value)} className="deft-input w-full">
            {dated.map((item) => <option key={item.key} value={item.key}>{item.name}</option>)}
          </select>
        )}</Field>}
        <Field label="Date">{({ id }) => (
          <select id={id} value={dateField} onChange={(event) => setDateField(event.target.value)} className="deft-input w-full">
            {!dateField && <option value="">Choose a date field</option>}
            {dateFields(collection).map((field) => <option key={field.key} value={field.key}>{field.label}</option>)}
          </select>
        )}</Field>
        <Field label="Days before" hint="From 0 to 30. 0 is the day itself.">{({ id, describedBy }) => (
          <input id={id} aria-describedby={describedBy} aria-invalid={daysNumber === null || undefined} type="number" inputMode="numeric" min={0} max={30} step={1} value={days} onChange={(event) => setDays(event.target.value)} className="deft-input w-full" />
        )}</Field>
        <Field label="Remind">{({ id }) => (
          <select id={id} value={who} onChange={(event) => setWho(event.target.value)} className="deft-input w-full">
            {!who && <option value="">Choose who to remind</option>}
            {personFields(collection).length > 0 && <optgroup label="Whoever is in">
              {personFields(collection).map((field) => <option key={field.key} value={`field:${field.key}`}>{field.label}</option>)}
            </optgroup>}
            <optgroup label="Always the same person">
              {people.map((person) => <option key={person.id} value={`person:${person.id}`}>{person.name}</option>)}
            </optgroup>
          </select>
        )}</Field>
        <Field label="If there is nobody, remind" hint="Also when that person left or is a guest now.">{({ id, describedBy }) => (
          <select id={id} aria-describedby={describedBy} value={standIn} onChange={(event) => setStandIn(event.target.value)} className="deft-input w-full">
            {!standIn && <option value="">Choose a person</option>}
            {people.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        )}</Field>
        {choiceFields(collection).length > 0 && <Field label="Not when">{({ id }) => (
          <select id={id} value={skipField} onChange={(event) => { setSkipField(event.target.value); setSkipValue(''); }} className="deft-input w-full">
            <option value="">Always remind</option>
            {choiceFields(collection).map((field) => <option key={field.key} value={field.key}>{field.label}</option>)}
          </select>
        )}</Field>}
        {choice && <Field label={`${choice.label} is`}>{({ id }) => (
          <select id={id} value={skipValue} onChange={(event) => setSkipValue(event.target.value)} className="deft-input w-full">
            {!skipValue && <option value="">Choose a value</option>}
            {choice.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        )}</Field>}
      </div>
      <p role="status" aria-live="polite" className="min-h-5 text-[0.8125rem] [overflow-wrap:anywhere]" style={muted}>{names?.text ?? (complete ? 'Counting…' : '')}</p>
      {problem && <p role="alert" className="text-[0.8125rem] text-[var(--danger)] [overflow-wrap:anywhere]">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" aria-disabled={saving || undefined} className="deft-btn deft-btn-primary">{saving && <Loader2 size={14} className="animate-spin" aria-hidden />} Save</button>
        <button type="button" onClick={onCancel} className="deft-btn deft-btn-secondary">Cancel</button>
      </div>
    </form>
  );
}
