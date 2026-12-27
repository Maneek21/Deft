'use client';

import { useEffect, useId, useRef, useState } from 'react';
import ConfirmDialog from '@/components/confirm-dialog';
import { GuestStillNamed, useGuestStillNamed } from '@/components/guest-still-named';
import { PersonAvatar } from '@/components/person-avatar';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';

type Guest = { id: string; name: string; avatar_url: string | null };
type Room = { id: string; name: string };
type GeneralGuests = {
  room: Room | null;
  guests: Guest[];
  can_remove: boolean;
  /** Who made the room and takes people out of it. Nobody when they have left, or are a guest outside it: then an owner does. */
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
  // The guest and the room the question was opened for, whatever the list says by now.
  const [asking, setAsking] = useState<{ guest: Guest; room: Room } | null>(null);
  const stillNamed = useGuestStillNamed(asking?.room.id, asking?.guest.id);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState('');
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);

  const request = useRef(0);
  const load = async () => {
    const mine = ++request.current;
    const answer = await read<GeneralGuests>(api.get('/api/members/general-guests'));
    if (mine === request.current && answer.ok && Array.isArray(answer.data?.guests)) setShown(answer.data);
  };
  useEffect(() => { pressed.current = false; void load(); }, [people]);

  const room = shown?.room ? `#${shown.room.name}` : '';
  const count = shown?.guests.length ?? 0;
  // A button that was pressed can go with its row: the focus moves to what is left, unless it is somewhere else already.
  useEffect(() => {
    const active = document.activeElement;
    if (pressed.current && (!active?.isConnected || active === document.body)) (headingRef.current ?? messageRef.current)?.focus();
  }, [shown, done, problem]);

  const act = async (request: () => Promise<Response>, decided: string[], said: string) => {
    if (working) return;
    pressed.current = true;
    setWorking(true);
    setProblem('');
    setDone('');
    const answer = await send(request());
    if (answer.ok) {
      // Off the screen now, also when the list cannot be loaded again.
      setShown((current) => current && { ...current, guests: current.guests.filter((guest) => !decided.includes(guest.id)) });
      setDone(said);
    } else setProblem(answer.reason);
    setWorking(false);
    void load();
    return answer.ok;
  };

  const remove = async (guest: Guest, from: Room) => {
    const removed = await act(async () => {
      const answer = await api.delete(`/api/spaces/${from.id}/members/${guest.id}`);
      // Someone else was quicker: the guest is out of the room, as asked.
      return answer.status === 404 ? new Response(null, { status: 204 }) : answer;
    }, [guest.id], `${guest.name} was removed from #${from.name}.`);
    if (removed) onRemoved(guest.id);
  };
  const keepAll = (from: Room, guests: string[]) => act(
    () => api.post('/api/members/general-guests/keep', { room_id: from.id, guest_ids: guests }), guests, 'Your choice is saved for the workspace.');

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
                {!shown.can_remove && (shown.remover_name ? ` Only ${shown.remover_name} can remove people from it.` : ' An owner can remove guests from it.')}
              </p>
            </div>
            <button type="button" onClick={() => void keepAll(shown.room!, shown.guests.map((guest) => guest.id))} aria-disabled={working} className="deft-btn deft-btn-secondary shrink-0">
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
                    onClick={() => { if (!working) setAsking({ guest, room: shown.room! }); }}
                    aria-disabled={working}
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
          title={`Remove ${asking.guest.name} from #${asking.room.name}?`}
          message={`${asking.guest.name} will no longer see #${asking.room.name}. You can add them again later.`}
          confirmLabel="Remove"
          danger
          onConfirm={() => { void remove(asking.guest, asking.room); setAsking(null); }}
          onCancel={() => setAsking(null)}
          waiting={stillNamed.loading}
        >
          <GuestStillNamed name={asking.guest.name} state={stillNamed} />
        </ConfirmDialog>
      )}
    </>
  );
}
