// The Drive Spreadsheets switch (spec §11), read from the environment alone:
// this file imports nothing of the database, so the document access rule
// (lib/document-access-sql.ts) can ask it.
//
// DEFT_SHEETS_ENABLED, in every environment (production included):
//   - 'false' | '0' -> OFF (the off switch)
//   - 'true' | '1'  -> ON
//   - unset, or any other value -> ON
// Spreadsheets are part of the launch scope, so a server that sets nothing has
// them; set 'false' to switch them off.
import { sql, type SQL } from 'drizzle-orm';

/** True when Drive spreadsheets are enabled for this process. */
export function sheetsEnabled(): boolean {
  const raw = process.env.DEFT_SHEETS_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return true;
}

/**
 * For hand-written SQL: ` AND <kind> <> 'spreadsheet'` while spreadsheets are
 * switched off, and nothing at all while they are on. `kind` is the
 * statement's own reference to `documents.kind`, under whatever alias it
 * reads the table. It hides exactly the kind the switch is about: a kind
 * added later doesn't vanish with Sheets off.
 */
export function andSpreadsheetsHiddenSql(kind: SQL): SQL {
  return sheetsEnabled() ? sql`` : sql` AND ${kind} <> 'spreadsheet'`;
}
