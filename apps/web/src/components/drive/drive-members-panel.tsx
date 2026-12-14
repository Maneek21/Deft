'use client';

// The Drive page's Members tab (plan U9b, design 3.1). Mounted only for people
// with full access, or an owner or admin on the admin path, so the members
// request never fires for anyone else (rule C4).
// - An add row: the shared PrincipalPicker with excludeSelf={false} (P7: an
//   owner or admin may add themselves to a private drive, spec 5.2), a role
//   and "Add", through the existing POST /api/drives/:id/members.
// - Each row: avatar or #, the name ("(you)" for the caller), and a role
//   MenuSelect whose last item is "Remove from drive". The owner's own row on
//   their personal drive is plain "Owner", with no controls.
// - After any change, success or not, everything is re-read: access may have
//   changed under us (our own included), and stale content must not outlive it.

import { useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import { Hash } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import {
  changeMemberRole, driveMembersKey, driveWrite, fetchJson, removeMember, useRefreshDrive, type MemberRole, type WriteOutcome,
} from '@/lib/drive-actions';
import { REMOVE_FROM_DRIVE, ROLE_DESCRIPTION, ROLE_LABEL } from '@/lib/document-copy';
import { formatRelative } from '@/lib/time';
import { Callout } from '@/components/controls/callout';
import { MenuSelect } from '@/components/controls/menu-select';
import { PersonAvatar } from '@/components/person-avatar';
import { PrincipalPicker, type PrincipalCandidate } from '@/components/documents/principal-picker';
import { fetchScopedJson, membersKey, type SessionScope } from '@/components/documents/document-keys';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';

type Role = MemberRole;
type Member = {
  id: string; principal_type: 'user' | 'space'; principal_id: string; role: Role; is_link: boolean; name: string | null;
};
type AdminChange = {
  id: string; change: string | null; principal_type: string | null; role: string | null; previous_role: string | null; created_at: string;
};
type MembersResponse = { members: Member[]; admin_changes: AdminChange[]; admin_path: boolean };

const ROLE_OPTIONS = (['full', 'edit', 'comment', 'view'] as const).map((value) => ({ value, label: ROLE_LABEL[value], description: ROLE_DESCRIPTION[value] }));

/** Hidden names come back null: show a neutral label, never an id (rule C4). */
const memberLabel = (m: Member) => m.name ?? (m.principal_type === 'space' ? 'A chat' : 'Someone');

function describeChange(change: AdminChange): string {
  const who = change.principal_type === 'space' ? 'a chat' : 'someone';
  const role = change.role ? ROLE_LABEL[change.role as Role]?.toLowerCase() ?? change.role : null;
  if (change.change === 'removed') return `An admin removed ${who} from this drive.`;
  if (change.change === 'added') return `An admin added ${who}${role ? ` (${role})` : ''}.`;
  return `An admin changed access for ${who}${role ? ` to ${role}` : ''}.`;
}

function HashTile() {
  return (
    <span aria-hidden="true" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm"
      style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
      <Hash size={12} />
    </span>
  );
}

/** Members of a drive, for people with full access (or an owner or admin opening the admin path). */
export function DriveMembersPanel({ driveId, selfId, ownDrive, scope, onCount }: {
  driveId: string;
  /** The signed-in person: their row says "(you)". */
  selfId: string | null;
  /** The drive is the caller's own personal drive (the drive list's is_mine): their row is "Owner", with no controls. */
  ownDrive: boolean;
  /** The signed-in session's cache scope, for the picker's people and chats. */
  scope: SessionScope;
  /** Told how many members each load returned (the tab's count). The page holds no hook on the members key. */
  onCount?: (count: number) => void;
}) {
  // The only hook on the members key, so mutate() below really re-reads it.
  const { data, error, mutate } = useSWR<MembersResponse>(driveMembersKey(driveId), fetchJson);
  const count = data && Array.isArray(data.members) ? data.members.length : null;
  useEffect(() => { if (count !== null) onCount?.(count); }, [count, onCount]);
  // The unmanaged list is refreshed only for an owner or admin (drive-actions' driveKeys, rule C4).
  const { user } = useAuth();
  // The workspace's people, for who is an agent: an agent is drawn as a square.
  const people = useSWR<Array<{ id: string; kind?: string }>>(membersKey(scope), fetchScopedJson, { revalidateOnFocus: false });
  const kinds = useMemo(() => new Map((Array.isArray(people.data) ? people.data : []).map((p) => [p.id, p.kind])), [people.data]);
  const deftyUserId = useDeftyUserId();
  const refreshDrive = useRefreshDrive(driveId, { role: user?.role, scope });
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [picked, setPicked] = useState<PrincipalCandidate | null>(null);
  const [newRole, setNewRole] = useState<Role>('edit');

  const run = async (write: () => Promise<WriteOutcome>) => {
    if (pending) return false;
    setPending(true);
    setMessage(null);
    const outcome = await write();
    if (!outcome.ok) setMessage(outcome.message);
    // Success or not, re-read: access may have changed under us (our own included).
    await Promise.allSettled([mutate(), refreshDrive()]);
    setPending(false);
    return outcome.ok;
  };

  const add = async () => {
    if (!picked) return;
    const body = { principal_type: picked.type, principal_id: picked.id, role: newRole };
    const ok = await run(() => driveWrite(() => api.post(driveMembersKey(driveId), body), 'Could not add that member'));
    if (ok) { setPicked(null); setNewRole('edit'); }
  };

  // Whoever already holds a row is never offered again.
  const exclude = useMemo(() => new Set((data?.members ?? []).map((m) => `${m.principal_type}:${m.principal_id}`)), [data]);

  const refusal = message && <Callout tone="error" urgent>{message}</Callout>;

  // The refusal (`message`) and a failed read (`error`) are kept apart, so both can show.
  if (!data) {
    return (
      <section aria-label="Members" className="flex flex-col gap-2">
        {refusal}
        {error
          ? <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Could not load the members.</p>
          : <p className="text-[13px]" style={{ color: 'var(--outline)' }}>Loading members...</p>}
      </section>
    );
  }
  return (
    <section aria-label="Members" className="flex flex-col gap-3">
      <h2 className="deft-section-title" style={{ color: 'var(--on-surface)' }}>Members</h2>
      {(data.admin_path || data.admin_changes.length > 0) && (
        <Callout tone="info">
          <div className="flex flex-col gap-1.5">
            {data.admin_path && (
              <p>You are managing this drive as a workspace admin. You can change who has access, but you can&apos;t open it until you are a member.</p>
            )}
            {data.admin_changes.length > 0 && (
              <ul className="flex flex-col gap-1" style={{ color: 'var(--on-surface-variant)' }}>
                {data.admin_changes.map((change) => (
                  <li key={change.id}>{describeChange(change)} <span style={{ color: 'var(--outline)' }}>{formatRelative(change.created_at)}</span></li>
                ))}
              </ul>
            )}
          </div>
        </Callout>
      )}
      <form
        className="flex flex-col gap-2 md:flex-row md:items-start"
        onSubmit={(event) => { event.preventDefault(); void add(); }}
      >
        <div className="min-w-0 flex-1">
          <PrincipalPicker scope={scope} selfId={selfId} excludeSelf={false} exclude={exclude} picked={picked} onPick={setPicked} />
        </div>
        <div className="flex items-center gap-2">
          <MenuSelect ariaLabel="Role for the new member" value={newRole} options={ROLE_OPTIONS} onChange={setNewRole} disabled={pending} />
          <button type="submit" disabled={pending || !picked} className="deft-btn deft-btn-primary">Add</button>
        </div>
      </form>
      {refusal}
      {error && <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Could not load the members. What you see may be out of date.</p>}
      <ul className="deft-soft-card flex flex-col px-3 py-1">
        {data.members.map((member) => {
          const label = memberLabel(member);
          const isSelf = member.principal_type === 'user' && selfId !== null && member.principal_id === selfId;
          const owner = ownDrive && isSelf;
          return (
            <li key={member.id} className="flex min-h-[44px] min-w-0 items-center gap-2.5 border-b border-[var(--ghost-border)] text-[14px] last:border-b-0" style={{ color: 'var(--on-surface)' }}>
              {member.principal_type === 'space' ? <HashTile /> : (
                <PersonAvatar name={label} size={24} kind={kinds.get(member.principal_id)} isDefty={member.principal_id === deftyUserId} />
              )}
              <span title={label} className="min-w-0 flex-1 truncate">
                {label}{isSelf ? ' (you)' : ''}{member.is_link ? ' (linked chat)' : ''}
              </span>
              {owner ? (
                <span className="shrink-0 px-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Owner</span>
              ) : (
                <MenuSelect
                  ariaLabel={`Role for ${label}`}
                  value={member.role}
                  options={ROLE_OPTIONS}
                  size="sm"
                  variant="flat"
                  disabled={pending}
                  onChange={(role) => { void run(() => changeMemberRole(api, driveId, member.id, role)); }}
                  trailing={{ label: REMOVE_FROM_DRIVE, danger: true, onSelect: () => { void run(() => removeMember(api, driveId, member.id)); } }}
                />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
