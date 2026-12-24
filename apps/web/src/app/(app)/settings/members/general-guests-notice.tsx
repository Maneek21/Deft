'use client';

import { useEffect, useId, useRef, useState } from 'react';
import ConfirmDialog from '@/components/confirm-dialog';
import { PersonAvatar } from '@/components/person-avatar';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';

type Guest = { id: string; name: string; avatar_url: string | null };
type GeneralGuests = {
  room: { id: string; name: string } | null;
  guests: Guest[];
  /** Only the person who made the room takes people out of it. */
  can_remove: boolean;
  remover_name: string | null;
};

/**
 * For owners and admins: the guests in the workspace's general room nobody has
 * decided on. They leave the room one by one, or all stay; either way the
 * choice is the workspace's, and with nobody left to decide on this is gone.
 */
export function GeneralGuestsNotice({ people, onRemoved }: {
  /** The page's list: a new one (a role changed, someone removed) reads this again. */
  people: unknown;
  onRemoved: (guestId: string) => void;
}) {
  const [shown, setShown] = useState<GeneralGuests | null>(null);
  const [asking, setAsking] = useState<Guest | null>(null);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState('');
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);

  const request = useRef(0);
  const load = async () => {
    const mine = ++request.current;
    const answer = await read<GeneralGuests>(api.get('/api/members/general-guests'));
    if (mine === request.current && answer.ok && Array.isArray(answer.data?.guests)) setShown(answer.data);
  };
  useEffect(() => { void load(); }, [people]);
  // The button that was pressed is gone with its row: the focus moves to what is left.
  useEffect(() => { if (done) (headingRef.current ?? doneRef.current)?.focus(); }, [done]);

  const room = shown?.room ? `#${shown.room.name}` : '';

  const act = async (request: Promise<Response>, said: string, after?: () => void) => {
    setWorking(true);
    setProblem('');
    setDone('');
    const answer = await send(request);
    if (answer.ok) after?.();
    else setProblem(answer.reason);
    await load();
    if (answer.ok) setDone(said);
    setWorking(false);
  };

  const remove = (guest: Guest) => act(
    api.delete(`/api/spaces/${shown!.room!.id}/members/${guest.id}`), `${guest.name} was removed from ${room}.`, () => onRemoved(guest.id));
  const keepAll = () => act(
    api.post('/api/members/general-guests/keep', { room_id: shown!.room!.id, guest_ids: shown!.guests.map((guest) => guest.id) }),
    'Your choice is saved for the workspace.');

  const count = shown?.guests.length ?? 0;
  return (
    <>
      {shown?.room && count > 0 && (
        <section aria-labelledby={headingId} className="deft-soft-card p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-[13px] font-semibold text-[var(--on-surface)] outline-none [overflow-wrap:anywhere]">
                {count} {count === 1 ? 'guest' : 'guests'} can read {room}
              </h2>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                New guests are not added to {room}. Choose who stays.
                {!shown.can_remove && ` Only ${shown.remover_name ?? `the person who made ${room}`} can remove people from it.`}
              </p>
            </div>
            <button type="button" onClick={() => void keepAll()} disabled={working} className="deft-btn deft-btn-secondary shrink-0">
              Keep all
            </button>
          </div>
          <ul className="mt-3 max-h-[264px] space-y-2 overflow-y-auto">
            {shown.guests.map((guest) => (
              <li key={guest.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 text-[13px] text-[var(--on-surface)]">
                  <PersonAvatar name={guest.name} avatarUrl={guest.avatar_url} size={24} />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{guest.name}</span>
                </span>
                {shown.can_remove && (
                  <button
                    type="button"
                    onClick={() => setAsking(guest)}
                    disabled={working}
                    aria-label={`Remove ${guest.name} from ${room}`}
                    className="deft-btn deft-btn-secondary max-w-full"
                  >
                    <span className="truncate">Remove from {room}</span>
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {problem && (
        <p role="alert" ref={bringIntoView} className="rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)] [overflow-wrap:anywhere]">
          {problem}
        </p>
      )}
      {done && (
        <p role="status" ref={doneRef} tabIndex={-1} className="text-[12px] text-[var(--on-surface-variant)] outline-none [overflow-wrap:anywhere]">
          {done}
        </p>
      )}
      {asking && (
        <ConfirmDialog
          title={`Remove ${asking.name} from ${room}?`}
          message={`${asking.name} will no longer see ${room}. You can add them again later.`}
          confirmLabel="Remove"
          danger
          onConfirm={() => { void remove(asking); setAsking(null); }}
          onCancel={() => setAsking(null)}
        />
      )}
    </>
  );
}
