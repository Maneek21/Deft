'use client';

// One drive as a file browser (plan U9a, design 3.1): a header with who can
// open the drive and the caller's role, then Documents, Trash and Members as
// tabs kept in ?tab=. A tab the viewer may not see is never shown and its
// request never fires; a deep link to one shows Documents and drops the param.
// U9b: editors move and delete documents from the row menu and restore them
// from Trash; every write re-reads the drive, and a refusal shows above the
// table. Files in drives (lib/drive-files.ts), while switched on: editors
// upload with the Upload button, by dropping files on the listing or on a
// folder row, or from a folder's "Upload files here"; files list beside the
// documents, and their trash sits under the documents' in Trash.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { FolderPlus, HardDrive, Lock, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import {
  driveKey, driveMembersKey, driveTrashKey, driveTreeKey, driveWrite, fetchJson, isNoAccess, pageAccess, useRefreshDrive, type MemberRole,
} from '@/lib/drive-actions';
import { ROLE_LABEL } from '@/lib/document-copy';
import { namesWithDefty } from '@/lib/collab-people';
import { allowedDriveTab, buildDriveTree, driveAccessLine, driveLabel, searchDriveTree, type DriveSort, type DriveTab } from '@/lib/drive-tree';
import { EmptyState } from '@/components/empty-state';
import { TabStrip } from '@/components/tab-strip';
import { MenuSelect } from '@/components/controls/menu-select';
import { Callout } from '@/components/controls/callout';
import { useDrives, useDriveTree } from '@/components/drive/drive-sidebar';
import { DriveMembersPanel } from '@/components/drive/drive-members-panel';
import { DeleteDocumentDialog, DriveEmptyState, DriveTable, DriveTableSkeleton } from '@/components/drive/drive-table';
import { DriveTrashList, type TrashItem } from '@/components/drive/drive-trash-list';
import { createDocumentFromTemplate, NewDocumentMenu } from '@/components/documents/new-document-menu';
import { DocumentMoveDialog } from '@/components/documents/document-move-dialog';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';
import {
  DriveDropZone, DriveUploadButton, DriveUploadList, droppedFiles, useDriveFilesCapabilities, useDriveUploads,
} from '@/components/drive/drive-upload';
import { DriveFileTrashList } from '@/components/drive/drive-file-trash-list';
import { useDriveFavorites } from '@/components/drive/drive-favorites';
import { DriveFileDeleteDialog, DriveFileMoveDialog } from '@/components/drive/drive-file-dialogs';
import {
  downloadDriveFile, driveFileKey, driveFilesKey, driveFileTrashKey, type DriveFileDto, type DriveFileTrashItem,
} from '@/lib/drive-files';

