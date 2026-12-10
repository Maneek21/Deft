// The switch for a project's Docs tab and a task's linked docs.
//
// DEFT_PROJECT_DOCS_ENABLED decides in every environment:
//   - 'true' or '1'  -> on
//   - 'false' or '0' -> off
// Unset (or anything else), it is on in development and test
// (NODE_ENV !== 'production') and off in production until the owner turns it
// on. Off, every route of routes/linked-documents.ts answers 404 and
// GET /api/linked-documents/capabilities says so, so the web shows neither
// surface.

/** True when project docs and task linked docs are on for this process. */
export function projectDocsEnabled(): boolean {
  const raw = process.env.DEFT_PROJECT_DOCS_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return process.env.NODE_ENV !== 'production';
}
