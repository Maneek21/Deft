'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { AlertCircle, Headphones, X } from 'lucide-react';
import type { HuddleRing } from '@/hooks/use-huddle';
import type { HuddleClientError } from '@/lib/huddle-types';
import { ringForCall } from '@/lib/call-ring';
import { sessionHolder } from '@/lib/session-local-data';
import { huddleErrorTitle, huddlePlace } from '@/lib/huddle-call';

const AUTO_DISMISS_MS = 15000;
type Spaces = Parameters<typeof huddlePlace>[1];

const CARD: CSSProperties = { background: 'var(--card-bg)', border: '1px solid var(--border-default)', boxShadow: 'var(--shadow-pop)' };
/** In the card's corner, its cross level with the first line. */
const CLOSE = 'deft-icon-button -mr-3 -mt-3 min-h-[44px] min-w-[44px] flex-shrink-0';

export function HuddleRingToast({
  rings, spaces, busy, phoneRings, onJoin, onDismiss,
}: {
  rings: HuddleRing[];
  /** The chats this person has: they tell a channel from a direct message. */
  spaces: Spaces;
  busy: boolean;
  /** In the phone app: whether the phone rings for a call by itself. */
  phoneRings?: () => Promise<boolean>;
  onJoin: (spaceId: string) => void;
  onDismiss: (ringId: string) => void;
}) {
  return (
    <div
      // Placed, with the error below, by the bottom notice column (components/bottom-notices.tsx).
      className="pointer-events-auto flex flex-shrink-0 flex-col gap-2"
      role="region"
      aria-label="Huddle invitations"
      aria-live="polite"
    >
      {rings.map((ring) => (
        <RingCard key={ring.id} ring={ring} place={huddlePlace(ring, spaces)} busy={busy} phoneRings={phoneRings} onJoin={onJoin} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function RingCard({
  ring, place, busy, phoneRings, onJoin, onDismiss,
}: {
  ring: HuddleRing;
  place: string | null;
  busy: boolean;
  phoneRings?: () => Promise<boolean>;
  onJoin: (spaceId: string) => void;
  onDismiss: (ringId: string) => void;
}) {
  const [progress, setProgress] = useState(100);
  const joinRef = useRef<HTMLButtonElement>(null);
  const pausedRef = useRef(false);
  const soundPlayedRef = useRef(false);

  const shownRef = useRef(false);
  useEffect(() => {
    shownRef.current = true;
    return () => { shownRef.current = false; };
  }, []);

  // Play sound + browser notification on mount
  useEffect(() => {
    if (soundPlayedRef.current) return;
    soundPlayedRef.current = true;
    void (async () => {
      const person = sessionHolder();
      if (await phoneRings?.().catch(() => false)) return;
      // Dismissed, over, or the session ended while the phone and the server were asked.
      if (shownRef.current && sessionHolder() === person) await ringForCall(ring, place);
    })();
  }, [ring, place, phoneRings]);

  // Its time runs only while Join can be seen: in a full column it may have to wait (components/bottom-notices.tsx).
  useEffect(() => {
    let left = AUTO_DISMISS_MS;
    let last = Date.now();
    let seen = false;
    const watcher = new IntersectionObserver((entries) => { seen = entries.at(-1)!.intersectionRatio >= 0.9; }, { threshold: 0.9 });
    if (joinRef.current) watcher.observe(joinRef.current);
    const ticks = setInterval(() => {
      const now = Date.now();
      if (seen) left -= now - last;
      last = now;
      if (left <= 0) {
        clearInterval(ticks);
        onDismiss(ring.id);
      } else if (!pausedRef.current) setProgress((left / AUTO_DISMISS_MS) * 100);
    }, 50);
    return () => {
      watcher.disconnect();
      clearInterval(ticks);
    };
  }, [ring.id, onDismiss]);

  const handleJoin = () => {
    if (busy) return;
    onJoin(ring.space_id);
    onDismiss(ring.id);
  };

  return (
    <div
      role="status"
      data-notice-first
      className="rounded-xl overflow-hidden motion-safe:animate-[ringSlideIn_200ms_ease-out]"
      style={CARD}
      onMouseEnter={() => { pausedRef.current = true; }}
      onMouseLeave={() => { pausedRef.current = false; }}
    >
      <div className="px-4 py-3 flex items-start gap-3">
        {/* Icon, with the live sign */}
        <div className="relative flex-shrink-0">
          <div className="flex h-9 w-9 items-center justify-center rounded-full" style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)' }}>
            <Headphones size={18} aria-hidden="true" />
          </div>
          <div className="absolute -right-0.5 -top-0.5 h-3 w-3 rounded-full border-2" style={{ background: 'var(--success)', borderColor: 'var(--card-bg)' }}>
            <div className="h-full w-full rounded-full motion-safe:animate-ping opacity-40" style={{ background: 'var(--success)' }} />
          </div>
        </div>

        {/* Content */}
        <div className="min-w-0 flex-1">
          <p className="break-words text-[14px] leading-5" style={{ color: 'var(--on-surface)' }}>
            <strong className="font-semibold">{ring.created_by_name}</strong> started a huddle{place && <> in <strong className="font-semibold">{place}</strong></>}
          </p>
          <p className="mt-0.5 text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
            {ring.participants.length} {ring.participants.length === 1 ? 'person' : 'people'} in huddle
          </p>

          {/* Actions */}
          <div className="mt-2.5 flex items-center gap-2">
            <button ref={joinRef} type="button" onClick={handleJoin} disabled={busy} aria-busy={busy} className="deft-btn deft-btn-primary disabled:cursor-wait">
              {busy ? 'Connecting…' : 'Join'}
            </button>
            <button type="button" onClick={() => onDismiss(ring.id)} className="deft-btn deft-btn-secondary">
              Dismiss
            </button>
          </div>
        </div>

        {/* Close */}
        <button type="button" onClick={() => onDismiss(ring.id)} className={CLOSE} aria-label={`Dismiss huddle invitation from ${ring.created_by_name}`}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      {/* The time it has left */}
      <div className="h-[2px] w-full" aria-hidden="true">
        <div className="h-full transition-all" style={{ width: `${progress}%`, background: 'var(--outline-variant)', transitionDuration: '50ms' }} />
      </div>

      <style>{`
        @keyframes ringSlideIn {
          from { transform: translateX(100%); opacity: 0; }
          to { transform: translateX(0); opacity: 1; }
        }
      `}</style>
    </div>
  );
}

export function HuddleErrorToast({
  error,
  onDismiss,
}: {
  error: HuddleClientError;
  onDismiss: () => void;
}) {
  return (
    <div
      key={error.id}
      className="pointer-events-auto flex-shrink-0 rounded-xl px-4 py-3"
      style={CARD}
      role="alert"
      aria-live="assertive"
    >
      <div className="flex items-start gap-3">
        <AlertCircle size={20} className="flex-shrink-0" style={{ color: 'var(--danger)' }} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-semibold leading-5" style={{ color: 'var(--on-surface)' }}>
            {huddleErrorTitle(error.source)}
          </p>
          <p className="mt-0.5 break-words text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
            {error.message}
          </p>
        </div>
        <button type="button" onClick={onDismiss} className={CLOSE} aria-label="Dismiss huddle error">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
