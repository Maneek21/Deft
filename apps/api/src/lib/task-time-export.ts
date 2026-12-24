// The Hours page as a CSV file: one row for each entry the page shows, read in
// one snapshot and written the way the task export is (lib/task-csv-export.ts).
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { isPausedStart } from './paused-start.js';
import {
  csvLine, exporting, fileNamePart, openTemporaryFile, readAndClose, takeTurn, TaskExportError, type TaskCsvFile, type TemporaryFile,
} from './task-csv-export.js';
import { timeExportReads, type TimeQuery, type TimeRow, type TimeViewer } from './task-time.js';

export const TIME_EXPORT_MAX_ROWS = 100_000;
const HEADERS = ['Day', 'Person', 'Project', 'Task key', 'Task title', 'Minutes', 'Hours', 'Note'];
const PAGE_ROWS = 1_000;
const NO_TITLE = { deleted: 'Deleted task', hidden: 'A task you can\'t open' } as const;

const csvRow = ({ day, person, project, task, minutes, note }: TimeRow) => csvLine([
  day, person.name, project.name, task.key, task.state === 'open' ? task.title : NO_TITLE[task.state], String(minutes), (minutes / 60).toFixed(2), note,
]);

export async function exportTimeCsv(query: TimeQuery, viewer: TimeViewer, signal?: AbortSignal): Promise<TaskCsvFile> {
  if (exporting.has(viewer.id)) {
    throw new TaskExportError(409, 'EXPORT_RUNNING', 'You already have an export running. Wait for it to finish, then try again.');
  }
  exporting.add(viewer.id);
  let file: TemporaryFile | null = null;
  let giveBack: (() => void) | undefined;
  try {
    giveBack = await takeTurn(signal);
    file = await openTemporaryFile();
    const out = file.handle;
    const { rows, projectName } = await db.transaction(async (tx) => {
      const { projectName } = await timeExportReads.requireScope(tx, viewer, query);
      const ids = await timeExportReads.chosenIds(tx, timeExportReads.chosenTimeSql(viewer, query), TIME_EXPORT_MAX_ROWS + 1);
      if (ids.length === 0) throw new TaskExportError(422, 'NOTHING_TO_EXPORT', 'There are no hours to download. Choose another period.');
      if (ids.length > TIME_EXPORT_MAX_ROWS) {
        throw new TaskExportError(422, 'EXPORT_TOO_LARGE', `This is more than ${TIME_EXPORT_MAX_ROWS.toLocaleString('en-US')} entries. Choose a shorter period, then try again.`);
      }
      await out.appendFile(`\uFEFF${csvLine(HEADERS)}`);
      for (let start = 0; start < ids.length; start += PAGE_ROWS) {
        signal?.throwIfAborted();
        const page = ids.slice(start, start + PAGE_ROWS);
        const found = await timeExportReads.timeRows(tx, viewer, page);
        // Read in the same snapshot as the order, so each is there.
        await out.appendFile(page.map((id) => csvRow(found.get(id)!)).join(''));
      }
      return { rows: ids.length, projectName };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    signal?.throwIfAborted();
    // As for tasks: no file leaves without its entry, and a paused install writes none.
    if (!isPausedStart()) await logAuditEvent({
      orgId: viewer.org_id, actorType: 'user', actorId: viewer.id, action: 'hours.exported',
      entityType: projectName === null ? 'user' : 'project', entityId: projectName === null ? viewer.id : query.project_id!,
      metadata: { rows, list: query.scope },
    }, db);

    const { size } = await out.stat();
    const whose = query.scope === 'mine' ? 'my' : query.scope === 'everyone' ? 'everyone' : fileNamePart(projectName ?? '');
    return { name: `${whose}-hours-${query.from}-to-${query.to}`, size, body: readAndClose(file, size, () => exporting.delete(viewer.id)) };
  } catch (error) {
    exporting.delete(viewer.id);
    await file?.close();
    throw error;
  } finally {
    giveBack?.();
  }
}
