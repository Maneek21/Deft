'use client';

// Column header menu: rename, type & format, pick-list options, view-local
// sort/filter, permanent sort, insert left/right, and delete column.
import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownAZ,
  ArrowUpZA,
  Filter,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  COLUMN_TYPES,
  CURRENCY_CODES,
  DATE_FORMATS,
  SHEET_LIMITS,
  type ColumnMeta,
  type ColumnType,
  type CurrencyCode,
  type DateFormat,
  type PickListOption,
} from '@deft/sheet-schema';
import type { ColumnFilter, ColumnFilterOp, SheetSortSpec } from '@/lib/sheet-view-model';

export function SheetColumnMenu({
  colId,
  colIndex,
  meta,
  canEdit,
  activeSort,
  activeFilter,
  onClose,
  onUpdateMeta,
  onSortView,
  onSortPermanent,
  onSetFilter,
  onClearFilter,
  onInsertLeft,
  onInsertRight,
  onDeleteCol,
}: {
  colId: string;
  colIndex: number;
  meta: ColumnMeta;
  canEdit: boolean;
  activeSort: SheetSortSpec | null;
  activeFilter: ColumnFilter | null;
  onClose: () => void;
  onUpdateMeta: (patch: Partial<ColumnMeta>) => void;
  onSortView: (dir: 'asc' | 'desc') => void;
  onSortPermanent: (dir: 'asc' | 'desc') => void;
  onSetFilter: (filter: ColumnFilter) => void;
  onClearFilter: () => void;
  onInsertLeft: () => void;
  onInsertRight: () => void;
  onDeleteCol: () => void;
}) {
  const [name, setName] = useState(meta.name);
  const [filterOp, setFilterOp] = useState<ColumnFilterOp>(activeFilter?.op ?? 'contains');
  const [filterVal, setFilterVal] = useState(activeFilter?.value ?? '');
  const [newOptionLabel, setNewOptionLabel] = useState('');

  // Escape leaves the name as it was, and Enter has saved it: leaving the field saves nothing then.
  const nameSettledRef = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, []);

  const options: PickListOption[] = meta.options ?? [];

  const addOption = () => {
    const trimmed = newOptionLabel.trim().slice(0, SHEET_LIMITS.maxLabelChars);
    if (!trimmed || options.length >= SHEET_LIMITS.maxSelectOptions) return;
    const id = `opt_${Date.now().toString(36)}_${options.length}`;
    onUpdateMeta({ options: [...options, { id, label: trimmed }] });
    setNewOptionLabel('');
  };

  const removeOption = (optId: string) => {
    onUpdateMeta({ options: options.filter((o) => o.id !== optId) });
  };

  return (
    <div
      className="flex flex-col gap-3 px-3 py-1.5 text-[12px] [&>*]:shrink-0"
      style={{ color: 'var(--on-surface)' }}
    >
      <div className="flex items-center justify-between">
        <span className="font-semibold">Column {colIndex + 1}</span>
        <button ref={closeRef} type="button" aria-label="Close column menu" onClick={onClose} className="deft-icon-button">
          <X size={14} />
        </button>
      </div>

      {canEdit && (
        <div className="flex flex-col gap-2 border-b pb-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--on-surface-variant)' }}>Column name</span>
            <input
              type="text"
              value={name}
              maxLength={SHEET_LIMITS.maxLabelChars}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => { if (!nameSettledRef.current && name.trim() && name !== meta.name) onUpdateMeta({ name: name.trim() }); }}
              onKeyDown={(e) => {
                nameSettledRef.current = e.key === 'Escape';
                if (e.key === 'Enter' && name.trim()) {
                  nameSettledRef.current = true;
                  onUpdateMeta({ name: name.trim() });
                  onClose();
                }
              }}
              className="deft-input"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--on-surface-variant)' }}>Format</span>
            <select
              value={meta.type}
              onChange={(e) => onUpdateMeta({ type: e.target.value as ColumnType })}
              className="deft-input"
            >
              {COLUMN_TYPES.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          </label>

          {meta.type === 'currency' && (
            <label className="flex items-center justify-between gap-2">
              <span style={{ color: 'var(--on-surface-variant)' }}>Currency</span>
              <select
                value={meta.format?.currency ?? 'USD'}
                onChange={(e) => onUpdateMeta({ format: { ...meta.format, currency: e.target.value as CurrencyCode } })}
                className="deft-input"
              >
                {CURRENCY_CODES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          )}

          {(meta.type === 'number' || meta.type === 'currency') && (
            <label className="flex items-center justify-between gap-2">
              <span style={{ color: 'var(--on-surface-variant)' }}>Decimals</span>
              <input
                type="number"
                min={0}
                max={8}
                step={1}
                value={meta.format?.decimals ?? (meta.type === 'currency' ? 2 : 0)}
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  const decimals = Number.isFinite(parsed) ? Math.max(0, Math.min(8, Math.trunc(parsed))) : 0;
                  onUpdateMeta({ format: { ...meta.format, decimals } });
                }}
                className="deft-input w-20"
              />
            </label>
          )}

          {meta.type === 'date' && (
            <label className="flex items-center justify-between gap-2">
              <span style={{ color: 'var(--on-surface-variant)' }}>Date format</span>
              <select
                value={meta.format?.dateFormat ?? 'YYYY-MM-DD'}
                onChange={(e) => onUpdateMeta({ format: { ...meta.format, dateFormat: e.target.value as DateFormat } })}
                className="deft-input"
              >
                {DATE_FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
            </label>
          )}

          {meta.type === 'select' && (
            <div className="flex flex-col gap-1.5">
              <span style={{ color: 'var(--on-surface-variant)' }}>Pick-list options ({options.length})</span>
              <div className="flex max-h-28 flex-col gap-1 overflow-y-auto">
                {options.map((opt) => (
                  <div key={opt.id} className="flex items-center justify-between rounded border px-2 py-0.5" style={{ borderColor: 'var(--outline-variant)' }}>
                    <span className="truncate">{opt.label}</span>
                    <button type="button" aria-label={`Remove ${opt.label}`} onClick={() => removeOption(opt.id)} className="deft-icon-button">
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex gap-1">
                <input
                  type="text"
                  value={newOptionLabel}
                  placeholder="Add option…"
                  onChange={(e) => setNewOptionLabel(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') addOption(); }}
                  className="deft-input flex-1"
                />
                <button
                  type="button"
                  onClick={addOption}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  <Plus size={12} /> Add
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Sort (view-local for everyone, permanent option for editors) */}
      <div className="flex flex-col gap-1 border-b pb-2.5 max-[720px]:gap-3 pointer-coarse:gap-3" style={{ borderColor: 'var(--outline-variant)' }}>
        <span style={{ color: 'var(--on-surface-variant)' }}>Sort (for you)</span>
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => { onSortView('asc'); onClose(); }}
            aria-pressed={activeSort?.colId === colId && activeSort.direction === 'asc'}
            className={`deft-btn deft-btn-secondary deft-btn-sm flex-1 ${activeSort?.colId === colId && activeSort.direction === 'asc' ? 'border-[var(--primary-container)] bg-[var(--bg-active)]' : ''}`}
          >
            <ArrowDownAZ size={13} /> A → Z
          </button>
          <button
            type="button"
            onClick={() => { onSortView('desc'); onClose(); }}
            aria-pressed={activeSort?.colId === colId && activeSort.direction === 'desc'}
            className={`deft-btn deft-btn-secondary deft-btn-sm flex-1 ${activeSort?.colId === colId && activeSort.direction === 'desc' ? 'border-[var(--primary-container)] bg-[var(--bg-active)]' : ''}`}
          >
            <ArrowUpZA size={13} /> Z → A
          </button>
        </div>
        {canEdit && (
          <div className="mt-1 flex gap-1.5">
            <button
              type="button"
              onClick={() => { onSortPermanent('asc'); onClose(); }}
              className="deft-btn deft-btn-ghost deft-btn-sm flex-1"
            >
              Sort sheet A→Z
            </button>
            <button
              type="button"
              onClick={() => { onSortPermanent('desc'); onClose(); }}
              className="deft-btn deft-btn-ghost deft-btn-sm flex-1"
            >
              Sort sheet Z→A
            </button>
          </div>
        )}
      </div>

      {/* Filter (view-local) */}
      <div className="flex flex-col gap-1.5 border-b pb-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
        <span className="flex items-center gap-1" style={{ color: 'var(--on-surface-variant)' }}>
          <Filter size={12} /> Filter column
        </span>
        <select
          aria-label="Filter condition"
          value={filterOp}
          onChange={(e) => setFilterOp(e.target.value as ColumnFilterOp)}
          className="deft-input"
        >
          <option value="contains">Contains</option>
          <option value="equals">Equals</option>
          <option value="gt">Greater than</option>
          <option value="lt">Less than</option>
          <option value="is_empty">Is empty</option>
          <option value="is_not_empty">Is not empty</option>
        </select>
        {filterOp !== 'is_empty' && filterOp !== 'is_not_empty' && (
          <input
            type="text"
            value={filterVal}
            placeholder="Value…"
            onChange={(e) => setFilterVal(e.target.value)}
            className="deft-input"
          />
        )}
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => { onSetFilter({ colId, op: filterOp, value: filterVal }); onClose(); }}
            className="deft-btn deft-btn-primary deft-btn-sm flex-1"
          >
            Apply filter
          </button>
          {activeFilter && (
            <button
              type="button"
              onClick={() => { onClearFilter(); onClose(); }}
              className="deft-btn deft-btn-secondary deft-btn-sm"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {canEdit && (
        <div className="flex flex-col gap-1 max-[720px]:gap-3 pointer-coarse:gap-3">
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => { onInsertLeft(); onClose(); }}
              className="deft-btn deft-btn-secondary deft-btn-sm flex-1"
            >
              Insert left
            </button>
            <button
              type="button"
              onClick={() => { onInsertRight(); onClose(); }}
              className="deft-btn deft-btn-secondary deft-btn-sm flex-1"
            >
              Insert right
            </button>
          </div>
          <button
            type="button"
            onClick={() => { onDeleteCol(); onClose(); }}
            className="deft-btn deft-btn-ghost deft-btn-sm text-[var(--danger)]"
          >
            <Trash2 size={13} /> Delete column
          </button>
        </div>
      )}
    </div>
  );
}
