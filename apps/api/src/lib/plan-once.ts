import { sql, type SQL } from 'drizzle-orm';

/**
 * The end of an EXISTS that PostgreSQL is to plan once. It plans a correlated
 * EXISTS in an OR, a CASE or a selected value twice, as a lookup run per row
 * and as a hash of the whole table, and one that is a plain filter in every
 * join order; a backend keeps the memory of all of it until its connection
 * closes. With OFFSET 0 only the lookup is planned. It skips no row, so the
 * EXISTS answers the same.
 *
 * For a check of one row by its key (an approval, a document, a delivery),
 * where the lookup is what runs anyway. A condition that filters a list leaves
 * it out: over many rows the hash or the join can be the faster plan.
 */
export const PLAN_ONCE = sql.raw(' OFFSET 0');

/** The option of a rule that both a list and a check of one row use. */
export type PlanOnce = Readonly<{ planOnce?: boolean }>;

export const planOnceEnd = (options?: PlanOnce): SQL => (options?.planOnce ? PLAN_ONCE : sql``);
