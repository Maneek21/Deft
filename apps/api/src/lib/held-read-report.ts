// A list held to the readers of a conversation (defty-audience.ts) that also
// says whether that left something out, so the asker's own read need not run.
import { sql, type SQL } from 'drizzle-orm';
import type { DeftyAudience } from './defty-audience.js';

/**
 * `leftOut`: whether the readers' check left something out. The read cannot
 * tell when it is unset, or when `unsure` is set.
 */
export type LeftOutReport = { leftOut?: boolean; unsure?: true };

/**
 * Which rows a read selects (`filter`) and how many (`take`), and the check
 * it selects next to each row as `shown` (`mark`).
 */
export type HeldReadScope = Readonly<{ filter: DeftyAudience | null; mark: DeftyAudience | null; take: number }>;

/** `check` as a selected column. The brackets keep its columns qualified in a one-table select. */
export function shownSql(check: SQL): SQL<boolean> {
  return sql<boolean>`(${check})`;
}

const sameOrder = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);

/**
 * The first `limit` rows every reader can see. `order` is what the read sorts
 * its rows by. With `report`, the asker's rows are read once with the readers'
 * check marked on each, and `leftOut` is set to whether one is hidden. A
 * hidden row can only have pushed others out of a full list: then, and only
 * then, the readers' list is read too. Rows that sort equal can come in any
 * order, also in the asker's own read, so there the report is `unsure`.
 */
export async function readHeldRows<Row extends { shown: boolean; order: unknown }>(
  audience: DeftyAudience | null | undefined, report: LeftOutReport | undefined, limit: number,
  read: (scope: HeldReadScope) => PromiseLike<Row[]>,
): Promise<Array<Omit<Row, 'shown' | 'order'>>> {
  const held = audience?.shared ? audience : null;
  const strip = (rows: Row[]) => rows.map(({ shown: _shown, order: _order, ...row }) => row);
  const readersList = async () => strip(await read({ filter: held, mark: null, take: limit }));
  if (!held || !report) return readersList();
  // One more than the list holds, to see whether its last row ties with the next.
  const found = await read({ filter: null, mark: held, take: limit + 1 });
  if (found.some((row, index) => index > 0 && sameOrder(found[index - 1]!.order, row.order))) {
    report.unsure = true;
    return readersList();
  }
  const rows = found.slice(0, limit);
  const shown = rows.filter((row) => row.shown === true);
  report.leftOut ||= shown.length < rows.length;
  return shown.length === rows.length || rows.length < limit ? strip(shown) : readersList();
}
