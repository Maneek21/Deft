'use client';

import { useEffect, useRef, useState } from 'react';
import { Hash, Lock, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { chatPlace, type ChatPlace, type PlacePerson } from '@/lib/chat-place';
import { AppDialog } from './overlay-primitives';
import { ChatLoadError } from './chat-load-error';
import { PersonAvatar } from './person-avatar';
import { useToast } from './toast';

type Target = ChatPlace;

/** One person's picture, or two small ones for a group message, as in the sidebar. */
function Faces({ people, deftyUserId }: { people: PlacePerson[]; deftyUserId: string | null }) {
  const shown = people.slice(0, people.length > 2 ? 1 : 2);
  return (
    <span className="relative h-6 w-6 flex-shrink-0" aria-hidden="true">
      {shown.map((person, index) => (
        <PersonAvatar key={person.id} name={person.name} avatarUrl={person.avatar_url} kind={person.kind} isDefty={person.id === deftyUserId}
          size={people.length === 1 ? 24 : 16} className={people.length === 1 ? '' : `absolute ${index === 0 ? 'left-0 top-0' : 'bottom-0 right-0'}`} />
      ))}
      {people.length > 2 && (
        <span className="absolute bottom-0 right-0 flex h-4 min-w-4 items-center justify-center rounded-full text-[11px] font-medium leading-none"
          style={{ background: 'var(--surface-container-highest)', color: 'var(--on-surface-variant)' }}>
          +{people.length - 1}
        </span>
      )}
    </span>
  );
}

/** Sends one message on to another chat. It closes once the server has the message; until then the choice stays. */
export function ForwardDialog({ messageId, fileCount = 0, spaces, onClose }: {
  messageId: string;
  /** How many files the message has. They stay where they are: a forward carries its words. */
  fileCount?: number;
  spaces: Target[];
  onClose: () => void;
}) {
  const toast = useToast();
  const { user, org } = useAuth();
  const { orgMembers } = useChatContext();
  const deftyUserId = org?.defty_user_id ?? null;
  const said = (target: Target) => chatPlace(target, user, orgMembers).said;
  const files = fileCount === 1 ? 'its file' : `its ${fileCount} files`;
  const [chosen, setChosen] = useState<Target | null>(null);
  const [state, setState] = useState<'idle' | 'sending' | 'failed'>('idle');
  const [failure, setFailure] = useState<{ message: string; retryable: boolean } | null>(null);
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
    setFailure(null);
    setState('sending');
    const fallback = `The message was not forwarded to ${said(target)}.`;
    let accepted = false;
    let problem = { message: fallback, retryable: true };
    try {
      const response = await api.post('/api/messages/forward', { message_id: messageId, target_space_id: target.id });
      accepted = response.ok;
      if (!accepted) {
        const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
        if (body?.code === 'SPACE_ARCHIVED' && typeof body.error === 'string' && body.error.trim()) {
          problem = { message: body.error, retryable: false };
        }
      }
    } catch { /* no answer: told below, like a refusal */ }
    sending.current = false;
    if (accepted) toast({ message: `Forwarded to ${said(target)}${fileCount > 0 ? `, without ${files}` : ''}` });
    else if (!open.current) toast({ tone: 'error', message: problem.message });
    if (!open.current) return;
    if (accepted) onClose();
    else {
      setFailure(problem);
      setState('failed');
    }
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
        {fileCount > 0 && (
          <p className="px-3 pb-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            Only the words are forwarded. {fileCount === 1 ? 'The file stays' : `The ${fileCount} files stay`} in this chat.
          </p>
        )}
        {state !== 'idle' && chosen && (state === 'failed'
          ? (
            <ChatLoadError
              message={failure?.message ?? `The message was not forwarded to ${said(chosen)}.`}
              onRetry={failure?.retryable === false ? undefined : () => { void forward(chosen); }}
            />
          )
          : <p role="status" className="px-3 pb-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Forwarding to {said(chosen)}…</p>)}
        {spaces.map((space, index) => {
          const { people, label } = chatPlace(space, user, orgMembers);
          return (
          <button key={space.id} ref={index === 0 ? first : undefined} type="button" aria-pressed={chosen?.id === space.id} data-selected={chosen?.id === space.id || undefined}
            aria-disabled={state === 'sending' || undefined} onClick={() => { void forward(space); }}
            className="deft-list-row flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px]">
            {people ? <Faces people={people} deftyUserId={deftyUserId} /> : (
              <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center" style={{ color: 'var(--on-surface-variant)' }}>
                {space.type === 'private'
                  ? <Lock size={16} strokeWidth={1.5} aria-label="Private channel" role="img" />
                  : <Hash size={16} strokeWidth={1.5} aria-hidden="true" />}
              </span>
            )}
            <span className="min-w-0 flex-1 break-words">{label}</span>
            {/* With one other person left it has the same name and picture as the direct message with them. */}
            {space.type === 'group_dm' && <span className="flex-shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Group</span>}
          </button>
          );
        })}
        {spaces.length === 0 && (
          <p className="px-3 py-4 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>There is no other chat to forward to.</p>
        )}
      </div>
    </AppDialog>
  );
}
