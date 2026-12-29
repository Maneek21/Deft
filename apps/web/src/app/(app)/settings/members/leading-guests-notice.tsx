'use client';

import { useEffect, useId, useRef, useState } from 'react';
import ConfirmDialog from '@/components/confirm-dialog';
import { PersonAvatar } from '@/components/person-avatar';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';

/** What they lead, by name. */
type LeadingGuest = { id: string; name: string; avatar_url: string | null; projects: string[]; teams: string[] };

/** "the project Harbour and the teams Site and Print" */
function whatTheyLead({ projects, teams }: LeadingGuest): string {
  const list = (names: string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const part = (word: string, names: string[]) => names.length ? `the ${word}${names.length === 1 ? '' : 's'} ${list(names)}` : '';
  return [part('project', projects), part('team', teams)].filter(Boolean).join(', and ');
}

/**
 * For owners and admins: the guests who lead a project or a team. Somebody
 * named them, or they led it before they were a guest. One line until it is
 * opened, as it may well be meant that way; with nobody in it there is nothing.
 */
export function LeadingGuestsNotice({ people, onEnded }: {
  /** The page's list: a new one (a role changed, someone removed) reads this again. */
  people: unknown;
  onEnded: (guestId: string) => void;
}) {
  const [guests, setGuests] = useState<LeadingGuest[]>([]);
  const [open, setOpen] = useState(false);
  // The guest the question was opened for, with what they led then.
  const [asking, setAsking] = useState<LeadingGuest | null>(null);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState('');
  const headingId = useId();
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);

  const request = useRef(0);
  const load = async () => {
    const mine = ++request.current;
    const answer = await read<{ guests: LeadingGuest[] }>(api.get('/api/members/leading-guests'));
    if (mine === request.current && answer.ok && Array.isArray(answer.data?.guests)) setGuests(answer.data.guests);
  };
  useEffect(() => { pressed.current = false; void load(); }, [people]);

  // A button that was pressed goes with its row: the focus moves to what is left, unless it is somewhere else already.
  useEffect(() => {
    const active = document.activeElement;
    if (pressed.current && (!active?.isConnected || active === document.body)) (toggleRef.current ?? messageRef.current)?.focus();
  }, [guests, done, problem]);

  const end = async (guest: LeadingGuest) => {
    if (working) return;
    pressed.current = true;
    setWorking(true);
    setProblem('');
    setDone('');
    const answer = await send(api.post(`/api/members/${guest.id}/end-leads`, {}));
    if (answer.ok) {
      // Off the screen now, also when the list cannot be loaded again.
      setGuests((current) => current.filter((one) => one.id !== guest.id));
      setDone(`${guest.name} no longer leads a project or team.`);
      onEnded(guest.id);
    } else setProblem(answer.reason);
    setWorking(false);
    void load();
  };

  return (
    <>
      {guests.length > 0 && (
        <section aria-labelledby={headingId} className="deft-soft-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id={headingId} className="text-[13px] font-semibold text-[var(--on-surface)]">
                {guests.length} {guests.length === 1 ? 'guest leads' : 'guests lead'} a project or team
              </h2>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--on-surface-variant)]">
                The lead of a project sees every task in it. The lead of a team can change who is in it.
              </p>
            </div>
            <button ref={toggleRef} type="button" onClick={() => setOpen((now) => !now)} aria-expanded={open} aria-controls={listId}
              aria-label={open ? 'Hide the guests who lead' : 'Show the guests who lead'} className="deft-btn deft-btn-secondary shrink-0">
              {open ? 'Hide' : 'Show'}
            </button>
          </div>
          <ul id={listId} hidden={!open} className="mt-3 max-h-[264px] space-y-3 overflow-y-auto">
            {guests.map((guest) => (
              <li key={guest.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 flex-1 basis-[220px] items-start gap-2 text-[13px] text-[var(--on-surface)]">
                  <PersonAvatar name={guest.name} avatarUrl={guest.avatar_url} size={24} />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {guest.name}
                    <span className="block text-[12px] leading-relaxed text-[var(--on-surface-variant)]">Leads {whatTheyLead(guest)}</span>
                  </span>
                </span>
                <button type="button" onClick={() => { if (!working) setAsking(guest); }} aria-disabled={working}
                  aria-label={`End lead of ${guest.name}`} className="deft-btn deft-btn-secondary shrink-0">
                  End lead
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {(problem || done) && (
        <div ref={messageRef} tabIndex={-1} className="outline-none">
          {problem ? (
            <p role="alert" ref={bringIntoView} className="rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)] [overflow-wrap:anywhere]">
              {problem}
            </p>
          ) : (
            <p role="status" className="text-[12px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
              {done}
            </p>
          )}
        </div>
      )}
      {asking && (
        <ConfirmDialog
          title={`End the lead of ${asking.name}?`}
          message={`${asking.name} will no longer lead ${whatTheyLead(asking)}.${asking.projects.length ? ' They stop seeing the tasks they saw only as lead.' : ''} Any place they have in a team stays, and so do the tasks given to them. You can name a new lead at any time.`}
          confirmLabel="End lead"
          danger
          onConfirm={() => { void end(asking); setAsking(null); }}
          onCancel={() => setAsking(null)}
        />
      )}
    </>
  );
}
