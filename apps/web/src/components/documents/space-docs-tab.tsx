'use client';

// A chat's Docs tab (spec 5.3, mockup 3 option A; plan Tasks F13 and U14):
// one centred column with the chat's home, browsable (a linked drive, or a
// folder of a drive made for the chat), then the documents shared into the
// chat (50 at a time, "Load more"). Each shared row is two lines: the title,
// then "{home} · Edited {relative} by {name}", with this viewer's role as a
// pill. "Link a folder or drive" shows when the server says this viewer may
// link something (`can_link`: the chat has no drive or folder and they hold
// edit on a drive). It opens a compact card: "New folder for #chat" first (a
// folder of a drive they can edit, which the chat's members get and nothing
// else of that drive; the Workspace drive by default for a public channel,
// the viewer's own drive for a private chat or a conversation), then whole
// drives they hold full on, each with what kind of drive it is and who can
// see it. Under the drive a new folder goes in, one line says who can
// already open that drive, and a private chat put in an open drive is
// warned that its folder is seen there. Everything comes from
// GET /api/spaces/:id/documents,
// which lists only what this viewer can open and leaves hidden drive and
// folder names null. The last editor is named only through the viewer's own
// /api/members (the people rule: someone it doesn't name gets no "by"), and
// Defty through org.defty_user_id. Every read is cached under the signed-in
// session (keys.ts).

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';
import { ChevronDown, ChevronRight, File, FileText, Folder, HardDrive, Plus } from 'lucide-react';
import { api } from '@/lib/api';
import { AuthContext } from '@/lib/auth-context';
import { namesWithDefty } from '@/lib/collab-people';
import { driveWrite } from '@/lib/drive-actions';
import { ROLE_LABEL, roleInSentence } from '@/lib/document-copy';
import { buildDriveTree, driveLabel, type DocumentDto, type DriveTreeNode, type FolderDto } from '@/lib/drive-tree';
import type { DriveFileDto } from '@/lib/drive-files';
import { formatRelative } from '@/lib/time';
import { MenuSelect, type MenuSelectOption } from '../controls/menu-select';
import { AppDialog } from '../overlay-primitives';
import { useToast } from '../toast';
import { type DocRole } from './document-card';
import { membersKey } from './document-keys';
import { driveTreeKey, drivesKey, fetchScoped, spaceDocumentsPages, spaceFolderTreeKey, type SessionScope } from './keys';

/** The chat's folder (GET /api/spaces/:id/documents): its drive's name is null for someone who can't view the drive. */
export type LinkedFolderInfo = {
  /** The link itself: Unlink names it, and the tree is cached under it. */
  link_id: string;
  id: string; name: string; drive_id: string; drive_name: string | null; role: 'edit' | 'comment' | 'view';
  /** The viewer may unlink it (edit on the drive). */
  can_unlink: boolean;
  /** The viewer may make a document in it (edit on the drive, or edit through the folder). */
  can_create: boolean;
};

/**
 * GET /api/spaces/:id/folder-link/tree: the folder it lists, its subfolders, documents and drive files.
 * `unavailable` is never sent: the tab writes it over the cached tree when the server refuses the folder
 * (UNAVAILABLE_TREE), so nothing cached shows again until a fresh answer for this folder replaces it.
 */
type FolderTree = { folder?: LinkedFolderInfo; folders: FolderDto[]; documents: DocumentDto[]; files?: DriveFileDto[]; unavailable?: true };

/** What a refused folder tree leaves in the cache: no names, no rows. */
const UNAVAILABLE_TREE: FolderTree = { unavailable: true, folders: [], documents: [], files: [] };

const FOLDER_ROLE_RANK: Record<LinkedFolderInfo['role'], number> = { view: 0, comment: 1, edit: 2 };

/**
 * The folder as both the tab and the tree's answer for it allow: the tree's current name, and the
 * stricter of the two for everything else (no drive name if either withholds it, the lower role, an
 * action only if both allow it). Exported for tests.
 */
export function stricterFolder(tab: LinkedFolderInfo, tree: LinkedFolderInfo): LinkedFolderInfo {
  return {
    ...tab,
    name: tree.name,
    drive_name: tab.drive_name === null || tree.drive_name === null ? null : tree.drive_name,
    role: FOLDER_ROLE_RANK[tree.role] < FOLDER_ROLE_RANK[tab.role] ? tree.role : tab.role,
    can_unlink: tab.can_unlink && tree.can_unlink,
    can_create: tab.can_create && tree.can_create,
  };
}

