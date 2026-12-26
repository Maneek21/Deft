// The command palette's Files group: GET /api/search's `files`, files in
// drives found by name (apps/api/src/lib/drive-files.ts).

import { driveLabel, type DriveListItem } from './drive-tree';

export type PaletteFile = { id: string; name: string; mimeType: string; place: string; href: string };

/** A file's own page, `/f/<id>`: one path segment, nothing after it. */
const FILE_HREF = /^\/f\/[^/?#]+$/;

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

/** Where a file is: its drive and folder. The API leaves the drive out for someone who can open only the folder. */
function placeOf(drive: unknown, folderName: unknown): string {
  const named = drive && typeof drive === 'object' ? drive as Pick<DriveListItem, 'name' | 'kind' | 'is_mine' | 'owner_name'> : null;
  return [named ? text(driveLabel(named)) : null, text(folderName)].filter(Boolean).join(' · ') || 'Shared with you';
}

/** The files in a search answer, in its order. Only rows with an id, a name and an `/f/` link are kept; an older API gives none. */
export function paletteFiles(data: unknown): PaletteFile[] {
  const rows = data && typeof data === 'object' ? (data as Record<string, unknown>).files : null;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    if (!row || typeof row !== 'object') return [];
    const { id, name, mime_type, url, drive, folder_name } = row as Record<string, unknown>;
    if (!text(id) || !text(name) || typeof url !== 'string' || !FILE_HREF.test(url)) return [];
    return [{ id: id as string, name: name as string, mimeType: text(mime_type) ?? 'application/octet-stream', place: placeOf(drive, folder_name), href: url }];
  });
}
