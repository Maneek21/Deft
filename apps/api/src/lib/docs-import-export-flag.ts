// Feature flag gating document import and export (Lane IMPEX).
//
// Explicit DEFT_DOCS_IMPORT_EXPORT_ENABLED overrides in every environment:
//   - 'true' | '1'  -> ON
//   - 'false' | '0' -> OFF
// When unset or unrecognized, defaults ON in development and test
// (NODE_ENV !== 'production') and OFF in production until enabled.

/** True when document import and export are enabled for this process. */
export function docsImportExportEnabled(): boolean {
  const raw = process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return process.env.NODE_ENV !== 'production';
}
