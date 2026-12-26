/** When a change of a task was made, among those of this browser: the server writes no older one after a newer one. */
export type ChangeOrder = { browser: string; at: number };

const KEY = 'deft-change-order';
/** The count of one page. */
export function countChanges(): () => ChangeOrder {
  /** For when storage is refused. */
  let last: ChangeOrder | null = null;
  return () => {
    let kept: ChangeOrder | null = null;
    try {
      const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<ChangeOrder> | null;
      if (typeof stored?.browser === 'string' && Number.isSafeInteger(stored.at)) kept = stored as ChangeOrder;
    } catch {
      // Refused or unreadable: this page counts by itself.
    }
    last = { browser: kept?.browser ?? last?.browser ?? crypto.randomUUID(), at: Math.max(Date.now(), (kept?.at ?? 0) + 1, (last?.at ?? 0) + 1) };
    try { localStorage.setItem(KEY, JSON.stringify(last)); } catch { /* As above. */ }
    return last;
  };
}

/** The place of a change made now. It grows with each one, in every tab and also over a reload or a clock set back. */
export const changeOrder = countChanges();
