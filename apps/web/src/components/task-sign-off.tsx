'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '@/lib/api';
import { read, send } from '@/lib/settings-request';
import { getSocket } from '@/lib/socket';
import { changedText, currentSignOff, filesToAsk, signOffDay, signOffHeadline, signOffMarkOf, type SignOff, type SignOffMark } from '@/lib/task-sign-offs';
import { formatFullDate, formatMessageTime } from '@/lib/time';
import { LoadFailed } from './load-failed';
import { AppDialog } from './overlay-primitives';
import { ProtectedDownload } from './protected-file';
import { SignOffIcon, signOffTone } from './sign-off-mark';

type TaskFile = { id: string; filename: string; created_at: string; refused?: boolean };
export type SignOffAnswer = { requests: SignOff[]; can_ask: boolean };

const MAX_TEXT = 2000;
const time = (at: string) => `${formatFullDate(at)}, ${formatMessageTime(at)}`;

/**
 * One person signs off the task, or one file on it. The server decides who may
 * do what and whether something changed since; this shows it. `textVersion` is
 * the version of the title and description on this screen: an answer about them
 * names it, so nobody signs a text they were not shown. With `shared` the
 * task was read together with its requests: then nothing is read here.
 */
export function TaskSignOff({ taskId, files, textVersion, shared, changes = 0, onTextOutdated, onFilesOutdated, onMark, onActed }: {
  taskId: string;
  files: readonly TaskFile[];
  textVersion: string | undefined;
  /** The requests as the task brought them (null: not for this person), whether the last read of it failed, and how to read both again. */
  shared?: { answer: SignOffAnswer | null; failed: boolean; reload: (afterChange: boolean) => Promise<unknown> };
  /** The text on this screen is not the one that was asked about: read the task again. */
  onTextOutdated: () => void;
  /** Goes up with every change this person made to the task here: what is said of it is read again, also without the live connection. */
  changes?: number;
  /** The files on this screen are not the ones on the task any more. */
  onFilesOutdated?: () => void;
  /** What the cards and rows of the task show, after every read. */
  onMark?: (mark: SignOffMark | null) => void;
  /** Somebody asked, answered or took a request back here. */
  onActed?: () => void;
}) {
  const [shown, setShown] = useState<{ taskId: string; answer: SignOffAnswer } | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState<'signed_off' | 'changes_wanted' | 'take-back' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyId = useId();
  const stateRef = useRef<HTMLParagraphElement>(null);
  const reads = useRef(0);
  const markRef = useRef(onMark);
  markRef.current = onMark;

  const apart = shared === undefined;
  const readApart = useCallback(async () => {
    const mine = ++reads.current;
    const answer = await read<SignOffAnswer>(api.get(`/api/tasks/${taskId}/sign-offs`));
    if (mine !== reads.current) return;
    const good = answer.ok && Array.isArray(answer.data.requests);
    setFailed(!good);
    if (!answer.ok || !good) return;
    setShown({ taskId, answer: answer.data });
    markRef.current?.(signOffMarkOf(answer.data.requests));
  }, [taskId]);
  const load = async (afterChange = false) => { await (shared ? shared.reload(afterChange) : readApart()); };

  useEffect(() => {
    setAsking(false); setDeclining(false); setComment(''); setProblem(null); setHistoryOpen(false); setBusy(null);
    if (apart) void readApart();
    return () => { reads.current++; };
  }, [apart, readApart]);

  const changesRead = useRef(changes);
  useEffect(() => {
    if (changesRead.current === changes) return;
    changesRead.current = changes;
    if (apart) void readApart();
  }, [changes, apart, readApart]);

  useEffect(() => {
    const token = apart ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);
    const onTask = (payload: { id?: string }) => { if (payload.id === taskId) void readApart(); };
    const events = ['task:updated', 'task:description_changed'];
    for (const event of events) socket.on(event, onTask);
    // What changed while the connection was lost was told to nobody here.
    socket.on('presence:init', readApart);
    return () => {
      for (const event of events) socket.off(event, onTask);
      socket.off('presence:init', readApart);
    };
  }, [taskId, apart, readApart]);

  const state = shared ? shared.answer : shown?.taskId === taskId ? shown.answer : null;
  const current = state ? currentSignOff(state.requests) : null;
  const outdated = Boolean(current?.can_answer && !current.file && textVersion !== current.version);
  const outdatedRef = useRef(onTextOutdated);
  outdatedRef.current = onTextOutdated;
  // Read together they differ only after a change made here, which is read again anyway.
  useEffect(() => { if (outdated && apart) outdatedRef.current(); }, [outdated, apart, current?.version]);

  if (shared && !state) return null;
  if (!state) {
    return failed
      ? <LoadFailed what="the sign-off" onRetry={() => void load()} className="mx-5 mb-3" />
      : <p className="px-5 pb-4 text-[13px] leading-5 text-[var(--outline)]">Loading sign-off…</p>;
  }

  const askDialog = asking && (
    <AskDialog taskId={taskId} files={files} previous={current} onClose={() => setAsking(false)} onFilesOutdated={onFilesOutdated} onAsked={() => { setAsking(false); void load(true); onActed?.(); }} />
  );
  if (state.requests.length === 0) {
    return !state.can_ask ? null : (
      <div className="grid grid-cols-[104px_minmax(0,1fr)] items-center px-5 pb-4">
        <span className="deft-label">Sign-off</span>
        <button type="button" onClick={() => setAsking(true)} className="deft-btn deft-btn-ghost -ml-2 justify-self-start px-2 text-[13px] font-normal text-[var(--on-surface)]">Ask for sign-off</button>
        {askDialog}
      </div>
    );
  }

  async function act(what: 'signed_off' | 'changes_wanted' | 'take-back') {
    if (!current || busy) return;
    setBusy(what);
    setProblem(null);
    const path = `/api/tasks/${taskId}/sign-offs/${current.id}`;
    // For the text, the version that is on this screen.
    const version = current.file ? current.version : textVersion;
    const answer = await send(what === 'take-back' ? api.post(`${path}/take-back`)
      : api.post(`${path}/answer`, { answer: what, version, ...(what === 'changes_wanted' ? { comment: comment.trim() } : {}) }));
    setBusy(null);
    if (answer.ok) { setDeclining(false); setComment(''); onActed?.(); } else setProblem(answer.reason);
    await load(answer.ok);
    // The button that was pressed is gone.
    if (answer.ok) stateRef.current?.focus();
  }

  const mark = current && (current.changed ? 'changed' : current.status as 'waiting' | 'signed_off' | 'changes_wanted');
  const again = current && (current.changed || current.person_unavailable || current.status === 'changes_wanted');
  return (
    <section aria-label="Sign-off" className="mx-5 mb-3 rounded-[var(--radius-lg)] bg-[var(--surface-container-low)] p-3 text-[13px] leading-5 text-[var(--on-surface-variant)]">
      {current && mark ? (
        <>
          <p ref={stateRef} tabIndex={-1} role="status" className="flex w-fit max-w-full items-start gap-1.5 rounded-[var(--radius-sm)] px-1.5 py-0.5 font-semibold" style={signOffTone(mark)}>
            <SignOffIcon state={mark} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{[signOffHeadline(current), changedText(current)].filter(Boolean).join(' ')}</span>
          </p>
          <p className="mt-1.5 [overflow-wrap:anywhere]">
            {current.file
              ? <>For this file: {current.file.id
                ? <ProtectedDownload file={{ id: current.file.id, name: current.file.name }} className="text-left font-medium text-[var(--primary)] hover:underline">{current.file.name}</ProtectedDownload>
                : <span className="font-medium text-[var(--on-surface)]">{current.file.name}</span>}</>
              : current.changed ? 'For the title and description as they were then.' : 'For the title and description of this task.'}
          </p>
          {current.note && <p className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]"><span className="font-medium text-[var(--on-surface)]">{current.asked_by.name}:</span> {current.note}</p>}
          {current.comment && <p className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]"><span className="font-medium text-[var(--on-surface)]">{current.person.name}:</span> {current.comment}</p>}
          {current.person_unavailable && <p className="mt-1">{current.person.name} can no longer open this task. Ask somebody else.</p>}
        </>
      ) : <p ref={stateRef} tabIndex={-1} className="font-semibold text-[var(--on-surface)]">No open request for sign-off.</p>}

      {current?.can_answer && declining && (
        <form className="mt-2" onSubmit={(event) => { event.preventDefault(); void act('changes_wanted'); }}>
          <label className="block">
            <span className="deft-label mb-1 block">What should change?</span>
            <textarea autoFocus required value={comment} maxLength={MAX_TEXT} rows={3} onChange={(event) => setComment(event.target.value)} className="deft-input resize-none" />
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="submit" disabled={!comment.trim() || busy !== null || outdated} aria-busy={busy === 'changes_wanted'} className="deft-btn deft-btn-primary deft-btn-sm">Send</button>
            <button type="button" onClick={() => { setDeclining(false); setProblem(null); }} disabled={busy !== null} className="deft-btn deft-btn-secondary deft-btn-sm">Cancel</button>
          </div>
        </form>
      )}
      {!declining && (current?.can_answer || current?.can_take_back || state.can_ask) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {current?.can_answer && (
            <>
              <button type="button" onClick={() => void act('signed_off')} disabled={busy !== null || outdated} aria-busy={busy === 'signed_off'} className="deft-btn deft-btn-primary deft-btn-sm">Sign off</button>
              <button type="button" onClick={() => setDeclining(true)} disabled={busy !== null || outdated} className="deft-btn deft-btn-secondary deft-btn-sm">Ask for changes</button>
            </>
          )}
          {state.can_ask && <button type="button" onClick={() => setAsking(true)} className="deft-btn deft-btn-secondary deft-btn-sm">{again ? 'Ask again' : 'Ask for sign-off'}</button>}
          {current?.can_take_back && <button type="button" onClick={() => void act('take-back')} disabled={busy !== null} aria-busy={busy === 'take-back'} className="deft-btn deft-btn-secondary deft-btn-sm">Take back</button>}
        </div>
      )}
      {problem && <p role="alert" className="mt-2 text-[var(--danger)]">{problem}</p>}
      {(shared ? shared.failed : failed) && <p role="alert" className="mt-2 text-[var(--danger)]">This may be out of date. <button type="button" onClick={() => void load()} className="font-medium underline">Try again</button></p>}

      <button type="button" aria-expanded={historyOpen} aria-controls={historyOpen ? historyId : undefined} onClick={() => setHistoryOpen(!historyOpen)} className="deft-btn deft-btn-ghost deft-btn-sm -ml-2 mt-2 px-2">
        {historyOpen ? 'Hide history' : 'Show history'}
      </button>
      {historyOpen && (
        <ol id={historyId} className="mt-1 flex flex-col gap-2 border-t border-[var(--ghost-border)] pt-2">
          {state.requests.flatMap((request) => historyOf(request)).map((line) => (
            <li key={line.key} className="[overflow-wrap:anywhere]">
              <span className="font-medium text-[var(--on-surface)]">{line.who}</span> {line.did}
              {line.says && <span className="block whitespace-pre-line text-[var(--on-surface)]">{line.says}</span>}
              <span className="deft-num block text-[12px] leading-4 text-[var(--outline)]">{time(line.at)}</span>
            </li>
          ))}
        </ol>
      )}
      {askDialog}
    </section>
  );
}

