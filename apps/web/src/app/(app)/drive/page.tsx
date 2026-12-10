'use client';

import { useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { FolderOpen, HardDrive, Lock, Plus } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { driveLabel, drivesIndexSections, type DriveListItem } from '@/lib/drive-tree';
import { fetchJson, WITHOUT_MANAGER_KEY } from '@/lib/drive-actions';
import { DRIVES, ROLE_LABEL, type Role } from '@/lib/document-copy';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { Callout } from '@/components/controls/callout';
import { useDrives } from '@/components/drive/drive-sidebar';
import { NewDriveDialog } from '@/components/drive/new-drive-dialog';

type WithoutManager = { id: string; name: string; icon: string | null; member_count: number; created_at: string };

const KIND_LABEL: Record<DriveListItem['kind'], string> = { open: 'Open', private: 'Private', personal: 'Personal' };

function accessText(drive: DriveListItem): string {
  if (drive.kind !== 'open') return 'Members only';
  const role = drive.default_role ? ROLE_LABEL[drive.default_role as Role] : undefined;
  return role ? `Everyone · ${role}` : 'Everyone';
}

function DriveCard({ drive }: { drive: DriveListItem }) {
  const label = driveLabel(drive);
  const KindIcon = drive.kind === 'private' ? Lock : drive.kind === 'personal' ? HardDrive : FolderOpen;
  return (
    <li className="min-w-0">
      <Link
        href={`/drive/${drive.id}`}
        data-drive-card=""
        className="flex min-h-16 min-w-0 items-center gap-3 rounded-xl border px-3 py-2 hover:bg-[var(--bg-hover)]"
        style={{ background: 'var(--surface-container)', borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
      >
        <span
          aria-hidden="true"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[16px] leading-none"
          style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
        >
          {drive.icon ?? <KindIcon size={16} strokeWidth={1.5} />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            {/* Polish3 P17: on a phone a long name gets two lines before it is cut short; one line from md. */}
            <span title={label} data-drive-name="" className="line-clamp-2 text-[14px] font-medium leading-5 [overflow-wrap:anywhere] md:block md:truncate">{label}</span>
            <span
              className="shrink-0 rounded-full border px-2 py-px text-[11px] font-medium"
              style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface-variant)' }}
            >
              {KIND_LABEL[drive.kind]}
            </span>
          </span>
          <span className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{accessText(drive)}</span>
        </span>
        {/* Polish3 P17: your access only when it is less than full (most tiles are yours in full; repeating it is noise). */}
        {drive.role && drive.role !== 'full' && (
          <span className="shrink-0 text-[12px]" style={{ color: 'var(--outline)' }}>You: {ROLE_LABEL[drive.role]}</span>
        )}
      </Link>
    </li>
  );
}

function DriveSection({ title, drives }: { title: string; drives: DriveListItem[] }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className="text-[0.9375rem] font-semibold" style={{ color: 'var(--on-surface)' }}>{title}</h2>
      {/* grid-cols-1 is minmax(0, 1fr): an implicit auto column grows to a long name's unwrapped width (CI: 585 px at 390). */}
      <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {drives.map((drive) => <DriveCard key={drive.id} drive={drive} />)}
      </ul>
    </section>
  );
}

export default function DrivePage() {
  const { user } = useAuth();
  const isGuest = user?.role === 'guest';
  const canSeeUnmanaged = user?.role === 'owner' || user?.role === 'admin';
  const { data, error, isLoading, mutate } = useDrives();
  // Owners and admins only: members and guests never request the list (design 3.1; the list itself is in Settings → Drives).
  const unmanaged = useSWR<{ drives: WithoutManager[] }>(canSeeUnmanaged ? WITHOUT_MANAGER_KEY : null, fetchJson);
  const [creating, setCreating] = useState(false);
  const { yours, other } = drivesIndexSections(data?.drives ?? []);
  // Nothing shows for 0 or on error.
  const unmanagedList = canSeeUnmanaged && !unmanaged.error ? unmanaged.data?.drives : undefined;
  const unmanagedCount = Array.isArray(unmanagedList) ? unmanagedList.length : 0;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1120px] pt-4 md:px-4 md:pt-6">
        <PageHeader
          title={DRIVES}
          description="Every drive you can open. Each document lives in one drive."
          primary={!isGuest ? (
            <button type="button" onClick={() => setCreating(true)} className="deft-btn deft-btn-primary">
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" /> New drive
            </button>
          ) : undefined}
        />
        <div className="flex flex-col gap-6 px-4 pb-8">
          {unmanagedCount >= 1 && (
            <Callout tone="warn">
              {unmanagedCount} private drive{unmanagedCount === 1 ? '' : 's'} {unmanagedCount === 1 ? 'has' : 'have'} no manager.{' '}
              <Link href="/settings/drives" className="font-medium underline" style={{ color: 'var(--primary)' }}>Review in Settings</Link>
            </Callout>
          )}
          {data?.notes_move_pending ? (
            <p role="status" className="text-[0.875rem]" style={{ color: 'var(--on-surface-variant)' }}>Notes move when the workspace resumes.</p>
          ) : null}
          {error && !data ? (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-[0.875rem]" style={{ color: 'var(--on-surface-variant)' }}>
              <span>Could not load drives.</span>
              <button type="button" className="deft-btn deft-btn-secondary" onClick={() => { void mutate(); }}>Try again</button>
            </div>
          ) : isLoading || !data ? (
            <ul aria-busy="true" aria-label="Loading" className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {[0, 1, 2, 3].map((i) => <li key={i} className="skeleton h-16 rounded-xl" />)}
            </ul>
          ) : yours.length === 0 && other.length === 0 ? (
            isGuest ? (
              <EmptyState icon={<HardDrive size={20} strokeWidth={1.5} />} title="No drives yet" description="Nothing has been shared with you yet." />
            ) : (
              <EmptyState
                icon={<HardDrive size={20} strokeWidth={1.5} />}
                title="No drives yet"
                description="Create a drive to start writing with your team."
                action={{ label: 'New drive', onClick: () => setCreating(true) }}
              />
            )
          ) : (
            <>
              {yours.length > 0 && <DriveSection title="Your drives" drives={yours} />}
              {other.length > 0 && <DriveSection title="Other drives" drives={other} />}
            </>
          )}
        </div>
      </div>
      {creating && <NewDriveDialog onClose={() => setCreating(false)} onCreated={() => { void mutate(); }} />}
    </div>
  );
}
