'use client';

import {
  formatModuleRecordFieldValue,
  getModuleBoardGroupField,
  getModuleRecordTitle,
  getModuleViewFields,
  type ModuleCollection,
  type ModuleRecord,
  type ModuleView,
} from '@/lib/modules';
import { groupColor } from '@/components/modules/module-record-explorer';

/**
 * The board and the table of an app, to look at only: the same columns, cards
 * and values as module-record-explorer.tsx, without links, changes or the
 * next-task request that needs an installed app.
 */
export function TemplatePreviewRecords({ collection, view, records }: { collection: ModuleCollection; view: ModuleView; records: ModuleRecord[] }) {
  const group = view.type === 'board' ? getModuleBoardGroupField(collection, view) : null;
  return group
    ? <PreviewBoard collection={collection} view={view} records={records} group={group} />
    : <PreviewTable collection={collection} view={view} records={records} />;
}

const muted = { color: 'var(--on-surface-variant)' } as const;
const scroller = 'overflow-x-auto rounded-xl focus-visible:outline-2 focus-visible:outline-[var(--primary)]';

function PreviewBoard({ collection, view, records, group }: { collection: ModuleCollection; view: ModuleView; records: ModuleRecord[]; group: NonNullable<ReturnType<typeof getModuleBoardGroupField>> }) {
  const options = group.type === 'boolean' ? [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] : group.options;
  const valueOf = (record: ModuleRecord) => [record.data[group.key] ?? ''].flat().map(String);
  const columns = [...options, { value: '', label: 'No value' }]
    .map((option) => ({ ...option, records: records.filter((record) => valueOf(record).includes(option.value)) }))
    .filter((column) => column.value !== '' || column.records.length > 0);
  const fields = getModuleViewFields(collection, view).filter((field) => field.key !== collection.titleField && field.key !== group.key);
  return (
    <>
      <p className="mb-2 text-xs sm:hidden" style={muted}>Swipe sideways for every {group.label.toLowerCase()}.</p>
      <div className={`${scroller} snap-x snap-proximity pb-2`} role="group" aria-label={`${collection.name} board`} tabIndex={0}>
        <div className="grid min-w-max grid-flow-col gap-3">
          {columns.map((column) => (
            <section key={column.value || '__empty'} aria-label={`${group.label}: ${column.label}`} className="w-[min(70vw,240px)] snap-start rounded-xl p-2" style={{ background: 'var(--surface-container-low)' }}>
              <header className="flex items-center justify-between gap-2 px-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: groupColor(column.value) }} />
                  <h5 className="truncate text-[0.75rem] font-semibold" title={column.label} style={{ color: 'var(--on-surface)' }}>{column.label}</h5>
                </div>
                <span className="text-[0.6875rem] tabular-nums" style={muted}>{column.records.length}</span>
              </header>
              <div className="mt-1 space-y-2">
                {column.records.map((record) => (
                  <article key={record.id} className="deft-soft-card p-3">
                    <p className="line-clamp-2 text-[0.8125rem] font-medium" style={{ color: 'var(--on-surface)' }}>{getModuleRecordTitle(record, collection)}</p>
                    <dl className="mt-3 space-y-2">
                      {fields.map((field) => (
                        <div key={field.key} className="flex items-start justify-between gap-3 text-xs" style={muted}>
                          <dt className="shrink-0">{field.label}</dt>
                          <dd className="min-w-0 break-words text-right">{formatModuleRecordFieldValue(record, field)}</dd>
                        </div>
                      ))}
                    </dl>
                  </article>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </>
  );
}

function PreviewTable({ collection, view, records }: { collection: ModuleCollection; view: ModuleView; records: ModuleRecord[] }) {
  const fields = getModuleViewFields(collection, view).slice(0, 7);
  return (
    <div className={`deft-soft-card ${scroller}`} role="group" aria-label={`${collection.name} table`} tabIndex={0}>
      <table className="w-full min-w-[680px] border-collapse text-left">
        <thead>
          <tr style={{ background: 'var(--surface-container-low)' }}>
            {fields.map((field) => <th key={field.key} scope="col" className="deft-label px-4 py-3" style={muted}>{field.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {records.map((record) => (
            <tr key={record.id} style={{ borderTop: '1px solid var(--ghost-border)' }}>
              {fields.map((field, index) => (
                <td key={field.key} className="max-w-[280px] px-4 py-3 text-[0.8125rem]" style={index === 0 ? { color: 'var(--on-surface)', fontWeight: 500 } : muted}>
                  {field.type === 'single_select' && index > 0
                    ? <span className="deft-chip"><span className="truncate">{formatModuleRecordFieldValue(record, field)}</span></span>
                    : <span className="block truncate">{formatModuleRecordFieldValue(record, field)}</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
