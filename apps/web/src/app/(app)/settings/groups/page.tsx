'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AtSign, Check, Pencil, Plus, Trash2, Users, X } from 'lucide-react';
import { groupHandleRefusal } from '@deft/shared/native-mentions';
import { api } from '@/lib/api';
import { read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { useToast, withdrawToast } from '@/components/toast';
import ConfirmDialog from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { NamingForm } from '@/components/naming-form';
import { PersonAvatar } from '@/components/person-avatar';

type GroupMember = {
  user_id: string;
  name: string;
  email?: string | null;
  avatar_url?: string | null;
  kind?: string | null;
};

type Group = {
  id: string;
  name: string;
  handle: string;
  description: string | null;
  member_count?: number;
  members?: GroupMember[];
};

type Member = {
  id: string;
  user_id?: string;
  name: string;
  email: string;
  avatar_url?: string | null;
  kind?: string | null;
};

function normalizeMembers(value: any): Member[] {
  const rows = Array.isArray(value) ? value : value?.members ?? value?.data ?? [];
  return rows
    .map((row: any) => ({
      id: row.user_id ?? row.id,
      user_id: row.user_id ?? row.id,
      name: row.name ?? row.user_name ?? row.email ?? 'Unknown',
      email: row.email ?? '',
      avatar_url: row.avatar_url ?? null,
      kind: row.kind ?? row.user_kind,
    }))
    .filter((row: Member) => !!row.id);
}

export default function GroupsPage() {
  const [groups, setGroups] = useState<Group[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  // Who can be added, and who is in an opened group: until they have come, neither is "no one".
  const [people, setPeople] = useState<'loading' | 'ok' | { refused: boolean }>('loading');
  const [membersFailed, setMembersFailed] = useState<Record<string, { refused: boolean } | undefined>>({});
  // Only the latest read of the list, and of a group's members, writes.
  const listRequest = useRef(0);
  const membersRequest = useRef<Record<string, number>>({});
  const [creating, setCreating] = useState(false);
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [memberPicker, setMemberPicker] = useState<Record<string, string>>({});
  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [description, setDescription] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const toast = useToast();
  const failed = (once: string, what: string, reason: string) => toast({ message: `${what} ${reason}`, tone: 'error', once });
  const [groupToDelete, setGroupToDelete] = useState<Group | null>(null);

  async function loadGroups() {
    const request = ++listRequest.current;
    const answer = await read<any>(api.get('/api/groups'));
    if (request !== listRequest.current) return;
    setLoadFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) {
      const rows: Group[] = Array.isArray(answer.data) ? answer.data : answer.data.groups ?? answer.data.data ?? [];
      // The list carries counts only: what has been read about a group's members stays.
      setGroups((prev) => rows.map((row) => ({ ...row, members: row.members ?? prev.find((group) => group.id === row.id)?.members })));
    } else if (answer.refused) {
      setGroups([]);
      // Nothing stays opened: a group that comes back is read when it is opened again.
      setExpandedGroupId(null);
    }
  }

  async function loadGroupDetails(groupId: string) {
    const request = (membersRequest.current[groupId] ?? 0) + 1;
    membersRequest.current[groupId] = request;
    setMembersFailed((prev) => ({ ...prev, [groupId]: undefined }));
    const answer = await read<Group>(api.get(`/api/groups/${groupId}`));
    if (request !== membersRequest.current[groupId]) return;
    if (answer.ok) {
      setGroups((prev) => prev.map((group) => group.id === groupId ? answer.data : group));
      return;
    }
    setMembersFailed((prev) => ({ ...prev, [groupId]: { refused: answer.refused } }));
    // Members read before stay, unless this person may no longer see them.
    if (answer.refused) setGroups((prev) => prev.map((group) => group.id === groupId ? { ...group, members: undefined } : group));
  }

  async function loadPeople() {
    setPeople('loading');
    const answer = await read<unknown>(api.get('/api/members'));
    if (answer.ok) setMembers(normalizeMembers(answer.data));
    setPeople(answer.ok ? 'ok' : { refused: answer.refused });
  }

  const load = useCallback(async () => {
    setLoading(true);
    await Promise.all([loadGroups(), loadPeople()]);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const expandedGroup = useMemo(
    () => groups.find((group) => group.id === expandedGroupId) ?? null,
    [expandedGroupId, groups],
  );

  const addableMembers = useMemo(() => {
    if (!expandedGroup) return [];
    const existing = new Set((expandedGroup.members ?? []).map((member) => member.user_id));
    return members.filter((member) => !existing.has(member.id));
  }, [expandedGroup, members]);

  const totalMemberships = groups.reduce((sum, group) => sum + (group.member_count ?? group.members?.length ?? 0), 0);

  const handleCreate = async () => {
    if (!name.trim() || !handle.trim()) return;
    const refusal = groupHandleRefusal(handle);
    if (refusal) return failed('group-create', 'Could not create the group.', refusal);
    setSaving(true);
    try {
      const res = await api.post('/api/groups', {
        name,
        handle: handle.toLowerCase().replace(/[^a-z0-9-]/g, ''),
        description: description.trim() || null,
      });
      if (res.ok) {
        const group = await res.json();
        withdrawToast('group-create');
        setGroups((prev) => [...prev, { ...group, member_count: 0, members: [] }]);
        setName('');
        setHandle('');
        setDescription('');
        setCreating(false);
        setExpandedGroupId(group.id);
        await loadGroupDetails(group.id);
      } else {
        failed('group-create', 'Could not create the group.', (await res.json().catch(() => null))?.error ?? 'Try again.');
      }
    } catch {
      failed('group-create', 'Could not create the group.', 'Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setGroupToDelete(null);
    const deleted = await send(api.delete(`/api/groups/${id}`));
    if (deleted.ok) {
      withdrawToast(`group-delete:${id}`);
      setGroups((prev) => prev.filter((group) => group.id !== id));
      if (expandedGroupId === id) setExpandedGroupId(null);
    } else {
      failed(`group-delete:${id}`, 'Could not delete the group.', deleted.reason);
    }
  };

  const handleEdit = async (id: string, changes: object): Promise<string | null> => {
    const saved = await read<Group>(api.patch(`/api/groups/${id}`, changes));
    if (!saved.ok) return saved.reason;
    // The answer is the group alone: its members and their number stay.
    setGroups((prev) => prev.map((group) => group.id === id ? { ...group, ...saved.data } : group));
    // Another group's form may be open by now.
    setEditingGroupId((current) => current === id ? null : current);
    return null;
  };

  const handleExpand = async (groupId: string) => {
    const next = expandedGroupId === groupId ? null : groupId;
    setExpandedGroupId(next);
    if (next) await loadGroupDetails(next);
  };

  /** After a member is added or removed, the list read before is not the truth: read it again. */
  const readMembersAgain = async (groupId: string) => {
    setGroups((prev) => prev.map((group) => group.id === groupId ? { ...group, members: undefined } : group));
    await loadGroupDetails(groupId);
    await loadGroups();
  };

  const handleAddMember = async (groupId: string, userId: string) => {
    if (!userId) return;
    const added = await send(api.post(`/api/groups/${groupId}/members`, { user_ids: [userId] }));
    if (!added.ok) failed(`group-member:${groupId}:${userId}`, 'Could not add the member.', added.reason);
    else {
      withdrawToast(`group-member:${groupId}:${userId}`);
      setMemberPicker((prev) => ({ ...prev, [groupId]: '' }));
    }
    await readMembersAgain(groupId);
  };

  const handleRemoveMember = async (groupId: string, userId: string) => {
    const removed = await send(api.delete(`/api/groups/${groupId}/members/${userId}`));
    if (!removed.ok) failed(`group-member:${groupId}:${userId}`, 'Could not remove the member.', removed.reason);
    else withdrawToast(`group-member:${groupId}:${userId}`);
    await readMembersAgain(groupId);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[860px] p-4 sm:p-6">
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Mention groups</h1>
            <p className="mt-0.5 text-[0.8125rem] text-[var(--on-surface-variant)]">
              Notify the same coworkers with one reusable @mention. Mention groups never grant access to private spaces.
            </p>
          </div>
          <button
            onClick={() => setCreating(true)}
            className="deft-btn deft-btn-primary self-start sm:self-auto"
          >
            <Plus size={14} strokeWidth={2} /> Create
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2 mb-5">
          <GroupStat label="Groups" value={loading || loadFailed ? '—' : groups.length} />
          <GroupStat label="Memberships" value={loading || loadFailed ? '—' : totalMemberships} />
        </div>

        {creating && (
          <div className="deft-soft-card mb-4 p-4">
            <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
              <input
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
                }}
                placeholder="Group name"
                className="deft-input"
              />
              <input
                value={handle}
                onChange={(event) => setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                placeholder="handle"
                className="deft-input font-mono"
              />
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What this group is for"
                className="deft-input sm:col-span-2"
              />
            </div>
            <div className="mt-3 flex gap-2">
              <button
                onClick={handleCreate}
                disabled={saving}
                className="deft-btn deft-btn-primary"
              >
                <Check size={13} strokeWidth={2} /> Create group
              </button>
              <button
                onClick={() => setCreating(false)}
                className="deft-btn deft-btn-ghost"
              >
                <X size={13} strokeWidth={2} /> Cancel
              </button>
            </div>
          </div>
        )}

        {loadFailed && (
          <LoadFailed what="mention groups" refused={loadFailed.refused} onRetry={() => void load()} className="mb-3" />
        )}

        <div className="space-y-3">
          {groups.map((group) => {
            const expanded = expandedGroupId === group.id;
            // Someone chosen from a list read before is offered, and sent, only while they can still be added.
            const choice = expanded && addableMembers.some((member) => member.id === memberPicker[group.id]) ? memberPicker[group.id]! : '';
            return (
              <div key={group.id} className="deft-soft-card">
                <div className="flex items-center gap-3 p-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]">
                    <Users size={16} strokeWidth={1.5} />
                  </div>
                  <button onClick={() => handleExpand(group.id)} className="min-w-0 flex-1 text-left">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[0.8125rem] font-medium text-[var(--on-surface)] [overflow-wrap:anywhere]">{group.name}</span>
                      <span className="min-w-0 text-[0.6875rem] font-mono text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">@{group.handle}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[0.6875rem] text-[var(--on-surface-variant)]">
                      {group.member_count ?? group.members?.length ?? 0} {(group.member_count ?? group.members?.length) === 1 ? 'member' : 'members'}{group.description ? ` - ${group.description}` : ''}
                    </div>
                  </button>
                  <button onClick={() => setEditingGroupId(editingGroupId === group.id ? null : group.id)} aria-expanded={editingGroupId === group.id} className="deft-icon-button" aria-label={`Edit ${group.name}`}>
                    <Pencil size={14} strokeWidth={1.5} />
                  </button>
                  <button onClick={() => setGroupToDelete(group)} className="deft-icon-button" aria-label={`Delete ${group.name}`}>
                    <Trash2 size={14} strokeWidth={1.5} />
                  </button>
                </div>

                {editingGroupId === group.id && (
                  <div className="border-t border-[var(--ghost-border)] p-3">
                    <NamingForm
                      label={`Edit ${group.name}`}
                      initial={group}
                      refuseHandle={groupHandleRefusal}
                      handleNote={`@${group.handle} will no longer notify this group.`}
                      onSave={(changes) => handleEdit(group.id, changes)}
                      onCancel={() => setEditingGroupId(null)}
                    />
                  </div>
                )}

                {expanded && (
                  <div className="border-t border-[var(--ghost-border)] p-3">
                    {membersFailed[group.id] && (
                      <LoadFailed what="the members" refused={membersFailed[group.id]!.refused} onRetry={() => void loadGroupDetails(group.id)} className="mb-3" />
                    )}
                    {typeof people === 'object' && (
                      <LoadFailed what="people" refused={people.refused} onRetry={() => void loadPeople()} className="mb-3" />
                    )}
                    <div className="mb-3 flex flex-col gap-2 sm:flex-row">
                      <select
                        aria-label="Add a member"
                        disabled={!group.members || people !== 'ok'}
                        value={choice}
                        onChange={(event) => setMemberPicker((prev) => ({ ...prev, [group.id]: event.target.value }))}
                        className="deft-input min-w-0 flex-1"
                      >
                        <option value="">{people === 'loading' ? 'Loading people...' : people === 'ok' ? 'Add a member' : 'People not loaded'}</option>
                        {addableMembers.map((member) => (
                          <option key={member.id} value={member.id}>{member.name} - {member.email}</option>
                        ))}
                      </select>
                      <button
                        onClick={() => handleAddMember(group.id, choice)}
                        disabled={!group.members || people !== 'ok' || !choice}
                        className="deft-btn deft-btn-secondary"
                      >
                        <Plus size={13} strokeWidth={2} /> Add
                      </button>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {(group.members ?? []).map((member) => (
                        <div key={member.user_id} className="inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--outline-variant)] px-2 py-1 text-[var(--on-surface)]">
                          <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind ?? members.find((person) => person.id === member.user_id)?.kind} size={24} />
                          <span className="max-w-[180px] truncate text-[0.75rem]" title={member.name}>{member.name}</span>
                          <button onClick={() => handleRemoveMember(group.id, member.user_id)} className="deft-icon-button" aria-label={`Remove ${member.name}`}>
                            <X size={12} strokeWidth={2} />
                          </button>
                        </div>
                      ))}
                      {group.members?.length === 0 && (
                        <span className="text-[0.75rem] text-[var(--on-surface-variant)]">No members yet.</span>
                      )}
                      {!group.members && !membersFailed[group.id] && (
                        <span role="status" className="text-[0.75rem] text-[var(--on-surface-variant)]">Loading members…</span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {loading && (
            <p role="status" className="py-8 text-center text-[13px] text-[var(--on-surface-variant)]">Loading mention groups…</p>
          )}
          {!loading && !loadFailed && groups.length === 0 && !creating && (
            <div className="deft-soft-card">
              <EmptyState
                icon={<AtSign size={18} />}
                title="No mention groups yet."
                description="Create a group when the same people are repeatedly mentioned together."
              />
            </div>
          )}
        </div>
        {groupToDelete && (
          <ConfirmDialog
            danger
            title="Delete mention group?"
            message={`"${groupToDelete.name}" (@${groupToDelete.handle}) will be deleted, and mentioning it will no longer notify anyone.`}
            confirmLabel="Delete group"
            onCancel={() => setGroupToDelete(null)}
            onConfirm={() => void handleDelete(groupToDelete.id)}
          />
        )}
      </div>
    </div>
  );
}

function GroupStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="deft-soft-card px-3 py-3">
      <p className="text-[20px] font-semibold tabular-nums text-[var(--on-surface)]">{value}</p>
      <p className="text-[11px] mt-0.5 text-[var(--on-surface-variant)]">{label}</p>
    </div>
  );
}
