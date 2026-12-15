'use client';

// A chat's Docs tab (spec 5.3, mockup 3 option A; plan Tasks F13 and U14):
// one centred column with the chat's home, browsable (a linked drive, or a
// folder of a drive made for the chat), then the documents shared into the
// chat (50 at a time, "Load more"). Each shared row is two lines: the title,
// then "{home} · Edited {relative} by {name}", with this viewer's role as a
// pill. "Link a drive" shows when the server says this viewer may link
// something (`can_link`: the chat has no drive or folder and they hold edit
// on a drive). It opens a compact card: "New folder for #chat" first (a
// folder only the chat's members get, in a drive they can edit, the
// Workspace drive by default), then whole drives they hold full on, each
// with what kind of drive it is and who can see it. Everything comes from
// GET /api/spaces/:id/documents,
// which lists only what this viewer can open and leaves hidden drive and
// folder names null. The last editor is named only through the viewer's own
// /api/members (the people rule: someone it doesn't name gets no "by"), and
// Defty through org.defty_user_id. Every read is cached under the signed-in
// session (keys.ts).

import { useContext, useId, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { ChevronDown, ChevronRight, FileText, Folder, HardDrive, Plus } from 'lucide-react';
import { api } from '@/lib/api';
import { AuthContext } from '@/lib/auth-context';
import { namesWithDefty } from '@/lib/collab-people';
import { driveWrite } from '@/lib/drive-actions';
import { ROLE_LABEL, roleInSentence } from '@/lib/document-copy';
import { buildDriveTree, driveLabel, type DocumentDto, type DriveTreeNode, type FolderDto } from '@/lib/drive-tree';
import { formatRelative } from '@/lib/time';
import { MenuSelect, type MenuSelectOption } from '../controls/menu-select';
import { useToast } from '../toast';
import { type DocRole } from './document-card';
import { membersKey } from './document-keys';
import { driveTreeKey, drivesKey, fetchScoped, spaceDocumentsPages, spaceFolderTreeKey, type SessionScope } from './keys';

/** The chat's folder (GET /api/spaces/:id/documents): its drive's name is null for someone who can't view the drive. */
export type LinkedFolderInfo = {
  id: string; name: string; drive_id: string; drive_name: string | null; role: 'edit' | 'comment' | 'view';
  /** The viewer may unlink it (edit on the drive). */
  can_unlink: boolean;
};

export type SpaceDocumentsPage = {
  linked_drive: { id: string; name: string; role: DocRole } | null;
  /** Absent from an older server: read as none. */
  linked_folder?: LinkedFolderInfo | null;
  can_link: boolean;
  shared: Array<{
    id: string; title: string; home: { drive_name: string | null; folder_name: string | null }; role: DocRole;
    /** ISO UTC time of the last edit, or null. */
    last_edited_at: string | null;
    /** The last editor's user id, or null: name ordinary people through /api/members, and Defty through org.defty_user_id. */
    last_edited_by: string | null;
  }>;
  next_cursor: string | null;
};

/** A drive as GET /api/drives lists it: what the card needs to say which drive it is and who can see it. */
export type ListedDrive = {
  id: string; name: string; role: DocRole | null; frozen: boolean;
  kind?: 'open' | 'private' | 'personal'; system_key?: string | null; default_role?: string | null;
  is_mine?: boolean; owner_name?: string | null;
};
type LinkRole = 'view' | 'comment' | 'edit';
const LINK_ROLE_OPTIONS: ReadonlyArray<MenuSelectOption<LinkRole>> = (['view', 'comment', 'edit'] as const)
  .map((value) => ({ value, label: ROLE_LABEL[value] }));
/** A chat's new folder offers the two plain roles (the linker holds edit on its drive, so both are theirs to give). */
const FOLDER_ROLE_OPTIONS: ReadonlyArray<MenuSelectOption<LinkRole>> = (['edit', 'view'] as const)
  .map((value) => ({ value, label: ROLE_LABEL[value] }));
const NEW_FOLDER = '__new_folder__';

/** A drive's name on screen: "My drive" for the viewer's own (driveLabel). */
function listedDriveName(drive: ListedDrive): string {
  return drive.kind ? driveLabel({ name: drive.name, kind: drive.kind, is_mine: drive.is_mine ?? false, owner_name: drive.owner_name ?? null }) : drive.name;
}

/** What kind of drive it is and who can see it, the line under its name: "Workspace drive · everyone in the workspace". */
export function driveKindLine(drive: ListedDrive): string {
  if (drive.system_key === 'workspace') return 'Workspace drive · everyone in the workspace';
  if (drive.kind === 'open') return 'Shared drive · open to all members';
  if (drive.kind === 'private') return 'Private drive · members only';
  if (drive.kind === 'personal') return drive.is_mine ? 'Personal drive · only you and people you share with' : 'Personal drive · its owner and people they share with';
  return 'Drive';
}

/** Drives as menu options under two headings, the Workspace drive first: each with its kind and who can see it. */
function driveOptions(drives: ListedDrive[]): Array<MenuSelectOption<string>> {
  const workspace = drives.filter((drive) => drive.system_key === 'workspace');
  const others = drives.filter((drive) => drive.system_key !== 'workspace');
  return [
    ...workspace.map((drive) => ({ value: drive.id, label: listedDriveName(drive), description: driveKindLine(drive), group: 'Workspace drive' })),
    ...others.map((drive) => ({ value: drive.id, label: listedDriveName(drive), description: driveKindLine(drive), group: 'Other drives' })),
  ];
}

export async function errorText(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  return typeof body?.error === 'string' && body.error.trim() ? body.error : fallback;
}

// 32 px on desktop (deft-control-sm); the deft-control floor makes it 44 px on coarse pointers and phones (final review I5).
const rowClass = 'deft-control deft-control-sm flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left';

/** A shared row's second line: "{home} · Edited {relative} by {name}", without "by" for someone `names` doesn't name, without "Edited" before an edit. */
export function sharedRowDetail(
  doc: Pick<SpaceDocumentsPage['shared'][number], 'home' | 'last_edited_at' | 'last_edited_by'>,
  names: ReadonlyMap<string, string>,
): string {
  const home = doc.home.drive_name
    ? [doc.home.drive_name, doc.home.folder_name].filter(Boolean).join(' / ')
    : 'Shared with you';
  if (!doc.last_edited_at) return home;
  const by = doc.last_edited_by ? names.get(doc.last_edited_by) : undefined;
  return `${home} · Edited ${formatRelative(doc.last_edited_at)}${by ? ` by ${by}` : ''}`;
}

function TreeRows({ nodes, depth }: { nodes: DriveTreeNode[]; depth: number }) {
  return (
    <>
      {nodes.map((node) => (
        <div key={`${node.type}:${node.id}`} className="min-w-0">
          {node.type === 'document' ? (
            <Link href={`/d/${node.id}`} className={`${rowClass} hover:bg-[var(--bg-hover)]`} style={{ paddingLeft: `${0.5 + depth * 0.875}rem` }}>
              <span className="flex-shrink-0 text-[13px] leading-none">{node.icon ?? <FileText size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />}</span>
              <span className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>{node.title.trim() || 'Untitled'}</span>
            </Link>
          ) : (
            <div className={rowClass} style={{ paddingLeft: `${0.5 + depth * 0.875}rem` }}>
              <Folder size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <span className="truncate text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{node.title}</span>
            </div>
          )}
          {node.children.length > 0 && <TreeRows nodes={node.children} depth={depth + 1} />}
        </div>
      ))}
    </>
  );
}

/** A linked drive, browsable. `action` sits at the end of its heading row (a project's "Unlink"). */
export function LinkedDrive({ scope, drive, action }: { scope: SessionScope; drive: NonNullable<SpaceDocumentsPage['linked_drive']>; action?: ReactNode }) {
  const [open, setOpen] = useState(true);
  const tree = useSWR<{ folders: FolderDto[]; documents: DocumentDto[] }>(open ? driveTreeKey(scope, drive.id) : null, fetchScoped);
  const nodes = tree.data ? buildDriveTree(tree.data) : [];
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-label={open ? `Collapse ${drive.name}` : `Expand ${drive.name}`}
          className="deft-icon-button flex-shrink-0"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <Link href={`/drive/${drive.id}`} className="flex min-w-0 flex-1 items-center gap-2 py-1">
          <HardDrive size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
          <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{drive.name}</span>
        </Link>
        <span className="flex-shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{roleInSentence(drive.role)}</span>
        {action}
      </div>
      {open && (
        <div className="min-w-0">
          {tree.error && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this drive.</p>}
          {!tree.error && !tree.data && (
            <div role="status" aria-label={`Loading ${drive.name}`} className="flex flex-col gap-2 px-2 py-1.5">
              <div aria-hidden="true" className="skeleton h-4 w-3/5" />
              <div aria-hidden="true" className="skeleton h-4 w-2/5" />
            </div>
          )}
          {tree.data && nodes.length === 0 && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>This drive is empty.</p>}
          <TreeRows nodes={nodes} depth={1} />
        </div>
      )}
    </div>
  );
}

