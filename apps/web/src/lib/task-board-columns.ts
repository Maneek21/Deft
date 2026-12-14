/**
 * Which columns of the task board are folded to a strip. Any column can be folded and the choice is remembered in this
 * browser. Until someone chooses, only Cancelled is folded, as before 170.
 */
export const FOLDED_COLUMNS_KEY = 'tasks:folded-columns';
/** Before 170 only Cancelled could be folded, and its choice was kept here. */
export const CANCELLED_COLLAPSED_KEY = 'tasks:cancelled-collapsed';

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'setItem'>;

export function readFoldedColumns(storage: ReadStorage | null): ReadonlySet<string> {
  try {
    const saved = storage?.getItem(FOLDED_COLUMNS_KEY);
    if (saved) {
      const ids: unknown = JSON.parse(saved);
      if (Array.isArray(ids)) return new Set(ids.filter((id): id is string => typeof id === 'string'));
    }
    if (storage?.getItem(CANCELLED_COLLAPSED_KEY) === 'false') return new Set();
  } catch { /* storage unavailable or damaged: the default */ }
  return new Set(['cancelled']);
}

export function writeFoldedColumns(storage: WriteStorage | null, folded: ReadonlySet<string>): void {
  try {
    storage?.setItem(FOLDED_COLUMNS_KEY, JSON.stringify([...folded]));
  } catch { /* storage unavailable: the choice lasts for this visit */ }
}

export function setFoldedColumn(columns: ReadonlySet<string>, id: string, folded: boolean): ReadonlySet<string> {
  const next = new Set(columns);
  if (folded) next.add(id);
  else next.delete(id);
  return next;
}

/**
 * Where a dropped card goes: its new status, and its new place when it landed on a card. `columns` holds the cards as
 * they were shown while dragging. A folded column takes a card by its own id; its cards are not on the screen.
 */
export function boardDrop({ originalStatus, overId, columns }: {
  originalStatus: string | undefined;
  overId: string;
  columns: Readonly<Record<string, ReadonlyArray<{ id: string; sort_order: number }>>>;
}): { status: string | null; sortOrder: number | null } {
  const column = Object.hasOwn(columns, overId)
    ? overId
    : Object.keys(columns).find((id) => columns[id]!.some((task) => task.id === overId));
  if (!column) return { status: null, sortOrder: null };
  const cards = columns[column]!;
  const index = cards.findIndex((task) => task.id === overId);
  let sortOrder: number | null = null;
  if (index >= 0) {
    const before = index > 0 ? cards[index - 1]!.sort_order : 0;
    const after = index < cards.length - 1 ? cards[index + 1]!.sort_order : before + 2000;
    sortOrder = Math.floor((before + after) / 2);
  }
  return { status: column === originalStatus ? null : column, sortOrder };
}
