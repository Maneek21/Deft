// The switch for the file page's PDF viewer (DEFT_PDF_VIEWER_ENABLED):
//   - 'true' | '1' -> on (trimmed and in any case, as DEFT_DRIVE_FILES_ENABLED reads it)
//   - anything else, or unset -> off, in every environment
// It stays off until the viewer passes on real hardware (council ruling 6). Off,
// GET /api/drive-files/capabilities answers pdf_viewer: false and the file page
// shows a PDF as a download, as before. The bytes route is the same either way.

/** True when the PDF viewer is switched on for this process. */
export function pdfViewerEnabled(): boolean {
  const raw = process.env.DEFT_PDF_VIEWER_ENABLED?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}
