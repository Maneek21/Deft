'use client';

import { useId, useLayoutEffect, useState } from 'react';
import useSWR from 'swr';
import { ChevronDown, ChevronUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { fetchScopedJson } from '@/components/documents/document-keys';
import { useAuth } from '@/lib/auth-context';
import { HttpError } from '@/lib/drive-actions';
import { formatLength, taskHoursPath, type TaskHours, type TimeEntry } from '@/lib/hours';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatDueDate } from '@/lib/due-date';
import { DeleteTimeDialog, TimeEntryDialog } from './time-entry-dialog';

/** When the last change of hours made in this page was saved, by task: a task read before that has older hours. */
const savedAt = new Map<string, number>();

/**
 * The hours on a task: one's own with "Log time", and what each person has for those who may see it. The server
 * decides; for a guest it is not even asked. `label` is the field's name, drawn only when there is something beside it.
 * `shared` is what a read of the task brought (null: hours are not for this person or task), and when that read began;
 * then they are read here only after a change made here.
 */
export function TaskTime({ taskId, taskName, label, shared }: { taskId: string; taskName: string; label: React.ReactNode; shared?: { hours: TaskHours | null; began: number } }) {
  const { user, sessionCacheScope } = useAuth();
  const listId = useId();
  const mayHave = Boolean(user) && user?.role !== 'guest' && shared?.hours !== null;
  const { data, error, mutate } = useSWR<TaskHours>(mayHave ? sessionSWRKey(sessionCacheScope, taskHoursPath(taskId)) : null, fetchScopedJson,
    { revalidateOnMount: !shared, revalidateIfStale: !shared });
  const changed = () => { savedAt.set(taskId, Date.now()); void mutate(); };
  useLayoutEffect(() => {
    if (shared?.hours && shared.began > (savedAt.get(taskId) ?? 0)) void mutate(shared.hours, { revalidate: false });
  }, [shared, taskId, mutate]);
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<{ kind: 'log' } | { kind: 'edit' | 'delete'; entry: TimeEntry } | null>(null);

  const refused = error instanceof HttpError && (error.status === 404 || error.status === 403);
  if (!mayHave || refused || (data && !Array.isArray(data.entries))) return null;

  const people = data?.people ?? [];
  const others = data?.people !== undefined;
  const summary = data && (others ? `${formatLength(data.total_minutes ?? 0)} in all, ${formatLength(data.my_minutes)} yours` : formatLength(data.my_minutes));
  const hasList = data !== undefined && (data.entries.length > 0 || people.length > 0);
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <>
      <div className="flex min-h-8 items-center self-start">{label}</div>
      <div className="min-w-0">
        <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1">
          {!data && !error && <span role="status" aria-label="Loading time" className="skeleton h-4 w-16" />}
          {!data && error && (
            <span role="alert" className="flex items-center gap-2 text-[13px] text-[var(--on-surface-variant)]">
              Time could not load.
              <button type="button" onClick={() => void mutate()} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>
            </span>
          )}
          {data && (hasList ? (
            <button type="button" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen(!open)}
              className="deft-btn deft-btn-ghost deft-num -ml-2 min-w-0 gap-1.5 px-2 text-[13px] font-normal text-[var(--on-surface)]">
              <span className="sr-only">Time: </span>{summary}
              <Chevron size={13} aria-hidden="true" className="flex-shrink-0 text-[var(--on-surface-variant)]" />
            </button>
          ) : <span className="text-[13px] text-[var(--outline)]">None yet</span>)}
          {data?.can_log && (
            <button type="button" onClick={() => setDialog({ kind: 'log' })} className="deft-btn deft-btn-secondary deft-btn-sm">
              <Plus size={13} aria-hidden="true" />
              Log time
            </button>
          )}
        </div>
        {data && open && hasList && (
          <div id={listId} className="mb-2 mt-1 flex flex-col gap-3 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] px-3 py-2">
            {people.length > 0 && (
              <section aria-label="Time of each person">
                <h4 className="deft-label mb-1">Everyone</h4>
                <ul>
                  {people.map((person) => (
                    <li key={person.id} className="flex items-baseline justify-between gap-3 py-0.5 text-[13px] leading-5 text-[var(--on-surface)]">
                      <span className="min-w-0 truncate" title={person.name}>{person.name}{person.id === user?.id ? ' (you)' : ''}</span>
                      <span className="deft-num flex-shrink-0">{formatLength(person.minutes)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {data.entries.length > 0 && (
              <section aria-label="Your time">
                <h4 className="deft-label mb-1">Your time</h4>
                <ul>
                  {data.entries.map((entry) => (
                    <li key={entry.id} className="flex items-start gap-2 border-t border-[var(--ghost-border)] py-1 text-[13px] leading-5 text-[var(--on-surface)] first:border-t-0">
                      <div className="min-w-0 flex-1 py-0.5">
                        <span className="deft-num">{formatLength(entry.minutes)}</span>
                        <span className="deft-num text-[var(--on-surface-variant)]"> · {formatDueDate(entry.day)}</span>
                        {entry.note && <p className="whitespace-pre-wrap text-[12px] leading-4 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{entry.note}</p>}
                      </div>
                      <button type="button" onClick={() => setDialog({ kind: 'edit', entry })} aria-label={`Edit ${formatLength(entry.minutes)} on ${formatDueDate(entry.day)}`} title="Edit" className="deft-icon-button flex-shrink-0"><Pencil size={13} aria-hidden="true" /></button>
                      <button type="button" onClick={() => setDialog({ kind: 'delete', entry })} aria-label={`Delete ${formatLength(entry.minutes)} on ${formatDueDate(entry.day)}`} title="Delete" className="deft-icon-button flex-shrink-0"><Trash2 size={13} aria-hidden="true" /></button>
                    </li>
                  ))}
                </ul>
                {data.older > 0 && <p className="pt-1 text-[12px] text-[var(--on-surface-variant)]">{data.older} older {data.older === 1 ? 'entry is' : 'entries are'} on the Hours page.</p>}
              </section>
            )}
          </div>
        )}
        {dialog?.kind === 'log' && <TimeEntryDialog taskId={taskId} taskName={taskName} onClose={() => setDialog(null)} onSaved={changed} />}
        {dialog?.kind === 'edit' && <TimeEntryDialog entry={dialog.entry} taskName={taskName} onClose={() => setDialog(null)} onSaved={changed} />}
        {dialog?.kind === 'delete' && <DeleteTimeDialog entry={dialog.entry} onClose={() => setDialog(null)} onDeleted={changed} />}
      </div>
    </>
  );
}
