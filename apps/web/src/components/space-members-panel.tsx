'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { useChatContext } from '@/lib/chat-context';
import { getSocket } from '@/lib/socket';
import { addressAfterLeaving, isSpaceOpen, leavingRoom } from '@/lib/space-access';
import { canBrowsePublicSpaces, leaveSpacePath, onMemberJoined } from '@/lib/public-spaces';
import { forgetRoomHistory } from '@/lib/room-history-cache';
import { useAuth } from '@/lib/auth-context';
import { X, Plus, UserMinus, Search, Users, LogOut } from 'lucide-react';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { useToast } from './toast';
import { PersonAvatar } from './person-avatar';
import { useAgentStates } from '@/hooks/use-agent-states';
import { agentStateLabel, type AgentStateFacts } from '@/lib/agent-state';
import { CreateDmModal } from './create-dm-modal';
import { ChatLoadError } from './chat-load-error';
import ConfirmDialog from './confirm-dialog';
import { GuestStillNamed, useGuestStillNamed } from './guest-still-named';
import { AppDialog } from './overlay-primitives';

type Member = {
  id: string;
  name: string;
  email: string;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
  /** Only in the list of everyone in the workspace. */
  role?: string;
  status_emoji?: string | null;
  status_text?: string | null;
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
  const [agentEmployees, setAgentEmployees] = useState<Array<AgentStateFacts & { user_id: string }>>([]);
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
  const [askingToLeave, setAskingToLeave] = useState(false);
  const mountedRef = useRef(true);
  const router = useRouter();
  const { refreshSpaces, spaces } = useChatContext();
  // Only who made the channel or group message can remove someone; the server refuses everybody else.
  const canRemove = (spaces ?? []).some((space) => space.id === spaceId && space.can_remove_members);
  const [removing, setRemoving] = useState<Member | null>(null);
  // A guest goes on seeing the tasks that name them. Asked for everyone who is not known to be no guest.
  const removingRole = allMembers.find((m) => m.id === removing?.id)?.role;
  const mayBeGuest = !!removing && (removing.kind ?? 'human') === 'human' && (!removingRole || removingRole === 'guest');
  const stillNamed = useGuestStillNamed(spaceId, mayBeGuest ? removing?.id : undefined);

  const isDmLike = spaceType === 'dm' || spaceType === 'group_dm' || spaceType === 'agent_conversation';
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
        api.get('/api/agent-employees').catch(() => null),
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
        if (!isDmLike) {
          const asked = (nextAll as Member[]).find((member) => member.id === agentAsked.current);
          if (asked && !(nextMembers as Member[]).some((member) => member.id === asked.id)) setAgentDisclosure({ member: asked });
        }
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
    leavingRoom.begin(spaceId);
    try {
      const res = await api.delete(leaveSpacePath(spaceId));
      if (!res.ok) {
        leavingRoom.end(spaceId);
        const data = await res.json().catch(() => ({}));
        if (mountedRef.current) setLeaveError(data.error || 'Could not leave this space.');
        return;
      }
      forgetRoomHistory(spaceId);
      refreshSpaces();
      // Another room takes the place of the one left, also in the history: Back does not return to it. The layout has
      // done so already when it heard of the loss first; a person who has gone elsewhere meanwhile stays there.
      if (mountedRef.current) onClose();
      const { pathname, search } = window.location;
      if (isSpaceOpen(pathname, search, mountedRef.current ? spaceId : null, spaceId)) router.replace(addressAfterLeaving(spaces ?? [], spaceId));
    } catch {
      leavingRoom.end(spaceId);
      if (mountedRef.current) setLeaveError('Could not leave this space. Check your connection and try again.');
    } finally {
      if (mountedRef.current) setLeaving(false);
    }
  };

  // An agent can add nobody.
  const someoneElse = members.some((m) => m.id !== user?.id && m.kind !== 'agent' && m.kind !== 'system');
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
  const pendingAgentRow = pendingAgent && agentEmployees.find((agent) => agent.user_id === pendingAgent.id);
  const pendingAgentState = pendingAgentRow ? agentStateLabel(pendingAgentRow) : null;

  const addMember = async (userId: string) => {
    if (isDmLike) return false;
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
    if (isDmLike) return;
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
              <button type="button" onClick={() => setAskingToLeave(true)} disabled={leaving} aria-busy={leaving} className="deft-btn deft-btn-ghost" style={{ color: 'var(--danger)' }}>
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
    {askingToLeave && (
      <ConfirmDialog
        title={`Leave #${spaceName}?`}
        message={spaceType === 'public' && canBrowsePublicSpaces(user?.role)
          ? 'You can join it again from Browse spaces.'
          : someoneElse ? 'You can’t come back on your own: someone who is in it has to add you again.'
            : 'You are the only one in it, so nobody could add you again.'}
        confirmLabel="Leave"
        danger
        onConfirm={() => { setAskingToLeave(false); void leaveSpace(); }}
        onCancel={() => setAskingToLeave(false)}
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
        waiting={stillNamed.loading}
      >
        <GuestStillNamed name={removing.name} state={stillNamed} />
      </ConfirmDialog>
    )}
    {pendingAgent && (
      <AppDialog
        onClose={closeDisclosure}
        title={`Add ${pendingAgent.name} to #${spaceName}?`}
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
          <p style={{ color: 'var(--on-surface-variant)' }}>
            {pendingAgent.name} will be able to read the messages in #{spaceName} and to write there. It answers when someone who may use it mentions it.
          </p>
          {pendingAgentState && (
            <p style={{ color: 'var(--on-surface)' }}>
              It is {pendingAgentState.toLowerCase()} now, so it will not answer yet.
            </p>
          )}
        </div>
      </AppDialog>
    )}
    </>
  );
}
