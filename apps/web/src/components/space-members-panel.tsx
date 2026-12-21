'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { useChatContext } from '@/lib/chat-context';
import { getSocket } from '@/lib/socket';
import { leaveSpacePath, onMemberJoined } from '@/lib/public-spaces';
import { useAuth } from '@/lib/auth-context';
import { X, Plus, UserMinus, Search, Users, ShieldCheck, Activity, LogOut } from 'lucide-react';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { useToast } from './toast';
import { PersonAvatar } from './person-avatar';
import { useAgentStates } from '@/hooks/use-agent-states';
import { CreateDmModal } from './create-dm-modal';
import { ChatLoadError } from './chat-load-error';
import ConfirmDialog from './confirm-dialog';
import { AppDialog } from './overlay-primitives';

type Member = {
  id: string;
  name: string;
  email: string;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
  status_emoji?: string | null;
  status_text?: string | null;
};

type AgentEmployeeMeta = {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  runtime_kind?: string | null;
  trust_level?: 'conservative' | 'standard' | 'autonomous';
  wake_mode?: string | null;
  certification_status?: string | null;
  is_active?: boolean;
  unhealthy?: boolean;
  last_heartbeat_at?: string | null;
  last_mcp_call_at?: string | null;
  max_daily_actions?: number | null;
  daily_action_count?: number | null;
  job_title?: string | null;
};

type Props = {
  spaceId: string;
  spaceName: string;
  spaceType?: string;
  onClose: () => void;
  /** Opens on the question about adding this agent. */
  agentToAdd?: string | null;
  /** Reserve this roster's place among the header's reads before loading. */
  beginMemberCountRead?: () => (count: number) => void;
  /**
   * Take this roster read's place in the conversation's member-list sequence when it starts, and hand back what it
   * read (null when it failed), so the newest read decides who the room holds (170, piece 31).
   */
  beginMemberListRead?: () => (list: unknown[] | null) => void;
  /** Called after this panel adds or removes someone, so the header can read the count again. */
  onMembersChanged?: () => void;
};

