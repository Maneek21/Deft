'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { FolderOpen, HardDrive, Lock, Plus, Star } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { driveLabel, drivesIndexSections, type DriveListItem } from '@/lib/drive-tree';
import { consumeDriveDeleteLanding, fetchJson, WITHOUT_MANAGER_KEY } from '@/lib/drive-actions';
import { DRIVES, ROLE_LABEL, type Role } from '@/lib/document-copy';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { Callout } from '@/components/controls/callout';
import { useDrives } from '@/components/drive/drive-sidebar';
import { NewDriveDialog } from '@/components/drive/new-drive-dialog';
import { StarButton, useDriveFavorites, type DriveFavorites } from '@/components/drive/drive-favorites';
import { HomeItemTable, HomeItemTableSkeleton, HomeLoadError, ItemIcon, drivesById, useStarStatus } from '@/components/drive/drive-home-list';
import { useDriveFilesCapabilities } from '@/components/drive/drive-upload';
import { MenuSelect } from '@/components/controls/menu-select';
import {
  FAVORITES_STRIP_LIMIT, RECENT_DOCUMENTS_KEY, RECENT_FILES_KEY, filterItems, itemLocation, mergeRecent,
  type HomeDocumentDto, type HomeFileDto, type HomeFilter,
} from '@/lib/drive-home';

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
        className="deft-soft-card flex min-h-16 min-w-0 items-center gap-3 px-3 py-2"
        style={{ color: 'var(--on-surface)' }}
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
            <span className="deft-chip shrink-0">{KIND_LABEL[drive.kind]}</span>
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
      <h2 className="deft-section-title" style={{ color: 'var(--on-surface)' }}>{title}</h2>
      {/* grid-cols-1 is minmax(0, 1fr): an implicit auto column grows to a long name's unwrapped width (CI: 585 px at 390). */}
      <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {drives.map((drive) => <DriveCard key={drive.id} drive={drive} />)}
      </ul>
    </section>
  );
}

const sectionTitle = 'deft-section-title';

const FILTER_OPTIONS: ReadonlyArray<{ value: HomeFilter; label: string }> = [
  { value: 'all', label: 'All types' }, { value: 'documents', label: 'Documents' }, { value: 'files', label: 'Files' },
];

