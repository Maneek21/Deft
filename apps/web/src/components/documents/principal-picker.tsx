'use client';

// Picking a person or a chat to give access to (design 3.3 and 5; plan U8,
// review P7). Extracted from the Share dialog; the drive Members tab uses it too.
// - People come from GET /api/members (the people rule: a guest sees only
//   people they share a chat with) and chats from GET /api/spaces, both cached
//   under the signed-in session. A `system` member, a DM or agent
//   conversation, and anything in `exclude` are never offered.
// - `excludeSelf` is required: the Share dialog passes true (you can't share
//   with yourself: SELF_SHARE); the drive Members tab passes false, so an owner
//   or admin can add themselves to a private drive (spec 5.2).
// - The input is a combobox over a listbox: ArrowDown and ArrowUp move the
//   active option (aria-activedescendant), Enter picks it, Escape clears.

import { useEffect, useId, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import useSWR from 'swr';
import { Hash, X } from 'lucide-react';
import { PersonAvatar } from '@/components/person-avatar';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { fetchScopedJson, membersKey, spacesKey, type SessionScope } from './document-keys';

export type PrincipalCandidate = { type: 'user' | 'space'; id: string; label: string };
type Member = { id: string; name: string | null; kind?: string; avatar_url?: string | null };
type Space = { id: string; name: string | null; type: string };

const MAX_OPTIONS = 8;

function HashTile({ size }: { size: number }) {
  return (
    <span aria-hidden="true" className="flex flex-shrink-0 items-center justify-center rounded-[7px]"
      style={{ width: size, height: size, background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
      <Hash size={Math.round(size / 2)} />
    </span>
  );
}

export function PrincipalPicker({ scope, selfId, excludeSelf, exclude, picked, onPick, placeholder = 'Add people or chats', initialQuery = '' }: {
  scope: SessionScope;
  selfId: string | null;
  /** Required, no default (P7): the Share dialog passes true (you can't share with yourself: SELF_SHARE);
   *  the drive Members tab passes false (an owner or admin may add themselves to a private drive, spec 5.2). */
  excludeSelf: boolean;
  /** "user:<id>" / "space:<id>": already holding access, never offered. */
  exclude: ReadonlySet<string>;
  picked: PrincipalCandidate | null;
  onPick: (candidate: PrincipalCandidate | null) => void;
  placeholder?: string;
  /** The query the input starts with (the static render test's fixed query). */
  initialQuery?: string;
}): JSX.Element {
  const members = useSWR<Member[]>(membersKey(scope), fetchScopedJson);
  const spaces = useSWR<Space[]>(spacesKey(scope), fetchScopedJson);
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const [focusAfter, setFocusAfter] = useState<'chip' | 'input' | null>(null);
  const deftyUserId = useDeftyUserId();
  const inputRef = useRef<HTMLInputElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const listRef = useRef<HTMLUListElement>(null);

  const avatars = useMemo(() => new Map((Array.isArray(members.data) ? members.data : []).map((m) => [m.id, m])), [members.data]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const people: PrincipalCandidate[] = (Array.isArray(members.data) ? members.data : [])
      .filter((m) => (!excludeSelf || m.id !== selfId) && m.kind !== 'system' && m.name && !exclude.has(`user:${m.id}`))
      .map((m) => ({ type: 'user' as const, id: m.id, label: m.name! }));
    const chats: PrincipalCandidate[] = (Array.isArray(spaces.data) ? spaces.data : [])
      .filter((s) => s.type !== 'dm' && s.type !== 'agent_conversation' && s.name && !exclude.has(`space:${s.id}`))
      .map((s) => ({ type: 'space' as const, id: s.id, label: `#${s.name}` }));
    return [...people, ...chats].filter((c) => c.label.toLowerCase().includes(q)).slice(0, MAX_OPTIONS);
  }, [members.data, spaces.data, query, selfId, excludeSelf, exclude]);

  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => {
    if (focusAfter === 'chip' && picked) chipRef.current?.focus();
    if (focusAfter === 'input' && !picked) inputRef.current?.focus();
    if (focusAfter) setFocusAfter(null);
  }, [focusAfter, picked]);

  const pick = (candidate: PrincipalCandidate) => {
    onPick(candidate);
    setQuery('');
    setFocusAfter('chip');
  };

  const optionId = (index: number) => `${listId}-option-${index}`;
  const current = candidates.length > 0 ? Math.min(active, candidates.length - 1) : -1;

  // The arrow keys can reach a match the list has scrolled away.
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [current]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (candidates.length === 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current + step + candidates.length) % candidates.length);
    } else if (event.key === 'Enter') {
      if (current < 0) return;
      event.preventDefault();
      pick(candidates[current]!);
    } else if (event.key === 'Escape' && query) {
      // Clears the query only; with nothing typed, Escape closes the dialog as usual.
      event.preventDefault();
      event.stopPropagation();
      setQuery('');
    }
  };

  const field = { background: 'var(--surface)', border: '1px solid var(--input-border)', color: 'var(--on-surface)' } as const;

  if (picked) {
    const person = picked.type === 'user' ? avatars.get(picked.id) : undefined;
    return (
      <div className="flex min-w-0 items-center gap-2 rounded-[10px] pl-2.5 text-[13px]" style={field}>
        {picked.type === 'space' ? <HashTile size={24} /> : <PersonAvatar name={picked.label} avatarUrl={person?.avatar_url ?? null} kind={person?.kind ?? null} isDefty={picked.id === deftyUserId} size={24} />}
        <span className="min-w-0 flex-1 truncate">{picked.label}</span>
        <button ref={chipRef} type="button" onClick={() => { onPick(null); setFocusAfter('input'); }} aria-label="Choose someone else"
          className="deft-control deft-control-md inline-flex items-center justify-center rounded-[10px]" style={{ color: 'var(--on-surface-variant)' }}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const expanded = candidates.length > 0;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <input
        ref={inputRef}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        aria-label={placeholder}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded && current >= 0 ? optionId(current) : undefined}
        className="deft-control deft-control-md w-full min-w-0 rounded-[10px] px-2.5 py-0 text-[13px]"
        style={field}
      />
      {expanded && (
        <ul ref={listRef} id={listId} role="listbox" aria-label="Matches" className="flex max-h-56 min-w-0 flex-col overflow-y-auto rounded-[10px] p-1"
          style={{ background: 'var(--surface-container)', border: '1px solid var(--outline-variant)', color: 'var(--on-surface)' }}>
          {candidates.map((candidate, index) => {
            const person = candidate.type === 'user' ? avatars.get(candidate.id) : undefined;
            return (
              <li
                key={`${candidate.type}:${candidate.id}`}
                id={optionId(index)}
                role="option"
                aria-selected={index === current}
                // Keeps focus in the input, so the combobox stays the one focused control.
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(candidate)}
                className={`deft-control deft-control-md flex min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-[13px] ${index === current ? 'deft-option-chosen' : ''}`}
              >
                {candidate.type === 'space'
                  ? <HashTile size={24} />
                  : <PersonAvatar name={candidate.label} avatarUrl={person?.avatar_url ?? null} kind={person?.kind ?? null} isDefty={candidate.id === deftyUserId} size={24} />}
                <span data-principal-name="true" className="min-w-0 flex-1 truncate">{candidate.label}</span>
                <span className="flex-shrink-0 text-[12px] font-normal" style={{ color: 'var(--outline)' }}>{candidate.type === 'space' ? 'Chat' : person?.kind === 'agent' ? 'Agent' : 'Person'}</span>
              </li>
            );
          })}
        </ul>
      )}
      {query.trim() && candidates.length === 0 && members.data && spaces.data && (
        <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No one matches.</p>
      )}
    </div>
  );
}
