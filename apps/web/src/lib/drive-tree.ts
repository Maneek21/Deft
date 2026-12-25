// The drive tree the sidebar and the drive page draw (spec 5.1). The API's
// GET /api/drives/:id/tree answers flat lists; relationships the viewer can't
// see come back null, so an item whose folder or parent page is hidden is
// shown at the top level rather than dropped (rule C4).

import { ROLE_LABEL } from './document-copy';
import type { DriveFileDto } from './drive-files';

export type FolderDto = { id: string; parent_folder_id: string | null; name: string; position: number };
/** What is in a folder, at every depth, as the API counts it. */
export type FolderContents = { folders: number; documents: number; files: number };

/** "3 documents, 2 files and 1 folder"; empty when there is nothing. */
export function contentsLine({ documents, files, folders }: FolderContents): string {
  const parts = ([[documents, 'document'], [files, 'file'], [folders, 'folder']] as const)
    .filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}${count === 1 ? '' : 's'}`);
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export type DocumentDto = {
  id: string; kind?: 'document' | 'spreadsheet'; title: string; icon: string | null; folder_id: string | null; parent_document_id: string | null;
  position: number; updated_at: string;
  /** ISO UTC time of the last edit, as GET /api/documents/:id gives it. */
  last_edited_at?: string | null;
  /** The last editor's user id: name ordinary people through /api/members (a hidden person is "Someone"), and Defty through org.defty_user_id. */
  last_edited_by?: string | null;
};
export type DriveTreeNode = {
  type: 'folder' | 'document' | 'file'; kind?: 'document' | 'spreadsheet'; id: string; title: string; icon: string | null; children: DriveTreeNode[];
  /** A file in the drive (lib/drive-files.ts): its type and size. Only on `type: 'file'`. */
  file?: { sizeBytes: number; mimeType: string; versionCount: number };
  /** A document's own last edit; for a folder, the newest among everything under it. Null when there is none. */
  lastEditedAt: string | null;
  /** Who made that edit (a user id), or null. */
  lastEditedBy: string | null;
};

export type DriveListItem = {
  id: string; name: string; icon: string | null; kind: 'open' | 'private' | 'personal'; system_key: string | null;
  role: 'full' | 'edit' | 'comment' | 'view' | null; default_role: string | null; frozen: boolean; pinned: boolean; admin_listed: boolean;
  /** A direct grant, or a seat in a chat that holds one. Never an admin's implicit access or an open drive's default. */
  is_member: boolean;
  /** The caller's own personal drive. */
  is_mine: boolean;
  /** For another person's personal drive: the owner's name, or null when the people rule hides them. */
  owner_name: string | null;
};

/** How a drive is named on screen. Every personal drive is stored as "My drive", so only the caller's own is shown that way. */
export function driveLabel(drive: Pick<DriveListItem, 'name' | 'kind' | 'is_mine' | 'owner_name'>): string {
  if (drive.is_mine) return 'My drive';
  if (drive.kind === 'personal') return drive.owner_name ? `${drive.owner_name}'s drive` : 'A shared personal drive';
  return drive.name;
}

const DEFAULT_ROLE_LABEL: Readonly<Record<string, string>> = ROLE_LABEL;

/** Who can open a drive, said under its title on the drive page (design 3.1). Empty until the drive list has the drive. */
export function driveAccessLine(drive: DriveListItem | undefined, orgName: string): string {
  if (!drive) return '';
  if (drive.kind === 'personal') return drive.is_mine ? 'Only you, and people you share with' : driveLabel(drive);
  if (drive.kind === 'private') return 'Private drive';
  const role = drive.default_role ? DEFAULT_ROLE_LABEL[drive.default_role] : undefined;
  return role ? `Everyone in ${orgName} · ${role}` : `Everyone in ${orgName}`;
}

export type DriveTab = 'documents' | 'trash' | 'members';

/** The tab to show: the requested one when the viewer may see it, else 'documents'. The admin path shows only Members. */
export function allowedDriveTab(requested: string | null, access: { canEdit: boolean; canManage: boolean; adminPath: boolean }): DriveTab {
  if (access.adminPath) return 'members';
  if (requested === 'trash' && access.canEdit) return 'trash';
  if (requested === 'members' && access.canManage) return 'members';
  return 'documents';
}

export type DriveSort = 'drive' | 'name-asc' | 'name-desc' | 'edited-desc';

const byName = (a: DriveTreeNode, b: DriveTreeNode) =>
  a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