/** True for a read the server refused or no longer finds (fetchScoped's error): what was cached must not show. */
function refused(error: unknown): boolean {
  return error instanceof Error && /\((403|404)\)$/.test(error.message);
}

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

const DRIVE_ROLES: ReadonlyArray<DocRole> = ['view', 'comment', 'edit', 'full'];
/** " can edit" for an open drive's default role, or nothing when it is unknown. */
function everyoneCan(drive: ListedDrive): string {
  const role = DRIVE_ROLES.find((value) => value === drive.default_role);
  return role ? ` ${roleInSentence(role)}` : '';
}

/** What kind of drive it is and who can see it, the line under its name: "Workspace drive · everyone in the workspace can edit". */
export function driveKindLine(drive: ListedDrive): string {
  if (drive.system_key === 'workspace') return `Workspace drive · everyone in the workspace${everyoneCan(drive)}`;
  if (drive.kind === 'open') return `Shared drive · all members${everyoneCan(drive)}`;
  if (drive.kind === 'private') return 'Private drive · members only';
  if (drive.kind === 'personal') return drive.is_mine ? 'Your drive · only you and people you share with' : 'Personal drive · its owner and people they share with';
  return 'Drive';
}

/** What everyone in the workspace may do in an open drive, after "can already open this drive and". */
const OPEN_DRIVE_CAN: Record<DocRole, string> = { view: 'can view', comment: 'can comment', edit: 'can edit', full: 'has full access' };

/**
 * Who can already open `drive`, said plainly under the drive a chat's new
 * folder goes in. An open drive's own role is named, so the role the chat's
 * members get can't read as taking anything from the workspace's people.
 */
export function driveAudienceLine(drive: ListedDrive): string {
  if (drive.kind === 'open') {
    const role = DRIVE_ROLES.find((value) => value === drive.default_role);
    return role ? `Everyone in the workspace can already open this drive and ${OPEN_DRIVE_CAN[role]}, whatever this chat gets.`
      : 'Everyone in the workspace can already open this drive.';
  }
  if (drive.kind === 'personal') {
    return drive.is_mine ? 'Only you and the people you share your drive with, plus the chat’s members through this folder.'
      : 'Only its owner and the people they share with, plus the chat’s members through this folder.';
  }
  return 'Only this drive’s members, plus the chat’s members through this folder.';
}

/** The viewer's own drive among `drives`. */
const myDrive = (drives: ListedDrive[]) => drives.find((drive) => drive.kind === 'personal' && drive.is_mine);

/**
 * Drives as menu options under headings, each with its kind and who can see
 * it: the Workspace drive, the viewer's own drive, then the others; with
 * `mineFirst` (a private chat's folder) the viewer's own drive leads.
 */
