'use client';

// The two Excel windows of a sheet: the import, which shows what the file would give before anything changes, and the export.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { EXCEL_MAX_BYTES, excelImportNotes, exportExcel, importExcel, previewExcelImport, type ExcelLayout, type ExcelPreview } from '@/lib/sheet-excel';

function PreviewTable({ layout }: { layout: Exclude<ExcelLayout, { error: string }> }) {
  const { columns, rows, row_count: total } = layout;
  return (
    <section>
      <h3 className="mb-1.5 text-[12px] font-medium text-[var(--on-surface-variant)]">
        {total > rows.length ? `The first ${rows.length} of ${total.toLocaleString('en-US')} rows` : total === 1 ? 'The row' : `All ${total} rows`}
      </h3>
      <div tabIndex={0} role="region" aria-label="First rows of the file" className="max-h-72 overflow-auto rounded-[var(--radius-md)] border border-[var(--ghost-border)]">
        <table className="min-w-full border-collapse text-left text-[13px] leading-5 text-[var(--on-surface)]">
          <thead>
            <tr className="bg-[var(--surface-container-high)]">
              {columns.map((name, c) => <th key={c} scope="col" title={name} className="max-w-48 truncate whitespace-nowrap border-b border-r border-[var(--ghost-border)] px-2 py-1 font-semibold last:border-r-0">{name}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className="h-7">
                {row.map((cell, c) => <td key={c} title={cell || undefined} className="max-w-48 truncate whitespace-nowrap border-b border-r border-[var(--ghost-border)] px-2 py-1 last:border-r-0">{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ImportDialog({ documentId, file, onClose, onImported }: { documentId: string; file: File; onClose: () => void; onImported: () => void }) {
  const [preview, setPreview] = useState<ExcelPreview | null>(null);
  const [hasHeader, setHasHeader] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The bytes that were previewed are the ones imported, also when the file changes in between.
  const bytes = useRef<ArrayBuffer | null>(null);
  const running = useRef(false);

  useEffect(() => {
    let current = true;
    const stop = new AbortController();
    void (async () => {
      if (file.size > EXCEL_MAX_BYTES) { setError('This file is larger than 10 MB.'); return; }
      let read: ArrayBuffer;
      try { read = await file.arrayBuffer(); } catch {
        if (current) setError('Could not read this file. Choose it again.');
        return;
      }
      if (!current) return;
      const result = await previewExcelImport(documentId, read, stop.signal);
      if (!current) return;
      if (!result.ok) { setError(result.message); return; }
      bytes.current = read;
      setHasHeader(!('error' in result.value.with_header));
      setPreview(result.value);
    })();
    return () => { current = false; stop.abort(); };
  }, [documentId, file]);

  const layout = preview && (hasHeader ? preview.with_header : preview.without_header);

  async function run() {
    if (running.current || !bytes.current || !layout || 'error' in layout) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const result = await importExcel(documentId, bytes.current, hasHeader);
    running.current = false;
    setBusy(false);
    if (result.ok) onImported();
    else setError(result.message);
  }

  let body: ReactNode = null;
  if (preview && layout) {
    const [first, ...notes] = excelImportNotes(preview);
    body = (
      <>
        <p className="[overflow-wrap:anywhere]">Importing <strong>{file.name}</strong> will replace all data in this sheet.</p>
        <div className="[overflow-wrap:anywhere]">
          <p>{first}{notes[0] && ` ${notes[0]}`}</p>
          {notes.length > 1 && <ul className="mt-1.5 list-disc pl-5 text-[13px] text-[var(--on-surface-variant)]">{notes.slice(1).map((note) => <li key={note}>{note}</li>)}</ul>}
        </div>
        <label className="flex items-center gap-2 max-[721px]:min-h-11 pointer-coarse:min-h-11">
          <input type="checkbox" className="accent-[var(--accent-fill)]" checked={hasHeader} disabled={busy} onChange={(event) => setHasHeader(event.target.checked)} />
          Use the first row as column names
        </label>
        {'error' in layout ? <Callout tone="error" urgent>{layout.error}</Callout> : <PreviewTable layout={layout} />}
      </>
    );
  } else if (!error) {
    body = (
      <div role="status">
        <p>Reading <strong className="[overflow-wrap:anywhere]">{file.name}</strong>…</p>
        <div aria-hidden="true" className="skeleton mt-3 h-40 w-full rounded-xl" />
      </div>
    );
  }

  return (
    <AppDialog
      title="Import Excel file"
      width={680}
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="deft-btn deft-btn-ghost" disabled={busy} onClick={onClose}>{preview || !error ? 'Cancel' : 'Close'}</button>
          {(preview || !error) && (
            <button type="button" className="deft-btn deft-btn-danger" disabled={busy || !layout || 'error' in layout} onClick={() => { void run(); }}>
              {busy ? 'Importing…' : 'Import'}
            </button>
          )}
        </div>
      )}
    >
      <div className="flex flex-col gap-3 text-sm">
        {error && <Callout tone="error" urgent>{error}</Callout>}
        {body}
      </div>
    </AppDialog>
  );
}

function ExportDialog({ documentId, onClose }: { documentId: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef<AbortController | null>(null);
  // Closing the window, by Cancel or any other way, stops the download.
  useEffect(() => () => running.current?.abort(), []);

  async function run() {
    if (running.current) return;
    const stop = new AbortController();
    running.current = stop;
    setBusy(true);
    setError(null);
    const result = await exportExcel(documentId, stop.signal);
    if (stop.signal.aborted) return;
    running.current = null;
    setBusy(false);
    if (result.ok) onClose();
    else setError(result.message);
  }

  return (
    <AppDialog
      title="Export as Excel"
      onClose={onClose}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="deft-btn deft-btn-ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="deft-btn deft-btn-primary" disabled={busy} onClick={() => { void run(); }}>{busy ? 'Exporting…' : 'Export'}</button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3 text-sm">
        <p>The file holds the results in this sheet, not the formulas. Numbers and dates stay numbers and dates.</p>
        {error && <Callout tone="error" urgent>{error}</Callout>}
      </div>
    </AppDialog>
  );
}

/** The Excel actions of a sheet's toolbar and the window that is open. */
export function useSheetExcel({ documentId, canImport, onImported }: { documentId?: string; canImport: boolean; onImported?: () => void }) {
  const [open, setOpen] = useState<{ documentId: string; file: File | null } | null>(null);
  const close = () => setOpen(null);
  const dialog = !open || open.documentId !== documentId ? null
    : !open.file ? <ExportDialog documentId={open.documentId} onClose={close} />
      : canImport ? <ImportDialog documentId={open.documentId} file={open.file} onClose={close} onImported={() => { close(); onImported?.(); }} /> : null;
  return {
    dialog,
    onExportExcel: documentId ? () => setOpen({ documentId, file: null }) : undefined,
    onImportExcelFile: documentId && canImport ? (file: File) => setOpen({ documentId, file }) : undefined,
  };
}