const editedTime = (node: DriveTreeNode) => {
  const time = node.lastEditedAt ? Date.parse(node.lastEditedAt) : NaN;
  return Number.isNaN(time) ? -Infinity : time;
};
const SORTS: Record<Exclude<DriveSort, 'drive'>, (a: DriveTreeNode, b: DriveTreeNode) => number> = {
  'name-asc': byName,
  'name-desc': (a, b) => byName(b, a),
  'edited-desc': (a, b) => editedTime(b) - editedTime(a) || byName(a, b),
};

/**
 * A sorted copy of the tree. Folders come before everything else at every
 * level; documents and files sort together by name or last edit, and the
 * drive's own order ('drive') keeps documents in place with files after them.
 */
export function sortDriveTree(nodes: DriveTreeNode[], sort: DriveSort): DriveTreeNode[] {
  const order = (list: DriveTreeNode[]) => (sort === 'drive' ? [...list] : [...list].sort(SORTS[sort]));
  const level = (list: DriveTreeNode[]): DriveTreeNode[] => [
    ...order(list.filter((n) => n.type === 'folder')),
    ...(sort === 'drive'
      ? [...list.filter((n) => n.type === 'document'), ...list.filter((n) => n.type === 'file')]
      : order(list.filter((n) => n.type !== 'folder'))),
  ].map((node) => ({ ...node, children: level(node.children) }));
  return level(nodes);
}

/** Documents and files whose title holds `query` (any case), depth-first, each with the titles of the folders and pages above it. */
export function searchDriveTree(nodes: DriveTreeNode[], query: string): Array<{ node: DriveTreeNode; path: string[] }> {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const hits: Array<{ node: DriveTreeNode; path: string[] }> = [];
  const walk = (list: DriveTreeNode[], path: string[]) => {
    for (const node of list) {
      if (node.type !== 'folder' && node.title.toLocaleLowerCase().includes(needle)) hits.push({ node, path });
      walk(node.children, [...path, node.title || 'Untitled']);
    }
  };
  walk(nodes, []);
  return hits;
}

/** The drives the sidebar lists: your own, then those you belong to or pinned. Others are found through Browse. */
export function sidebarDrives(drives: DriveListItem[]): { mine: DriveListItem | null; others: DriveListItem[] } {
  const openable = drives.filter((d) => d.role !== null && !d.frozen);
  const mine = openable.find((d) => d.is_mine) ?? null;
  const others = openable.filter((d) => !d.is_mine && (d.is_member || d.pinned));
  return { mine, others };
}

/** The most top-level rows a sidebar drive branch shows before "Show all {n}" (design 3.1: keeps the tree clear of Settings at 390 px). */
export const SIDEBAR_BRANCH_LIMIT = 12;

const byLabel = (a: DriveListItem, b: DriveListItem) =>
  driveLabel(a).localeCompare(driveLabel(b), undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id);

/**
 * The two sections of /drive (design 3.1). yours: My drive first, then drives you belong to or pinned, by label;
 * other: open drives you can open but haven't joined, by label. Frozen drives and admin-only listings (no role) are left out.
 */
export function drivesIndexSections(drives: DriveListItem[]): { yours: DriveListItem[]; other: DriveListItem[] } {
  const openable = drives.filter((d) => d.role !== null && !d.frozen);
  const yours = [
    ...openable.filter((d) => d.is_mine),
    ...openable.filter((d) => !d.is_mine && (d.is_member || d.pinned)).sort(byLabel),
  ];
  const inYours = new Set(yours.map((d) => d.id));
  const other = openable.filter((d) => d.kind === 'open' && !inYours.has(d.id)).sort(byLabel);
  return { yours, other };
}

/** The Drive nav item also stays active on document pages (/d/…) and file pages (/f/…); /drive/… is covered by the generic check. */
export function isDriveNavActive(pathname: string, href: string): boolean {
  return href === '/drive' && (pathname.startsWith('/d/') || pathname.startsWith('/f/'));
}

const byPositionThenTitle = (a: { position: number; title: string; id: string }, b: { position: number; title: string; id: string }) =>
  a.position - b.position || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);

