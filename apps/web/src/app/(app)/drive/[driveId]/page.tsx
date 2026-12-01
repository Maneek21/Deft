'use client';

// One drive as a file browser (plan U9a, design 3.1): a header with who can
// open the drive and the caller's role, then Documents, Trash and Members as
// tabs kept in ?tab=. A tab the viewer may not see is never shown and its
// request never fires; a deep link to one shows Documents and drops the param.

import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { FolderPlus, HardDrive, Lock, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import {
  driveKey, driveMembersKey, driveTrashKey, driveTreeKey, driveWrite, fetchJson, isNoAccess, pageAccess, useRefreshDrive, type MemberRole,
} from '@/lib/drive-actions';
import { formatRelative } from '@/lib/time';
import { ROLE_LABEL } from '@/lib/document-copy';
import { namesWithDefty } from '@/lib/collab-people';
import { allowedDriveTab, buildDriveTree, driveAccessLine, driveLabel, searchDriveTree, type DriveSort, type DriveTab } from '@/lib/drive-tree';
import { EmptyState } from '@/components/empty-state';
import { TabStrip } from '@/components/tab-strip';
import { MenuSelect } from '@/components/controls/menu-select';
import { useDrives, useDriveTree } from '@/components/drive/drive-sidebar';
import { DriveMembersPanel } from '@/components/drive/drive-members-panel';
import { DriveEmptyState, DriveTable, DriveTableSkeleton } from '@/components/drive/drive-table';
import { createDocumentFromTemplate, NewDocumentMenu } from '@/components/documents/new-document-menu';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';

type DriveDetail = { id: string; name: string; icon: string | null; kind: string; role: MemberRole | null };
type TrashItem = { id: string; title: string; icon: string | null; deleted_at: string };

const CONTAINER = 'mx-auto w-full max-w-[1120px] px-4 md:px-8';
const TAB_LABEL: Record<DriveTab, string> = { documents: 'Documents', trash: 'Trash', members: 'Members' };
const SORT_OPTIONS = [
  { value: 'drive', label: 'Drive order' },
  { value: 'name-asc', label: 'Name' },
  { value: 'edited-desc', label: 'Last edited' },
] as const;

function NoAccess({ admin }: { admin: boolean }) {
  return (
    <EmptyState
      icon={<Lock size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />}
      title="You don't have access to this drive"
      description={admin
        ? 'You can\'t open this drive\'s documents. As a workspace admin you can manage who has access.'
        : 'Ask someone with full access to add you.'}
      action={{ label: 'All drives', href: '/drive' }}
    />
  );
}

function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-16">
      <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this drive.</p>
      <button type="button" className="deft-btn deft-btn-secondary" onClick={onRetry}>Try again</button>
    </div>
  );
}

function Tabs({ tabs, current, onSelect }: { tabs: Array<{ id: DriveTab; count?: number }>; current: DriveTab; onSelect: (tab: DriveTab) => void }) {
  // Arrow keys move between tabs; Enter or a click opens one.
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const all = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const at = all.indexOf(event.currentTarget);
    all[(at + (event.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length]?.focus();
  };
  return (
    <TabStrip aria-label="Drive sections" fade={false} className="border-b" style={{ borderColor: 'var(--outline-variant)' }}>
      {tabs.map(({ id, count }) => {
        const selected = id === current;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={`drive-tab-${id}`}
            aria-selected={selected}
            aria-controls={`drive-panel-${id}`}
            tabIndex={selected ? 0 : -1}
            onKeyDown={onKey}
            onClick={() => { if (!selected) onSelect(id); }}
            className="deft-control deft-control-md inline-flex shrink-0 items-center gap-1.5 px-3 text-[13px] font-medium"
            style={{
              color: selected ? 'var(--on-surface)' : 'var(--on-surface-variant)',
              boxShadow: selected ? 'inset 0 -2px 0 var(--primary)' : undefined,
            }}
          >
            {TAB_LABEL[id]}
            {count !== undefined && (
              <span className="rounded-full px-1.5 py-0.5 text-[11px] leading-none" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
                {count}
              </span>
            )}
          </button>
        );
      })}
    </TabStrip>
  );
}

