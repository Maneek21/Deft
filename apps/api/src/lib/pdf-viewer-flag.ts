// The switch for the file page's PDF viewer (DEFT_PDF_VIEWER_ENABLED), with the
// same semantics as DEFT_DRIVE_FILES_ENABLED, in every environment (production
// included):
//   - 'false' | '0' -> off (the off switch)
//   - 'true' | '1'  -> on
//   - anything else, or unset -> on
// The viewer is part of the launch scope by the owner's decision of 11 Dec 2026,
// so a server that sets nothing has it; set 'false' to switch it off. It is on
// only while files in drives are on too (GET /api/drive-files/capabilities).
// Off, capabilities answer pdf_viewer: false and the file page shows a PDF as a
// download. The bytes route is the same either way.

/** True when the PDF viewer is switched on for this process. */
export function pdfViewerEnabled(): boolean {
  const raw = process.env.DEFT_PDF_VIEWER_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return true;
}
