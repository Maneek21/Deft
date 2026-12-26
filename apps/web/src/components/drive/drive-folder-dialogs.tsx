'use client';

// Dialogs for a folder in a drive: renaming it, moving it inside its drive and
// deleting it. Moving and deleting first say what is inside, at every depth,
// and what it means for a chat with a folder there (GET
// /api/doc-folders/:id/contents). The caller makes the write.

import { useMemo, useState, type JSX, type ReactNode } from 'react';
import useSWR from 'swr';
import { AppDialog } from '@/components/overlay-primitives';
import { MenuSelect } from '@/components/controls/menu-select';
import { fetchJson } from '@/lib/drive-actions';
import { contentsLine, type FolderContents, type FolderDto } from '@/lib/drive-tree';
import { folderOptions } from './drive-file-dialogs';

type Inside = { contents: FolderContents; chat_folders: { inside: number; in_drive: boolean } };

/** Read anew each time a dialog opens: what is inside may have changed. */
const useInside = (folderId: string) => useSWR<Inside>(`/api/doc-folders/${encodeURIComponent(folderId)}/contents`, fetchJson, { dedupingInterval: 0 });

const TRASH = 'Someone with edit access can restore it from there for 30 days.';
const ROOT = '__root__';

/** What `inside` says once it is read; until then, that it is being read or could not be. */
function InsideNote({ inside, children }: { inside: ReturnType<typeof useInside>; children: (inside: Inside) => ReactNode }): JSX.Element {
  if (inside.data && !inside.isValidating) return <div className="flex flex-col gap-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{children(inside.data)}</div>;
  if (inside.error && !inside.isValidating) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
        <span>Couldn&apos;t look inside the folder.</span>
        <button type="button" onClick={() => { void inside.mutate(); }} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
      </div>
    );
  }
  return <div role="status" aria-label="Looking inside the folder" className="skeleton h-9 w-full" />;
}

/** The folder and every folder under it: none of them can hold it. */
function withFoldersUnder(folders: FolderDto[], folderId: string): Set<string> {
  const out = new Set([folderId]);
  for (let size = 0; size !== out.size;) {
    size = out.size;
    for (const folder of folders) if (folder.parent_folder_id && out.has(folder.parent_folder_id)) out.add(folder.id);
  }
  return out;
}

/** Rename a folder: 1 to 200 characters, as a new folder's name. */
export function FolderRenameDialog({ folder, busy, onRename, onClose }: {
  folder: FolderDto; busy: boolean; onRename: (name: string) => void; onClose: () => void;
}): JSX.Element {
  const [value, setValue] = useState(folder.name);
  const name = value.trim();
  const unchanged = !name || name === folder.name;
  return (
    <AppDialog
      onClose={onClose}
      title="Rename folder"
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
          <button type="submit" form="drive-folder-rename" disabled={busy || unchanged} className="deft-btn deft-btn-primary">{busy ? 'Renaming…' : 'Rename'}</button>
        </div>
      )}
    >
      <form id="drive-folder-rename" onSubmit={(event) => { event.preventDefault(); if (!busy && !unchanged) onRename(name); }}>
        <input value={value} onChange={(event) => setValue(event.target.value)} aria-label="Folder name" maxLength={200} autoFocus className="deft-input" />
      </form>
    </AppDialog>
  );
}

/** Move a folder to the top of its drive or into another folder there. */
export function FolderMoveDialog({ folder, folders, busy, onMove, onClose }: {
  folder: FolderDto; /** The drive's folders. */ folders: FolderDto[]; busy: boolean;
  onMove: (parentFolderId: string | null) => void; onClose: () => void;
}): JSX.Element {
  const inside = useInside(folder.id);
  const current = folder.parent_folder_id ?? ROOT;
  const [target, setTarget] = useState(current);
  const options = useMemo(() => {
    const own = withFoldersUnder(folders, folder.id);
    return [{ value: ROOT, label: 'Top of the drive' }, ...folderOptions(folders).filter((option) => !own.has(option.value))];
  }, [folders, folder.id]);
  return (
    <AppDialog
      onClose={onClose}
      title={`Move “${folder.name}”`}
      titleHint={folder.name}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
          <button type="button" onClick={() => onMove(target === ROOT ? null : target)} className="deft-btn deft-btn-primary"
            disabled={busy || target === current || !inside.data || inside.isValidating}>
            {busy ? 'Moving…' : 'Move'}
          </button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3">
        <InsideNote inside={inside}>
          {({ contents, chat_folders: chats }) => (
            <>
              <p>{contentsLine(contents) ? `Everything in it moves too: ${contentsLine(contents)}.` : 'It is empty.'}</p>
              {chats.in_drive && <p>A chat has a folder in this drive. Moving into or out of it changes who can open what is inside.</p>}
            </>
          )}
        </InsideNote>
        <div className="flex flex-col gap-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          <span aria-hidden="true">Folder</span>
          <MenuSelect ariaLabel="Folder" value={target} options={options} onChange={setTarget} disabled={busy} />
        </div>
      </div>
    </AppDialog>
  );
}

/** Confirm moving a folder, with everything in it, to the trash. */
export function FolderDeleteDialog({ folder, busy, onConfirm, onClose }: {
  folder: FolderDto; busy: boolean; onConfirm: () => void; onClose: () => void;
}): JSX.Element {
  const inside = useInside(folder.id);
  return (
    <AppDialog
      onClose={onClose}
      title={`Delete “${folder.name}”?`}
      titleHint={folder.name}
      danger
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="button" onClick={onConfirm} disabled={busy || !inside.data || inside.isValidating} aria-busy={busy} className="deft-btn deft-btn-danger">
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      )}
    >
      <InsideNote inside={inside}>
        {({ contents, chat_folders: chats }) => (
          <>
            <p>{contentsLine(contents)
              ? `It moves to the drive’s trash with everything in it: ${contentsLine(contents)}. ${TRASH}`
              : `It is empty. It moves to the drive’s trash. ${TRASH}`}</p>
            {chats.inside > 0 && <p>A chat uses this folder or one in it. The chat loses it, also after you restore it.</p>}
          </>
        )}
      </InsideNote>
    </AppDialog>
  );
}