function driveOptions(drives: ListedDrive[], mineFirst = false): Array<MenuSelectOption<string>> {
  const option = (group: string) => (drive: ListedDrive) => ({ value: drive.id, label: listedDriveName(drive), description: driveKindLine(drive), group });
  const workspace = drives.filter((drive) => drive.system_key === 'workspace').map(option('Workspace drive'));
  const mine = drives.filter((drive) => drive.kind === 'personal' && drive.is_mine).map(option('Your drive'));
  const others = drives.filter((drive) => drive.system_key !== 'workspace' && !(drive.kind === 'personal' && drive.is_mine)).map(option('Other drives'));
  return mineFirst ? [...mine, ...workspace, ...others] : [...workspace, ...mine, ...others];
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
          ) : node.type === 'file' ? (
            <Link href={`/f/${node.id}`} className={`${rowClass} hover:bg-[var(--bg-hover)]`} style={{ paddingLeft: `${0.5 + depth * 0.875}rem` }}>
              <File size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <span className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>{node.title}</span>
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
          className="deft-control deft-control-sm inline-flex flex-shrink-0 items-center justify-center rounded-md hover:bg-[var(--bg-hover)]" style={{ color: 'var(--on-surface-variant)' }}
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
function useLinkableDrives(scope: SessionScope): { editable: ListedDrive[]; manageable: ListedDrive[]; loaded: boolean; reload: () => Promise<unknown> } {
  const drives = useSWR<{ drives: ListedDrive[] }>(drivesKey(scope), fetchScoped);
  const { mutate } = drives;
  const reload = useCallback(() => mutate(), [mutate]);
  return useMemo(() => {
    const live = (drives.data?.drives ?? []).filter((drive) => !drive.frozen);
    return {
      editable: live.filter((drive) => drive.role === 'full' || drive.role === 'edit'),
      manageable: live.filter((drive) => drive.role === 'full'),
      loaded: drives.data !== undefined,
      reload,
    };
  }, [drives.data, reload]);
}

/**
 * The viewer's own drive, made for a private chat's folder when they have
 * none (POST /api/drives/mine): `idle` before asking, `preparing` while asked,
 * `ready` once made and listed, `failed` when it couldn't be (with `retry`).
 */
type MyDriveState = { status: 'idle' | 'preparing' | 'ready' | 'failed'; retry: () => void };

/** A new folder's name for the chat: its own name without '#', or for a conversation the other people in it. */
export function defaultFolderName(spaceName: string, isDm: boolean, viewerName: string | null | undefined): string {
  const name = spaceName.replace(/^#+/, '').trim();
  if (!isDm) return name || 'Chat documents';
  const others = name.split(',').map((part) => part.trim()).filter((part) => part && part !== viewerName);
  return others.length ? `Documents with ${others.join(', ')}` : 'Conversation documents';
}

/**
 * The link card: compact (at most 400 px), labels above their controls and
 * the buttons on their own row (at its right; full width below 768 px).
 * "Link to" lists "New folder for #chat" first when the viewer can edit some
 * drive, then the drives they may link whole (full), grouped and each with
 * its kind. A new folder takes a drive (the Workspace drive for a public
 * channel, the viewer's own drive for a private chat or a conversation), a
 * name (the chat's) and a role; one click makes it and links it. Under the
 * drive, who can already open it; a private chat put in an open drive is
 * warned that the drive's people see the folder. A private chat's folder
 * never falls back to an open drive by itself: while the viewer's own drive
 * is being made the destination waits ("Preparing your drive…", nothing to
 * submit), and if it can't be made the card says so, offers Retry, and waits
 * for the viewer to choose a drive. While a link is on its way nothing in the
 * card can be changed or cancelled.
 */
function LinkCard({ editable, manageable, spaceId, spaceName, isDm, isPublic, myDriveState, onCancel, onLinked }: {
  editable: ListedDrive[]; manageable: ListedDrive[]; spaceId: string; spaceName: string; isDm: boolean; isPublic: boolean;
  myDriveState: MyDriveState; onCancel: () => void; onLinked: () => Promise<unknown>;
}) {
  const toast = useToast();
  const viewerName = useContext(AuthContext)?.user?.name ?? null;
  const ids = useId();
  const where = isDm ? 'this conversation' : `#${spaceName.replace(/^#+/, '')}`;
  const options: Array<MenuSelectOption<string>> = [
    ...(editable.length > 0 ? [{
      value: NEW_FOLDER, label: isDm ? 'New folder for this conversation' : `New folder for ${where}`,
      description: 'Its members get this folder, nothing else of its drive', group: isDm ? 'This conversation' : 'This chat',
    }] : []),
    ...driveOptions(manageable),
  ];
  const workspace = editable.find((drive) => drive.system_key === 'workspace');
  const mine = myDrive(editable);
  // A public channel's folder goes in the Workspace drive; a private chat's or a conversation's in the viewer's own
  // drive, and in nothing else unless the viewer chooses it.
  const preferred = isPublic ? workspace ?? mine ?? editable[0] : mine;
  const [choice, setChoice] = useState<string>(options[0]?.value ?? '');
  const [folderDrive, setFolderDrive] = useState<string | null>(null);
  const [folderName, setFolderName] = useState(() => defaultFolderName(spaceName, isDm, viewerName));
  const [role, setRole] = useState<LinkRole>('edit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (options.length === 0) return null;
  const chosen = options.some((option) => option.value === choice) ? choice : options[0]!.value;
  const newFolder = chosen === NEW_FOLDER;
  const drive = editable.find((candidate) => candidate.id === folderDrive) ?? preferred;
  const inDrive = drive?.id ?? '';
  const roleOptions = newFolder ? FOLDER_ROLE_OPTIONS : LINK_ROLE_OPTIONS;
  const chosenRole = roleOptions.some((option) => option.value === role) ? role : 'edit';
  const name = folderName.trim();
  const seenByDrive = !isPublic && drive?.kind === 'open';
  // A private chat's folder whose own drive isn't there yet: waiting for it, or (it couldn't be made) for a choice.
  const needsMine = newFolder && !isPublic && !mine && folderDrive === null;
  const preparingMine = newFolder && !isPublic && !mine && (myDriveState.status === 'idle' || myDriveState.status === 'preparing');
  // Shown until the person picks a drive themselves (or Retry makes theirs).
  const mineFailed = newFolder && !isPublic && !mine && !preparingMine && folderDrive === null;
  const blocked = newFolder && (preparingMine || needsMine || !drive);

  const link = async () => {
    if (blocked) return;
    if (newFolder && !name) {
      setError('Give the folder a name');
      return;
    }
    setBusy(true);
    setError(null);
    const fallback = newFolder ? 'Could not create the folder' : 'Could not link the drive';
    let linked = false;
    try {
      const res = newFolder
        ? await api.post(`/api/spaces/${encodeURIComponent(spaceId)}/folder-link`, { drive_id: inDrive, name, role: chosenRole })
        : await api.post(`/api/drives/${encodeURIComponent(chosen)}/link-space`, { space_id: spaceId, role: chosenRole });
      if (!res.ok) {
        setError(await errorText(res, fallback));
        return;
      }
      linked = true;
      toast({ message: newFolder ? `Folder linked to ${where}` : `Drive linked to ${where}` });
    } catch {
      setError(fallback);
    } finally {
      setBusy(false);
    }
    if (linked) await onLinked();
  };

  const label = 'text-[12px] font-medium';
  return (
    <div className="deft-soft-card flex w-full max-w-[400px] min-w-0 flex-col gap-3 p-4 text-left" data-testid="link-drive-form">
      <div className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>
        Give {isDm ? 'this conversation' : 'this chat'} a folder or drive
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className={label} style={{ color: 'var(--on-surface)' }}>Link to</span>
        <MenuSelect ariaLabel="Link to" value={chosen} onChange={(value) => { setChoice(value); setError(null); }} disabled={busy}
          options={options} fullWidth menuWidth={340} />
      </div>
      {newFolder && (
        <>
          <div className="flex min-w-0 flex-col gap-1">
            <span className={label} style={{ color: 'var(--on-surface)' }}>Folder goes in</span>
            <MenuSelect ariaLabel="Folder goes in" value={inDrive} onChange={setFolderDrive} disabled={busy || preparingMine}
              options={driveOptions(editable, !isPublic)} fullWidth menuWidth={340}
              renderValue={(option) => option?.label ?? (preparingMine ? 'Preparing your drive…' : 'Choose a drive')} />
            {preparingMine && (
              // The picker already says so on screen; this tells a screen reader, once.
              <p role="status" data-testid="link-drive-preparing" className="sr-only">Preparing your drive…</p>
            )}
            {mineFailed && (
              <p role="alert" data-testid="link-drive-mine-failed" className="flex flex-wrap items-center gap-x-2 text-[12px]" style={{ color: 'var(--error)' }}>
                Couldn&apos;t prepare your drive. Try again, or choose a drive above.
                <button type="button" disabled={busy} onClick={myDriveState.retry} className="deft-btn deft-btn-ghost deft-btn-sm">Retry</button>
              </p>
            )}
            {drive && (
              <p data-testid="link-drive-audience" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{driveAudienceLine(drive)}</p>
            )}
            {seenByDrive && (
              <p data-testid="link-drive-warning" className="text-[12px]" style={{ color: 'var(--warning)' }}>
                {isDm ? 'This conversation' : 'This chat'} is private, but everyone who can open this drive will see the folder’s name and documents.
              </p>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${ids}-name`} className={label} style={{ color: 'var(--on-surface)' }}>Folder name</label>
            <input id={`${ids}-name`} className="deft-input" value={folderName} maxLength={200} disabled={busy}
              onChange={(event) => { setFolderName(event.target.value); setError(null); }}
              onKeyDown={(event) => { if (event.key === 'Enter' && !busy && !blocked) { event.preventDefault(); void link(); } }} />
          </div>
        </>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <span className={label} style={{ color: 'var(--on-surface)' }}>Chat members can</span>
        <MenuSelect ariaLabel="Chat members can" value={chosenRole} onChange={setRole} disabled={busy} options={roleOptions} fullWidth />
      </div>
      {error && <p role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      {/* The main action first: on top below 768 px (full width), at the card's right from there. */}
      <div className="flex flex-col gap-2 md:flex-row-reverse md:justify-start">
        <button type="button" disabled={busy || blocked} onClick={() => { void link(); }} className="deft-btn deft-btn-primary">
          {busy ? (newFolder ? 'Creating…' : 'Linking…') : (newFolder ? 'Create folder and link' : 'Link drive')}
        </button>
        <button type="button" disabled={busy} onClick={() => { setError(null); onCancel(); }} className="deft-btn deft-btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Asks before unlinking the chat's folder: its members lose it; the folder and its documents stay in the drive. */
function UnlinkFolderDialog({ folder, where, busy, onConfirm, onClose }: {
  folder: LinkedFolderInfo; where: string; busy: boolean; onConfirm: () => void; onClose: () => void;
}) {
  return (
    <AppDialog
      onClose={busy ? () => {} : onClose}
      title={`Unlink ${folder.name}?`}
      description={`Members of ${where} lose access to this folder and what is in it, unless they have it another way. The folder and its documents stay in ${folder.drive_name ?? 'its drive'}.`}
      danger
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
          <button type="button" onClick={onConfirm} disabled={busy} className="deft-btn deft-btn-danger">
            {busy ? 'Unlinking…' : 'Unlink'}
          </button>
        </div>
      )}
    >
      <span />
    </AppDialog>
  );
}

/**
 * The chat's folder, browsable like a linked drive: its name, its drive's
 * name where the viewer may see it, and the chat's role (on a phone under the
 * name, so Unlink never squeezes it). Where the viewer may make a document in
 * it (`can_create`), "New document" makes one there and opens it. The tree is
 * cached under the link, and the home is shown only while the tree answers
 * for this link's folder: a refusal or another folder hides all of it (names,
 * role, actions; `onStale` lets the tab close its dialog), reads the tab
 * again (`onChanged`), then the tree; it shows again only once a fresh read
 * answers for this folder. A refusal is kept in the cache (UNAVAILABLE_TREE),
 * so a later error, or the tab mounting again, shows nothing cached either.
 * The name, drive, role and actions come from the tree's answer and the tab
 * together, the stricter winning (stricterFolder).
 */
function LinkedFolderHome({ scope, spaceId, folder, action, onChanged, onStale }: {
  scope: SessionScope; spaceId: string; folder: LinkedFolderInfo;
  /** The header's action (Unlink), for the folder as it is now. */
  action?: (current: LinkedFolderInfo) => ReactNode;
  onChanged: () => Promise<unknown>;
  /** True while the home is hidden, or while the folder can't be unlinked here: the tab's dialog closes. */
  onStale: (stale: boolean) => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const { mutate: mutateCache } = useSWRConfig();
  const treeKey = spaceFolderTreeKey(scope, spaceId, folder.link_id);
  const isThisFolder = (answer: FolderTree) => answer.folder?.id === folder.id && answer.folder?.link_id === folder.link_id;
  // A refusal replaces the cached tree with UNAVAILABLE_TREE, under this session, chat and link. SWR keeps data
  // through a later 500 or network error, and the cache outlives this component (the Chat tab unmounts the Docs
  // tab), so only a successful read replaces it, and the home shows only if that answer is for this folder.
  // The tree stays subscribed while the folder is collapsed (`open` shows or hides the rows only): the header
  // keeps following it, and a refusal that lands then still hides the home. Expanding reads it again.
  const tree = useSWR<FolderTree>(treeKey, fetchScoped, {
    onError: (error) => { if (refused(error)) void mutateCache(treeKey, UNAVAILABLE_TREE, { revalidate: false }); },
  });
  const gone = refused(tree.error);
  const unavailable = tree.data?.unavailable === true;
  // An answer without this folder (another one, or none named) is not this folder's: the home hides too.
  const other = tree.data !== undefined && !unavailable && !isThisFolder(tree.data);
  const stale = gone || unavailable || other;
  const answer = !stale && tree.data?.folder && isThisFolder(tree.data) ? tree.data.folder : undefined;
  // What the server says now: the tree's answer for this folder, and the tab where it is stricter.
  const current = answer ? stricterFolder(folder, answer) : folder;
  const { mutate: rereadTree } = tree;
  const hidden = stale || !current.can_unlink;
  useEffect(() => { onStale(hidden); }, [hidden, onStale]);
  useEffect(() => {
    if (!stale) return;
    let live = true;
    // The tab first (it may name another folder, or none), then this folder's tree again.
    // A failed read of the tab still reads the tree again.
    void onChanged().catch(() => undefined).then(() => { if (live) void rereadTree(); });
    return () => { live = false; };
  }, [stale, onChanged, rereadTree]);
  const data = stale ? undefined : tree.data;
  const nodes = data ? buildDriveTree(data) : [];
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
  const meta = `${current.drive_name ? `in ${current.drive_name} · ` : ''}Chat members ${roleInSentence(current.role)}`;
  if (stale) {
    return (
      <div className="min-w-0" data-testid="space-docs-folder">
        <p data-testid="space-docs-folder-gone" className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
          This folder is no longer available.
        </p>
      </div>
    );
  }
  return (
    <div className="min-w-0" data-testid="space-docs-folder">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1 sm:flex-nowrap">
        <button
          type="button"
          onClick={() => { if (!open) void rereadTree(); setOpen(!open); }}
          aria-expanded={open}
          aria-label={open ? `Collapse ${current.name}` : `Expand ${current.name}`}
          className="deft-control deft-control-sm inline-flex flex-shrink-0 items-center justify-center rounded-md hover:bg-[var(--bg-hover)]" style={{ color: 'var(--on-surface-variant)' }}
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2 py-1">
          <Folder size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
          <span data-testid="space-docs-folder-name" className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{current.name}</span>
        </div>
        {/* Below 640 px the drive and the role take a second line, under the name; from there they sit before the action. */}
        <span data-testid="space-docs-folder-meta" className="order-last w-full truncate pb-1 pl-9 text-[12px] sm:order-none sm:w-auto sm:max-w-[50%] sm:flex-shrink sm:pb-0 sm:pl-0"
          style={{ color: 'var(--on-surface-variant)' }}>{meta}</span>
        {action?.(current)}
      </div>
      {open && (
        <div className="min-w-0">
          {tree.error && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this folder.</p>}
          {!tree.error && !data && (
            <div role="status" aria-label={`Loading ${current.name}`} className="flex flex-col gap-2 px-2 py-1.5">
              <div aria-hidden="true" className="skeleton h-4 w-3/5" />
              <div aria-hidden="true" className="skeleton h-4 w-2/5" />
            </div>
          )}
          {data && nodes.length === 0 && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>This folder is empty.</p>}
          <TreeRows nodes={nodes} depth={1} />
          {current.can_create && (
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

export function SpaceDocsTab({ sessionScope, spaceId, spaceName, isDm, isPublic = false }: {
  sessionScope: SessionScope; spaceId: string; spaceName: string; isDm: boolean;
  /** A public channel: a new folder for it goes in the Workspace drive; otherwise in the viewer's own drive. */
  isPublic?: boolean;
}) {
  const { data: pages, error, mutate, size, setSize, isValidating } = useSWRInfinite<SpaceDocumentsPage>(
    spaceDocumentsPages(sessionScope, spaceId), fetchScoped, { revalidateOnFocus: true, revalidateFirstPage: true },
  );
  const names = useEditorNames(sessionScope);
  const toast = useToast();
  const [linkOpen, setLinkOpen] = useState(false);
  // The folder the unlink dialog opened on: Confirm names that link, and the dialog closes if the link changes.
  const [confirmFolder, setConfirmFolder] = useState<LinkedFolderInfo | null>(null);
  // The link whose home is hidden (its tree was refused, or answered for another folder), or whose tree says it can't be unlinked.
  const [staleLink, setStaleLink] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  // Where the focus goes, asked once the page shows what follows (after Cancel, an unlink or a link): the trigger,
  // or the chat's new home. Tried on the next render only, then dropped, so it can't jump there later.
  const [focusRequest, setFocusRequest] = useState<{ to: 'trigger' | 'home' } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const homeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!focusRequest) return;
    (focusRequest.to === 'trigger' ? triggerRef.current : homeRef.current)?.focus();
    setFocusRequest(null);
  }, [focusRequest]);
  // A refusal (this viewer left the chat, or it is gone): nothing cached may show.
  const gone = refused(error);
  const first = gone ? undefined : pages?.[0];
  const { editable, manageable, loaded: drivesLoaded, reload: reloadDrives } = useLinkableDrives(first?.can_link ? sessionScope : null);
  const canLink = Boolean(first?.can_link) && (editable.length > 0 || manageable.length > 0);
  // A private chat's folder goes in the viewer's own drive: make it when they have none yet (POST /api/drives/mine).
  const [myDriveStatus, setMyDriveStatus] = useState<MyDriveState['status']>('idle');
  const prepareMyDrive = useCallback(async () => {
    setMyDriveStatus('preparing');
    try {
      const res = await api.post('/api/drives/mine', {});
      if (!res.ok) {
        setMyDriveStatus('failed');
        return;
      }
      await reloadDrives();
      setMyDriveStatus('ready');
    } catch {
      setMyDriveStatus('failed');
    }
  }, [reloadDrives]);
  useEffect(() => {
    if (!linkOpen || isPublic || !drivesLoaded || myDriveStatus !== 'idle' || myDrive(editable)) return;
    void prepareMyDrive();
  }, [linkOpen, isPublic, drivesLoaded, myDriveStatus, editable, prepareMyDrive]);
  const myDriveState = useMemo<MyDriveState>(() => ({ status: myDriveStatus, retry: () => { void prepareMyDrive(); } }), [myDriveStatus, prepareMyDrive]);
  const linkedFolder = first?.linked_folder ?? null;
  // The dialog belongs to the link it opened on: another link, none, or no right to unlink closes it.
  const dialogFolder = confirmFolder && linkedFolder && linkedFolder.link_id === confirmFolder.link_id && linkedFolder.can_unlink
    && staleLink !== confirmFolder.link_id ? confirmFolder : null;
  useEffect(() => { if (confirmFolder && !dialogFolder && !unlinking) setConfirmFolder(null); }, [confirmFolder, dialogFolder, unlinking]);
  const linkId = linkedFolder?.link_id ?? null;
  const onStale = useCallback((stale: boolean) => {
    setStaleLink((current) => (stale ? linkId : current === linkId ? null : current));
  }, [linkId]);
  const shared = gone ? [] : (pages ?? []).flatMap((page) => page.shared);
  const last = gone ? undefined : pages?.[pages.length - 1];
  const loadingMore = isValidating && pages !== undefined && size > pages.length;
  const where = isDm ? 'this conversation' : `#${spaceName}`;
  const heading = 'deft-label px-2 pb-1 pt-3';
  const empty = first !== undefined && shared.length === 0;
  const hasHome = Boolean(first?.linked_folder || first?.linked_drive);
  const reload = useCallback(() => mutate(), [mutate]);
  const card = canLink && linkOpen ? (
    <LinkCard editable={editable} manageable={manageable} spaceId={spaceId} spaceName={spaceName} isDm={isDm} isPublic={isPublic}
      myDriveState={myDriveState}
      onCancel={() => { setLinkOpen(false); setFocusRequest({ to: 'trigger' }); }}
      onLinked={async () => { setLinkOpen(false); await mutate(); setFocusRequest({ to: 'home' }); }} />
  ) : null;

  const unlinkFolder = async (folder: LinkedFolderInfo) => {
    setUnlinking(true);
    setHomeError(null);
    try {
      const res = await api.delete(`/api/spaces/${encodeURIComponent(spaceId)}/folder-link`, { link_id: folder.link_id });
      if (res.ok) {
        setConfirmFolder(null);
        toast({ message: `Folder unlinked from ${where}` });
        await mutate();
        setFocusRequest({ to: 'trigger' });
      } else if (res.status === 404) {
        // Gone already: say so only once the tab, read again, answers and has no folder.
        setConfirmFolder(null);
        const now = await mutate();
        if (!now?.[0] || now[0].linked_folder) setHomeError('Could not unlink the folder');
        else toast({ message: `The folder was already unlinked from ${where}` });
      } else {
        setConfirmFolder(null);
        setHomeError(await errorText(res, 'Could not unlink the folder'));
        await mutate();
      }
    } catch {
      setConfirmFolder(null);
      setHomeError('Could not unlink the folder');
    } finally {
      setUnlinking(false);
    }
  };
  const trigger = (className: string, children: ReactNode) => (
    <button ref={triggerRef} type="button" onClick={() => setLinkOpen(true)} className={className}
      style={className.includes('deft-btn') ? undefined : { color: 'var(--primary)' }}>
      {children}
    </button>
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 md:px-4" data-testid="space-docs-tab">
      {gone && (
        <div className="mx-auto w-full max-w-[760px] px-2 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }} data-testid="space-docs-gone">
          You can&apos;t see this chat&apos;s documents any more.
        </div>
      )}
      {error && !gone && !first && (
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
              <div ref={homeRef} tabIndex={-1} className={`${heading} outline-none`}>Linked drive</div>
              <LinkedDrive scope={sessionScope} drive={first.linked_drive} />
            </>
          )}
          {linkedFolder && (
            <>
              <div ref={homeRef} tabIndex={-1} className={`${heading} outline-none`}>Folder</div>
              <LinkedFolderHome key={linkedFolder.link_id} scope={sessionScope} spaceId={spaceId} folder={linkedFolder} onChanged={reload}
                onStale={onStale}
                action={(current) => (current.can_unlink ? (
                  <button type="button" disabled={unlinking} onClick={() => { setHomeError(null); setConfirmFolder(current); }}
                    aria-label={`Unlink ${current.name}`} className="deft-btn deft-btn-ghost deft-btn-sm flex-shrink-0">
                    {unlinking ? 'Unlinking…' : 'Unlink'}
                  </button>
                ) : undefined)} />
              {homeError && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>{homeError}</p>}
              {dialogFolder && (
                <UnlinkFolderDialog folder={dialogFolder} where={where} busy={unlinking}
                  onConfirm={() => { void unlinkFolder(dialogFolder); }} onClose={() => setConfirmFolder(null)} />
              )}
            </>
          )}
          <div className={heading}>Shared into {where}</div>
          {/* Under a linked folder or drive the home is what the tab shows: nothing shared is one plain line, not the empty card. */}
          {empty && hasHome && (
            <p data-testid="space-docs-empty-line" className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              No documents shared into {where} yet.
            </p>
          )}
          {empty && !hasHome && (
            <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-8 text-center" data-testid="space-docs-empty">
              <span className="flex h-10 w-10 items-center justify-center rounded-md" style={{ background: 'var(--surface-container-high)' }}>
                <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />
              </span>
              <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>No documents shared into {where} yet</p>
              <p className="max-w-[420px] text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                Post a document in the chat, or share one with {where} from its Share menu.
              </p>
              {canLink && !linkOpen && trigger('deft-btn deft-btn-secondary mt-1 max-[720px]:mt-1.5 pointer-coarse:mt-1.5', 'Link a folder or drive')}
              {card && <div className="mt-2 flex w-full justify-center">{card}</div>}
            </div>
          )}
          {shared.map((doc) => <DocRow key={doc.id} doc={doc} names={names} />)}
          {last?.next_cursor && (
            <button type="button" disabled={loadingMore} onClick={() => { void setSize(size + 1); }}
              className="deft-btn deft-btn-ghost mt-1 self-start max-[720px]:mt-1.5 pointer-coarse:mt-1.5" style={{ color: 'var(--primary)' }}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
          {error && first && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>Couldn&apos;t load more documents.</p>}
          {canLink && !empty && !linkOpen && trigger(`${rowClass} mt-2 hover:bg-[var(--bg-hover)]`, (
            <><Plus size={14} strokeWidth={1.8} /> <span className="text-[13px] font-medium">Link a folder or drive</span></>
          ))}
          {!empty && card && <div className="mt-2 flex w-full justify-start">{card}</div>}
        </div>
      )}
    </div>
  );
}
