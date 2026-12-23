'use client';

import { useId, useRef, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { dayProblem, formatLength, LENGTH_HINT, lengthProblem, NOTE_MAX, parseLength, taskHoursPath, timeEntryPath, today, withZone, type TimeEntry } from '@/lib/hours';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { read, send } from '@/lib/settings-request';
import ConfirmDialog from './confirm-dialog';
import { Callout } from './controls/callout';
import { DateField } from './controls/date-field';
import { AppDialog } from './overlay-primitives';
import { useToast } from './toast';

/** Writes down one's own hours on a task, or changes an entry of one's own. */
export function TimeEntryDialog({ taskId, taskName, entry, onClose, onSaved }: {
  /** The task of a new entry; not needed to change one. */
  taskId?: string;
  taskName: string;
  entry?: TimeEntry;
  onClose: () => void;
  onSaved: () => void;
}) {
  const id = useId();
  const [day, setDay] = useState(entry?.day ?? today());
  const [length, setLength] = useState(entry ? formatLength(entry.minutes) : '');
  const [note, setNote] = useState(entry?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ at: 'day' | 'length' | 'form'; text: string } | null>(null);
  // Enter in the day field sends the form in the same moment, before the new day is drawn: what is saved is read here.
  const chosenDay = useRef(day);
  const chooseDay = (date: string) => { chosenDay.current = date; setDay(date); setProblem(null); };
  const lengthRef = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const intent = useRef(createNativeCreateIntent(`task-time:${taskId ?? 'change'}`));
  const close = () => { if (running.current) return; intent.current.cancel(); onClose(); };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (running.current) return;
    const wrong = lengthProblem(length);
    if (wrong) { setProblem({ at: 'length', text: wrong }); lengthRef.current?.focus(); return; }
    const wrongDay = dayProblem(chosenDay.current, today(), entry?.day);
    if (wrongDay) { setProblem({ at: 'day', text: wrongDay }); return; }
    running.current = true;
    setBusy(true);
    setProblem(null);
    const body = { day: chosenDay.current, minutes: parseLength(length)!, note: note.trim() ? note : null };
    let answer: Awaited<ReturnType<typeof read>>;
    if (entry) answer = await read(api.patch(withZone(timeEntryPath(entry.id)), body));
    else {
      // Sent again after a lost answer, the same key makes no second entry.
      const key = await intent.current.keyFor(body).catch(() => null);
      answer = key === null ? { ok: false, refused: false, reason: 'Your session changed. Reload the page and try again.' }
        : await read(api.post(withZone(taskHoursPath(taskId!)), body, { headers: { 'Idempotency-Key': key } }));
      if (answer.ok) intent.current.acknowledgeSuccess(key!);
    }
    running.current = false;
    setBusy(false);
    if (!answer.ok) { setProblem({ at: 'form', text: answer.reason }); return; }
    onSaved();
    onClose();
  }

  return (
    <AppDialog
      onClose={close}
      title={entry ? 'Edit time' : 'Log time'}
      description={taskName}
      width={400}
      initialFocusRef={lengthRef}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={close} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="submit" form={`${id}-form`} aria-disabled={busy || undefined} aria-busy={busy || undefined} className="deft-btn deft-btn-primary">
            {busy ? 'Saving...' : entry ? 'Save' : 'Log time'}
          </button>
        </div>
      }
    >
      <form id={`${id}-form`} noValidate onSubmit={(event) => void save(event)} className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <label htmlFor={`${id}-length`} className="deft-label mb-1.5 block">Length</label>
            <input
              ref={lengthRef} id={`${id}-length`} value={length} autoComplete="off" maxLength={40} placeholder="1h 30m"
              onChange={(event) => { setLength(event.target.value); setProblem(null); }}
              aria-invalid={problem?.at === 'length' || undefined} aria-describedby={problem?.at === 'length' ? `${id}-problem` : `${id}-hint`}
              className="deft-input w-full px-2.5 text-[13px]"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-day`} className="deft-label mb-1.5 block">Day</label>
            <DateField
              id={`${id}-day`} value={day} onCommit={(date) => chooseDay(date ?? '')} onUnfinished={() => chooseDay('')}
              aria-invalid={problem?.at === 'day' || undefined} aria-describedby={problem?.at === 'day' ? `${id}-problem` : undefined}
              className="deft-input w-full min-w-0 px-2.5 text-[13px]"
            />
          </div>
          {problem && problem.at !== 'form'
            ? <p id={`${id}-problem`} role="alert" className="col-span-2 -mt-1 text-[12px] leading-4 text-[var(--danger)]">{problem.text}</p>
            : <p id={`${id}-hint`} className="col-span-2 -mt-1 text-[12px] leading-4 text-[var(--on-surface-variant)]">{LENGTH_HINT}</p>}
        </div>
        <div>
          <label htmlFor={`${id}-note`} className="deft-label mb-1.5 block">Note (optional)</label>
          <textarea id={`${id}-note`} value={note} maxLength={NOTE_MAX} rows={3} onChange={(event) => setNote(event.target.value)} className="deft-input w-full resize-y px-2.5 py-2 text-[13px] leading-5" />
        </div>
        {problem?.at === 'form' && <Callout tone="error" urgent>{problem.text}</Callout>}
      </form>
    </AppDialog>
  );
}

/** Asks, then deletes an entry of one's own. */
export function DeleteTimeDialog({ entry, onClose, onDeleted }: { entry: TimeEntry; onClose: () => void; onDeleted: () => void }) {
  const toast = useToast();
  const running = useRef(false);
  const run = async () => {
    if (running.current) return;
    running.current = true;
    onClose();
    const answer = await send(api.delete(timeEntryPath(entry.id)));
    if (answer.ok) onDeleted();
    else toast({ message: `The time was not deleted. ${answer.reason}`, tone: 'error' });
  };
  return <ConfirmDialog title="Delete this time?" message={`${formatLength(entry.minutes)} will no longer count.`} confirmLabel="Delete" danger onConfirm={() => void run()} onCancel={onClose} />;
}
