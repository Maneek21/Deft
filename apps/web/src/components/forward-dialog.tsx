'use client';

import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '@/lib/api';
import { AppDialog } from './overlay-primitives';
import { ChatLoadError } from './chat-load-error';
import { useToast } from './toast';

type Target = { id: string; name: string };

/** Sends one message on to another chat. It closes once the server has the message; until then the choice stays. */
export function ForwardDialog({ messageId, spaces, onClose }: {
  messageId: string;
  spaces: Target[];
  onClose: () => void;
}) {
  const toast = useToast();
  const [chosen, setChosen] = useState<Target | null>(null);
  const [state, setState] = useState<'idle' | 'sending' | 'failed'>('idle');
  // State is a render late: this stops a second click of the same moment.
  const sending = useRef(false);
  const open = useRef(false);
  // The focus starts on the first chat, or on Close when there is none.
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  const forward = async (target: Target) => {
    if (sending.current) return;
    sending.current = true;
    setChosen(target);
    setState('sending');
    let accepted = false;
    try {
      accepted = (await api.post('/api/messages/forward', { message_id: messageId, target_space_id: target.id })).ok;
    } catch { /* no answer: told below, like a refusal */ }
    sending.current = false;
    if (accepted) toast({ message: `Forwarded to #${target.name}` });
    else if (!open.current) toast({ tone: 'error', message: `The message was not forwarded to #${target.name}.` });
    if (!open.current) return;
    if (accepted) onClose();
    else setState('failed');
  };

  return (
    <AppDialog
      title="Forward to..."
      width={360}
      onClose={onClose}
      initialFocusRef={first}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
    >
      <div className="-mx-2">
        {state !== 'idle' && chosen && (state === 'failed'
          ? <ChatLoadError message={`The message was not forwarded to #${chosen.name}.`} onRetry={() => { void forward(chosen); }} />
          : <p role="status" className="px-3 pb-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Forwarding to #{chosen.name}…</p>)}
        {spaces.map((space, index) => (
          <button key={space.id} ref={index === 0 ? first : undefined} type="button" aria-pressed={chosen?.id === space.id} data-selected={chosen?.id === space.id || undefined}
            aria-disabled={state === 'sending' || undefined} onClick={() => { void forward(space); }}
            className="deft-list-row flex w-full items-center px-3 py-2 text-left text-[14px]">
            <span className="min-w-0 flex-1 truncate"># {space.name}</span>
          </button>
        ))}
        {spaces.length === 0 && (
          <p className="px-3 py-4 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>There is no other chat to forward to.</p>
        )}
      </div>
    </AppDialog>
  );
}
