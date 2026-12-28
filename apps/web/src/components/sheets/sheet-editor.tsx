'use client';

// Live and read-only spreadsheet entry components loaded lazily by document-page.tsx
// via next/dynamic({ ssr: false }) so @tanstack/react-virtual and @deft/sheet-schema
// stay out of rich-text document bundles.
import { useCallback, useState } from 'react';
import type * as Y from 'yjs';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { SHEET_LIMITS, type SheetComputedV1, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { AppDialog } from '@/components/overlay-primitives';
import { api } from '@/lib/api';
import type { CommentDraft, CommentThread } from '@/lib/document-comments';
import { sessionHeld } from '@/lib/session-writer';
import { useSheetExcel } from './sheet-excel';
import { SheetGrid } from './sheet-grid';
import { useSheetModel } from './use-sheet-model';

function filenameFromDisposition(header: string | null): string {
  if (!header) return 'spreadsheet.csv';
  const match = /filename="([^"]+)"/.exec(header);
  return match?.[1]?.trim() || 'spreadsheet.csv';
}

async function downloadSheetCsv(documentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const held = sessionHeld();
  const response = await api.get(`/api/documents/${encodeURIComponent(documentId)}/sheet/export.csv`);
  if (!response.ok) {
    let message = 'Could not export CSV right now.';
    try {
      const payload = await response.json() as { error?: unknown };
      if (typeof payload.error === 'string' && payload.error.trim()) message = payload.error;
    } catch { /* fallback message */ }
    return { ok: false, error: message };
  }
  const blob = await response.blob();
  // Not for the next person who signs in here.
  if (!held()) return { ok: true };
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filenameFromDisposition(response.headers.get('Content-Disposition'));
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return { ok: true };
}

