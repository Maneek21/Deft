// Feature flag gating document import and export (Lane IMPEX).
//
// DEFT_DOCS_IMPORT_EXPORT_ENABLED, in every environment (production included):
//   - 'false' | '0' -> OFF (the off switch)
//   - 'true' | '1'  -> ON
//   - unset, or any other value -> ON
// Document import and export are part of the launch scope, so a server that
// sets nothing has them; set 'false' to switch them off.

/** True when document import and export are enabled for this process. */
export function docsImportExportEnabled(): boolean {
  const raw = process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return true;
}
