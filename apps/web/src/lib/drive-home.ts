// Drive Home (/drive, /drive/favorites, /drive/shared): Favourites, Recent
// and Shared with me. The API answers documents and drive files apart
// (GET /api/documents/favorites|recent|shared, GET /api/drive-files/
// favorites|recent); these helpers turn both into one kind of item and merge
// them. Every list is the caller's live view: the API drops anything they
// can no longer open, so nothing here decides access.

import { CATEGORY_LABEL, driveFileCategory, type DriveFileDto } from './drive-files';
import { driveLabel, type DriveListItem } from './drive-tree';

export const FAVORITE_DOCUMENTS_KEY = '/api/documents/favorites';
export const RECENT_DOCUMENTS_KEY = '/api/documents/recent';
export const SHARED_DOCUMENTS_KEY = '/api/documents/shared';
export const FAVORITE_FILES_KEY = '/api/drive-files/favorites';
export const RECENT_FILES_KEY = '/api/drive-files/recent';

/** How many favourites the strip on /drive shows before "See all". */
export const FAVORITES_STRIP_LIMIT = 8;
/** Recent on /drive: the newest across documents and files (each API answers its own 20). */
export const RECENT_LIMIT = 20;
/** The most documents, or files, a favourites or shared list of the API holds. */
export const HOME_LIST_LIMIT = 200;

/** A document as the recent, favourites and shared lists answer it (the viewer's projection). */
export type HomeDocumentDto = {
  id: string; title: string; icon: string | null; drive_id: string; folder_id: string | null; parent_document_id: string | null;
  /** A document or a spreadsheet; an answer without it reads as a document. */
  kind?: 'document' | 'spreadsheet';
  last_edited_at: string | null; updated_at: string;
  /** Favourites only: when the caller starred it. */
  favorited_at?: string;
};

/** A drive file as the recent and favourites lists answer it. */
export type HomeFileDto = DriveFileDto & { favorited_at?: string };

export type HomeKind = 'document' | 'file';

export type HomeItem = {
  kind: HomeKind; id: string; title: string; icon: string | null; driveId: string; href: string;
  /** "Doc", "Sheet", or the file's type ("PDF", "Image", …). */
  typeLabel: string;
  /** A document's kind, for its label and icon; unset on a file. */
  documentKind?: 'document' | 'spreadsheet';
  /** The last edit (a document) or change (a file): ISO time. */
  editedAt: string;
  /** When the caller starred it; null outside Favourites. */
  favoritedAt: string | null;
  /** A file's type and size, for its icon. */
  file?: { mimeType: string; sizeBytes: number };
};

export type HomeFilter = 'all' | 'documents' | 'files';

/** One key per starred thing: documents and files have separate id spaces. */
export const starKey = (kind: HomeKind, id: string) => `${kind}:${id}`;

export function documentItem(doc: HomeDocumentDto): HomeItem {
  const documentKind = doc.kind === 'spreadsheet' ? 'spreadsheet' : 'document';
  return {
    kind: 'document', id: doc.id, title: doc.title || 'Untitled', icon: doc.icon, driveId: doc.drive_id,
    href: `/d/${encodeURIComponent(doc.id)}`, typeLabel: documentKind === 'spreadsheet' ? 'Sheet' : 'Doc', documentKind,
    editedAt: doc.last_edited_at ?? doc.updated_at, favoritedAt: doc.favorited_at ?? null,
  };
}

export function fileItem(file: HomeFileDto): HomeItem {
  return {
    kind: 'file', id: file.id, title: file.name, icon: null, driveId: file.drive_id,
    href: `/f/${encodeURIComponent(file.id)}`, typeLabel: CATEGORY_LABEL[driveFileCategory(file)], editedAt: file.updated_at,
    favoritedAt: file.favorited_at ?? null, file: { mimeType: file.mime_type, sizeBytes: file.size_bytes },
  };
}

const time = (iso: string | null) => {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? 0 : at;
};

/** Newest first by `at`; ties by kind, then id, so the order never flickers between reads. */
const newestFirst = (at: (item: HomeItem) => string | null) => (a: HomeItem, b: HomeItem) =>
  time(at(b)) - time(at(a)) || starKey(a.kind, a.id).localeCompare(starKey(b.kind, b.id));

/**
 * Favourites: the starred documents (doc_favorites) and starred files
 * (drive_file_favorites) as one list, newest star first.
 */
export function mergeFavorites(documents: readonly HomeDocumentDto[], files: readonly HomeFileDto[]): HomeItem[] {
  return [...documents.map(documentItem), ...files.map(fileItem)].sort(newestFirst((item) => item.favoritedAt));
}

/** Recent: the newest edits across documents and files, at most `limit`. */
export function mergeRecent(documents: readonly HomeDocumentDto[], files: readonly HomeFileDto[], limit = RECENT_LIMIT): HomeItem[] {
  return [...documents.map(documentItem), ...files.map(fileItem)].sort(newestFirst((item) => item.editedAt)).slice(0, limit);
}

/** "Documents" keeps documents and spreadsheets (both open at /d/…); "Files" keeps drive files. */
export function filterItems(items: readonly HomeItem[], filter: HomeFilter): HomeItem[] {
  if (filter === 'documents') return items.filter((item) => item.kind === 'document');
  if (filter === 'files') return items.filter((item) => item.kind === 'file');
  return [...items];
}

/** Where an item lives: its drive, or "Shared with you" when that drive isn't one the caller can open. */
export function itemLocation(item: Pick<HomeItem, 'driveId'>, drives: ReadonlyMap<string, DriveListItem>): string {
  const drive = drives.get(item.driveId);
  return drive && drive.role ? driveLabel(drive) : 'Shared with you';
}
