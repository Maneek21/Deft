// "Export this list" of an app: every record the list shows, as a CSV file, read in one snapshot and written the way
// the task export is (lib/task-csv-export.ts). Only a person asks for it: no agent tool and no app reaches this.
import type { ModuleActor, ModuleField, ModuleFieldV2 } from '@deft/shared/modules';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { assertNotGuestLookup } from './module-access-policy.js';
import { ModuleError } from './module-errors.js';
import { readModuleListForExport, type ModuleListExportRow, type ModuleListQuery } from './module-service.js';
import { isPausedStart } from './paused-start.js';
import { csvLine, fileNamePart, makeCsvFile, stillAskedFor, TaskExportError, type TaskCsvFile } from './task-csv-export.js';

export const MODULE_EXPORT_MAX_ROWS = 10_000;
const PAGE_ROWS = 250;

export async function exportModuleListCsv(actor: ModuleActor, query: ModuleListQuery, signal?: AbortSignal): Promise<TaskCsvFile> {
  if (actor.kind !== 'human') throw new ModuleError('Only a person can export a list', 'MODULE_ACCESS_DENIED', 403);
  return makeCsvFile(actor.actor_id, signal, async (out) => {
    const { installationId, collection, rows } = await db.transaction(async (tx) => {
      const list = await readModuleListForExport(tx, actor, query, MODULE_EXPORT_MAX_ROWS);
      if (list.ids.length === 0) throw new TaskExportError(422, 'NOTHING_TO_EXPORT', 'No records match. Change the search or the filters, then try again.');
      if (list.ids.length > MODULE_EXPORT_MAX_ROWS) {
        throw new TaskExportError(422, 'EXPORT_TOO_LARGE',
          `This list has more than ${MODULE_EXPORT_MAX_ROWS.toLocaleString('en-US')} records. Add a search or a filter, then export again.`);
      }
      const fields: Array<ModuleField | ModuleFieldV2> = list.collection.fields;
      await out.appendFile(`\uFEFF${csvLine(fields.map((field) => field.label))}`);
      for (let start = 0; start < list.ids.length; start += PAGE_ROWS) {
        signal?.throwIfAborted();
        const page = await list.rows(list.ids.slice(start, start + PAGE_ROWS));
        await out.appendFile(page.map((row) => csvLine(fields.map((field) => cell(row, field)))).join(''));
      }
      return { installationId: list.installationId, collection: list.collection, rows: list.ids.length };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    const role = await stillAskedFor({ id: actor.actor_id, org_id: actor.org_id }, signal);
    assertNotGuestLookup({ ...actor, role });
    // As for tasks: no file leaves without its entry, and a paused install writes none.
    if (!isPausedStart()) await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.actor_id, action: 'module.records_exported',
      entityType: 'module_installation', entityId: installationId, metadata: { rows, collection_key: collection.key },
    }, db);
    return `${fileNamePart(collection.name, 'list')}-${query.today ?? new Date().toISOString().slice(0, 10)}`;
  });
}

/** Names and labels as the list shows them; several in one cell are parted by semicolons, as the CSV import reads them. */
function cell({ record, resourceLabels }: ModuleListExportRow, field: ModuleField | ModuleFieldV2): string | number {
  const several = (values: string[] | undefined) => (values ?? []).join('; ');
  if (field.type === 'relation') return several(record.relations.find((group) => group.field_key === field.key)?.records.map((one) => one.label));
  if (field.type === 'resource_ref') return several(resourceLabels.get(field.key));
  const value = record.data[field.key];
  if (value === undefined || value === null) return '';
  if (field.type === 'member') {
    // The list resolves only people who are active here; the file does not name anyone else either.
    const active = new Map(record.members.find((group) => group.field_key === field.key)?.members.map((one) => [one.id, one.label]));
    return several([value].flat().map((id) => active.get(String(id)) ?? 'Former member'));
  }
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const label = (one: string) => ('options' in field ? field.options.find((option) => option.value === one)?.label : undefined) ?? one;
  return Array.isArray(value) ? several(value.map(label)) : label(String(value));
}
