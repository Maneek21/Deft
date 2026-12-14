// The order of the Notifications page and the bell (170): the server's, newest first. What was decided here stays on
// screen after the server has let it go, and then keeps the place its card had.
import type { AttentionItem } from '@/hooks/use-attention';

/** Not the item's own id: what is left of an approval after its item has gone carries the same one. */
export const approvalRowId = (actionId: string) => `approval:${actionId}`;
const isApprovalRow = (id: string) => id.startsWith(approvalRowId(''));
export const rowIdOf = (item: Pick<AttentionItem, 'id' | 'kind' | 'approval'>) =>
  (item.kind === 'approval' && item.approval ? approvalRowId(item.approval.id) : item.id);

/** `at`: when its item was last new, which is where the list had it. */
type Kept = { id: string; at?: string };
export type NotificationEntry<K> = { id: string; item: AttentionItem; kept?: undefined } | { id: string; item?: undefined; kept: K };

const time = (value: string | undefined) => {
  const at = Date.parse(value ?? '');
  return Number.isNaN(at) ? Infinity : at;
};

/** `items` as the server sent them, with each of `kept` in place of its own item, or where that item was. */
export function inListOrder<K extends Kept>(items: readonly AttentionItem[], kept: readonly K[]): NotificationEntry<K>[] {
  const own = new Map(kept.map((one) => [one.id, one]));
  const live = new Set(items.map(rowIdOf));
  const gone = kept.filter((one) => !live.has(one.id)).sort((a, b) => (time(a.at) === time(b.at) ? 0 : time(b.at) - time(a.at)));
  const entries: NotificationEntry<K>[] = [];
  const takeGone = (until: number) => {
    while (gone.length > 0 && time(gone[0]!.at) >= until) {
      const one = gone.shift()!;
      entries.push({ id: one.id, kept: one });
    }
  };
  for (const item of items) {
    takeGone(time(item.last_event_at));
    const id = rowIdOf(item);
    const decided = own.get(id);
    entries.push(decided ? { id, kept: decided } : { id, item });
  }
  takeGone(-Infinity);
  return entries;
}

export type NotificationBlock<K> = { key: string; approval: NotificationEntry<K>; rows?: undefined } | { key: string; approval?: undefined; rows: NotificationEntry<K>[] };

/**
 * The page's cards: an approval is one of its own, and the rows between two approvals stand together in one. A card of rows
 * is named after the approval under it: news comes in above, so the card, and the keyboard in it, stays where it is.
 */
export function inCards<K>(entries: readonly NotificationEntry<K>[]): NotificationBlock<K>[] {
  const blocks: NotificationBlock<K>[] = [];
  let rows: NotificationEntry<K>[] = [];
  const close = (below: string) => {
    if (rows.length > 0) blocks.push({ key: `rows-above:${below}`, rows });
    rows = [];
  };
  for (const entry of entries) {
    if (!isApprovalRow(entry.id)) {
      rows.push(entry);
      continue;
    }
    close(entry.id);
    blocks.push({ key: entry.id, approval: entry });
  }
  close('end');
  return blocks;
}
