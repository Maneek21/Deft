'use client';

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { FileUp, Loader2, X } from 'lucide-react';
import { api } from '@/lib/api';
import { formatDueDate } from '@/lib/due-date';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { PREFIX_MIN, PROJECT_NAME_MAX, projectPrefixFrom } from '@/lib/project-prefix';
import {
  bothReadings, countOf, IMPORT_FIELDS, importOptions, NO_CHOICES, stillToMatch, undoneText, withColumn,
  type ImportCheck, type ImportChoices, type ImportField, type ImportPriority, type ImportTarget, type TaskImport,
} from '@/lib/task-import';
import { STATUS_LABELS, type TaskStatus } from '@/lib/task-status-labels';
import { formatDateTime } from '@/lib/time';
import ConfirmDialog from './confirm-dialog';
import { Callout } from './controls/callout';
import { Checkbox } from './controls/checkbox';
import { AppDialog } from './overlay-primitives';
import { PriorityTag } from './priority-tag';
import { StatusMark } from './status-mark';

type Project = { id: string; name: string; prefix: string };
type Props = {
  /** The projects this person may add tasks to. */
  projects: Project[];
  projectId: string | null;
  canCreateProject: boolean;
  onClose: () => void;
  /** Tasks were made or taken back: what is on screen may be old. */
  onChanged: (projectId: string) => void;
  /** Opens the project the tasks went to. */
  onShow: (projectId: string) => void;
};
type Step = 'file' | 'match' | 'check' | 'done';

const NEW_PROJECT = 'new';
const NOBODY = 'nobody';
const MAX_BYTES = 5 * 1024 * 1024;
const STEP_TEXT: Partial<Record<Step, string>> = { file: 'Step 1 of 3: choose a file', match: 'Step 2 of 3: match the columns', check: 'Step 3 of 3: check' };
const OFFLINE = 'Deft could not be reached. Check your connection and try again.';
/** Columns changed one after the other are sent as one: every reading sends the file again. */
const READ_AFTER_MS = 400;
const refusalOf = (body: { error?: string; code?: string } | null) => (body?.code === 'UPLOAD_RATE_LIMITED'
  ? 'That was a lot of files in one minute. Wait a moment and try again.' : body?.error);
const SECTION = 'text-[13px] font-semibold leading-5 text-[var(--on-surface)]';
const QUIET = 'text-[13px] leading-5 text-[var(--on-surface-variant)]';
const BOX = 'overflow-hidden rounded-[var(--radius-md)] border border-[var(--ghost-border)]';
const ROW = 'grid gap-x-3 gap-y-1 border-b border-[var(--ghost-border)] px-3 py-2 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_220px] sm:items-center';

/** One value or column of the file, and what it becomes. */
function MatchRow({ id, name, detail, children }: { id: string; name: string; detail?: string; children: ReactNode }) {
  return (
    <li className={ROW}>
      <label htmlFor={id} className="min-w-0 text-[13px] leading-5 text-[var(--on-surface)]">
        <span className="[overflow-wrap:anywhere]">{name}</span>
        {detail && <span className="block truncate text-[12px] leading-4 text-[var(--outline)]">{detail}</span>}
      </label>
      {children}
    </li>
  );
}

function ColumnRows({ check, at, onChange, disabled, prefix }: {
  check: ImportCheck; at: number[]; onChange: (at: number, field: ImportField | null) => void; disabled: boolean; prefix: string;
}) {
  return (
    <ul className={BOX}>
      {at.map((index) => {
        const column = check.columns[index]!;
        return (
          <MatchRow key={index} id={`${prefix}-column-${index}`} name={column.name || `Column ${index + 1}`} detail={column.example ? `e.g. ${column.example}` : 'Empty'}>
            <select id={`${prefix}-column-${index}`} className="deft-input" value={column.field ?? ''} disabled={disabled}
              onChange={(event) => onChange(index, (event.target.value || null) as ImportField | null)}>
              <option value="">Ignore</option>
              {IMPORT_FIELDS.map((field) => <option key={field.value} value={field.value}>{field.label}</option>)}
            </select>
          </MatchRow>
        );
      })}
    </ul>
  );
}