function titleCase(value: string | null | undefined) {
  if (!value) return 'Unknown';
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function relativeTime(value: string | null | undefined) {
  if (!value) return 'Never';
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return 'Unknown';
  const diffMs = Date.now() - time;
  const mins = Math.max(0, Math.round(diffMs / 60_000));
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function trustDescription(trustLevel: AgentEmployeeMeta['trust_level']) {
  if (trustLevel === 'autonomous') return 'Can auto-run approved workspace actions; destructive/admin actions still require review.';
  if (trustLevel === 'standard') return 'Can auto-run low-risk actions; higher-impact writes require approval.';
  return 'Most writes queue for human approval before execution.';
}

function renderPickerRow(
  member: Member,
  isAgent: boolean,
  onAdd: (member: Member) => void,
  deftyUserId: string | null,
) {
  return (
    <button
      key={member.id}
      type="button"
      data-testid={`space-member-candidate-${member.id}`}
      aria-label={`Add ${member.name}${isAgent ? ' agent' : ''}`}
      onClick={() => onAdd(member)}
      className="deft-list-row flex w-full items-center gap-3 text-left"
    >
      <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={member.id === deftyUserId} size={28} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-medium">{member.name}</span>
          {isAgent && member.kind !== 'system' && <AIBadge />}
        </span>
        <span className="block truncate text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
          {member.email || (isAgent ? 'Agent employee' : '')}
        </span>
      </span>
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
    </button>
  );
}

export function SpaceMembersPanel({ spaceId, spaceName, spaceType, onClose, agentToAdd, beginMemberCountRead, beginMemberListRead, onMembersChanged }: Props) {
  const { user, org } = useAuth();
  const deftyUserId = org?.defty_user_id ?? null;
  const [members, setMembers] = useState<Member[]>([]);
  const agentStates = useAgentStates(members.some((member) => member.kind === 'agent' && member.id !== deftyUserId));
  const [allMembers, setAllMembers] = useState<Member[]>([]);
  const [agentEmployees, setAgentEmployees] = useState<AgentEmployeeMeta[]>([]);
  const [agentDisclosure, setAgentDisclosure] = useState<{ member: Member; error?: string } | null>(null);
  const pendingAgent = agentDisclosure?.member;
  const agentAsked = useRef(agentToAdd);
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [showAddSection, setShowAddSection] = useState(false);
  const [showNewGroupDm, setShowNewGroupDm] = useState(false);
  const [loading, setLoading] = useState(true);
  // What has never loaded says so; a list already on screen stays when a later read fails.
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [peopleLoaded, setPeopleLoaded] = useState(false);
  const [addingMemberId, setAddingMemberId] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const mountedRef = useRef(true);
  const router = useRouter();
  const { refreshSpaces, spaces } = useChatContext();
  // Only who made the channel or group message can remove someone; the server refuses everybody else.
  const canRemove = (spaces ?? []).some((space) => space.id === spaceId && space.can_remove_members);
  const [removing, setRemoving] = useState<Member | null>(null);

  const isDmLike = spaceType === 'dm' || spaceType === 'group_dm';
  const membersChanged = useRef(onMembersChanged);
  membersChanged.current = onMembersChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    let showList: ((list: unknown[] | null) => void) | undefined;
    async function load() {
      const showCount = beginMemberCountRead?.();
      showList = beginMemberListRead?.();
      const [membersRes, allRes, agentRes] = await Promise.all([
        api.get(`/api/spaces/${spaceId}/members`).catch(() => null),
        api.get('/api/members').catch(() => null),
        api.get('/api/agent-employees?expand=stats').catch(() => null),
      ]);
      const [nextMembers, nextAll, nextAgents] = await Promise.all([
        membersRes?.ok ? membersRes.json() : null,
        allRes?.ok ? allRes.json() : null,
        agentRes?.ok ? agentRes.json() : null,
      ]);
      // Told once, even when the panel has closed: the sequence, not the panel, decides whether it is still the newest.
      const tell = showList;
      showList = undefined;
      tell?.(Array.isArray(nextMembers) ? nextMembers : null);
      // A newer load (or a closed panel) wins over this one.
      if (!current) return;
      if (Array.isArray(nextMembers)) {
        setMembers(nextMembers);
        setMembersLoaded(true);
        showCount?.(nextMembers.length);
      }
      if (nextAll) { setAllMembers(nextAll); setPeopleLoaded(true); }
      if (agentAsked.current && Array.isArray(nextAll) && Array.isArray(nextMembers)) {
        const asked = (nextAll as Member[]).find((member) => member.id === agentAsked.current);
        if (asked && !(nextMembers as Member[]).some((member) => member.id === asked.id)) setAgentDisclosure({ member: asked });
        agentAsked.current = null;
      }
      if (nextAgents) setAgentEmployees(nextAgents);
      setLoading(false);
    }
    load().catch(() => {
      showList?.(null);
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [spaceId, reloadKey, beginMemberCountRead, beginMemberListRead]);

  // Someone joined this space from Browse spaces: refresh the list.
  useEffect(() => {
    const token = window.localStorage.getItem('deft-access-token');
    if (!token) return;
    return onMemberJoined(getSocket(token), (event) => event.space_id === spaceId, () => setReloadKey((k) => k + 1));
  }, [spaceId]);

  const leaveSpace = async () => {
    setLeaving(true);
    setLeaveError(null);
    try {
      const res = await api.delete(leaveSpacePath(spaceId));
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (mountedRef.current) setLeaveError(data.error || 'Could not leave this space.');
        return;
      }
      refreshSpaces();
      // A dismissed panel does not navigate later.
      if (!mountedRef.current) return;
      onClose();
      router.push('/chat');
    } catch {
      if (mountedRef.current) setLeaveError('Could not leave this space. Check your connection and try again.');
    } finally {
      if (mountedRef.current) setLeaving(false);
    }
  };

  const nonMembers = allMembers.filter(m => !members.some(mem => mem.id === m.id));
  const query = search.trim().toLowerCase();
  const searchScore = (member: Member) => {
    const name = (member.name ?? '').toLowerCase();
    const email = (member.email ?? '').toLowerCase();
    if (!query) return 0;
    if (name === query) return 0;
    if (name.startsWith(query)) return 1;
    if (email.startsWith(query)) return 2;
    if (name.includes(query)) return 3;
    if (email.includes(query)) return 4;
    return 5;
  };
  const filtered = nonMembers
    .filter(m => {
      if (!query) return true;
      return (m.name ?? '').toLowerCase().includes(query) ||
        (m.email ?? '').toLowerCase().includes(query);
    })
    .sort((a, b) => searchScore(a) - searchScore(b) || (a.name ?? '').localeCompare(b.name ?? ''));
  const filteredHumans = filtered.filter(m => m.kind !== 'agent' && m.kind !== 'system');
  const filteredAgents = filtered.filter(m => m.kind === 'agent' || m.kind === 'system');
  const agentByUserId = new Map(agentEmployees.map((agent) => [agent.user_id, agent]));
  const pendingAgentMeta = pendingAgent ? agentByUserId.get(pendingAgent.id) : undefined;
  const pendingAgentStatus = !pendingAgentMeta
    ? 'Unknown'
    : pendingAgentMeta.unhealthy
      ? 'Unhealthy'
      : pendingAgentMeta.is_active === false
        ? 'Paused'
        : 'Active';

  const addMember = async (userId: string) => {
    const showError = (message: string) => {
      if (agentDisclosure) {
        // A dismissed or replaced confirmation must not receive a late error.
        setAgentDisclosure(current => current === agentDisclosure ? { ...current, error: message } : current);
      } else {
        setAddError(message);
      }
    };
    setAddingMemberId(userId);
    setAddError(null);
    try {
      const res = await api.post(`/api/spaces/${spaceId}/members`, { user_id: userId });
      if (res.ok) {
        const added = allMembers.find(m => m.id === userId);
        if (added) {
          setMembers(prev => prev.some((m) => m.id === added.id) ? prev : [...prev, added]);
        }
        // It is not told of the message it could not see.
        if (added && userId === agentToAdd) toast({ message: `${added.name} is in this room now. Mention it again to ask it.` });
        setReloadKey((k) => k + 1); // the server's list after the add
        membersChanged.current?.();
        setAgentDisclosure(null);
        setSearch('');
        return true;
      }
      const data = await res.json().catch(() => ({}));
      showError(data.error || 'Could not add this member.');
      return false;
    } catch {
      showError('Could not add this member. Check your connection and try again.');
      return false;
    } finally {
      setAddingMemberId(null);
    }
  };

  const requestAddMember = (member: Member) => {
    if (member.kind === 'agent' || member.kind === 'system') {
      setAddError(null);
      setAgentDisclosure({ member });
      return;
    }
    addMember(member.id);
  };

  const removeMember = async (userId: string) => {
    setRemoveError(null);
    try {
      const res = await api.delete(`/api/spaces/${spaceId}/members/${userId}`);
      if (res.ok) {
        setMembers(prev => prev.filter(m => m.id !== userId));
        setReloadKey((k) => k + 1); // the server's list after the removal
        membersChanged.current?.();
        return;
      }
      const data = await res.json().catch(() => ({}));
      setRemoveError(data.error || 'Could not remove this member.');
    } catch {
      setRemoveError('Could not remove this member. Check your connection and try again.');
    }
  };

  const closeDisclosure = () => setAgentDisclosure(null);

  return (
    <>
    <AppDialog
      onClose={onClose}
      title="Members"
      description={[isDmLike ? null : `#${spaceName}`, membersLoaded ? `${members.length} ${members.length === 1 ? 'member' : 'members'}` : null].filter(Boolean).join(' · ') || undefined}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
    >
      {loading ? (
        <p className="py-12 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
      ) : !membersLoaded ? (
        <ChatLoadError message="Could not load the members." onRetry={() => { setLoading(true); setReloadKey((k) => k + 1); }} />
      ) : (
        <div className="space-y-3">
          <div>
            {members.map((member) => {
              const isCurrentUser = member.id === user?.id;
              return (
                <div key={member.id} className="flex items-center gap-3 py-1.5" style={{ color: 'var(--on-surface)' }}>
                  <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={member.id === deftyUserId} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className="truncate text-[14px] font-medium leading-5">
                        {member.name}{isCurrentUser ? ' (you)' : ''}
                      </p>
                      {member.kind === 'agent' && <AIBadge />}
                      {member.kind === 'agent' && <AgentStateNote state={agentStates.get(member.id)} />}
                    </div>
                    <p className="truncate text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                      {member.status_emoji ? `${member.status_emoji} ${member.status_text || ''}` : member.email}
                    </p>
                  </div>
                  {canRemove && !isCurrentUser && (
                    <button
                      type="button"
                      onClick={() => setRemoving(member)}
                      aria-label={`Remove ${member.name}`}
                      title="Remove member"
                      className="deft-icon-button flex-shrink-0"
                    >
                      <UserMinus size={14} strokeWidth={1.5} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {removeError && <p role="alert" className="text-[13px]" style={{ color: 'var(--danger)' }}>{removeError}</p>}

          {/* Add member section — DMs spawn a fresh group DM (chat semantics);
              channels mutate in place. */}
          {isDmLike ? (
            <button
              type="button"
              onClick={() => setShowNewGroupDm(true)}
              className="deft-btn deft-btn-secondary max-w-full"
              title="Adding people to a DM creates a new group conversation. The original stays as-is."
            >
              <Users size={14} strokeWidth={1.5} />
              <span className="min-w-0 truncate">Start a new group DM with these people</span>
            </button>
          ) : !showAddSection ? (
            <button type="button" onClick={() => setShowAddSection(true)} className="deft-btn deft-btn-secondary">
              <Plus size={14} strokeWidth={1.5} />
              Add members
            </button>
          ) : (
            <div className="rounded-[var(--radius-lg)] border p-3" style={{ background: 'var(--surface-container-low)', borderColor: 'var(--ghost-border)' }}>
              <div className="relative">
                <Search size={14} strokeWidth={1.5} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--outline)' }} />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by name or email…"
                  aria-label="Search by name or email"
                  className="deft-input"
                  style={{ paddingLeft: 34 }}
                  autoFocus
                />
              </div>
              {!pendingAgent && addError && (
                <p role="alert" className="mt-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-[13px]" style={{ color: 'var(--danger)', background: 'var(--danger-subtle)' }}>
                  {addError}
                </p>
              )}
              <div className="-mx-1 mt-2 max-h-[280px] overflow-y-auto">
                {!peopleLoaded ? (
                  <ChatLoadError message="Could not load the people here." onRetry={() => setReloadKey((k) => k + 1)} />
                ) : filtered.length === 0 ? (
                  <p className="py-3 text-center text-[13px]" style={{ color: 'var(--outline)' }}>
                    {nonMembers.length === 0 ? 'All org members are in this space' : 'No matches found'}
                  </p>
                ) : ([['People', filteredHumans, false], ['Agents', filteredAgents, true]] as const).map(([label, group, isAgent]) => group.length > 0 && (
                  <div key={label} role="group" aria-label={label}>
                    <p className="deft-label px-3 pb-1 pt-2">{label}</p>
                    {group.map((m) => renderPickerRow(m, isAgent, requestAddMember, deftyUserId))}
                  </div>
                ))}
              </div>
            </div>
          )}

          {(spaceType === 'public' || spaceType === 'private') && (
            <div className="border-t pt-3" style={{ borderColor: 'var(--ghost-border)' }}>
              {leaveError && <p role="alert" className="mb-2 text-[13px]" style={{ color: 'var(--danger)' }}>{leaveError}</p>}
              <button type="button" onClick={leaveSpace} disabled={leaving} aria-busy={leaving} className="deft-btn deft-btn-ghost" style={{ color: 'var(--danger)' }}>
                <LogOut size={14} strokeWidth={1.5} />
                {leaving ? 'Leaving…' : 'Leave space'}
              </button>
            </div>
          )}
        </div>
      )}
    </AppDialog>
    {showNewGroupDm && (
      <CreateDmModal
        onClose={() => setShowNewGroupDm(false)}
        initialSelected={members
          .filter((m) => m.id !== user?.id)
          .map((m) => ({
            id: m.id,
            name: m.name,
            avatar_url: m.avatar_url,
            kind: m.kind,
          }))}
      />
    )}
    {removing && (
      <ConfirmDialog
        title={`Remove ${removing.name}`}
        message={isDmLike
          ? `${removing.name} will no longer be in this group message or see what is written in it.`
          : `${removing.name} will no longer be a member of #${spaceName}. You can add them again later.`}
        confirmLabel="Remove"
        danger
        onConfirm={() => { void removeMember(removing.id); setRemoving(null); }}
        onCancel={() => setRemoving(null)}
      />
    )}
    {pendingAgent && (
      <AppDialog
        onClose={closeDisclosure}
        title={`Add ${pendingAgent.name} to #${spaceName}`}
        description="This gives the agent workspace access inside this space."
        width={440}
        footer={(
          <div className="space-y-3">
            {agentDisclosure?.error && addingMemberId !== pendingAgent.id && (
              <p role="alert" className="text-[13px]" style={{ color: 'var(--danger)' }}>{agentDisclosure.error}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={closeDisclosure} disabled={addingMemberId === pendingAgent.id} className="deft-btn deft-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => addMember(pendingAgent.id)}
                disabled={addingMemberId === pendingAgent.id}
                aria-busy={addingMemberId === pendingAgent.id}
                data-testid="confirm-add-agent-to-space"
                className="deft-btn deft-btn-primary"
              >
                {addingMemberId === pendingAgent.id ? 'Adding…' : 'Add agent'}
              </button>
            </div>
          </div>
        )}
      >
        <div data-testid="agent-space-add-disclosure" className="space-y-3 text-[13px] leading-[18px]">
          <div className="flex items-center gap-3">
            <PersonAvatar name={pendingAgent.name} avatarUrl={pendingAgent.avatar_url} kind={pendingAgent.kind} isDefty={pendingAgent.id === deftyUserId} size={36} />
            <span className="min-w-0 truncate text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>{pendingAgent.name}</span>
            {pendingAgent.kind !== 'system' && <AIBadge />}
          </div>
          <div className="rounded-[var(--radius-lg)] border p-3" style={{ background: 'var(--surface-container-low)', borderColor: 'var(--ghost-border)' }}>
            <div className="mb-2 flex items-center gap-2">
              <ShieldCheck size={16} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--on-surface-variant)' }} />
              <p className="font-semibold" style={{ color: 'var(--on-surface)' }}>Access granted</p>
            </div>
            <ul className="space-y-1.5" style={{ color: 'var(--on-surface-variant)' }}>
              <li>Can read unread and ambient messages in #{spaceName} through fetch_unread.</li>
              <li>Can use Deft wiki and platform context available to this org.</li>
              <li>{trustDescription(pendingAgentMeta?.trust_level)}</li>
            </ul>
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
            {([
              ['Runtime', titleCase(pendingAgentMeta?.runtime_kind)],
              ['Trust', titleCase(pendingAgentMeta?.trust_level)],
              ['Status', pendingAgentStatus],
              ['Certification', titleCase(pendingAgentMeta?.certification_status)],
            ] as const).map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="deft-label">{label}</dt>
                <dd className="truncate font-medium" style={{ color: label === 'Status' && pendingAgentMeta?.unhealthy ? 'var(--status-blocked-fg)' : 'var(--on-surface)' }}>{value}</dd>
              </div>
            ))}
          </dl>

          <p className="flex items-center gap-2" style={{ color: 'var(--outline)' }}>
            <Activity size={14} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" />
            <span className="min-w-0 truncate">
              Last MCP call {relativeTime(pendingAgentMeta?.last_mcp_call_at)} / heartbeat {relativeTime(pendingAgentMeta?.last_heartbeat_at)}
            </span>
          </p>
        </div>
      </AppDialog>
    )}
    </>
  );
}
