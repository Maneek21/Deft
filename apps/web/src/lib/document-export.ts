// Browser helpers for exporting documents as Markdown, Word (.docx), or PDF via window.print().
import { api } from './api';
import { sessionHeld } from './session-writer';

export type DocumentExportFormat = 'markdown' | 'docx';

/** Extracts a download filename from Content-Disposition (RFC 5987 filename* or filename=), falling back to title + ext. */
export function parseExportFilename(header: string | null, fallbackTitle: string, format: DocumentExportFormat | 'csv' | 'xlsx'): string {
  if (header) {
    const star = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
    if (star?.[1]) {
      try {
        const decoded = decodeURIComponent(star[1].trim()).replace(/[\r\n/\\]/g, '').trim();
        if (decoded) return decoded;
      } catch {
        // Fall through to plain filename
      }
    }
    const plain = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header) ?? /filename\s*=\s*([^;\r\n]+)/i.exec(header);
    if (plain?.[1]) {
      const cleaned = plain[1].trim().replace(/[\r\n/\\"]/g, '').trim();
      if (cleaned) return cleaned;
    }
  }
  const safeBase = (fallbackTitle || 'Untitled')
    .replace(/[\r\n\t\x00-\x1f\x7f"\\/:*?<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'Untitled';
  return `${safeBase}${format === 'markdown' ? '.md' : `.${format}`}`;
}

/** Hands the browser a file to download. */
export function saveBlob(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
}

/** Fetches an export with Bearer auth, triggers browser download via Blob URL, and returns ok or error message. */
export async function downloadDocumentExport(
  documentId: string,
  title: string,
  format: DocumentExportFormat,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const held = sessionHeld();
  try {
    const res = await api.fetch(`/api/documents/${encodeURIComponent(documentId)}/export?format=${format}`);
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: unknown } | null;
      const fallback = format === 'docx' ? 'Could not export Word document.' : 'Could not export Markdown.';
      return { ok: false, message: typeof body?.error === 'string' && body.error.trim() ? body.error : fallback };
    }
    const blob = await res.blob();
    const filename = parseExportFilename(res.headers.get('Content-Disposition'), title, format);
    // Not for the next person who signs in here.
    if (held()) saveBlob(blob, filename);
    return { ok: true };
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
  }
}

/**
 * Waits briefly for loaded document images (authenticated blob URLs) and fonts
 * to settle, then invokes the browser print dialog so users can print or save
 * as PDF with the `@media print` stylesheet.
 */
export async function printCurrentDocument(): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('[data-print-doc-root] img'));
  const pending = imgs
    .filter((img) => !img.complete)
    .map((img) => new Promise<void>((resolve) => {
      const done = () => resolve();
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    }));
  if (pending.length > 0) {
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => window.setTimeout(resolve, 3_000)),
    ]);
  }
  await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  window.print();
}