/**
 * The drives this viewer may use, read only when `scope` is given: `editable`
 * (edit or full, not frozen: a new folder for the chat can go in them) and
 * `manageable` (full, not frozen: linked whole).
 */
function useLinkableDrives(scope: SessionScope): { editable: ListedDrive[]; manageable: ListedDrive[] } {
  const drives = useSWR<{ drives: ListedDrive[] }>(drivesKey(scope), fetchScoped);
  return useMemo(() => {
    const live = (drives.data?.drives ?? []).filter((drive) => !drive.frozen);
    return {
      editable: live.filter((drive) => drive.role === 'full' || drive.role === 'edit'),
      manageable: live.filter((drive) => drive.role === 'full'),
    };
  }, [drives.data]);
}

/** A new folder's name for the chat: its own name without '#', or for a conversation the other people in it. */
export function defaultFolderName(spaceName: string, isDm: boolean, viewerName: string | null | undefined): string {
  const name = spaceName.replace(/^#+/, '').trim();
  if (!isDm) return name || 'Chat documents';
  const others = name.split(',').map((part) => part.trim()).filter((part) => part && part !== viewerName);
  return others.length ? `Documents with ${others.join(', ')}` : 'Conversation documents';
}

/**
 * The link card: compact (at most 400 px), labels above their controls and
 * the buttons on their own row (at its right; full width on a phone). "Link
 * to" lists "New folder for #chat" first when the viewer can edit some drive,
 * then the drives they may link whole (full), grouped and each with its kind.
 * A new folder takes a drive (the Workspace drive by default), a name (the
 * chat's) and a role; one click makes it and links it.
 */
function LinkCard({ editable, manageable, spaceId, spaceName, isDm, onCancel, onLinked }: {
  editable: ListedDrive[]; manageable: ListedDrive[]; spaceId: string; spaceName: string; isDm: boolean;
  onCancel: () => void; onLinked: () => Promise<unknown>;
}) {
  const toast = useToast();
  const viewerName = useContext(AuthContext)?.user?.name ?? null;
  const ids = useId();
  const where = isDm ? 'this conversation' : `#${spaceName.replace(/^#+/, '')}`;
  const options: Array<MenuSelectOption<string>> = [
    ...(editable.length > 0 ? [{
      value: NEW_FOLDER, label: isDm ? 'New folder for this conversation' : `New folder for ${where}`,
      description: 'A folder only its members get', group: isDm ? 'This conversation' : 'This chat',
    }] : []),
    ...driveOptions(manageable),
  ];
  const workspace = editable.find((drive) => drive.system_key === 'workspace');
  const [choice, setChoice] = useState<string>(options[0]?.value ?? '');
  const [folderDrive, setFolderDrive] = useState<string>((workspace ?? editable[0])?.id ?? '');
  const [folderName, setFolderName] = useState(() => defaultFolderName(spaceName, isDm, viewerName));
  const [role, setRole] = useState<LinkRole>('edit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (options.length === 0) return null;
  const chosen = options.some((option) => option.value === choice) ? choice : options[0]!.value;
  const newFolder = chosen === NEW_FOLDER;
  const inDrive = editable.some((drive) => drive.id === folderDrive) ? folderDrive : (workspace ?? editable[0])?.id ?? '';
  const roleOptions = newFolder ? FOLDER_ROLE_OPTIONS : LINK_ROLE_OPTIONS;
  const chosenRole = roleOptions.some((option) => option.value === role) ? role : 'edit';
  const name = folderName.trim();

  const link = async () => {
    if (newFolder && !name) {
      setError('Give the folder a name');
      return;
    }
    setBusy(true);
    setError(null);
    const fallback = newFolder ? 'Could not create the folder' : 'Could not link the drive';
    try {
      const res = newFolder
        ? await api.post(`/api/spaces/${encodeURIComponent(spaceId)}/folder-link`, { drive_id: inDrive, name, role: chosenRole })
        : await api.post(`/api/drives/${encodeURIComponent(chosen)}/link-space`, { space_id: spaceId, role: chosenRole });
      if (!res.ok) {
        setError(await errorText(res, fallback));
        return;
      }
      toast({ message: newFolder ? `Folder linked to ${where}` : `Drive linked to ${where}` });
      onCancel();
      await onLinked();
    } catch {
      setError(fallback);
    } finally {
      setBusy(false);
    }
  };

  const label = 'text-[12px] font-medium';
  return (
    <div className="flex w-full max-w-[400px] min-w-0 flex-col gap-3 rounded-lg border p-4 text-left" data-testid="link-drive-form"
      style={{ background: 'var(--surface-container)', borderColor: 'var(--ghost-border)' }}>
      <div className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Documents for {where}</div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className={label} style={{ color: 'var(--on-surface)' }}>Link to</span>
        <MenuSelect ariaLabel="Link to" value={chosen} onChange={(value) => { setChoice(value); setError(null); }} disabled={busy}
          options={options} fullWidth menuWidth={340} />
      </div>
      {newFolder && (
        <>
          <div className="flex min-w-0 flex-col gap-1">
            <span className={label} style={{ color: 'var(--on-surface)' }}>Folder goes in</span>
            <MenuSelect ariaLabel="Folder goes in" value={inDrive} onChange={setFolderDrive} disabled={busy}
              options={driveOptions(editable)} fullWidth menuWidth={340} />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${ids}-name`} className={label} style={{ color: 'var(--on-surface)' }}>Folder name</label>
            <input id={`${ids}-name`} className="deft-input" value={folderName} maxLength={200} disabled={busy}
              onChange={(event) => { setFolderName(event.target.value); setError(null); }}
              onKeyDown={(event) => { if (event.key === 'Enter' && !busy) { event.preventDefault(); void link(); } }} />
          </div>
        </>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <span className={label} style={{ color: 'var(--on-surface)' }}>Chat members can</span>
        <MenuSelect ariaLabel="Chat members can" value={chosenRole} onChange={setRole} disabled={busy} options={roleOptions} fullWidth />
      </div>
      {error && <p role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      {/* The main action first: on top on a phone (full width), at the card's right otherwise. */}
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:justify-start">
        <button type="button" disabled={busy} onClick={() => { void link(); }} className="deft-btn deft-btn-primary">
          {busy ? (newFolder ? 'Creating…' : 'Linking…') : (newFolder ? 'Create folder and link' : 'Link drive')}
        </button>
        <button type="button" onClick={() => { onCancel(); setError(null); }} className="deft-btn deft-btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The chat's folder, browsable like a linked drive: its name, its drive's
 * name where the viewer may see it, and the chat's role. When the chat's
 * members can edit it, "New document" makes a document in it (the chat's
 * home) and opens it.
 */
function LinkedFolderHome({ scope, spaceId, folder, action }: { scope: SessionScope; spaceId: string; folder: LinkedFolderInfo; action?: ReactNode }) {
  const router = useRouter();
  const [open, setOpen] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const tree = useSWR<{ folders: FolderDto[]; documents: DocumentDto[] }>(open ? spaceFolderTreeKey(scope, spaceId) : null, fetchScoped);
  const nodes = tree.data ? buildDriveTree(tree.data) : [];
  const createHere = async () => {
    setCreating(true);
    setCreateError(null);
    const created = await driveWrite<{ document?: { id?: string } }>(
      () => api.post('/api/documents', { drive_id: folder.drive_id, folder_id: folder.id }), 'Could not create the document');
    const id = created.ok ? created.body.document?.id : undefined;
    if (id) {
      router.push(`/d/${id}`);
      return;
    }
    setCreating(false);
    setCreateError(created.ok ? 'Could not create the document' : created.message);
  };
  return (
    <div className="min-w-0" data-testid="space-docs-folder">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-label={open ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
          className="deft-icon-button flex-shrink-0"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2 py-1">
          <Folder size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
          <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{folder.name}</span>
          {folder.drive_name && (
            <span className="hidden truncate text-[12px] sm:inline" style={{ color: 'var(--on-surface-variant)' }}>in {folder.drive_name}</span>
          )}
        </div>
        <span className="flex-shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Chat members {roleInSentence(folder.role)}</span>
        {action}
      </div>
      {open && (
        <div className="min-w-0">
          {tree.error && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this folder.</p>}
          {!tree.error && !tree.data && (
            <div role="status" aria-label={`Loading ${folder.name}`} className="flex flex-col gap-2 px-2 py-1.5">
              <div aria-hidden="true" className="skeleton h-4 w-3/5" />
              <div aria-hidden="true" className="skeleton h-4 w-2/5" />
            </div>
          )}
          {tree.data && nodes.length === 0 && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>This folder is empty.</p>}
          <TreeRows nodes={nodes} depth={1} />
          {folder.role === 'edit' && (
            <button type="button" disabled={creating} onClick={() => { void createHere(); }}
              className={`${rowClass} hover:bg-[var(--bg-hover)]`} style={{ paddingLeft: '1.375rem', color: 'var(--primary)' }}>
              <Plus size={14} strokeWidth={1.8} /> <span className="text-[13px] font-medium">{creating ? 'Creating…' : 'New document'}</span>
            </button>
          )}
          {createError && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>{createError}</p>}
        </div>
      )}
    </div>
  );
}

export function SkeletonRows() {
  return (
    <div className="mx-auto flex w-full max-w-[760px] min-w-0 flex-col pt-3" aria-busy="true" aria-label="Loading documents" data-testid="space-docs-loading">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex min-h-[52px] items-center gap-3 px-2">
          <div className="skeleton h-4 w-4 flex-shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="skeleton h-3.5 w-3/5" />
            <div className="skeleton h-3 w-2/5" />
          </div>
          <div className="skeleton h-5 w-16 flex-shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

/** The names a row's "by" may show: this viewer's members list (the people rule), and Defty by its id (null outside the AuthProvider). */
export function useEditorNames(sessionScope: SessionScope): ReadonlyMap<string, string> {
  const members = useSWR<Array<{ id: string; name: string | null }>>(membersKey(sessionScope), fetchScoped, { revalidateOnFocus: false });
  const deftyUserId = useContext(AuthContext)?.org?.defty_user_id ?? null;
  return useMemo(() => namesWithDefty(new Map((Array.isArray(members.data) ? members.data : [])
    .filter((member) => typeof member.name === 'string' && member.name.trim()).map((member) => [member.id, member.name!] as const)), deftyUserId),
  [members.data, deftyUserId]);
}

/* Below 768 px a long title wraps and the role pill sits under the detail line (design 3.5, 390 px).
   From 768 px (polish3 P16) the pill sits right after the title, on its line: the title's column is as
   wide as the title (cut short when it must), the pill's follows, and the rest of the row is empty. The
   detail line spans under them, aligned with the title. */
/** A document's two-line row, linking to it: the title and this viewer's role, then `sharedRowDetail`. */
export function DocRow({ doc, names, testId = 'space-docs-row' }: {
  doc: SpaceDocumentsPage['shared'][number]; names: ReadonlyMap<string, string>; testId?: string;
}) {
  return (
    <Link href={`/d/${doc.id}`} data-testid={testId}
      className="grid min-h-[52px] w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] md:grid-cols-[auto_minmax(0,max-content)_auto_minmax(0,1fr)] md:gap-y-0">
      <FileText size={14} strokeWidth={1.5} className="mt-[3px] flex-shrink-0 self-start md:row-span-2 md:mt-0 md:self-center" style={{ color: 'var(--outline)' }} />
      <span className="flex min-w-0 flex-col md:contents">
        <span data-testid={`${testId}-title`} className="break-words text-[13px] font-medium md:col-start-2 md:row-start-1 md:truncate" style={{ color: 'var(--on-surface)' }}>
          {doc.title.trim() || 'Untitled'}
        </span>
        <span data-testid={`${testId}-detail`} className="truncate text-[12px] md:col-[2/-1] md:row-start-2" style={{ color: 'var(--on-surface-variant)' }}>{sharedRowDetail(doc, names)}</span>
      </span>
      <span data-testid={`${testId}-role`} className="col-start-2 flex-shrink-0 justify-self-start rounded-full px-2 py-0.5 text-[11px] font-medium md:col-start-3 md:row-start-1"
        style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
        {ROLE_LABEL[doc.role]}
      </span>
    </Link>
  );
}

export function SpaceDocsTab({ sessionScope, spaceId, spaceName, isDm }: { sessionScope: SessionScope; spaceId: string; spaceName: string; isDm: boolean }) {
  const { data: pages, error, mutate, size, setSize, isValidating } = useSWRInfinite<SpaceDocumentsPage>(
    spaceDocumentsPages(sessionScope, spaceId), fetchScoped, { revalidateOnFocus: true, revalidateFirstPage: true },
  );
  const names = useEditorNames(sessionScope);
  const toast = useToast();
  const [linkOpen, setLinkOpen] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  const first = pages?.[0];
  const { editable, manageable } = useLinkableDrives(first?.can_link ? sessionScope : null);
  const canLink = Boolean(first?.can_link) && (editable.length > 0 || manageable.length > 0);
  const linkedFolder = first?.linked_folder ?? null;
  const shared = (pages ?? []).flatMap((page) => page.shared);
  const last = pages?.[pages.length - 1];
  const loadingMore = isValidating && pages !== undefined && size > pages.length;
  const where = isDm ? 'this conversation' : `#${spaceName}`;
  const heading = 'deft-label px-2 pb-1 pt-3';
  const empty = first !== undefined && shared.length === 0;
  const card = canLink && linkOpen ? (
    <LinkCard editable={editable} manageable={manageable} spaceId={spaceId} spaceName={spaceName} isDm={isDm}
      onCancel={() => setLinkOpen(false)} onLinked={() => mutate()} />
  ) : null;

  const unlinkFolder = async () => {
    setUnlinking(true);
    setHomeError(null);
    try {
      const res = await api.delete(`/api/spaces/${encodeURIComponent(spaceId)}/folder-link`);
      // A link that is already gone is what was asked for.
      if (!res.ok && res.status !== 404) setHomeError(await errorText(res, 'Could not unlink the folder'));
      else toast({ message: `Folder unlinked from ${where}` });
    } catch {
      setHomeError('Could not unlink the folder');
    } finally {
      setUnlinking(false);
      await mutate();
    }
  };
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 md:px-4" data-testid="space-docs-tab">
      {error && !first && (
        <div className="mx-auto flex w-full max-w-[760px] flex-wrap items-center gap-2 px-2 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Couldn&apos;t load this chat&apos;s documents.
          <button type="button" onClick={() => { void mutate(); }} className="deft-btn deft-btn-ghost" style={{ color: 'var(--primary)' }}>Try again</button>
        </div>
      )}
      {!error && !first && <SkeletonRows />}
      {first && (
        <div className="mx-auto flex w-full max-w-[760px] min-w-0 flex-col">
          {first.linked_drive && (
            <>
              <div className={heading}>Linked drive</div>
              <LinkedDrive scope={sessionScope} drive={first.linked_drive} />
            </>
          )}
          {linkedFolder && (
            <>
              <div className={heading}>Folder</div>
              <LinkedFolderHome scope={sessionScope} spaceId={spaceId} folder={linkedFolder} action={linkedFolder.can_unlink ? (
                <button type="button" disabled={unlinking} onClick={() => { void unlinkFolder(); }}
                  aria-label={`Unlink ${linkedFolder.name}`} className="deft-btn deft-btn-ghost deft-btn-sm flex-shrink-0">
                  {unlinking ? 'Unlinking…' : 'Unlink'}
                </button>
              ) : undefined} />
              {homeError && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>{homeError}</p>}
            </>
          )}
          <div className={heading}>Shared into {where}</div>
          {empty && (
            <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-8 text-center" data-testid="space-docs-empty">
              <span className="flex h-10 w-10 items-center justify-center rounded-md" style={{ background: 'var(--surface-container-high)' }}>
                <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />
              </span>
              <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>No documents shared into {where} yet</p>
              <p className="max-w-[420px] text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                Post a document in the chat, or share one with {where} from its Share menu.
              </p>
              {canLink && !linkOpen && (
                <button type="button" onClick={() => setLinkOpen(true)} className="deft-btn deft-btn-secondary mt-1">Link a drive</button>
              )}
              {card && <div className="mt-2 flex w-full justify-center">{card}</div>}
            </div>
          )}
          {shared.map((doc) => <DocRow key={doc.id} doc={doc} names={names} />)}
          {last?.next_cursor && (
            <button type="button" disabled={loadingMore} onClick={() => { void setSize(size + 1); }}
              className="deft-btn deft-btn-ghost mt-1 self-start" style={{ color: 'var(--primary)' }}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
          {error && first && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>Couldn&apos;t load more documents.</p>}
          {canLink && !empty && !linkOpen && (
            <button type="button" onClick={() => setLinkOpen(true)} className={`${rowClass} mt-2 hover:bg-[var(--bg-hover)]`} style={{ color: 'var(--primary)' }}>
              <Plus size={14} strokeWidth={1.8} /> <span className="text-[13px] font-medium">Link a drive</span>
            </button>
          )}
          {!empty && card && <div className="mt-2 flex w-full justify-start">{card}</div>}
        </div>
      )}
    </div>
  );
}
