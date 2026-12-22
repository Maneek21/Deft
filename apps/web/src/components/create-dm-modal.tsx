'use client';

import { useCallback, useState, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { askForAccess } from '@/lib/agent-access';
import { X, Search, Check } from 'lucide-react';
import { useChatContext } from '@/lib/chat-context';
import { useAuth } from '@/lib/auth-context';
import { AIBadge } from './ai-badge';
import { PersonAvatar } from './person-avatar';
import { ChatLoadError } from './chat-load-error';
import { AppDialog } from './overlay-primitives';

type Member = {
  id: string;
  name: string;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
  agent_can_invoke?: boolean;
  agent_ask_for_access?: string | null;
};

type Props = {
  onClose: () => void;
  /** Pre-seed selected recipients (e.g. when starting a new group DM from an existing one). */
  initialSelected?: Member[];
};

type ApiMember = Omit<Member, 'avatar_url'> & { avatar_url?: string | null; avatar?: string | null };

function normalizeMember(member: ApiMember): Member {
  return {
    id: member.id,
    name: member.name,
    avatar_url: member.avatar_url ?? member.avatar ?? null,
    kind: member.kind,
    agent_can_invoke: member.agent_can_invoke,
    agent_ask_for_access: member.agent_ask_for_access,
  };
}

function MemberRow({
  member,
  isAgent,
  isDefty,
  selected,
  onToggle,
  disabled,
}: {
  member: Member;
  isAgent: boolean;
  isDefty?: boolean;
  selected: boolean;
  onToggle: (m: Member) => void;
  disabled: boolean;
}) {
  const hint = askForAccess(member);
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-selected={selected}
      onClick={() => onToggle(member)}
      disabled={disabled || Boolean(hint)}
      className="deft-list-row flex w-full items-center gap-3 text-left disabled:cursor-not-allowed disabled:opacity-60"
    >
      <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={isDefty} size={32} fontSize={12} />
      <span className="min-w-0 flex-1 truncate" title={member.name}>
        {member.name}
        {hint && <span className="block whitespace-normal text-xs">{hint}</span>}
      </span>
      {isAgent && <AIBadge />}
      {selected && <Check size={16} strokeWidth={2} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--primary)' }} />}
    </button>
  );
}

export function CreateDmModal({ onClose, initialSelected = [] }: Props) {
  const { user, org } = useAuth();
  const { refreshSpaces, setActiveSpaceId } = useChatContext();
  const [members, setMembers] = useState<Member[]>([]);
  const [selected, setSelected] = useState<Member[]>(initialSelected);
  const [search, setSearch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await api.get('/api/members').catch(() => null);
    const data = res?.ok ? await res.json().catch(() => null) : null;
    setLoadFailed(!data);
    if (data) {
      const list: ApiMember[] = data.members || data;
      const available = list.map(normalizeMember).filter((m) => m.id !== user?.id);
      setMembers(available);
      setSelected((current) => current.filter((picked) => available.some((m) => m.id === picked.id && !askForAccess(m))));
    }
    setLoading(false);
  }, [user?.id]);
  useEffect(() => { void load(); }, [load]);

  const isSelected = (id: string) => selected.some((s) => s.id === id);
  const toggle = (m: Member) => {
    if (askForAccess(m)) return;
    setSelected((prev) => (prev.some((s) => s.id === m.id) ? prev.filter((s) => s.id !== m.id) : [...prev, m]));
  };

  const filtered = members.filter((m) => m.name.toLowerCase().includes(search.toLowerCase()));
  const humans = filtered.filter((m) => m.kind !== 'agent');
  const agents = filtered.filter((m) => m.kind === 'agent');

  const submit = async () => {
    if (loading || loadFailed || submitting || selected.length === 0) return;
    setSubmitting(true);
    setError(null);

    try {
      const type = selected.length === 1 ? 'dm' : 'group_dm';
      const namePart = [user?.name, ...selected.map((s) => s.name)].filter(Boolean).join(', ');
      const res = await api.post('/api/spaces', {
        type,
        name: namePart,
        user_ids: selected.map((s) => s.id),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Failed to create DM' }));
        throw new Error(data.error || 'Failed to create DM');
      }

      const space = await res.json();
      refreshSpaces();
      setActiveSpaceId(space.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create DM');
      setSubmitting(false);
    }
  };

  const ctaLabel = selected.length === 0
    ? 'Pick someone'
    : selected.length === 1
      ? `Message ${selected[0]!.name}`
      : `Start group DM (${selected.length})`;

  return (
    <AppDialog
      onClose={onClose}
      title="New message"
      width={440}
      initialFocusRef={searchRef}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
      footer={(
        <button
          type="button"
          onClick={submit}
          disabled={loading || loadFailed || selected.length === 0 || submitting}
          aria-busy={submitting}
          className="deft-btn deft-btn-primary w-full"
        >
          <span className="min-w-0 truncate">{submitting ? 'Creating…' : ctaLabel}</span>
        </button>
      )}
    >
      {/* The people picked, then the search, in one field. */}
      <div
        className="flex min-h-[38px] flex-wrap items-center gap-1.5 rounded-[var(--radius-md)] border px-3 py-1.5 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--primary-container)]"
        style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)' }}
      >
        <Search size={14} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
        {selected.map((s) => (
          <span key={s.id} className="deft-chip" style={{ paddingRight: 2 }}>
            <span className="min-w-0 truncate">{s.name}</span>
            <button
              type="button"
              aria-label={`Remove ${s.name}`}
              onClick={() => setSelected((prev) => prev.filter((p) => p.id !== s.id))}
              className="deft-control flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-container-high)]"
            >
              <X size={12} strokeWidth={2} />
            </button>
          </span>
        ))}
        <input
          ref={searchRef}
          type="text"
          value={search}
          aria-label="Search people"
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && search === '' && selected.length > 0) {
              setSelected((prev) => prev.slice(0, -1));
            } else if (e.key === 'Enter' && selected.length > 0) {
              submit();
            }
          }}
          placeholder={selected.length === 0 ? 'Search people…' : ''}
          className="min-w-[80px] flex-1 bg-transparent text-[14px] !shadow-none !outline-none"
          style={{ color: 'var(--on-surface)' }}
        />
      </div>

      {error && <p role="alert" className="mt-2 text-[13px]" style={{ color: 'var(--danger)' }}>{error}</p>}

      <div className="-mx-3 mt-2 h-[320px] max-h-[45vh] overflow-y-auto" aria-busy={loading}>
        {loading ? (
          <p className="py-12 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
        ) : loadFailed ? (
          <ChatLoadError message="Could not load the people here." onRetry={() => { void load(); }} />
        ) : filtered.length === 0 ? (
          <p className="py-12 text-center text-[13px]" style={{ color: 'var(--outline)' }}>No members found</p>
        ) : (
          ([['Agents', agents], ['People', humans]] as const).map(([label, group]) => group.length > 0 && (
            <div key={label} role="group" aria-label={label}>
              <p className="deft-label px-3 pb-1 pt-3">{label}</p>
              {group.map((member) => (
                <MemberRow
                  key={member.id}
                  member={member}
                  isAgent={label === 'Agents'}
                  isDefty={member.id === org?.defty_user_id}
                  selected={isSelected(member.id)}
                  onToggle={toggle}
                  disabled={submitting}
                />
              ))}
            </div>
          ))
        )}
      </div>
    </AppDialog>
  );
}