export default function DriveDetailPage() {
  const { driveId } = useParams<{ driveId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, org, sessionCacheScope } = useAuth();
  const { mutate: mutateCache } = useSWRConfig();
  const refreshDrive = useRefreshDrive(driveId);
  const drive = useSWR<{ drive: DriveDetail }>(driveKey(driveId), fetchJson);
  const drives = useDrives();
  const role = drive.data?.drive.role ?? null;
  // A failed re-read after an access change means access is gone: never keep showing cached content.
  const noAccess = drive.error !== undefined && isNoAccess(drive.error);
  // Owners and admins may manage the members of a private drive they can't open (the admin path).
  const adminCanManage = user?.role === 'owner' || user?.role === 'admin';
  const adminPath = noAccess && adminCanManage;
  const { canEdit, canManage } = drive.error ? { canEdit: false, canManage: false } : pageAccess(role);
  const requested = searchParams.get('tab');
  const tab = allowedDriveTab(requested, { canEdit, canManage, adminPath });
  // The role is known: a forbidden tab can be told from one still loading.
  const settled = (drive.data !== undefined && !drive.error) || adminPath;

  const tree = useDriveTree(drive.data && !drive.error ? driveId : null);
  const trash = useSWR<{ items: TrashItem[] }>(canEdit ? driveTrashKey(driveId) : null, fetchJson);
  // The members tab's count reads what its panel loaded and never fetches itself: the
  // members request fires only from the panel, which mounts only while the tab is shown.
  const membersAllowed = canManage || adminPath;
  const members = useSWR<{ members: unknown[] }>(membersAllowed ? driveMembersKey(driveId) : null, null);
  const people = useSWR<Array<{ id: string; name: string | null }>>(tree.data ? membersKey(sessionCacheScope) : null, fetchScopedJson, { revalidateOnFocus: false });
  const deftyUserId = org?.defty_user_id ?? null;
  const names = useMemo(() => namesWithDefty(new Map((Array.isArray(people.data) ? people.data : [])
    .filter((m) => typeof m.name === 'string' && m.name.trim()).map((m) => [m.id, m.name!] as const)), deftyUserId), [people.data, deftyUserId]);

  const [folderName, setFolderName] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useState<DriveSort>('drive');
  const [query, setQuery] = useState('');
  const nodes = useMemo(() => (tree.data ? buildDriveTree(tree.data) : []), [tree.data]);

  // No access: what was cached for this drive leaves the cache (the admin path keeps its members list).
  useEffect(() => {
    if (!noAccess) return;
    void mutateCache(driveTreeKey(driveId), undefined, { revalidate: false });
    void mutateCache(driveTrashKey(driveId), undefined, { revalidate: false });
    if (user && !adminCanManage) void mutateCache(driveMembersKey(driveId), undefined, { revalidate: false });
  }, [noAccess, user, adminCanManage, driveId, mutateCache]);

  // A deep link to a tab the viewer may not see shows Documents; the param is dropped (replace, not push).
  const base = `/drive/${encodeURIComponent(driveId)}`;
  useEffect(() => {
    if (settled && requested !== null && requested !== tab) router.replace(base);
  }, [settled, requested, tab, base, router]);
  // A tab the person picks is a navigation: Back returns to the one before.
  const selectTab = (next: DriveTab) => router.push(next === 'documents' ? base : `${base}?tab=${next}`);

  const run = async (write: () => Promise<{ ok: boolean; message?: string }>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const outcome = await write();
    if (!outcome.ok) setMessage(outcome.message ?? 'Something went wrong');
    setBusy(false);
  };

  // A new document, blank or from a template (M9's gallery), opens once it exists.
  const openCreated = async (id: string) => {
    await refreshDrive();
    router.push(`/d/${id}`);
  };
  const newBlankDocument = () => run(async () => {
    const outcome = await createDocumentFromTemplate(api, driveId, null);
    if (outcome.ok) await openCreated(outcome.id);
    return outcome;
  });

  const newFolder = (event: React.FormEvent) => {
    event.preventDefault();
    const name = folderName?.trim();
    if (!name) return;
    void run(async () => {
      const outcome = await driveWrite(() => api.post('/api/doc-folders', { drive_id: driveId, name }), 'Could not create the folder');
      if (outcome.ok) { setFolderName(null); await refreshDrive(); }
      return outcome;
    });
  };

  const restore = (id: string) => run(async () => {
    const outcome = await driveWrite(() => api.post(`/api/documents/${id}/restore`), 'Could not restore that document');
    await refreshDrive();
    return outcome;
  });

  const listed = drives.data?.drives.find((d) => d.id === driveId);

  if (drive.error && !adminPath) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className={CONTAINER}>
          {noAccess ? <NoAccess admin={false} /> : <LoadError onRetry={() => { void drive.mutate(); }} />}
        </div>
      </div>
    );
  }
  if (!drive.data && !adminPath) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className={`${CONTAINER} pt-8`}><DriveTableSkeleton /></div>
      </div>
    );
  }

  // A personal drive is stored as "My drive": say whose it is once the list has said so.
  const title = listed ? driveLabel(listed) : drive.data && drive.data.drive.kind !== 'personal' ? drive.data.drive.name : 'Drive';
  const icon = listed?.icon ?? drive.data?.drive.icon ?? null;
  const accessLine = driveAccessLine(listed, org?.name ?? '');
  const membersCount = members.data && Array.isArray(members.data.members) ? members.data.members.length : undefined;
  const tabs: Array<{ id: DriveTab; count?: number }> = adminPath
    ? [{ id: 'members', count: membersCount }]
    : [
      { id: 'documents' },
      ...(canEdit ? [{ id: 'trash' as const, count: trash.data?.items.length }] : []),
      ...(canManage ? [{ id: 'members' as const, count: membersCount }] : []),
    ];
  const hits = query.trim() ? searchDriveTree(nodes, query) : null;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className={`${CONTAINER} pb-8`}>
        <header className="flex items-start gap-3 pb-4 pt-6 md:pt-8">
          <div aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[20px]" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
            {icon ?? <HardDrive size={20} strokeWidth={1.5} />}
          </div>
          <div className="min-w-0 flex-1">
            <h1 title={title} className="truncate text-[1.5rem] font-semibold leading-tight" style={{ color: 'var(--on-surface)' }}>{title}</h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              {accessLine && <span className="min-w-0 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{accessLine}</span>}
              {role && !adminPath && <span className="deft-pill">You: {ROLE_LABEL[role]}</span>}
            </div>
          </div>
          {canEdit && (
            <div className="flex shrink-0 items-start gap-2">
              <button
                type="button"
                aria-label="New folder"
                disabled={busy}
                onClick={() => setFolderName(folderName === null ? '' : null)}
                className="deft-btn deft-btn-secondary"
              >
                <FolderPlus size={14} strokeWidth={1.5} aria-hidden="true" /><span className="hidden md:inline">New folder</span>
              </button>
              <NewDocumentMenu driveId={driveId} scope={sessionCacheScope} disabled={busy} onCreated={openCreated} />
            </div>
          )}
        </header>
        {adminPath && <NoAccess admin />}
        <Tabs tabs={tabs} current={tab} onSelect={selectTab} />
        <div role="tabpanel" id={`drive-panel-${tab}`} aria-labelledby={`drive-tab-${tab}`} className="flex flex-col gap-4 pt-3">
          {message && <p role="alert" className="text-[13px]" style={{ color: 'var(--danger)' }}>{message}</p>}
          {tab === 'documents' && (
            <>
              {folderName !== null && (
                <form onSubmit={newFolder} className="flex gap-2">
                  <input
                    value={folderName}
                    onChange={(e) => setFolderName(e.target.value)}
                    placeholder="Folder name"
                    aria-label="Folder name"
                    maxLength={200}
                    autoFocus
                    className="deft-control deft-control-md min-w-0 flex-1 rounded-[10px] border px-3 text-[13px]"
                    style={{ background: 'var(--surface-container-low)', borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
                  />
                  <button type="submit" disabled={busy || !folderName.trim()} className="deft-btn deft-btn-secondary">Create</button>
                </form>
              )}
              {tree.error ? (
                <LoadError onRetry={() => { void tree.mutate(); }} />
              ) : !tree.data ? (
                <DriveTableSkeleton />
              ) : nodes.length === 0 ? (
                <DriveEmptyState canEdit={canEdit} onNewDocument={canEdit ? () => { void newBlankDocument(); } : undefined} />
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                      <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--outline)' }} />
                      <input
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); } }}
                        aria-label="Search this drive"
                        placeholder="Search this drive"
                        className="deft-control deft-control-md w-full rounded-[10px] border pl-9 pr-11 text-[13px]"
                        style={{ background: 'var(--surface-container-low)', borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
                      />
                      {query && (
                        <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="deft-icon-button absolute right-0 top-1/2 -translate-y-1/2">
                          <X size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <div className="md:hidden">
                      <MenuSelect ariaLabel="Sort" value={sort === 'name-desc' ? 'name-asc' : sort} options={SORT_OPTIONS} onChange={(value) => setSort(value)} />
                    </div>
                  </div>
                  {hits && hits.length === 0 ? (
                    <div className="flex flex-col items-center gap-3 py-16">
                      <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No documents match “{query.trim()}”.</p>
                      <button type="button" className="deft-btn deft-btn-secondary" onClick={() => setQuery('')}>Clear search</button>
                    </div>
                  ) : (
                    <DriveTable title={title} nodes={nodes} names={names} canEdit={canEdit} sort={sort} onSort={setSort} query={query} />
                  )}
                </>
              )}
            </>
          )}
          {tab === 'trash' && (
            <section aria-label="Trash" className="flex flex-col gap-2">
              <h2 className="text-[0.9375rem] font-semibold" style={{ color: 'var(--on-surface)' }}>Trash</h2>
              {trash.error ? (
                <p role="alert" className="text-[0.8125rem]" style={{ color: 'var(--on-surface-variant)' }}>Could not load the trash.</p>
              ) : !trash.data ? (
                <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Loading...</p>
              ) : trash.data.items.length === 0 ? (
                <p className="text-[0.8125rem]" style={{ color: 'var(--outline)' }}>Deleted documents stay here for 30 days.</p>
              ) : (
                <ul className="flex flex-col">
                  {trash.data.items.map((item) => (
                    <li key={item.id} className="flex items-center gap-2 min-h-[40px] text-[0.875rem]" style={{ color: 'var(--on-surface)' }}>
                      <span className="flex-1 truncate">{item.title || 'Untitled'}</span>
                      <span className="text-[0.75rem]" style={{ color: 'var(--outline)' }}>{formatRelative(item.deleted_at)}</span>
                      <button type="button" disabled={busy} onClick={() => { void restore(item.id); }} className="px-2 py-1 rounded-md text-[0.8125rem] disabled:opacity-50" style={{ color: 'var(--primary)' }}>
                        Restore
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {tab === 'members' && <DriveMembersPanel driveId={driveId} />}
        </div>
      </div>
    </div>
  );
}
