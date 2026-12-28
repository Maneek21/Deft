// Files in drives on the web (API: apps/api/src/routes/drive-files.ts). The
// shapes the API answers, the SWR keys, how a file is previewed, and
// uploading with progress. Upload lives here and in
// components/drive/drive-upload.tsx, apart from the drive page, so it can
// move into a "+ New" menu later without changes.

import { api, sendFile } from './api';
import { sessionHeld } from './session-writer';

export const DRIVE_FILES_CAPABILITIES_KEY = '/api/drive-files/capabilities';
export const driveFilesKey = (driveId: string) => `/api/drive-files?drive_id=${encodeURIComponent(driveId)}`;
export const driveFileTrashKey = (driveId: string) => `/api/drive-files/trash?drive_id=${encodeURIComponent(driveId)}`;
export const driveFileKey = (fileId: string) => `/api/drive-files/${encodeURIComponent(fileId)}`;
/**
 * The file page's detail request: none unless the API says files are on (`files_enabled`). With
 * no key nothing is asked for and nothing cached under the file's key is shown, so a page opened
 * or left open while files are switched off shows no file.
 */
export const driveFilePageKey = (fileId: string, filesEnabled: boolean): string | null => (filesEnabled ? driveFileKey(fileId) : null);
export const driveFileVersionsKey = (fileId: string) => `/api/drive-files/${encodeURIComponent(fileId)}/versions`;
export const driveFilePreviewKey = (fileId: string) => `/api/drive-files/${encodeURIComponent(fileId)}/preview`;
/** The bytes' address; `preview` marks a read for the file page's preview in the audit entry (it is a download either way). */
export const driveFileContentPath = (fileId: string, versionId?: string | null, purpose: 'download' | 'preview' = 'download') => {
  const query = [versionId ? `version=${encodeURIComponent(versionId)}` : null, purpose === 'preview' ? 'purpose=preview' : null].filter(Boolean);
  return `/api/drive-files/${encodeURIComponent(fileId)}/content${query.length > 0 ? `?${query.join('&')}` : ''}`;
};

export type DriveFileServerPreview = 'image' | 'text' | 'csv' | 'none';

/** A file in a drive, as GET /api/drive-files answers it. */
export type DriveFileDto = {
  id: string; drive_id: string; folder_id: string | null; name: string;
  size_bytes: number; mime_type: string; kind: string; version_count: number;
  preview: DriveFileServerPreview; download_only: boolean;
  created_by: string | null; created_at: string; updated_by: string | null; updated_at: string;
};

export type DriveFileTrashItem = {
  id: string; name: string; size_bytes: number; mime_type: string; deleted_at: string | null; deleted_by: string | null;
};

export type DriveFileDetail = {
  file: DriveFileDto;
  /** `name` is null for someone who reaches the file only through a chat's folder (no role on the drive): no drive crumb. */
  /** `name` and `kind` are null for someone who reaches the file only through a chat's folder. */
  drive: { id: string; name: string | null; kind: string | null };
  /** For that person, from the chat's folder down. */
  folders: Array<{ id: string; name: string }>;
  role: 'full' | 'edit' | 'comment' | 'view';
  can_edit: boolean; can_see_versions: boolean; can_delete_forever: boolean;
};

export type DriveFileVersion = {
  id: string; version_number: number; created_by: string | null; created_at: string;
  size_bytes: number; mime_type: string; current: boolean;
};

