// Feature flag gating Drive Spreadsheets v1 (spec §11).
//
// Explicit DEFT_SHEETS_ENABLED overrides in every environment:
//   - 'true' | '1'  -> ON
//   - 'false' | '0' -> OFF
// When unset, defaults ON in development and test (NODE_ENV !== 'production')
// and OFF in production until the owner enables it.
import { and, eq, type SQL } from 'drizzle-orm';
import type { Context, Next } from 'hono';
import { documents } from '@deft/db/documents';
import { db } from './db.js';

/** True when Drive spreadsheets are enabled for this process. */
export function sheetsEnabled(): boolean {
  const raw = process.env.DEFT_SHEETS_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return process.env.NODE_ENV !== 'production';
}

/**
 * Optional SQL filter for list/search queries over `documents`: returns
 * undefined when spreadsheets are enabled, or `documents.kind = 'document'`
 * when disabled so spreadsheets are completely hidden on the server.
 */
export function visibleDocumentKindCondition(): SQL | undefined {
  return sheetsEnabled() ? undefined : eq(documents.kind, 'document');
}

/** Static non-ID path segments under `/api/documents/*`. */
const STATIC_DOCUMENT_SEGMENTS = new Set([
  'capabilities',
  'cards',
  'favorites',
  'recent',
  'by-legacy',
  'agent-edits',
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