export function TaskImportDialog({ projects, projectId, canCreateProject, onClose, onChanged, onShow }: Props) {
  const ids = useId();
  const [step, setStep] = useState<Step>('file');
  const [target, setTarget] = useState(projectId ?? projects[0]?.id ?? NEW_PROJECT);
  const [newName, setNewName] = useState('');
  const [newPrefix, setNewPrefix] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [check, setCheck] = useState<ImportCheck | null>(null);
  const [choices, setChoices] = useState<ImportChoices>(NO_CHOICES);
  /** The columns that were matched when the file was read. A column does not move to another list while it is changed. */
  const [guessed, setGuessed] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState<'reading' | 'importing' | 'undoing' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<TaskImport | null>(null);
  const [recent, setRecent] = useState<TaskImport[]>([]);
  const [undoing, setUndoing] = useState<TaskImport | null>(null);
  const intent = useRef(createNativeCreateIntent('task-import'));
  const asked = useRef(0);
  const nextRead = useRef<ReturnType<typeof setTimeout>>(undefined);
  const readFrom = useRef<File | null>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let here = true;
    // What can be undone is an extra here: without it the import works as before.
    api.get('/api/task-imports').then(async (res) => { if (res.ok && here) setRecent((await res.json()).imports ?? []); }).catch(() => {});
    return () => { here = false; clearTimeout(nextRead.current); };
  }, []);

  // A new step starts at its top, and says where it is.
  const shownStep = useRef<Step>('file');
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    topRef.current?.focus();
    topRef.current?.scrollIntoView({ block: 'start' });
  }, [step]);

  const project = projects.find((one) => one.id === target);
  const importTarget: ImportTarget = target === NEW_PROJECT ? { new_project: { name: newName.trim(), prefix: newPrefix } } : { project_id: target };
  const targetName = project?.name ?? newName.trim();
  const targetReady = target !== NEW_PROJECT || (Boolean(newName.trim()) && newPrefix.length >= PREFIX_MIN);

  /** Has the server read the file with these choices. The answer to an older question is dropped. */
  const read = useCallback(async (from: File, to: ImportTarget, chosen: ImportChoices): Promise<ImportCheck | null> => {
    clearTimeout(nextRead.current);
    const turn = ++asked.current;
    setBusy('reading');
    setError(null);
    try {
      const res = await api.upload('/api/task-imports/check', from, { fields: { options: JSON.stringify(importOptions(to, chosen)) } });
      const body = await res.json().catch(() => null);
      if (turn !== asked.current) return null;
      if (!res.ok || !body) { setError(refusalOf(body) ?? 'This file could not be read. Try again.'); return null; }
      setCheck(body);
      return body;
    } catch {
      // Also when the file changed on the disk after it was chosen.
      if (turn === asked.current) setError(`${OFFLINE} If you changed the file since you chose it, choose it again.`);
      return null;
    } finally {
      if (turn === asked.current) setBusy(null);
    }
  }, []);

  /** The answer that is on its way, or not asked for yet, is not waited for any more. */
  const stopReading = () => {
    clearTimeout(nextRead.current);
    asked.current += 1;
    setBusy(null);
  };

  const start = async () => {
    if (!file) return;
    if (file.size > MAX_BYTES) return setError('This file is larger than 5 MB. Split it and import the parts.');
    // Back from the next step with the same file: what was chosen there stays.
    if (check && readFrom.current === file) {
      if (await read(file, importTarget, choices)) setStep('match');
      return;
    }
    setCheck(null);
    setChoices(NO_CHOICES);
    const answer = await read(file, importTarget, NO_CHOICES);
    if (!answer) return;
    readFrom.current = file;
    setGuessed(new Set(answer.columns.flatMap((column, at) => (column.field ? [at] : []))));
    setStep(answer.own_export && answer.missing.length === 0 ? 'check' : 'match');
  };

  const changeColumn = (at: number, field: ImportField | null) => {
    if (!check || !file) return;
    const next = { ...choices, columns: withColumn(check.columns.map((column) => column.field), at, field) };
    setChoices(next);
    setCheck({ ...check, columns: check.columns.map((column, index) => ({ ...column, field: next.columns[index]! })) });
    stopReading();
    setBusy('reading');
    nextRead.current = setTimeout(() => void read(file, importTarget, next), READ_AFTER_MS);
  };

  const goToCheck = async () => {
    const answer = file && await read(file, importTarget, choices);
    if (answer && answer.missing.length === 0) setStep('check');
  };

  const runImport = async () => {
    if (!file || !check || busy) return;
    setBusy('importing');
    setError(null);
    const options = importOptions(importTarget, choices);
    try {
      // The same key for as long as this import has no answer, so pressing again never imports twice.
      const key = await intent.current.keyFor({ options, digest: check.digest });
      const res = await api.upload('/api/task-imports', file, { fields: { options: JSON.stringify(options), digest: check.digest }, headers: { 'Idempotency-Key': key } });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.import) {
        intent.current.acknowledgeSuccess(key);
        setDone(body.import);
        setStep('done');
        onChanged(body.import.project.id);
      } else if (body?.code === 'IMPORT_CHANGED') {
        if (await read(file, importTarget, choices)) setError(body.error);
      } else {
        setError(refusalOf(body) ?? 'The import did not finish. Press Import again: nothing is imported twice.');
      }
    } catch {
      setError('Deft did not answer, so the tasks may be there already. Press Import again: nothing is imported twice.');
    } finally {
      setBusy(null);
    }
  };

  const runUndo = async () => {
    const which = undoing;
    setUndoing(null);
    if (!which || busy) return;
    setBusy('undoing');
    setError(null);
    try {
      const res = await api.post(`/api/task-imports/${which.id}/undo`);
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.import) { setError(body?.error ?? 'The import was not undone. Try again.'); return; }
      setDone(body.import);
      setRecent((list) => list.filter((one) => one.id !== which.id));
      setStep('done');
      onChanged(body.import.project.id);
    } catch {
      setError(OFFLINE);
    } finally {
      setBusy(null);
    }
  };

  /** To the first thing that is not matched yet. It may be far down, or among the ignored columns. */
  const goToOpen = () => {
    const find = (place: string) => topRef.current?.querySelector<HTMLElement>(place);
    const found = check?.missing.includes('title') ? find('details') ?? find('select') : find('[aria-invalid="true"]') ?? find('input[type="radio"]');
    if (found instanceof HTMLDetailsElement) found.open = true;
    const field = found instanceof HTMLDetailsElement ? found.querySelector('select') : found;
    field?.scrollIntoView({ block: 'center' });
    field?.focus({ preventScroll: true });
  };
  const close = () => { if (busy !== 'importing' && busy !== 'undoing') onClose(); };
  const chooseStatus = (value: string, to: string) => setChoices((now) => ({ ...now, statuses: { ...now.statuses, [value]: to as TaskStatus } }));
  const open = check ? stillToMatch(check, choices) : null;
  const inPart = (matched: boolean) => check?.columns.flatMap((_, at) => (guessed.has(at) === matched ? [at] : [])) ?? [];
  const ignored = check?.columns.filter((column) => !column.field).map((column) => column.name).filter(Boolean) ?? [];

  const problem = error && <Callout tone="error" urgent>{error}</Callout>;
  const working = (word: string) => <><Loader2 size={14} className="animate-spin" aria-hidden="true" />{word}</>;

  let body: ReactNode = null;
  let footer: ReactNode = null;

  if (step === 'file') {
    body = (
      <>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="deft-label mb-1 block">Add the tasks to</span>
            <select className="deft-input" value={target} onChange={(event) => { setTarget(event.target.value); setError(null); }}>
              {projects.map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
              {canCreateProject && <option value={NEW_PROJECT}>New project</option>}
            </select>
          </label>
          {target === NEW_PROJECT && (
            <div className="grid grid-cols-[minmax(0,1fr)_96px] gap-3">
              <label className="block">
                <span className="deft-label mb-1 block">Project name</span>
                <input className="deft-input" value={newName} maxLength={PROJECT_NAME_MAX} placeholder="e.g. Mobile App" onChange={(event) => { setNewName(event.target.value); setError(null); }} />
              </label>
              <label className="block">
                <span className="deft-label mb-1 block">Prefix</span>
                <input className="deft-input font-mono" value={newPrefix} placeholder="MOB" autoCapitalize="characters" autoComplete="off" spellCheck={false}
                  aria-describedby={`${ids}-prefix`} onChange={(event) => { setNewPrefix(projectPrefixFrom(event.target.value)); setError(null); }} />
              </label>
              <p id={`${ids}-prefix`} className="col-span-2 -mt-2 text-[12px] leading-4 text-[var(--outline)]">The prefix is two to six letters or digits, used in task IDs like MOB-1.</p>
            </div>
          )}
        </div>

        <div>
          <input ref={fileRef} id={`${ids}-file`} type="file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values" className="peer sr-only" aria-describedby={`${ids}-rules`}
            onChange={(event) => { const next = event.target.files?.[0]; if (next) { setFile(next); setError(null); } }} />
          <label htmlFor={`${ids}-file`} className="flex min-h-[88px] cursor-pointer flex-col items-center justify-center gap-1 rounded-[var(--radius-md)] border border-dashed border-[var(--input-border)] px-4 py-4 text-center text-[13px] leading-5 text-[var(--on-surface)] hover:bg-[var(--surface-container-low)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]">
            <FileUp size={18} aria-hidden="true" className="text-[var(--on-surface-variant)]" />
            <span className="max-w-full font-semibold [overflow-wrap:anywhere]">{file ? file.name : 'Choose a CSV file'}</span>
            {file && <span className="text-[12px] leading-4 text-[var(--outline)]">Choose another file</span>}
          </label>
          <p id={`${ids}-rules`} className={`mt-2 ${QUIET}`}>Up to 5 MB and 1,000 tasks. Exports from Asana, Trello, Jira, Linear, ClickUp and monday.com are recognized. Nothing is added until you have checked it.</p>
        </div>

        {recent.length > 0 && (
          <section aria-label="Recent imports">
            <h3 className={`mb-1.5 ${SECTION}`}>Recent imports</h3>
            <ul className={BOX}>
              {recent.map((one) => (
                <li key={one.id} className="flex items-center justify-between gap-3 border-b border-[var(--ghost-border)] px-3 py-2 last:border-b-0">
                  <span className="min-w-0 text-[13px] leading-5 text-[var(--on-surface)]">
                    <span className="[overflow-wrap:anywhere]">{countOf(one.task_count, 'task')} in {one.project.name}</span>
                    <span className="block text-[12px] leading-4 text-[var(--outline)] [overflow-wrap:anywhere]">{one.file_name}, {formatDateTime(one.imported_at)}{one.importer ? `, by ${one.importer}` : ''}</span>
                  </span>
                  <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0" disabled={busy !== null} onClick={() => setUndoing(one)}
                    aria-label={`Undo import of ${countOf(one.task_count, 'task')} in ${one.project.name}`}>Undo</button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </>
    );
    footer = (
      <>
        <button type="button" className="deft-btn deft-btn-secondary" onClick={close}>Cancel</button>
        <button type="button" className="deft-btn deft-btn-primary" disabled={!file || !targetReady || busy !== null} aria-busy={busy === 'reading' || undefined} onClick={() => void start()}>
          {busy === 'reading' ? 'Reading...' : 'Continue'}
        </button>
      </>
    );
  } else if (step === 'match' && check) {
    const loose = inPart(false);
    body = (
      <>
        <section aria-label="Columns">
          <h3 className={`mb-1.5 ${SECTION}`}>Columns</h3>
          {inPart(true).length > 0 && <ColumnRows check={check} at={inPart(true)} onChange={changeColumn} disabled={busy === 'importing'} prefix={ids} />}
          {loose.length > 0 && (
            <details className="mt-2" open={guessed.size === 0 || undefined}>
              <summary className={`cursor-pointer rounded-[var(--radius-sm)] py-1 [overflow-wrap:anywhere] max-[720px]:py-3 pointer-coarse:py-3 ${QUIET}`}>
                Ignored: {ignored.length > 0 ? ignored.join(', ') : 'none'}
              </summary>
              <div className="mt-1.5"><ColumnRows check={check} at={loose} onChange={changeColumn} disabled={busy === 'importing'} prefix={ids} /></div>
            </details>
          )}
        </section>

        {check.dates.ask && (
          <fieldset>
            <legend className={`mb-1.5 ${SECTION}`}>What day is {check.dates.ask}?</legend>
            <div className="flex flex-col gap-1">
              {bothReadings(check.dates.ask).map((reading) => (
                <label key={reading.order} className="flex min-h-9 cursor-pointer items-center gap-2 text-[13px] leading-5 text-[var(--on-surface)] [@media(pointer:coarse)]:min-h-11">
                  <input type="radio" name={`${ids}-dates`} checked={choices.dateOrder === reading.order} onChange={() => setChoices((now) => ({ ...now, dateOrder: reading.order }))}
                    className="h-4 w-4 accent-[var(--primary-container)]" />
                  {reading.label}
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {check.statuses.length > 0 && (
          <section aria-label="Statuses">
            <h3 className={`mb-1.5 ${SECTION}`}>Statuses</h3>
            <ul className={BOX}>
              {check.statuses.map(({ value, count, to }, at) => {
                const chosen = choices.statuses[value] ?? to;
                return (
                  <MatchRow key={value} id={`${ids}-status-${at}`} name={value || 'No status'} detail={countOf(count, 'task')}>
                    <select id={`${ids}-status-${at}`} className="deft-input" value={chosen ?? ''} aria-invalid={chosen ? undefined : true} onChange={(event) => chooseStatus(value, event.target.value)}>
                      {!chosen && <option value="" disabled>Choose a status</option>}
                      {Object.entries(STATUS_LABELS).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
                    </select>
                  </MatchRow>
                );
              })}
            </ul>
          </section>
        )}

        {check.priorities.length > 0 && (
          <section aria-label="Priorities">
            <h3 className={`mb-1.5 ${SECTION}`}>Priorities</h3>
            <ul className={BOX}>
              {check.priorities.map(({ value, count, to, known }, at) => (
                <MatchRow key={value} id={`${ids}-priority-${at}`} name={value} detail={`${countOf(count, 'task')}${known || choices.priorities[value] ? '' : ', not recognized'}`}>
                  <select id={`${ids}-priority-${at}`} className="deft-input" value={choices.priorities[value] ?? to}
                    onChange={(event) => setChoices((now) => ({ ...now, priorities: { ...now.priorities, [value]: event.target.value as ImportPriority } }))}>
                    {(['p0', 'p1', 'p2', 'p3'] as const).map((priority) => <option key={priority} value={priority}>{priority.toUpperCase()}</option>)}
                  </select>
                </MatchRow>
              ))}
            </ul>
          </section>
        )}

        {check.people.length > 0 && (
          <section aria-label="People">
            <h3 className={`mb-1.5 ${SECTION}`}>People</h3>
            <ul className={BOX}>
              {check.people.map(({ value, count, to }, at) => {
                const chosen = Object.hasOwn(choices.people, value);
                return (
                  <MatchRow key={value} id={`${ids}-person-${at}`} name={value} detail={countOf(count, 'task')}>
                    <select id={`${ids}-person-${at}`} className="deft-input" value={chosen ? choices.people[value] ?? NOBODY : to ?? ''}
                      onChange={(event) => setChoices((now) => ({ ...now, people: { ...now.people, [value]: event.target.value === NOBODY ? null : event.target.value } }))}>
                      {!chosen && !to && <option value="" disabled>No match</option>}
                      <option value={NOBODY}>Nobody</option>
                      {check.members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
                    </select>
                  </MatchRow>
                );
              })}
            </ul>
          </section>
        )}
      </>
    );
    footer = (
      <>
        <button type="button" className="deft-btn deft-btn-secondary" onClick={() => { stopReading(); setError(null); setStep('file'); }}>Back</button>
        <button type="button" className="deft-btn deft-btn-primary" disabled={open !== null || busy !== null} aria-busy={busy === 'reading' || undefined} aria-describedby={open ? `${ids}-open` : undefined} onClick={() => void goToCheck()}>
          {busy === 'reading' ? 'Reading...' : 'Check'}
        </button>
      </>
    );
  } else if (step === 'check' && check) {
    const { counts } = check;
    body = (
      <>
        <div role="status" className="text-[14px] leading-5 text-[var(--on-surface)]">
          <p className="font-semibold [overflow-wrap:anywhere]">{counts.tasks === 0 ? 'No task would be added' : `${countOf(counts.tasks, 'task')} will be added to ${targetName}`}</p>
          <p className={QUIET}>
            {[
              counts.subtasks > 0 && `${countOf(counts.subtasks, 'is a subtask', 'are subtasks')}.`,
              counts.assigned > 0 && `${countOf(counts.assigned, 'has', 'have')} an assignee.`,
              counts.new_labels > 0 && `${countOf(counts.new_labels, 'new label')}.`,
              counts.left_out > 0 && `${countOf(counts.left_out, 'row')} left out.`,
              check.statuses.length === 0 && counts.tasks > 0 && 'The file has no status column, so every task goes to Backlog.',
              counts.tasks > 0 && 'Tasks get new numbers.',
            ].filter(Boolean).join(' ')}
          </p>
          {ignored.length > 0 && <p className={`${QUIET} [overflow-wrap:anywhere]`}>Ignored columns: {ignored.join(', ')}.</p>}
        </div>

        {check.existing.length > 0 && (
          <section aria-label="Already in the project">
            <Checkbox checked={choices.skipExisting} disabled={busy !== null} className="justify-start text-left text-[13px] leading-5 text-[var(--on-surface)]"
              label={<span>Skip {countOf(check.existing.length, 'task')} with a title that is already in {targetName}</span>}
              onChange={(skipExisting) => { const next = { ...choices, skipExisting }; setChoices(next); if (file) void read(file, importTarget, next); }} />
            <ul tabIndex={0} aria-label="Titles that are already there" className={`mt-1 max-h-32 overflow-y-auto px-3 py-1.5 ${BOX.replace('overflow-hidden ', '')} ${QUIET}`}>
              {check.existing.map((row) => <li key={row.line} className="[overflow-wrap:anywhere]"><span className="deft-num text-[var(--outline)]">Line {row.line}</span> {row.title}</li>)}
            </ul>
          </section>
        )}

        {check.problems.length > 0 && (
          <section aria-label="Rows to look at">
            <h3 className={`mb-1.5 ${SECTION}`}>{countOf(check.problems.length, 'row')} to look at</h3>
            <ul tabIndex={0} aria-label="Rows to look at" className={`max-h-48 overflow-y-auto px-3 py-1.5 ${BOX.replace('overflow-hidden ', '')} ${QUIET}`}>
              {check.problems.map((row) => (
                <li key={row.line} className="py-0.5 [overflow-wrap:anywhere]">
                  <span className="deft-num text-[var(--outline)]">Line {row.line}</span> {row.title && <span className="font-semibold text-[var(--on-surface)]">{row.title}. </span>}{row.messages.join(' ')}
                </li>
              ))}
            </ul>
          </section>
        )}

        {check.preview.length > 0 && (
          <section aria-label="Preview">
            <h3 className={`mb-1.5 ${SECTION}`}>{counts.tasks > check.preview.length ? `The first ${check.preview.length} tasks` : 'The tasks'}</h3>
            <div tabIndex={0} role="region" aria-label="Preview of the tasks" className={`overflow-x-auto ${BOX.replace('overflow-hidden ', '')}`}>
              <table className="w-full min-w-[720px] text-left text-[13px] leading-5 text-[var(--on-surface)]">
                <thead>
                  <tr className="border-b border-[var(--ghost-border)] text-[12px] text-[var(--outline)]">
                    {['Title', 'Status', 'Priority', 'Assignee', 'Dates', 'Estimate', 'Labels'].map((name) => <th key={name} scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">{name}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {check.preview.map((task) => (
                    <tr key={task.line} className="border-b border-[var(--ghost-border)] align-top last:border-b-0">
                      <td className="min-w-52 max-w-72 px-3 py-1.5 [overflow-wrap:anywhere]">
                        <span className="line-clamp-2">{task.title}</span>
                        {task.parent && <span className="line-clamp-1 text-[12px] leading-4 text-[var(--outline)]">Subtask of {task.parent}</span>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5"><StatusMark status={task.status} label /></td>
                      <td className="px-3 py-2"><PriorityTag priority={task.priority} /></td>
                      <td className="px-3 py-1.5">{task.assignee ?? <span className="text-[var(--outline)]">Nobody</span>}{task.other_assignees.length > 0 && <span title={task.other_assignees.join(', ')} className="text-[var(--outline)]"> +{task.other_assignees.length}<span className="sr-only"> more: {task.other_assignees.join(', ')}</span></span>}</td>
                      <td className="whitespace-nowrap px-3 py-1.5">{[task.start_date, task.due_date].some(Boolean) && <>{task.start_date && `${formatDueDate(task.start_date)} – `}{task.due_date ? formatDueDate(task.due_date) : 'open'}</>}</td>
                      <td className="px-3 py-1.5">{task.estimate}</td>
                      <td className="min-w-28 max-w-48 px-3 py-1.5 [overflow-wrap:anywhere]">{task.labels.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </>
    );
    footer = (
      <>
        <button type="button" className="deft-btn deft-btn-secondary" disabled={busy === 'importing'} onClick={() => { stopReading(); setError(null); setStep('match'); }}>Back</button>
        <button type="button" className="deft-btn deft-btn-primary" disabled={counts.tasks === 0 || busy !== null} aria-busy={busy === 'importing' || undefined} onClick={() => void runImport()}>
          {busy === 'importing' ? 'Importing...' : `Import ${countOf(counts.tasks, 'task')}`}
        </button>
      </>
    );
  } else if (step === 'done' && done) {
    const keptTasks = done.undone?.kept_tasks ?? [];
    const moreKept = done.undone ? Math.max(0, done.undone.kept - keptTasks.length) : 0;
    body = (
      <div role="status" className="space-y-1 text-[14px] leading-5 text-[var(--on-surface)]">
        {done.undone ? (
          <>
            <p className="font-semibold">{undoneText(done.undone)}</p>
            {keptTasks.length > 0 && (
              <ul tabIndex={0} aria-label="Tasks that were kept" className={`mt-2 max-h-48 overflow-y-auto px-3 py-1.5 ${BOX.replace('overflow-hidden ', '')} ${QUIET}`}>
                {keptTasks.map((task) => (
                  <li key={task.key} className="py-0.5 [overflow-wrap:anywhere]">
                    <span className="deft-num font-medium text-[var(--on-surface)]">{task.key}</span> {task.title}
                  </li>
                ))}
                {moreKept > 0 && (
                  <li className="py-0.5 text-[var(--outline)]">and {moreKept.toLocaleString('en-US')} more</li>
                )}
              </ul>
            )}
          </>
        ) : (
          <>
            <p className="font-semibold [overflow-wrap:anywhere]">{countOf(done.task_count, 'task')} added to {done.project.name}</p>
            <p className={QUIET}>You can undo this until {formatDateTime(done.undo_until)}. Tasks that somebody changes before then are kept.</p>
          </>
        )}
      </div>
    );
    footer = (
      <>
        {!done.undone && (
          <button type="button" className="deft-btn deft-btn-secondary" disabled={busy !== null} aria-busy={busy === 'undoing' || undefined} onClick={() => setUndoing(done)}>
            {busy === 'undoing' ? 'Undoing...' : 'Undo import'}
          </button>
        )}
        {done.undone
          ? <button type="button" className="deft-btn deft-btn-primary" onClick={onClose}>Close</button>
          : <button type="button" className="deft-btn deft-btn-primary" disabled={busy !== null} onClick={() => onShow(done.project.id)}>Show tasks</button>}
      </>
    );
  }

  return (
    <>
      <AppDialog
        onClose={close}
        title="Import tasks from CSV"
        width={step === 'check' ? 880 : 640}
        headerActions={<button type="button" onClick={close} disabled={busy === 'importing' || busy === 'undoing'} className="deft-icon-button" aria-label="Close"><X size={16} aria-hidden="true" /></button>}
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div id={`${ids}-open`} className={`mr-auto min-w-0 ${QUIET}`} aria-live="polite">
              {step === 'match' && busy === null && open && (
                <button type="button" onClick={goToOpen} className="min-h-8 text-left underline underline-offset-2 [@media(pointer:coarse)]:min-h-11">{open}</button>
              )}
              {busy === 'reading' && step === 'check' && <span className="inline-flex items-center gap-1.5">{working('Reading...')}</span>}
            </div>
            <div className="flex gap-2">{footer}</div>
          </div>
        }
      >
        <div ref={topRef} role="group" tabIndex={-1} className="space-y-4 outline-none!" aria-label={STEP_TEXT[step]}>
          {STEP_TEXT[step] && <p className="-mt-2 text-[12px] leading-4 text-[var(--outline)]">{STEP_TEXT[step]}</p>}
          {problem}
          {body}
        </div>
      </AppDialog>
      {undoing && (
        <ConfirmDialog
          title="Undo this import?"
          message={`${countOf(undoing.task_count, 'task')} in ${undoing.project.name} will be deleted, except those that somebody changed since.`}
          confirmLabel="Undo import"
          danger
          onConfirm={() => void runUndo()}
          onCancel={() => setUndoing(null)}
        />
      )}
    </>
  );
}
