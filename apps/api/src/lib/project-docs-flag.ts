// The switch for a project's Docs tab and a task's linked docs.
//
// DEFT_PROJECT_DOCS_ENABLED, in every environment (production included):
//   - 'false' or '0' -> off (the off switch)
//   - unset, 'true', '1' or any other value -> on
// as the Sheets switch (lib/sheets-enabled.ts) reads its own. Off, every route
// of routes/linked-documents.ts answers 404 and
// GET /api/linked-documents/capabilities says so, so the web shows neither
// surface.

/** True when project docs and task linked docs are on for this process. */
export function projectDocsEnabled(): boolean {
  const raw = process.env.DEFT_PROJECT_DOCS_ENABLED?.trim().toLowerCase();
  return raw !== 'false' && raw !== '0';
}
