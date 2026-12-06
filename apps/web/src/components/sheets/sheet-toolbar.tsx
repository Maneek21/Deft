'use client';

// Compact toolbar for Spreadsheets v1: Undo/Redo, column type, add row/col,
// freeze row 1, active filter/sort reset, and soft size warning banner.
import { useRef } from 'react';
import {
  ArrowDownUp,
  Columns3,
  Download,
  FilterX,
  Lock,
  MessageSquarePlus,
  Plus,
  Redo2,
  Rows3,
  Undo2,
  Unlock,
  Upload,
} from 'lucide-react';
import {
  COLUMN_TYPES,
  SHEET_LIMITS,
  type ColumnMeta,
  type ColumnType,
} from '@deft/sheet-schema';
import type { ColumnFilter, SheetSortSpec } from '@/lib/sheet-view-model';

const TYPE_LABELS: Record<ColumnType, string> = {
  auto: 'Auto',
  text: 'Text',
  number: 'Number',
  currency: 'Currency',
  date: 'Date',
  checkbox: 'Checkbox',
  select: 'Pick-list',
};

export function SheetToolbar({
  canEdit,
  canComment,
  onComment,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  activeColId,
  activeColMeta,
  onChangeColType,
  onAddRow,
  onAddCol,
  frozenRows,
  onToggleFreezeHeader,
  sort,
  filters,
  onClearView,
  rowCount,
  colCount,
  populatedCount,
  sizeWarning,
  onExportCsv,
  onImportCsvFile,
  csvBusy,
}: {
  canEdit: boolean;
  canComment?: boolean;
  onComment?: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  activeColId: string | null;
  activeColMeta: ColumnMeta | null;
  onChangeColType: (colId: string, type: ColumnType) => void;
  onAddRow: () => void;
  onAddCol: () => void;
  frozenRows: number;
  onToggleFreezeHeader: () => void;
  sort: SheetSortSpec | null;
  filters: readonly ColumnFilter[];
  onClearView: () => void;
  rowCount: number;
  colCount: number;
  populatedCount: number;
  sizeWarning: boolean;
  onExportCsv?: () => void;
  onImportCsvFile?: (file: File) => void;
  csvBusy?: boolean;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nearCellLimit = populatedCount >= SHEET_LIMITS.warnPopulatedCells;

  return (
    <div className="flex shrink-0 flex-col">
      <div
        className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-[12px]"
        style={{ background: 'var(--surface)', borderColor: 'var(--outline-variant)' }}
      >
        {canEdit && (
          <>
            <button
              type="button"
              aria-label="Undo"
              disabled={!canUndo}
              onClick={onUndo}
              className="flex h-7 w-7 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{ color: 'var(--on-surface)' }}
            >
              <Undo2 size={14} />
            </button>
            <button
              type="button"
              aria-label="Redo"
              disabled={!canRedo}
              onClick={onRedo}
              className="flex h-7 w-7 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{ color: 'var(--on-surface)' }}
            >
              <Redo2 size={14} />
            </button>
            <span className="mx-1 h-4 w-px" style={{ background: 'var(--outline-variant)' }} />

            {activeColId && activeColMeta && (
              <label className="flex items-center gap-1.5">
                <span className="hidden sm:inline" style={{ color: 'var(--on-surface-variant)' }}>Column type</span>
                <select
                  aria-label="Column type"
                  value={activeColMeta.type}
                  onChange={(e) => onChangeColType(activeColId, e.target.value as ColumnType)}
                  className="h-7 rounded border px-2 text-[12px]"
                  style={{
                    background: 'var(--surface-container)',
                    borderColor: 'var(--outline-variant)',
                    color: 'var(--on-surface)',
                  }}
                >
                  {COLUMN_TYPES.map((t) => (
                    <option key={t} value={t}>{TYPE_LABELS[t]}</option>
                  ))}
                </select>
              </label>
            )}

            <button
              type="button"
              onClick={onAddRow}
              disabled={rowCount >= SHEET_LIMITS.maxRows}
              className="flex h-7 items-center gap-1 rounded border px-2 hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
            >
              <Rows3 size={13} /> <Plus size={11} /> Row
            </button>
            <button
              type="button"
              onClick={onAddCol}
              disabled={colCount >= SHEET_LIMITS.maxCols}
              className="flex h-7 items-center gap-1 rounded border px-2 hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
            >
              <Columns3 size={13} /> <Plus size={11} /> Column
            </button>
            <button
              type="button"
              onClick={onToggleFreezeHeader}
              aria-pressed={frozenRows > 0}
              className="flex h-7 items-center gap-1 rounded border px-2 hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
            >
              {frozenRows > 0 ? <Lock size={13} /> : <Unlock size={13} />}
              <span className="hidden sm:inline">{frozenRows > 0 ? 'Row 1 frozen' : 'Freeze row 1'}</span>
            </button>
          </>
        )}

        {canComment && onComment && (
          <button
            type="button"
            onClick={onComment}
            className="flex h-7 items-center gap-1 rounded border px-2 hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
          >
            <MessageSquarePlus size={13} />
            <span className="hidden sm:inline">Comment</span>
          </button>
        )}

        {onExportCsv && (
          <button
            type="button"
            onClick={onExportCsv}
            disabled={csvBusy}
            aria-label="Export CSV"
            className="flex h-7 items-center gap-1 rounded border px-2 hover:bg-[var(--bg-hover)] disabled:opacity-40"
            style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
          >
            <Download size={13} />
            <span className="hidden sm:inline">Export CSV</span>
          </button>
        )}

        {canEdit && onImportCsvFile && (
          <>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={csvBusy}
              aria-label="Import CSV"
              className="flex h-7 items-center gap-1 rounded border px-2 hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
            >
              <Upload size={13} />
              <span className="hidden sm:inline">Import CSV</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) onImportCsvFile(file);
              }}
            />
          </>
        )}

        {(sort || filters.length > 0) && (
          <button
            type="button"
            onClick={onClearView}
            className="flex h-7 items-center gap-1 rounded-full border px-2.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--primary)', color: 'var(--primary)' }}
          >
            {filters.length > 0 ? <FilterX size={13} /> : <ArrowDownUp size={13} />}
            Reset view ({[sort ? 'sorted' : null, filters.length > 0 ? `${filters.length} filter${filters.length === 1 ? '' : 's'}` : null].filter(Boolean).join(', ')})
          </button>
        )}

        <span className="ml-auto hidden text-[11px] md:inline" style={{ color: 'var(--on-surface-variant)' }}>
          {rowCount.toLocaleString()} × {colCount} · {populatedCount.toLocaleString()} cells
        </span>
      </div>

      {(sizeWarning || nearCellLimit) && (
        <div
          role="status"
          className="border-b px-3 py-1.5 text-[12px]"
          style={{
            background: 'var(--surface-container-high)',
            borderColor: 'var(--outline-variant)',
            color: 'var(--on-surface)',
          }}
        >
          This spreadsheet is approaching the v1 limit ({populatedCount.toLocaleString()} / {SHEET_LIMITS.maxPopulatedCells.toLocaleString()} populated cells). Consider splitting older data into a separate spreadsheet.
        </div>
      )}
    </div>
  );
}
