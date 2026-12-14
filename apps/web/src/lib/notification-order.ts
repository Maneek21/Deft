// The order of the Notifications page and the bell (170): the server's, newest first. What was decided here stays on
// screen after the server has let it go, and then keeps the place its card had.
import type { AttentionItem } from '@/hooks/use-attention';

/** Not the item's own id: what is left of an approval after its item has gone carries the same one. */
export const approvalRowId = (actionId: string) => `approval:${actionId}`;
const isApprovalRow = (id: string) => id.startsWith(approvalRowId(''));
export const rowIdOf = (item: Pick<AttentionItem, 'id' | 'kind' | 'approval'>) =>
  (item.kind === 'approval' && item.approval ? approvalRowId(item.approval.id) : item.id);

/** `at` and `itemId`: when its item was last new, and that item's id, which is where the list had it. */
type Kept = { id: string; at?: string; itemId?: string };
export type NotificationEntry<K> = { id: string; item: AttentionItem; kept?: undefined } | { id: string; item?: undefined; kept: K };

const time = (value: string | undefined) => {
  const at = Date.parse(value ?? '');
  return Number.isNaN(at) ? Infinity : at;
};

/** Newest first, and of the same moment by id downwards, as the server sorts (routes/attention.ts). A place nobody knows is the top. */
const byPlace = (a: Kept, b: Kept) => {
  const [first, second] = time(a.at) === time(b.at) ? [a.itemId ?? '~', b.itemId ?? '~'] : [time(a.at), time(b.at)];
  return first === second ? 0 : first! > second! ? -1 : 1;
};

/** `items` as the server sent them, with each of `kept` in place of its own item, or where that item was. */
export function inListOrder<K extends Kept>(items: readonly AttentionItem[], kept: readonly K[]): NotificationEntry<K>[] {
  const own = new Map(kept.map((one) => [one.id, one]));
  const live = new Set(items.map(rowIdOf));
  const gone = kept.filter((one) => !live.has(one.id)).sort(byPlace);
  const entries: NotificationEntry<K>[] = [];
  const takeGone = (next?: Kept) => {
    while (gone.length > 0 && (!next || byPlace(gone[0]!, next) <= 0)) {
      const one = gone.shift()!;
      entries.push({ id: one.id, kept: one });
    }
  };
  for (const item of items) {
    takeGone({ id: item.id, at: item.last_event_at, itemId: item.id });
    const id = rowIdOf(item);
    const decided = own.get(id);
    entries.push(decided ? { id, kept: decided } : { id, item });
  }
  takeGone();
  return entries;
}

/**
 * The page's cards: an approval is one of its own, and the rows between two approvals look like one. The rows stay beside
 * each other in the page all the same, and only know whether they are the first or the last of their card: in a box of
 * their own they would be drawn anew when an approval between them goes, and a role chosen in one would be lost.
 */
export function inCards<K>(entries: readonly NotificationEntry<K>[]): Array<{ entry: NotificationEntry<K>; approval: boolean; first: boolean; last: boolean }> {
  const isRow = (entry: NotificationEntry<K> | undefined) => Boolean(entry && !isApprovalRow(entry.id));
  return entries.map((entry, i) => ({ entry, approval: !isRow(entry), first: !isRow(entries[i - 1]), last: !isRow(entries[i + 1]) }));
}