/** Builds the tree; `files` (files in drives, lib/drive-files.ts) go in their folder after its documents, by name. */
export function buildDriveTree(tree: { folders: FolderDto[]; documents: DocumentDto[]; files?: DriveFileDto[] }): DriveTreeNode[] {
  type Sortable = { node: DriveTreeNode; position: number; title: string; id: string };
  const folderIds = new Set(tree.folders.map((f) => f.id));
  const documentIds = new Set(tree.documents.map((d) => d.id));
  const folders = new Map<string, Sortable>();
  const documents = new Map<string, Sortable>();
  for (const f of tree.folders) {
    folders.set(f.id, {
      node: { type: 'folder', id: f.id, title: f.name, icon: null, children: [], lastEditedAt: null, lastEditedBy: null },
      position: f.position, title: f.name, id: f.id,
    });
  }
  for (const d of tree.documents) {
    documents.set(d.id, {
      node: {
        type: 'document', kind: d.kind, id: d.id, title: d.title, icon: d.icon, children: [],
        lastEditedAt: d.last_edited_at ?? null, lastEditedBy: d.last_edited_by ?? null,
      },
      position: d.position, title: d.title, id: d.id,
    });
  }
  const childFolders = new Map<string | null, Sortable[]>();
  const childDocs = new Map<string | null, Sortable[]>();
  const childFiles = new Map<string | null, DriveTreeNode[]>();
  const byFileName = (a: DriveFileDto, b: DriveFileDto) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  for (const f of [...(tree.files ?? [])].sort(byFileName)) {
    // A file whose folder isn't listed shows at the top, as a document does.
    const key = f.folder_id && folderIds.has(f.folder_id) ? f.folder_id : null;
    const list = childFiles.get(key) ?? [];
    list.push({
      type: 'file', id: f.id, title: f.name, icon: null, children: [],
      lastEditedAt: f.updated_at, lastEditedBy: f.updated_by,
      file: { sizeBytes: f.size_bytes, mimeType: f.mime_type, versionCount: f.version_count },
    });
    childFiles.set(key, list);
  }
  const add = (map: Map<string | null, Sortable[]>, key: string | null, item: Sortable) => {
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  };
  for (const f of tree.folders) add(childFolders, f.parent_folder_id && folderIds.has(f.parent_folder_id) ? f.parent_folder_id : null, folders.get(f.id)!);
  // A document sits under its parent page when that page is listed, else in its folder when listed, else at the top.
  for (const d of tree.documents) {
    const item = documents.get(d.id)!;
    if (d.parent_document_id && documentIds.has(d.parent_document_id) && d.parent_document_id !== d.id) {
      add(childDocs, `d:${d.parent_document_id}`, item);
    } else {
      add(childDocs, d.folder_id && folderIds.has(d.folder_id) ? `f:${d.folder_id}` : null, item);
    }
  }
  type LastEdit = { at: string; time: number; by: string | null };
  const newer = (a: LastEdit | null, b: LastEdit | null) => (b && (!a || b.time > a.time) ? b : a);
  const ownEdit = (node: DriveTreeNode): LastEdit | null => {
    const time = node.lastEditedAt ? Date.parse(node.lastEditedAt) : NaN;
    return node.lastEditedAt && !Number.isNaN(time) ? { at: node.lastEditedAt, time, by: node.lastEditedBy } : null;
  };
  // Fills a node's children and answers the newest edit in its subtree (its own included, for a document). A folder
  // takes that newest edit of its descendants, with its editor; on a tie the first in display order wins.
  const fill = (node: DriveTreeNode, seen: Set<string>): LastEdit | null => {
    if (seen.has(node.id)) return null;
    seen.add(node.id);
    if (node.type === 'folder') {
      node.children = [
        ...(childFolders.get(node.id) ?? []).sort(byPositionThenTitle).map((s) => s.node),
        ...(childDocs.get(`f:${node.id}`) ?? []).sort(byPositionThenTitle).map((s) => s.node),
        ...(childFiles.get(node.id) ?? []),
      ];
    } else if (node.type === 'file') {
      return ownEdit(node);
    } else {
      node.children = (childDocs.get(`d:${node.id}`) ?? []).sort(byPositionThenTitle).map((s) => s.node);
    }
    let newest: LastEdit | null = null;
    for (const child of node.children) newest = newer(newest, fill(child, seen));
    if (node.type === 'folder') {
      node.lastEditedAt = newest?.at ?? null;
      node.lastEditedBy = newest?.by ?? null;
      return newest;
    }
    return newer(ownEdit(node), newest);
  };
  const roots = [
    ...(childFolders.get(null) ?? []).sort(byPositionThenTitle).map((s) => s.node),
    ...(childDocs.get(null) ?? []).sort(byPositionThenTitle).map((s) => s.node),
    ...(childFiles.get(null) ?? []),
  ];
  const seen = new Set<string>();
  for (const root of roots) fill(root, seen);
  return roots;
}