/** "0 B", "980 B", "12.4 KB", "3.1 MB", "1.2 GB" (1024-based, as the 50 MB limit is). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')} ${units[unit]}`;
}

export type DriveFileCategory = 'image' | 'pdf' | 'text' | 'spreadsheet' | 'document' | 'presentation' | 'archive' | 'audio' | 'video' | 'other';

const EXTENSION_CATEGORY: Record<string, DriveFileCategory> = {
  pdf: 'pdf', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', heic: 'image', bmp: 'image', tif: 'image', tiff: 'image',
  txt: 'text', md: 'text', markdown: 'text', json: 'text', log: 'text',
  csv: 'spreadsheet', tsv: 'spreadsheet', xlsx: 'spreadsheet', xls: 'spreadsheet', ods: 'spreadsheet', numbers: 'spreadsheet',
  docx: 'document', doc: 'document', odt: 'document', rtf: 'document', pages: 'document',
  pptx: 'presentation', ppt: 'presentation', odp: 'presentation', key: 'presentation',
  zip: 'archive', gz: 'archive', tgz: 'archive', '7z': 'archive', rar: 'archive', tar: 'archive',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video',
};

/** What kind of file it is, for its icon and its type label: by detected type first, then by extension. */
export function driveFileCategory(file: Pick<DriveFileDto, 'name' | 'mime_type'>): DriveFileCategory {
  const type = file.mime_type.toLowerCase();
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('image/') && type !== 'image/svg+xml') return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  if (type === 'text/csv' || type === 'text/tab-separated-values') return 'spreadsheet';
  const dot = file.name.lastIndexOf('.');
  const extension = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : '';
  return EXTENSION_CATEGORY[extension] ?? (type.startsWith('text/') ? 'text' : 'other');
}

export const CATEGORY_LABEL: Record<DriveFileCategory, string> = {
  image: 'Image', pdf: 'PDF', text: 'Text', spreadsheet: 'Spreadsheet', document: 'Document', presentation: 'Presentation',
  archive: 'Archive', audio: 'Audio', video: 'Video', other: 'File',
};

/**
 * The image types the file page shows, and the only Blob types it ever makes
 * (the API's answer is intersected with this list, never trusted alone). No
 * SVG, no HTML: a blob of either would run on Deft's origin.
 */
export const PREVIEW_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export type DrivePreviewChoice =
  | { kind: 'image'; blobType: string }
  | { kind: 'text' }
  | { kind: 'csv'; delimiter: ',' | '\t' }
  | { kind: 'download'; reason: 'pdf' | 'download_only' | 'no_preview' };

/**
 * How the file page shows a file. Images (a type on both the API's and this
 * list, and the API says it previews) in <img> from a Blob of that type;
 * text and CSV through GET /:id/preview; everything else, PDF included
 * (download-only at launch), as a download with its icon.
 */
export function chooseDrivePreview(file: Pick<DriveFileDto, 'preview' | 'mime_type' | 'download_only' | 'name'>): DrivePreviewChoice {
  const type = file.mime_type.toLowerCase();
  if (file.download_only) return { kind: 'download', reason: 'download_only' };
  if (file.preview === 'image' && PREVIEW_IMAGE_TYPES.has(type)) return { kind: 'image', blobType: type };
  if (file.preview === 'csv') return { kind: 'csv', delimiter: type === 'text/tab-separated-values' || /\.tsv$/i.test(file.name) ? '\t' : ',' };
  if (file.preview === 'text') return { kind: 'text' };
  return { kind: 'download', reason: type === 'application/pdf' ? 'pdf' : 'no_preview' };
}

/** The most rows and columns a CSV preview shows. */
export const CSV_PREVIEW_ROWS = 500;
export const CSV_PREVIEW_COLUMNS = 50;

/** Parses CSV (or TSV) text for the preview table: quoted fields, doubled quotes, CRLF; at most `maxRows` × `maxColumns`. */
export function parseCsvPreview(text: string, delimiter: ',' | '\t' = ',', maxRows = CSV_PREVIEW_ROWS, maxColumns = CSV_PREVIEW_COLUMNS): {
  rows: string[][]; truncatedRows: boolean; truncatedColumns: boolean;
} {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let truncatedColumns = false;
  let truncatedRows = false;
  const endField = () => {
    if (row.length < maxColumns) row.push(field); else truncatedColumns = true;
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) endField();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      endRow();
      if (rows.length >= maxRows) {
        truncatedRows = i + 1 < text.length;
        return { rows, truncatedRows, truncatedColumns };
      }
    } else field += ch;
  }
  if (field !== '' || row.length > 0) endRow();
  return { rows, truncatedRows, truncatedColumns };
}

