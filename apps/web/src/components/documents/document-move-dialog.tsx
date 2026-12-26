'use client';

// Moving a document from its ⋯ menu (spec 5.3; plan Tasks F5 and F12):
// POST /api/documents/:id/move { drive_id, folder_id }. The move needs edit on
// the document and on both drives, so only drives the viewer can edit are
// offered; its sub-pages go with it. Moving into a private drive can take
// access away from people who had it through the old drive. The Drive and
// Folder pickers are the shared MenuSelect (DOCS-UI U13).

import { useMemo, useState } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { driveLabel, type DriveListItem, type FolderDto } from '@/lib/drive-tree';
import { AppDialog } from '@/components/overlay-primitives';
import { MenuSelect } from '@/components/controls/menu-select';
import { driveTreeListKey, drivesListKey, fetchScopedJson, sendWrite, type SessionScope } from './document-keys';

/** The drives a document can move into: ones the viewer can edit that aren't frozen. */
export function moveTargets(drives: DriveListItem[]): DriveListItem[] {
  return drives.filter((drive) => (drive.role === 'edit' || drive.role === 'full') && !drive.frozen);
}

/** Folder paths for a drive's folders, parents first ("Specs / 2026"). */
function folderPaths(folders: FolderDto[]): Array<{ id: string; path: string }> {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const pathOf = (folder: FolderDto): string => {
    const names: string[] = [];
    const seen = new Set<string>();
    let current: FolderDto | undefined = folder;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      names.unshift(current.name);
      current = current.parent_folder_id ? byId.get(current.parent_folder_id) : undefined;
    }
    return names.join(' / ');
  };
  return folders.map((folder) => ({ id: folder.id, path: pathOf(folder) })).sort((a, b) => a.path.localeCompare(b.path));
}

export function DocumentMoveDialog({ documentId, scope, currentDriveId, onMoved, onClose }: {
  documentId: string;
  scope: SessionScope;
  currentDriveId: string;
  /** `linksWorkAgain`: its links for people outside had stopped, and the move made them work again. */
  onMoved: (linksWorkAgain: boolean) => void;
  onClose: () => void;
}) {
  const drives = useSWR<{ drives: DriveListItem[] }>(drivesListKey(scope), fetchScopedJson);
  const targets = useMemo(() => moveTargets(drives.data?.drives ?? []), [drives.data]);
  const [driveId, setDriveId] = useState<string>(currentDriveId);
  const chosen = targets.find((drive) => drive.id === driveId) ?? null;
  const tree = useSWR<{ folders: FolderDto[] }>(chosen ? driveTreeListKey(scope, chosen.id) : null, fetchScopedJson);
  const folders = useMemo(() => folderPaths(tree.data?.folders ?? []), [tree.data]);
  const [folderId, setFolderId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const move = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    setError(null);
    const outcome = await sendWrite<{ links_work_again?: boolean }>(() => api.post(`/api/documents/${encodeURIComponent(documentId)}/move`, {
      drive_id: chosen.id, folder_id: folderId || null, parent_document_id: null,
    }), 'Could not move the document');
    setBusy(false);
    if (!outcome.ok) {
      setError(outcome.refusal.status === 403 ? 'You need edit access to this document and to both drives to move it.' : outcome.refusal.message);
      return;
    }
    onMoved(outcome.body.links_work_again === true);
    onClose();
  };

  const driveOptions = targets.map((drive) => ({ value: drive.id, label: driveLabel(drive) }));
  const folderOptions = [{ value: '', label: 'Top of the drive' }, ...folders.map((folder) => ({ value: folder.id, label: folder.path }))];
  const label = 'flex min-w-0 flex-col gap-1 text-[12px] [&>button]:w-full [&>button]:min-w-0';
  return (
    <AppDialog
      onClose={onClose}
      title="Move document"
      description="Its sub-pages move with it. People who could open it only through the old drive may lose access."
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
          <button type="button" onClick={() => { void move(); }} disabled={busy || !chosen} className="deft-btn deft-btn-primary">
            {busy ? 'Moving…' : 'Move'}
          </button>
        </div>
      )}
    >
      <div className="flex min-w-0 flex-col gap-3">
        {drives.error && !drives.data ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>Could not load your drives.</span>
            <button type="button" onClick={() => { void drives.mutate(); }} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
          </div>
        ) : !drives.data ? (
          <div role="status" aria-label="Loading your drives" className="flex flex-col gap-3">
            <div aria-hidden="true" className="skeleton h-9 w-full" />
            <div aria-hidden="true" className="skeleton h-9 w-full" />
          </div>
        ) : targets.length === 0 ? (
          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>There is no drive you can move this document into.</p>
        ) : (
          <>
            {/* The shared MenuSelect (DOCS-UI U13), not a native select; each is named for its field. */}
            <div className={label} style={{ color: 'var(--on-surface-variant)' }}>
              <span aria-hidden>Drive</span>
              <MenuSelect
                value={chosen ? chosen.id : ''}
                options={driveOptions}
                onChange={(next) => { setDriveId(next); setFolderId(''); }}
                ariaLabel="Drive"
                disabled={busy}
                renderValue={(option) => option?.label ?? 'Choose a drive'}
              />
            </div>
            {chosen && (
              <div className={label} style={{ color: 'var(--on-surface-variant)' }}>
                <span aria-hidden>Folder</span>
                <MenuSelect value={folderId} options={folderOptions} onChange={setFolderId} ariaLabel="Folder" disabled={busy || !tree.data} />
              </div>
            )}
            {chosen && tree.error && !tree.data && (
              <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
                <span className="min-w-0 flex-1 basis-52">Couldn&apos;t load the folders of this drive. You can still move the document to the top of it.</span>
                <button type="button" onClick={() => { void tree.mutate(); }} disabled={tree.isValidating} className="deft-btn deft-btn-secondary deft-btn-sm">
                  {tree.isValidating ? 'Trying…' : 'Try again'}
                </button>
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      </div>
    </AppDialog>
  );
}