/** ★ Favourites: the newest stars as cards, with "See all" past FAVORITES_STRIP_LIMIT (Wireframe 01). */
function FavoritesStrip({ favorites, drives }: { favorites: DriveFavorites; drives: ReadonlyMap<string, DriveListItem> }) {
  const { status, toggle } = useStarStatus(favorites);
  const shown = favorites.items.slice(0, FAVORITES_STRIP_LIMIT);
  return (
    <section aria-label="Favourites" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className={`${sectionTitle} flex items-center gap-1.5`} style={{ color: 'var(--on-surface)' }}>
          <Star size={15} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--warning)' }} /> Favourites
        </h2>
        {favorites.items.length > FAVORITES_STRIP_LIMIT && (
          <Link href="/drive/favorites" className="deft-btn deft-btn-ghost deft-btn-sm" style={{ color: 'var(--primary)' }}>
            {`See all ${favorites.items.length}`}
          </Link>
        )}
      </div>
      {favorites.failed ? (
        <HomeLoadError text="Couldn’t load your favourites." onRetry={favorites.retry} />
      ) : !favorites.ready ? (
        <ul aria-busy="true" aria-label="Loading" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1].map((i) => <li key={i} className="skeleton h-16 rounded-xl" />)}
        </ul>
      ) : shown.length === 0 ? (
        <p className="text-[0.875rem]" style={{ color: 'var(--on-surface-variant)' }}>Star a document or file and it shows up here.</p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {shown.map((item) => (
            <li key={`${item.kind}:${item.id}`} className="relative min-w-0">
              <Link
                href={item.href}
                data-favorite-card={item.kind}
                className="deft-soft-card flex min-h-16 min-w-0 items-center gap-2 py-2 pl-3 pr-12"
                style={{ color: 'var(--on-surface)' }}
              >
                <ItemIcon item={item} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span title={item.title} className="truncate text-[14px] font-medium leading-5">{item.title}</span>
                  <span className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{`${itemLocation(item, drives)} · ${item.typeLabel}`}</span>
                </span>
              </Link>
              <span className="absolute right-1 top-1/2 -translate-y-1/2">
                <StarButton on={favorites.isStarred(item.kind, item.id)} busy={favorites.isBusy(item.kind, item.id)} name={item.title} onToggle={() => { void toggle(item); }} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {favorites.filesFailed && <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Starred files couldn’t be loaded.</p>}
      <p role="status" aria-live="polite" className="text-[13px] empty:hidden" style={{ color: 'var(--on-surface-variant)' }}>{status}</p>
    </section>
  );
}

/** Recent: the newest edits across documents and files (GET /api/documents/recent and /api/drive-files/recent). */
function RecentSection({ favorites, drives }: { favorites: DriveFavorites; drives: ReadonlyMap<string, DriveListItem> }) {
  const caps = useDriveFilesCapabilities();
  const [filter, setFilter] = useState<HomeFilter>('all');
  const documents = useSWR<{ documents: HomeDocumentDto[] }>(RECENT_DOCUMENTS_KEY, fetchJson, { revalidateOnFocus: true });
  const files = useSWR<{ files: HomeFileDto[] }>(caps.enabled ? RECENT_FILES_KEY : null, fetchJson, { revalidateOnFocus: true });
  const fileRows = caps.enabled ? files.data?.files : undefined;
  const items = useMemo(() => mergeRecent(documents.data?.documents ?? [], fileRows ?? []), [documents.data, fileRows]);
  const shown = filterItems(items, caps.enabled ? filter : 'all');
  const filesPending = caps.enabled && files.data === undefined && files.error === undefined;
  return (
    <section aria-label="Recent" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className={sectionTitle} style={{ color: 'var(--on-surface)' }}>Recent</h2>
        {caps.enabled && (
          <MenuSelect ariaLabel="Type" size="sm" value={filter} options={FILTER_OPTIONS} onChange={setFilter} />
        )}
      </div>
      {documents.data === undefined && documents.error !== undefined ? (
        <HomeLoadError text="Couldn’t load your recent work." onRetry={() => { void documents.mutate(); if (caps.enabled) void files.mutate(); }} />
      ) : documents.data === undefined || filesPending ? (
        <HomeItemTableSkeleton />
      ) : shown.length === 0 ? (
        <p className="text-[0.875rem]" style={{ color: 'var(--on-surface-variant)' }}>
          {items.length === 0 ? 'Documents and files you open or change show up here.' : 'Nothing recent of this type.'}
        </p>
      ) : (
        <HomeItemTable label="Recent" items={shown} drives={drives} favorites={favorites} />
      )}
      {caps.enabled && files.data === undefined && files.error !== undefined && (
        <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Recent files couldn’t be loaded.</p>
      )}
    </section>
  );
}

export default function DrivePage() {
  const { user } = useAuth();
  const isGuest = user?.role === 'guest';
  const canSeeUnmanaged = user?.role === 'owner' || user?.role === 'admin';
  const { data, error, isLoading, mutate } = useDrives();
  const favorites = useDriveFavorites();
  const drives = useMemo(() => drivesById(data?.drives), [data?.drives]);
  // Owners and admins only: members and guests never request the list (design 3.1; the list itself is in Settings → Drives).
  const unmanaged = useSWR<{ drives: WithoutManager[] }>(canSeeUnmanaged ? WITHOUT_MANAGER_KEY : null, fetchJson);
  const [creating, setCreating] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!consumeDriveDeleteLanding('/drive')) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const heading = containerRef.current?.querySelector<HTMLElement>('h1');
    if (!heading) return;
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
  }, []);
  const { yours, other } = drivesIndexSections(data?.drives ?? []);
  // Nothing shows for 0 or on error.
  const unmanagedList = canSeeUnmanaged && !unmanaged.error ? unmanaged.data?.drives : undefined;
  const unmanagedCount = Array.isArray(unmanagedList) ? unmanagedList.length : 0;

  return (
    <div ref={containerRef} className="flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1120px] pt-4 md:px-4 md:pt-6">
        <PageHeader
          title={DRIVES}
          note="Your favourites, recent work and every drive you can open."
          actions={!isGuest ? (
            <button type="button" onClick={() => setCreating(true)} className="deft-btn deft-btn-primary">
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" /> New drive
            </button>
          ) : undefined}
        />
        <div className="flex flex-col gap-6 px-4 pb-8 pt-2">
          {unmanagedCount >= 1 && (
            <Callout tone="warn">
              {unmanagedCount} private drive{unmanagedCount === 1 ? '' : 's'} {unmanagedCount === 1 ? 'has' : 'have'} no manager.{' '}
              <Link href="/settings/drives" className="font-medium underline" style={{ color: 'var(--primary)' }}>Review in Settings</Link>
            </Callout>
          )}
          <FavoritesStrip favorites={favorites} drives={drives} />
          <RecentSection favorites={favorites} drives={drives} />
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
