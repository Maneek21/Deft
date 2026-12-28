'use client';

// Dialogs for a file in a drive (lib/drive-files.ts): moving it to another
// folder or drive, renaming it, and confirming the trash or a delete forever.
// The caller makes the write; these only collect the choice.

import { useMemo, useState, type JSX } from 'react';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { MenuSelect } from '@/components/controls/menu-select';
import { useDrives, useDriveTree } from '@/components/drive/drive-sidebar';
import { driveLabel, type FolderDto } from '@/lib/drive-tree';

/** Why the change was not made, inside the window: it lies over the page's own message. */
const Failure = ({ children }: { children?: string | null }) => (children
  ? <div className="mt-3"><Callout tone="error" urgent>{children}</Callout></div> : null);

/** Folders in tree order, each named with the folders above it ("Specs / 2026"). */
export function folderOptions(folders: FolderDto[]): Array<{ value: string; label: string }> {
  const byParent = new Map<string | null, FolderDto[]>();
  const ids = new Set(folders.map((f) => f.id));
  for (const folder of folders) {
    const parent = folder.parent_folder_id && ids.has(folder.parent_folder_id) ? folder.parent_folder_id : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), folder]);
  }
  const out: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, path: string[]) => {
    const list = [...(byParent.get(parent) ?? [])].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
    for (const folder of list) {
      if (seen.has(folder.id)) continue;
      seen.add(folder.id);
      const label = [...path, folder.name || 'Untitled folder'];
      out.push({ value: folder.id, label: label.join(' / ') });
      walk(folder.id, label);
    }
  };
  walk(null, []);
  return out;
}

const ROOT = '__root__';

/** Move a file: a drive the person can edit, then its root or a folder. */
export function DriveFileMoveDialog({ fileName, currentDriveId, currentFolderId, busy, failure, onMove, onClose }: {
  fileName: string; currentDriveId: string; currentFolderId: string | null; busy: boolean; failure?: string | null;
  onMove: (target: { driveId: string; folderId: string | null }) => void; onClose: () => void;
}): JSX.Element {
  const drives = useDrives();
  const [driveId, setDriveId] = useState(currentDriveId);
  const [folderId, setFolderId] = useState<string>(currentFolderId ?? ROOT);
  const tree = useDriveTree(driveId);
  const driveChoices = useMemo(() => (drives.data?.drives ?? [])
    .filter((d) => (d.role === 'edit' || d.role === 'full') && !d.frozen)
    .map((d) => ({ value: d.id, label: driveLabel(d) })), [drives.data]);
  const folders = useMemo(() => [{ value: ROOT, label: 'Top of the drive' }, ...folderOptions(tree.data?.folders ?? [])], [tree.data]);
  const unchanged = driveId === currentDriveId && (folderId === ROOT ? null : folderId) === currentFolderId;
  return (
    <AppDialog
      onClose={onClose}
      title={`Move “${fileName}”`}
      titleHint={fileName}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
          <button
            type="button"
            disabled={busy || unchanged || !tree.data}
            onClick={() => onMove({ driveId, folderId: folderId === ROOT ? null : folderId })}
            className="deft-btn deft-btn-primary"
          >
            {busy ? 'Moving…' : 'Move'}
          </button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Drive
          {driveChoices.length > 0 ? (
            <MenuSelect ariaLabel="Drive" value={driveId} options={driveChoices}
              onChange={(value) => { setDriveId(value); setFolderId(ROOT); }} />
          ) : <span>Loading drives…</span>}
        </label>
        <label className="flex flex-col gap-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Folder
          {tree.data ? (
            <MenuSelect ariaLabel="Folder" value={folderId} options={folders} onChange={setFolderId} />
          ) : <span>Loading folders…</span>}
        </label>
      </div>
      <Failure>{failure}</Failure>
    </AppDialog>
  );
}

/** Rename a file. The name is checked again by the API (1 to 255 characters; some extensions can't be added). */
export function DriveFileRenameDialog({ name, busy, failure, onRename, onClose }: {
  name: string; busy: boolean; failure?: string | null; onRename: (name: string) => void; onClose: () => void;
}): JSX.Element {
  const [value, setValue] = useState(name);
  const trimmed = value.trim();
  return (
    <AppDialog
      onClose={onClose}
      title="Rename file"
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
          <button type="submit" form="drive-file-rename" disabled={busy || !trimmed || trimmed === name} className="deft-btn deft-btn-primary">
            {busy ? 'Renaming…' : 'Rename'}
          </button>
        </div>
      )}
    >
      <form id="drive-file-rename" onSubmit={(event) => { event.preventDefault(); if (trimmed && trimmed !== name) onRename(trimmed); }}>
        <input
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-label="File name"
          maxLength={255}
          autoFocus
          className="deft-input"
        />
      </form>
      <Failure>{failure}</Failure>
    </AppDialog>
  );
}

/** Confirm moving a file to the trash, or (`forever`) deleting it and all its versions for good. */
export function DriveFileDeleteDialog({ forever = false, name, busy, failure, onConfirm, onClose }: {
  forever?: boolean; /** Named in the question: there is no undo after "forever". */ name?: string;
  busy: boolean; failure?: string | null; onConfirm: () => void; onClose: () => void;
}): JSX.Element {
  return (
    <AppDialog
      onClose={onClose}
      title={forever ? 'Delete this file forever?' : 'Delete this file?'}
      description={forever
        ? `${name ? `“${name}”` : 'The file'} and every version of it are deleted for good. This can’t be undone.`
        : 'It moves to the drive’s trash with all its versions. Someone with edit access can restore it from there for 30 days.'}
      danger
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="button" onClick={onConfirm} disabled={busy} aria-busy={busy} className="deft-btn deft-btn-danger">
            {busy ? 'Deleting…' : forever ? 'Delete forever' : 'Delete'}
          </button>
        </div>
      )}
    >
      <Failure>{failure}</Failure>
    </AppDialog>
  );
}
