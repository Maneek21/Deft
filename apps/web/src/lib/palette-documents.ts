// The command palette's Documents group (Connected Documents, plan Task A2):
// GET /api/search's `documents` group, found by title or text and ranked by
// the API, then the documents of the Knowledge notes group (`privateNotes`)
// it doesn't already list.

export type PaletteDocument = { id: string; title: string; icon: string | null; href: string };

/** A document's own page, `/d/<id>`: one path segment, nothing after it. */
const DOCUMENT_HREF = /^\/d\/[^/?#]+$/;

function groupRows(data: unknown, group: 'documents' | 'privateNotes'): unknown[] {
  if (!data || typeof data !== 'object') return [];
  const rows = (data as Record<string, unknown>)[group];
  return Array.isArray(rows) ? rows : [];
}

function paletteDocument(row: unknown): PaletteDocument | null {
  if (!row || typeof row !== 'object') return null;
  const { id, title, icon, url } = row as Record<string, unknown>;
  if (typeof id !== 'string' || !id || typeof url !== 'string' || !DOCUMENT_HREF.test(url)) return null;
  return {
    id,
    title: typeof title === 'string' && title.trim() ? title : 'Untitled',
    icon: typeof icon === 'string' && icon.trim() ? icon : null,
    href: url,
  };
}

/**
 * The palette's documents in a search answer: the `documents` group first,
 * then each `privateNotes` row not already listed, at most `max`. Only rows
 * with an id and a `/d/` link are kept; an empty title reads "Untitled". An
 * answer from an older API, with no documents group, gives the notes alone.
 */
export function paletteDocuments(data: unknown, max = 8): PaletteDocument[] {
  const listed = new Set<string>();
  const out: PaletteDocument[] = [];
  for (const row of [...groupRows(data, 'documents'), ...groupRows(data, 'privateNotes')]) {
    if (out.length >= max) break;
    const entry = paletteDocument(row);
    if (!entry || listed.has(entry.id)) continue;
    listed.add(entry.id);
    out.push(entry);
  }
  return out;
}