/** Why a file can't be uploaded before sending it, or null. */
export function uploadProblem(file: { name: string; size: number }, maxBytes: number): string | null {
  if (!file.name.trim()) return 'This file has no name.';
  if (file.size > maxBytes) return `${file.name} is larger than ${formatBytes(maxBytes)}, the most a file can be.`;
  return null;
}

export type UploadOutcome = { ok: true; file: DriveFileDto } | { ok: false; message: string; cancelled?: boolean };

function refusalMessage(status: number, body: unknown, fallback: string): string {
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === 'string' && error.trim()) return error;
  if (status === 0) return 'Could not reach the server. Check your connection and try again.';
  return fallback;
}

/**
 * Uploads one file (a new file in `driveId`, at its root or in `folderId`;
 * or, with `fileId`, a new version of that file), reporting progress.
 */
export async function uploadDriveFile(target: { driveId: string; folderId?: string | null } | { fileId: string }, file: File, options: {
  onProgress?: (sent: number, total: number) => void; signal?: AbortSignal;
} = {}): Promise<UploadOutcome> {
  const path = 'fileId' in target
    ? `/api/drive-files/${encodeURIComponent(target.fileId)}/versions`
    : `/api/drive-files?drive_id=${encodeURIComponent(target.driveId)}${target.folderId ? `&folder_id=${encodeURIComponent(target.folderId)}` : ''}`;
  try {
    const sent = await sendFile(path, file, {
      headers: { 'X-Deft-File-Name': encodeURIComponent(file.name) }, onProgress: options.onProgress, signal: options.signal,
    });
    if (sent.aborted) return { ok: false, message: 'Upload cancelled.', cancelled: true };
    if (sent.status === 201) {
      const uploaded = (sent.body as { file?: DriveFileDto } | null)?.file;
      if (uploaded) return { ok: true, file: uploaded };
    }
    return { ok: false, message: refusalMessage(sent.status, sent.body, `Could not upload ${file.name}.`) };
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
  }
}

/**
 * The bytes of a version (the current one without `versionId`) as a Blob of `type`, which the caller chose from its own
 * allowlist. `onProgress` is told how many bytes have arrived.
 */
export async function fetchDriveFileBlob(fileId: string, type: string, versionId?: string | null, signal?: AbortSignal,
  purpose: 'download' | 'preview' = 'download', onProgress?: (received: number) => void): Promise<Blob> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await api.fetch(driveFileContentPath(fileId, versionId, purpose), { signal });
    // 503: the file is busy for a moment (FILE_BUSY); try again shortly.
    if (res.status === 503 && attempt < 2) { await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1))); continue; }
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: unknown } | null;
      throw new Error(typeof body?.error === 'string' ? body.error : 'Could not open the file.');
    }
    if (!onProgress || !res.body) return new Blob([await res.arrayBuffer()], { type });
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      chunks.push(part.value);
      received += part.value.byteLength;
      onProgress(received);
    }
    return new Blob(chunks, { type });
  }
  throw new Error('Could not open the file.');
}

/** Downloads a version under `name`: always as application/octet-stream, so the browser saves it and never shows it here. */
export async function downloadDriveFile(fileId: string, name: string, versionId?: string | null): Promise<void> {
  const held = sessionHeld();
  const file = await fetchDriveFileBlob(fileId, 'application/octet-stream', versionId);
  // Not for the next person who signs in here.
  if (held()) saveBlob(file, name);
}

/** Said after a restore or a move that made the file's links work again (`links_work_again` in the API's answer). */
export const LINKS_WORK_AGAIN = 'Its links for people outside work again.';

/** Has the browser save `blob` as `name`. The caller made it application/octet-stream. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Long enough for the browser to start saving; a download never needs it after.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
