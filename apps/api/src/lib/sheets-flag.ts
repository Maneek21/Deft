// Feature flag gating Drive Spreadsheets v1 (spec §11). The switch itself is
// read in lib/sheets-enabled.ts. With it off, a spreadsheet is hidden in two
// layers: the document access rule (lib/document-access-sql.ts) says nobody
// can open one, so every reader, notice and event that asks the rule agrees;
// and the lists and the /api/documents/:id routes carry the checks below.
import { and, eq, ne, type SQL } from 'drizzle-orm';
import type { Context, Next } from 'hono';
import { documents } from '@deft/db/documents';
import { db } from './db.js';
import { sheetsEnabled } from './sheets-enabled.js';

export { sheetsEnabled };

/**
 * Optional SQL filter for list/search queries over `documents`: returns
 * undefined when spreadsheets are enabled, or `documents.kind <> 'spreadsheet'`
 * when disabled so spreadsheets are completely hidden on the server. It names
 * the kind the switch is about, as the access rule does: a kind added later
 * doesn't vanish with Sheets off.
 */
export function visibleDocumentKindCondition(): SQL | undefined {
  return sheetsEnabled() ? undefined : ne(documents.kind, 'spreadsheet');
}

/** Static non-ID path segments under `/api/documents/*`. */
const STATIC_DOCUMENT_SEGMENTS = new Set([
  'capabilities',
  'cards',
  'favorites',
  'recent',
  'by-legacy',
  'agent-edits',
  'import',
  'import-csv',
]);

/**
 * Fail-closed Hono middleware mounted before `/api/documents/:id*` routes:
 * when `DEFT_SHEETS_ENABLED` is off, any request naming an existing
 * spreadsheet row answers `404 NOT_FOUND` so spreadsheets stay completely
 * hidden without revealing existence. Zero DB queries when enabled.
 */
export async function hideDisabledSpreadsheetsMiddleware(c: Context, next: Next) {
  if (sheetsEnabled()) return next();
  const id = c.req.param('id');
  if (!id || STATIC_DOCUMENT_SEGMENTS.has(id)) return next();
  const user = c.get('user') as { org_id?: string } | undefined;
  if (!user?.org_id) return next();
  const [row] = await db.select({ kind: documents.kind }).from(documents)
    .where(and(eq(documents.id, id), eq(documents.org_id, user.org_id)))
    .limit(1);
  if (row?.kind === 'spreadsheet') {
    return c.json({ error: 'Document not found', code: 'NOT_FOUND' }, 404);
  }
  return next();
}

