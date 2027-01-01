/** Ordered task size options (lowercase stored, displayed uppercase). */
export const TASK_SIZES = ['xs', 's', 'm', 'l', 'xl'] as const;
export type TaskSize = (typeof TASK_SIZES)[number];

const TASK_SIZE_RANK: ReadonlyMap<string, number> = new Map(
  TASK_SIZES.map((size, index) => [size, index]),
);

/**
 * Produces a comparable text sort key for task estimation values:
 * - Null or blank -> null (placed according to NULLS LAST / NULLS FIRST).
 * - Known sizes (case-insensitive): XS < S < M < L < XL in asc,
 *   and XL > L > M > S > XS in desc.
 * - Any other stored word/number (including '02' and '2') sorts AFTER known
 *   sizes in either direction by lowercased text (never coerced to a number).
 */
export function taskEstimationSortKey(
  value: string | null | undefined,
  direction: 'asc' | 'desc',
): string | null {
  if (value == null) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  const rank = TASK_SIZE_RANK.get(normalized);
  if (rank !== undefined) {
    const prefix = direction === 'desc' ? '1' : '0';
    return `${prefix}:${String(rank).padStart(2, '0')}`;
  }
  const prefix = direction === 'desc' ? '0' : '1';
  return `${prefix}:${normalized}`;
}

/**
 * Comparator matching the SQL estimation sort order (PostgreSQL COLLATE "C"),
 * including descending direction, null placement, and stable ties.
 */
export function compareTaskEstimations(
  a: string | null | undefined,
  b: string | null | undefined,
  direction: 'asc' | 'desc' = 'asc',
  nulls: 'first' | 'last' = 'last',
): number {
  const left = taskEstimationSortKey(a, direction);
  const right = taskEstimationSortKey(b, direction);
  if (left === right) return 0;
  if (left === null) return nulls === 'first' ? -1 : 1;
  if (right === null) return nulls === 'first' ? 1 : -1;
  const cmp = left < right ? -1 : 1;
  return direction === 'desc' ? -cmp : cmp;
}