type DriveDetail = { id: string; name: string; icon: string | null; kind: string; role: MemberRole | null };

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
            // Only the selected tab's panel exists, so only it names one (final review M4).
            aria-controls={selected ? `drive-panel-${id}` : undefined}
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
  const refreshDrive = useRefreshDrive(driveId, { role: user?.role, scope: sessionCacheScope });
  const drive = useSWR<{ drive: DriveDetail }>(driveKey(driveId), fetchJson);
  const drives = useDrives();
  const listed = drives.data?.drives.find((d) => d.id === driveId);
  const role = drive.data?.drive.role ?? null;
  // A failed re-read after an access change means access is gone: never keep showing cached content.
  const noAccess = drive.error !== undefined && isNoAccess(drive.error);
  // A refusal can also mean the drive belongs to another workspace.
  const adminCanManage = listed?.admin_listed === true && (user?.role === 'owner' || user?.role === 'admin');
  const adminPath = noAccess && adminCanManage;
  const { canEdit, canManage } = drive.error ? { canEdit: false, canManage: false } : pageAccess(role);
  const requested = searchParams.get('tab');
  const tab = allowedDriveTab(requested, { canEdit, canManage, adminPath });
  // The role is known: a forbidden tab can be told from one still loading.
  const settled = (drive.data !== undefined && !drive.error) || adminPath;

  const tree = useDriveTree(drive.data && !drive.error ? driveId : null);
  // A refused Trash read (403 or 404) isn't retried: it means access changed, so the drive re-reads instead (below).
  const trash = useSWR<{ items: TrashItem[] }>(canEdit ? driveTrashKey(driveId) : null, fetchJson, { shouldRetryOnError: (err) => !isNoAccess(err) });
  const trashRefused = trash.error !== undefined && isNoAccess(trash.error);
  // The members tab's count is what its panel last loaded, reported up: the members request
  // fires only from the panel, which mounts only while the tab is shown. The page holds no
  // hook on the members key: SWR's mutate(key) revalidates only the first hook on a key, and a
  // fetcher-less one there turned every members re-read after a change into a no-op.
  const membersAllowed = canManage || adminPath;
  const [loadedMembers, setLoadedMembers] = useState<{ driveId: string; count: number } | null>(null);
  const onMembersCount = useCallback((count: number) => setLoadedMembers({ driveId, count }), [driveId]);
  const people = useSWR<Array<{ id: string; name: string | null }>>(tree.data ? membersKey(sessionCacheScope) : null, fetchScopedJson, { revalidateOnFocus: false });
  const deftyUserId = org?.defty_user_id ?? null;
  const names = useMemo(() => namesWithDefty(new Map((Array.isArray(people.data) ? people.data : [])
    .filter((m) => typeof m.name === 'string' && m.name.trim()).map((m) => [m.id, m.name!] as const)), deftyUserId), [people.data, deftyUserId]);

  const [folderName, setFolderName] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useState<DriveSort>('drive');
  const [query, setQuery] = useState('');
  /** The document whose Move or Delete dialog is open, from its row menu. */
  const [moving, setMoving] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  /** The "New document" gallery: the header's "More ways to start" and the empty state's "Start from a template" (U12b). */
  const [galleryOpen, setGalleryOpen] = useState(false);
  // Files in drives: only while switched on (DEFT_DRIVE_FILES_ENABLED); off, no file request ever fires.
  const fileCaps = useDriveFilesCapabilities();
  // Drive Home's Favourites: the row menu stars a document or file; a failed star says so in the page's message.
  const favorites = useDriveFavorites();
  const filesOn = fileCaps.enabled && drive.data !== undefined && !drive.error;
  const driveFiles = useSWR<{ files: DriveFileDto[] }>(filesOn ? driveFilesKey(driveId) : null, fetchJson);
  const fileTrash = useSWR<{ files: DriveFileTrashItem[]; can_delete_forever: boolean }>(
    filesOn && canEdit ? driveFileTrashKey(driveId) : null, fetchJson, { shouldRetryOnError: (err) => !isNoAccess(err) });
  const refreshFiles = useCallback(async () => {
    await Promise.allSettled([mutateCache(driveFilesKey(driveId)), mutateCache(driveFileTrashKey(driveId))]);
  }, [mutateCache, driveId]);
  const uploads = useDriveUploads({ maxBytes: fileCaps.maxBytes, enabled: fileCaps.enabled, onUploaded: () => { void refreshFiles(); } });
  const canUpload = filesOn && canEdit;
  const folderPicker = useRef<HTMLInputElement>(null);
  const [pickFolder, setPickFolder] = useState<string | null>(null);
  /** The file whose Move or Delete dialog is open, from its row menu; and the one asked to be deleted forever, from Trash. */
  const [movingFile, setMovingFile] = useState<DriveFileDto | null>(null);
  const [deletingFile, setDeletingFile] = useState<string | null>(null);
  const [purgingFile, setPurgingFile] = useState<string | null>(null);
  const nodes = useMemo(() => (tree.data ? buildDriveTree({ ...tree.data, files: driveFiles.data?.files ?? [] }) : []), [tree.data, driveFiles.data]);

  // No access: what was cached for this drive leaves the cache (the admin path keeps its members list).
  useEffect(() => {
    if (!noAccess) return;
    void mutateCache(driveTreeKey(driveId), undefined, { revalidate: false });
    void mutateCache(driveTrashKey(driveId), undefined, { revalidate: false });
    if (user && !adminCanManage) void mutateCache(driveMembersKey(driveId), undefined, { revalidate: false });
  }, [noAccess, user, adminCanManage, driveId, mutateCache]);

  // Trash refused (403 or 404) while the drive still said can edit: access changed under us.
  // The list already hides its rows; re-read the drive so the page catches up (the Trash tab
  // goes, or the no-access state shows and the effect above drops the cache).
  const reloadDrive = drive.mutate;
  useEffect(() => {
    if (trashRefused) void reloadDrive();
  }, [trashRefused, trash.error, reloadDrive]);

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

  // Restore and delete re-read the drive whatever the answer: access may have changed under us.
  const restore = (id: string) => run(async () => {
    const outcome = await driveWrite(() => api.post(`/api/documents/${encodeURIComponent(id)}/restore`), 'Could not restore that document');
    await refreshDrive();
    return outcome;
  });

  const remove = (id: string) => run(async () => {
    const outcome = await driveWrite(() => api.delete(`/api/documents/${encodeURIComponent(id)}`), 'Could not delete the document');
    setDeleting(null);
    await refreshDrive();
    return outcome;
  });

  const fileById = (id: string) => driveFiles.data?.files.find((f) => f.id === id) ?? null;
  const uploadTo = (folderId: string | null, files: File[]) => uploads.add(files, { driveId, folderId });
  const dropInto = (folderId: string, transfer: DataTransfer) => {
    const { files, folders } = droppedFiles(transfer);
    if (folders > 0) setMessage('Folders can’t be uploaded yet. Drop the files inside them instead.');
    if (files.length > 0) uploadTo(folderId, files);
  };
  const downloadFile = (id: string) => {
    const file = fileById(id);
    if (!file) return;
    void downloadDriveFile(file.id, file.name).catch((error: unknown) => {
      setMessage(error instanceof Error ? error.message : 'Could not download the file.');
    });
  };
  const moveFile = (target: { driveId: string; folderId: string | null }) => run(async () => {
    const file = movingFile;
    if (!file) return { ok: true };
    const outcome = await driveWrite(() => api.patch(driveFileKey(file.id), { drive_id: target.driveId, folder_id: target.folderId }),
      'Could not move the file');
    if (outcome.ok) setMovingFile(null);
    await refreshFiles();
    if (target.driveId !== driveId) void mutateCache(driveFilesKey(target.driveId));
    return outcome;
  });
  const trashFile = (id: string) => run(async () => {
    const outcome = await driveWrite(() => api.delete(driveFileKey(id)), 'Could not delete the file');
    setDeletingFile(null);
    await refreshFiles();
    return outcome;
  });
  const restoreFile = (id: string) => run(async () => {
    const outcome = await driveWrite(() => api.post(`${driveFileKey(id)}/restore`), 'Could not restore that file');
    await refreshFiles();
    return outcome;
  });
  const purgeFile = (id: string) => run(async () => {
    const outcome = await driveWrite(() => api.delete(`${driveFileKey(id)}/permanent`), 'Could not delete the file');
    setPurgingFile(null);
    await refreshFiles();
    return outcome;
  });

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
  const membersCount = membersAllowed && loadedMembers?.driveId === driveId ? loadedMembers.count : undefined;
  const tabs: Array<{ id: DriveTab; count?: number }> = adminPath
    ? [{ id: 'members', count: membersCount }]
    : [
      { id: 'documents' },
      ...(canEdit ? [{
        id: 'trash' as const,
        count: trash.error || !trash.data ? undefined : trash.data.items.length + (fileTrash.data && !fileTrash.error ? fileTrash.data.files.length : 0),
      }] : []),
      ...(canManage ? [{ id: 'members' as const, count: membersCount }] : []),
    ];
  const hits = query.trim() ? searchDriveTree(nodes, query) : null;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className={`${CONTAINER} pb-8`}>
        {/* Polish2 D5: a grid, so a phone stacks it (the icon and the name; the access line and role chip at full
            width; the actions as a row) while a desktop keeps one row (the icon, the name over the access line, the
            actions on the right), as before. */}
        <header className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 pb-4 pt-6 md:grid-cols-[auto_minmax(0,1fr)_auto] md:items-start md:gap-y-0 md:pt-8">
          <div aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[20px] md:row-span-2" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
            {icon ?? <HardDrive size={20} strokeWidth={1.5} />}
          </div>
          {/* Polish3 P17: on a phone a long name gets two lines before it is cut short; one line from md, as before. */}
          <h1 title={title} className="line-clamp-2 min-w-0 text-[1.5rem] font-semibold leading-tight [overflow-wrap:anywhere] md:col-start-2 md:row-start-1 md:block md:truncate" style={{ color: 'var(--on-surface)' }}>{title}</h1>
          {(accessLine || (role && !adminPath)) && (
            <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 md:col-span-1 md:col-start-2 md:row-start-2 md:mt-1">
              {accessLine && <span data-access-line="" className="min-w-0 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{accessLine}</span>}
              {/* A static badge, not the interactive .deft-pill (final review M5): no hover, no 44 px touch target. */}
              {role && !adminPath && (
                <span data-role-badge="" className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
                  You: {ROLE_LABEL[role]}
                </span>
              )}
            </div>
          )}
          {canEdit && (
            <div className="col-span-2 flex shrink-0 items-start gap-2 md:col-span-1 md:col-start-3 md:row-span-2 md:row-start-1">
              <button
                type="button"
                aria-label="New folder"
                disabled={busy}
                onClick={() => setFolderName(folderName === null ? '' : null)}
                className="deft-btn deft-btn-secondary"
              >
                <FolderPlus size={14} strokeWidth={1.5} aria-hidden="true" /><span className="hidden md:inline">New folder</span>
              </button>
              {canUpload && <DriveUploadButton compact disabled={busy} onFiles={(files) => uploadTo(null, files)} />}
              <NewDocumentMenu
                driveId={driveId} scope={sessionCacheScope} disabled={busy} onCreated={openCreated}
                galleryOpen={galleryOpen} onGalleryOpenChange={setGalleryOpen}
              />
            </div>
          )}
        </header>
        {adminPath && <NoAccess admin />}
        <Tabs tabs={tabs} current={tab} onSelect={selectTab} />
        <div role="tabpanel" id={`drive-panel-${tab}`} aria-labelledby={`drive-tab-${tab}`} className="flex flex-col gap-4 pt-3">
          {message && <Callout tone="error" urgent onClose={() => setMessage(null)}>{message}</Callout>}
          {tab === 'documents' && (
            <DriveDropZone
              enabled={canUpload}
              onFiles={(files) => uploadTo(null, files)}
              onFolders={() => setMessage('Folders can’t be uploaded yet. Drop the files inside them instead.')}
            >
              <div className="flex flex-col gap-4">
              <DriveUploadList items={uploads.items} onCancel={uploads.cancel} onDismiss={uploads.dismissFinished} />
              {fileCaps.failed && drive.data !== undefined && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
                  <span>Couldn&apos;t check for files in this drive.</span>
                  <button type="button" className="deft-btn deft-btn-ghost" onClick={fileCaps.retry}>Check for files again</button>
                </div>
              )}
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
              {tree.error || (filesOn && driveFiles.error) ? (
                <LoadError onRetry={() => { void tree.mutate(); if (filesOn) void driveFiles.mutate(); }} />
              ) : !tree.data || (filesOn && !driveFiles.data) ? (
                <DriveTableSkeleton />
              ) : nodes.length === 0 ? (
                <DriveEmptyState
                  canEdit={canEdit}
                  onNewDocument={canEdit ? () => { void newBlankDocument(); } : undefined}
                  onStartFromTemplate={() => setGalleryOpen(true)}
                />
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
                      <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{filesOn ? 'Nothing matches' : 'No documents match'} “{query.trim()}”.</p>
                      <button type="button" className="deft-btn deft-btn-secondary" onClick={() => setQuery('')}>Clear search</button>
                    </div>
                  ) : (
                    <DriveTable
                      title={title} nodes={nodes} names={names} canEdit={canEdit} sort={sort} onSort={setSort} query={query}
                      onMove={canEdit ? setMoving : undefined} onDelete={canEdit ? setDeleting : undefined}
                      onFileDownload={downloadFile}
                      onFileMove={canEdit ? (id) => setMovingFile(fileById(id)) : undefined}
                      onFileDelete={canEdit ? setDeletingFile : undefined}
                      onUploadInto={canUpload ? (folderId) => { setPickFolder(folderId); folderPicker.current?.click(); } : undefined}
                      onDropInto={canUpload ? dropInto : undefined}
                      isStarred={favorites.isStarred}
                      onToggleStar={(kind, id) => { void favorites.toggle(kind, id).then((outcome) => { if (!outcome.ok) setMessage(outcome.message); }); }}
                    />
                  )}
                </>
              )}
              </div>
            </DriveDropZone>
          )}
          {tab === 'trash' && (
            <DriveTrashList
              items={trash.data?.items}
              error={trash.error !== undefined}
              busy={busy}
              onRetry={() => { void trash.mutate(); }}
              onRestore={(id) => { void restore(id); }}
            />
          )}
          {tab === 'trash' && filesOn && (
            <DriveFileTrashList
              items={fileTrash.data?.files}
              error={fileTrash.error !== undefined}
              busy={busy}
              canDeleteForever={fileTrash.data?.can_delete_forever === true}
              onRetry={() => { void fileTrash.mutate(); }}
              onRestore={(id) => { void restoreFile(id); }}
              onDeleteForever={setPurgingFile}
            />
          )}
          {tab === 'members' && (
            <DriveMembersPanel
              driveId={driveId} selfId={user?.id ?? null} ownDrive={listed?.is_mine === true} scope={sessionCacheScope} onCount={onMembersCount}
            />
          )}
        </div>
      </div>
      {moving !== null && canEdit && (
        <DocumentMoveDialog
          documentId={moving}
          scope={sessionCacheScope}
          currentDriveId={driveId}
          onMoved={() => { void refreshDrive(); }}
          onClose={() => setMoving(null)}
        />
      )}
      {deleting !== null && canEdit && (
        <DeleteDocumentDialog busy={busy} onConfirm={() => { void remove(deleting); }} onClose={() => setDeleting(null)} />
      )}
      {movingFile !== null && canEdit && (
        <DriveFileMoveDialog
          fileName={movingFile.name} currentDriveId={movingFile.drive_id} currentFolderId={movingFile.folder_id} busy={busy}
          onMove={(target) => { void moveFile(target); }} onClose={() => setMovingFile(null)}
        />
      )}
      {deletingFile !== null && canEdit && (
        <DriveFileDeleteDialog busy={busy} onConfirm={() => { void trashFile(deletingFile); }} onClose={() => setDeletingFile(null)} />
      )}
      {purgingFile !== null && canEdit && (
        <DriveFileDeleteDialog forever busy={busy} onConfirm={() => { void purgeFile(purgingFile); }} onClose={() => setPurgingFile(null)} />
      )}
      {canUpload && (
        <input
          ref={folderPicker}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            if (files.length > 0) uploadTo(pickFolder, files);
          }}
        />
      )}
    </div>
  );
}