export function SheetEditor({
  documentId,
  ydoc,
  provider,
  canEdit,
  canComment,
  userId,
  userColor,
  names,
  comments,
  activeCommentId,
  onOpenComment,
  onComment,
  onCsvImported,
  timeZone,
}: {
  documentId: string;
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
  canEdit: boolean;
  canComment?: boolean;
  userId?: string | null;
  userColor?: string;
  names: ReadonlyMap<string, string>;
  comments?: readonly CommentThread[];
  activeCommentId?: string | null;
  onOpenComment?: (commentId: string) => void;
  onComment?: (draft: CommentDraft) => void;
  onCsvImported?: () => void;
  timeZone?: string;
}) {
  const model = useSheetModel({ documentId, ydoc, provider, canEdit, userId, userColor, timeZone });
  const [csvBusy, setCsvBusy] = useState(false);
  const excel = useSheetExcel({ documentId, canImport: canEdit, onImported: onCsvImported });
  const [pendingCsv, setPendingCsv] = useState<{ documentId: string; file: File; hasHeader: boolean } | null>(null);

  const handleExportCsv = useCallback(async () => {
    if (csvBusy) return;
    setCsvBusy(true);
    try {
      const result = await downloadSheetCsv(documentId);
      if (!result.ok) model.showNotice(result.error);
    } catch {
      model.showNotice('Could not export CSV right now.');
    } finally {
      setCsvBusy(false);
    }
  }, [csvBusy, documentId, model]);

  function chooseCsv(file: File) {
    if (!canEdit || csvBusy) return;
    if (file.size > SHEET_LIMITS.maxCsvImportBytes) {
      model.showNotice('CSV file exceeds the 2 MiB import limit.');
      return;
    }
    setPendingCsv({ documentId, file, hasHeader: true });
  }

  async function replaceSheet(file: File, hasHeader: boolean) {
    if (!canEdit || csvBusy) return;
    setPendingCsv(null);
    setCsvBusy(true);
    try {
      const csv = await file.text();
      const response = await api.post(`/api/documents/${encodeURIComponent(documentId)}/sheet/import-csv`, {
        csv,
        mode: 'replace',
        has_header: hasHeader,
      });
      if (!response.ok) {
        let message = 'Could not import CSV right now.';
        try {
          const payload = await response.json() as { error?: unknown };
          if (typeof payload.error === 'string' && payload.error.trim()) message = payload.error;
        } catch { /* fallback message */ }
        model.showNotice(message);
        return;
      }
      onCsvImported?.();
    } catch {
      model.showNotice('Could not import CSV right now.');
    } finally {
      setCsvBusy(false);
    }
  }

  return (
    <>
      <SheetGrid
        model={model}
        canEdit={canEdit}
        canComment={canComment}
        names={names}
        comments={comments}
        activeCommentId={activeCommentId}
        onOpenComment={onOpenComment}
        onComment={onComment}
        onExportCsv={() => { void handleExportCsv(); }}
        onImportCsvFile={canEdit ? chooseCsv : undefined}
        csvBusy={csvBusy}
        onExportExcel={excel.onExportExcel}
        onImportExcelFile={excel.onImportExcelFile}
      />
      {excel.dialog}
      {canEdit && pendingCsv?.documentId === documentId && (
        <AppDialog
          title="Replace this sheet?"
          danger
          onClose={() => setPendingCsv(null)}
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="deft-btn deft-btn-ghost" onClick={() => setPendingCsv(null)}>Cancel</button>
              <button
                type="button"
                className="deft-btn deft-btn-danger"
                onClick={() => { void replaceSheet(pendingCsv.file, pendingCsv.hasHeader); }}
              >
                Replace sheet
              </button>
            </div>
          )}
        >
          <p className="break-words text-sm">
            Importing <strong>{pendingCsv.file.name}</strong> will replace all data in this sheet.
          </p>
          <label className="mt-3 flex items-center gap-2 text-sm max-[721px]:min-h-11 pointer-coarse:min-h-11">
            <input
              type="checkbox"
              className="accent-[var(--accent-fill)]"
              checked={pendingCsv.hasHeader}
              onChange={(event) => setPendingCsv({ ...pendingCsv, hasHeader: event.target.checked })}
            />
            Use the first row as column names
          </label>
        </AppDialog>
      )}
    </>
  );
}

export function SheetReadOnly({
  documentId,
  snapshot,
  computed,
  names,
  canComment,
  comments,
  activeCommentId,
  onOpenComment,
  onComment,
  timeZone,
}: {
  documentId?: string;
  snapshot: SheetSnapshotV1;
  computed?: SheetComputedV1 | null;
  names: ReadonlyMap<string, string>;
  canComment?: boolean;
  comments?: readonly CommentThread[];
  activeCommentId?: string | null;
  onOpenComment?: (commentId: string) => void;
  onComment?: (draft: CommentDraft) => void;
  timeZone?: string;
}) {
  const model = useSheetModel({ initialSnapshot: snapshot, initialComputed: computed ?? null, canEdit: false, timeZone });
  const [csvBusy, setCsvBusy] = useState(false);
  const excel = useSheetExcel({ documentId, canImport: false });

  const handleExportCsv = useCallback(async () => {
    if (!documentId || csvBusy) return;
    setCsvBusy(true);
    try {
      const result = await downloadSheetCsv(documentId);
      if (!result.ok) model.showNotice(result.error);
    } catch {
      model.showNotice('Could not export CSV right now.');
    } finally {
      setCsvBusy(false);
    }
  }, [csvBusy, documentId, model]);

  return (
    <>
      <SheetGrid
        model={model}
        canEdit={false}
        canComment={canComment}
        names={names}
        comments={comments}
        activeCommentId={activeCommentId}
        onOpenComment={onOpenComment}
        onComment={onComment}
        onExportCsv={documentId ? () => { void handleExportCsv(); } : undefined}
        csvBusy={csvBusy}
        onExportExcel={excel.onExportExcel}
      />
      {excel.dialog}
    </>
  );
}
