import { middlePlace } from '@deft/shared/task-place';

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
 * One set of folded columns for every board on the page (My Tasks shows one board per project), live in all of them and
 * also when the browser refuses to remember it.
 */
export function createFoldedColumns(storage: () => (ReadStorage & WriteStorage) | null) {
  let folded: ReadonlySet<string> | null = null;
  const listeners = new Set<() => void>();
  const get = () => (folded ??= readFoldedColumns(storage()));
  return {
    get,
    set(id: string, fold: boolean) {
      folded = setFoldedColumn(get(), id, fold);
      writeFoldedColumns(storage(), folded);
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** How far a card goes past the last one, or before the first. */
const STEP = 1000;

/**
 * Where a dropped card goes: its new status, and its new place when it landed on a card. `columns` holds the cards as
 * they were shown while dragging, the dragged one among them. It takes the place that was free when it was let go: after
 * the card it passed on the way down, before it on the way up. Let go over itself, its order stays. A folded column takes
 * a card by its own id; its cards are not on the screen. Where the two around it leave no place between them, `afterId` is
 * the card it goes after, and the server makes room (packages/shared/src/task-place.ts).
 */
export function boardDrop({ draggedId, originalStatus, overId, columns }: {
  draggedId: string;
  originalStatus: string | undefined;
  overId: string;
  columns: Readonly<Record<string, ReadonlyArray<{ id: string; sort_order: number }>>>;
}): { status: string | null; sortOrder: number | null; afterId?: string } {
  const column = Object.hasOwn(columns, overId)
    ? overId
    : Object.keys(columns).find((id) => columns[id]!.some((task) => task.id === overId));
  if (!column) return { status: null, sortOrder: null };
  const cards = columns[column]!;
  const place = cards.findIndex((task) => task.id === overId);
  const status = column === originalStatus ? null : column;
  let sortOrder: number | null = null;
  if (place >= 0 && overId !== draggedId) {
    const others = cards.filter((task) => task.id !== draggedId);
    const before = others[place - 1]?.sort_order;
    const after = others[place]?.sort_order;
    if (before !== undefined && after !== undefined && middlePlace(before, after) === null) return { status, sortOrder: null, afterId: others[place - 1]!.id };
    sortOrder = before === undefined ? after! - STEP
      : after === undefined ? before + STEP
        // Places may be fractions, so there is room between two that follow each other.
        : (before + after) / 2;
  }
  return { status, sortOrder };
}