function historyOf(request: SignOff) {
  const about = request.file ? request.file.name : 'the title and description';
  const lines = [{ key: `${request.id}:asked`, who: request.asked_by.name, did: `asked ${request.person.name} to sign off ${about}.`, says: request.note, at: request.asked_at }];
  if (request.status === 'waiting' || !request.closed_at) return lines;
  const end = { key: `${request.id}:closed`, says: request.comment, at: request.closed_at };
  const since = changedText(request);
  if (request.status === 'signed_off') lines.push({ ...end, who: request.person.name, did: [`signed off ${about}.`, since].filter(Boolean).join(' ') });
  else if (request.status === 'changes_wanted') lines.push({ ...end, who: request.person.name, did: `asked for changes to ${about}.` });
  else if (request.status === 'taken_back') lines.push({ ...end, who: request.asked_by.name, did: 'took the request back.' });
  else lines.push({ ...end, who: 'This request', did: 'was closed when somebody asked again.' });
  return lines;
}

function AskDialog({ taskId, files, previous, onFilesOutdated, onClose, onAsked }: {
  taskId: string; files: readonly TaskFile[]; previous: SignOff | null; onFilesOutdated?: () => void; onClose: () => void; onAsked: () => void;
}) {
  const choices = filesToAsk(files);
  const [people, setPeople] = useState<{ id: string; name: string }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [person, setPerson] = useState('');
  const [file, setFile] = useState(() => (previous?.file ? choices.find((one) => one.filename.toLowerCase() === previous.file!.name.toLowerCase())?.id ?? '' : ''));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const firstRef = useRef<HTMLSelectElement>(null);
  const formId = useId();
  const before = previous?.person.id;

  const load = useCallback(async () => {
    setFailed(false);
    const answer = await read<{ people: { id: string; name: string }[] }>(api.get(`/api/tasks/${taskId}/sign-offs/people`));
    if (!answer.ok) { setFailed(true); return; }
    setPeople(answer.data.people);
    setPerson((chosen) => (answer.data.people.some((one) => one.id === (chosen || before)) ? chosen || before! : ''));
  }, [taskId, before]);
  useEffect(() => { void load(); }, [load]);

  async function ask() {
    if (busy || !person) return;
    setBusy(true);
    setProblem(null);
    const answer = await send(api.post(`/api/tasks/${taskId}/sign-offs`, { person_id: person, file_id: file || null, note: note.trim() || null }));
    setBusy(false);
    if (answer.ok) { onAsked(); return; }
    // The files on this screen are old: once they are read again, the window says which one is gone.
    if (answer.code === 'FILE_UNAVAILABLE' || answer.code === 'FILE_REPLACED') onFilesOutdated?.();
    setProblem(answer.reason);
  }

  const chosen = choices.find((one) => one.id === file);
  const fileGone = file !== '' && !chosen;
  const chosenName = useRef('');
  if (chosen) chosenName.current = chosen.filename;
  return (
    <AppDialog onClose={() => { if (!busy) onClose(); }} title="Ask for sign-off" initialFocusRef={firstRef}
      headerActions={<button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="deft-icon-button"><X size={16} aria-hidden="true" /></button>}
      footer={
        <div className="flex flex-col gap-3">
          {problem && !fileGone && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{problem}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
            <button type="submit" form={formId} disabled={!person || fileGone || busy} aria-busy={busy} className="deft-btn deft-btn-primary">{busy ? 'Asking…' : 'Ask'}</button>
          </div>
        </div>
      }
    >
      {failed ? <LoadFailed what="people" onRetry={() => void load()} /> : (
        <form id={formId} className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void ask(); }}>
          <div>
            <label htmlFor={`${formId}-who`} className="deft-label mb-1 block">Who signs off</label>
            <select id={`${formId}-who`} aria-describedby={`${formId}-hint`} ref={firstRef} required value={person} onChange={(event) => setPerson(event.target.value)} className="deft-input">
              <option value="" disabled>{people ? 'Choose a person' : 'Loading people…'}</option>
              {people?.map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
            </select>
            <p id={`${formId}-hint`} className="mt-1 text-[12px] leading-4 text-[var(--outline)]">Only people who can open this task are listed.</p>
          </div>
          <div>
            <label htmlFor={`${formId}-what`} className="deft-label mb-1 block">What to sign off</label>
            <select id={`${formId}-what`} aria-invalid={fileGone || undefined} aria-describedby={fileGone ? `${formId}-gone` : undefined}
              value={file} onChange={(event) => { setFile(event.target.value); setProblem(null); }} className="deft-input">
              {fileGone && <option value={file} disabled>Choose again</option>}
              <option value="">Title and description, as they are now</option>
              {choices.map((one) => <option key={one.id} value={one.id}>{one.filename} (added {signOffDay(one.created_at)})</option>)}
            </select>
            <div role="alert">
              {fileGone && <p id={`${formId}-gone`} className="mt-1 text-[13px] leading-5 text-[var(--danger)] [overflow-wrap:anywhere]">{chosenName.current} was removed, or there is a newer version. Choose again.</p>}
            </div>
          </div>
          <label className="block">
            <span className="deft-label mb-1 block">Note (optional)</span>
            <textarea value={note} maxLength={MAX_TEXT} rows={3} onChange={(event) => setNote(event.target.value)} className="deft-input resize-none" />
          </label>
        </form>
      )}
    </AppDialog>
  );
}
