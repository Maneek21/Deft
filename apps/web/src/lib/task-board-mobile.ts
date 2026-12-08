const FINISHED = new Set(['done', 'cancelled']);

/**
 * The column a phone opens the board on: In progress when it has tasks,
 * otherwise the first column (in board order) with open work, then the
 * first with any tasks. An empty board opens on In progress, or the first
 * column when the project has none.
 */
export function pickMobileColumn(columnIds: readonly string[], counts: Readonly<Record<string, number>>): string {
  const has = (id: string) => (counts[id] ?? 0) > 0;
  if (columnIds.includes('in_progress') && has('in_progress')) return 'in_progress';
  return columnIds.find((id) => has(id) && !FINISHED.has(id))
    ?? columnIds.find(has)
    ?? (columnIds.includes('in_progress') ? 'in_progress' : columnIds[0] ?? 'in_progress');
}
