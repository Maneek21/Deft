'use client';

// The file page's PDF viewer (lib/pdf-viewer/host.ts), shown only when the API's
// capabilities say pdf_viewer (DEFT_PDF_VIEWER_ENABLED, on by default).
//
// Images (council ruling 1): a document opens on pdf.js's default image path unless
// the frame's boot probe found no ImageBitmap in its worker, in which case it opens
// with raw pixels straight away. Any counted signal (pdf.js reported something it
// couldn't paint) re-opens the document once with raw pixels at the same page; if the
// signal comes back, the notice below shows. Raw pixels are kept for
// the rest of the session only if the probe failed or the re-open cleared the signal.
// Any failure or deadline ends the frame and shows the download card instead.

import { useEffect, useRef, useState, type JSX } from 'react';
import { Download } from 'lucide-react';
import { fetchDriveFileBlob, type DriveFileDto } from '@/lib/drive-files';
import { PDF_MAX_PAGES_SHOWN, PdfViewerSession, type PdfEndReason, type PdfViewerEvent } from '@/lib/pdf-viewer/host';
import { DriveFileIcon } from './drive-file-icon';

// Generic (ruling 7 Dec): a counted signal can be any stream pdf.js dropped, not only an image.
export const PDF_PART_MISSING_NOTICE = 'Part of this file may not show here. Download it to see everything.';

// The file itself is fetched before the viewer session and its deadlines exist.
const PDF_FILE_TIMEOUT_MS = 60_000;

/** Raw pixels for every document this page load opens (see above). */
let sessionRaw = false;
/** For tests: whether this page load opens documents with raw pixels from the start. */
export function setPdfViewerSessionRaw(raw: boolean): void { sessionRaw = raw; }

type Attempt = { raw: boolean; page: number; reopened: boolean };

function endMessage(reason: PdfEndReason): string {
  if (reason === 'password') return 'This PDF is password-protected. Download it to open it.';
  return 'This PDF can’t be shown here. Download the file to see it.';
}

function currentTheme(): 'light' | 'dark' {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

/** The file page mounts one per version (keyed by id and updated_at), so a new version starts over. */
export function PdfViewer({ file, onDownload }: { file: DriveFileDto; onDownload: () => void }): JSX.Element {
  const [loaded, setLoaded] = useState<{ bytes: ArrayBuffer | null; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState<Attempt>(() => ({ raw: sessionRaw, page: 1, reopened: false }));
  const [ended, setEnded] = useState<PdfEndReason | null>(null);
  const [partMissing, setPartMissing] = useState(false);
  // The attempt whose first page has painted: the skeleton shows until the current one has.
  const [paintedAttempt, setPaintedAttempt] = useState<Attempt | null>(null);
  const ready = paintedAttempt === attempt;
  const frameBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      setEnded('timeout');
    }, PDF_FILE_TIMEOUT_MS);
    void fetchDriveFileBlob(file.id, 'application/octet-stream', null, controller.signal, 'preview')
      .then((blob) => blob.arrayBuffer())
      .then((bytes) => { if (!controller.signal.aborted) setLoaded({ bytes, failed: false }); })
      .catch(() => { if (!controller.signal.aborted) setLoaded({ bytes: null, failed: true }); })
      .finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); controller.abort(); };
  }, [file.id]);

  const bytes = loaded?.bytes ?? null;

  useEffect(() => {
    const box = frameBox.current;
    if (!bytes || !box || ended) return undefined;
    let missingPage = 0;
    const session = new PdfViewerSession(box, {
      bytes, raw: attempt.raw, theme: currentTheme(), page: attempt.page, title: file.name,
      onEvent: (event: PdfViewerEvent) => {
        if (event.type === 'opened') {
          // The frame lays out only the first PDF_MAX_PAGES_SHOWN pages: the rest can't show here.
          if (event.pages > PDF_MAX_PAGES_SHOWN) setPartMissing(true);
          // The frame's probe found no ImageBitmap in its worker.
          if (event.raw && !attempt.raw) sessionRaw = true;
          return;
        }
        if (event.type === 'page-done') {
          setPaintedAttempt(attempt);
          // The raw re-open painted the page that raised the signal: keep raw pixels.
          if (attempt.reopened && event.page === attempt.page && missingPage === 0) sessionRaw = true;
          return;
        }
        if (event.type === 'images-missing') {
          missingPage = event.page;
          if (!attempt.raw && !attempt.reopened) {
            session.destroy();
            setAttempt({ raw: true, page: event.page, reopened: true });
          } else {
            setPartMissing(true);
          }
          return;
        }
        setEnded(event.reason);
      },
    });
    void session.start();
    return () => session.destroy();
  }, [bytes, attempt, ended, file.name]);

  if (loaded?.failed) return <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load the preview.</p>;
  if (ended) {
    return (
      <div data-preview="download" data-pdf-ended={ended} className="flex flex-col items-center gap-3 rounded-xl border px-4 py-12 text-center" style={{ borderColor: 'var(--outline-variant)' }}>
        <span style={{ color: 'var(--on-surface-variant)' }}><DriveFileIcon name={file.name} mimeType={file.mime_type} size={36} /></span>
        <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{endMessage(ended)}</p>
        <button type="button" onClick={onDownload} className="deft-btn deft-btn-primary">
          <Download size={14} aria-hidden="true" />Download
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-preview="pdf" data-pdf-raw={attempt.raw ? 'true' : 'false'}>
      {partMissing && (
        <div role="status" data-pdf-notice="part-missing" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[13px]"
          style={{ borderColor: 'var(--outline-variant)', background: 'var(--surface-container-low)', color: 'var(--on-surface)' }}>
          <span>{PDF_PART_MISSING_NOTICE}</span>
          <button type="button" onClick={onDownload} className="deft-btn deft-btn-secondary">
            <Download size={14} aria-hidden="true" />Download
          </button>
        </div>
      )}
      <div className="relative h-[75vh] min-h-[320px] w-full overflow-hidden rounded-xl border" style={{ borderColor: 'var(--outline-variant)' }}>
        <div ref={frameBox} className="absolute inset-0" />
        {!ready && <div aria-busy="true" aria-label="Loading preview" className="skeleton absolute inset-0" />}
      </div>
    </div>
  );
}
