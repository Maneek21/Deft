// Who changed which block in a live document (plan Task S5; consult change
// "credit by transaction"). Each Yjs transaction a socket makes names the
// top-level blocks it changed: every changed type is walked up to its
// top-level Y.XmlElement, and a block the transaction created (a new child of
// the document fragment, whose item clock is at or past the transaction's
// before-state for its client) counts too. The server tracks those elements
// per document, crediting each to the transaction's person, and turns them
// into block ids at a derived store, after the store has written block ids
// back (persistence.ts deriveContent), so a block typed since the last store
// has its id by then. A block deleted since is dropped: the store's own JSON
// no longer holds it.
//
// Until that store's listeners have recorded them, the credits are the live
// answer to "who wrote this block last" (VID-Q2): liveBlockCredits reads the
// ones a store has taken and not yet recorded (oldest first) and those
// tracked since, by block id and with when the block last changed, for GET
// /api/documents/:id/authors to lay over the recorded authors
// (lib/document-authors.ts withLiveCredits). Every one of them is newer than
// what is recorded: a store takes the credits it records.
import * as Y from 'yjs';
import type { BlockCredit } from './persistence.js';

/** A tracked block's credit: who made it (when a tracked transaction did) and who changed it last, and when (epoch ms). User ids. */
export type TrackedBlockCredit = { first: string; last: string; at: number };
export type TrackedBlockCredits = Map<Y.XmlElement, TrackedBlockCredit>;

/** True when `item` was created by `transaction`. */
const createdIn = (transaction: Y.Transaction, item: Y.Item) => item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0);

/** The top-level element (a child of `fragment`) that holds `type`, or null. */
export function topLevelOf(type: Y.AbstractType<unknown>, fragment: Y.XmlFragment): Y.XmlElement | null {
  let current: Y.AbstractType<unknown> = type;
  for (;;) {
    const item = current._item;
    if (!item) return null;
    const parent = item.parent;
    if (parent === fragment) return current instanceof Y.XmlElement ? current : null;
    if (!(parent instanceof Y.AbstractType)) return null;
    current = parent;
  }
}

/** The top-level blocks `transaction` changed or created in `fragment` (the header). */
export function changedTopLevelBlocks(transaction: Y.Transaction, fragment: Y.XmlFragment): Set<Y.XmlElement> {
  const blocks = new Set<Y.XmlElement>();
  for (const type of transaction.changed.keys()) {
    // Through unknown: Yjs types the changed keys as AbstractType<YEvent>, which a fragment's type doesn't overlap.
    const changedType: unknown = type;
    if (changedType === fragment) {
      // Yjs lists only types that existed before the transaction, so a new block shows as a change to the fragment.
      for (const child of fragment.toArray()) {
        if (child instanceof Y.XmlElement && child._item && !child._item.deleted && createdIn(transaction, child._item)) blocks.add(child);
      }
      continue;
    }
    const top = topLevelOf(type as Y.AbstractType<unknown>, fragment);
    if (top) blocks.add(top);
  }
  return blocks;
}

/** Credits `userId` with every top-level block `transaction` changed, in `credits`. */
export function trackTransactionBlocks(credits: TrackedBlockCredits, transaction: Y.Transaction, fragment: Y.XmlFragment, userId: string, at = Date.now()): void {
  for (const block of changedTopLevelBlocks(transaction, fragment)) creditBlock(credits, block, userId, at);
}

/** Credits `userId` with a change to the top-level block `block`, in `credits`. */
export function creditBlock(credits: TrackedBlockCredits, block: Y.XmlElement, userId: string, at = Date.now()): void {
  const credit = credits.get(block);
  if (credit) {
    credit.last = userId;
    credit.at = at;
  } else {
    credits.set(block, { first: userId, last: userId, at });
  }
}

/** Puts credits taken for a store that failed back under the ones tracked since: the older `first`, the newer `last`. */
export function mergeBlockCreditsBack(into: TrackedBlockCredits, taken: TrackedBlockCredits): void {
  for (const [block, credit] of taken) {
    const since = into.get(block);
    into.set(block, since ? { first: credit.first, last: since.last, at: since.at } : credit);
  }
}

const person = (userId: string): BlockCredit => ({ userId, agentUserId: null });

/** A block's live credit by id: who changed it last since the last derived store, and when (epoch ms). User ids. */
export type LiveBlockCredit = { last: string; at: number };

/**
 * The credits of `layers` (oldest first: those stores have taken and not yet recorded, then those tracked since; a
 * later layer's credit for a block wins) by block id, for the blocks still in `fragment` with an id (VID-Q2; the header).
 */
export function liveBlockCredits(layers: readonly TrackedBlockCredits[], fragment: Y.XmlFragment): Record<string, LiveBlockCredit> {
  const merged: TrackedBlockCredits = new Map();
  for (const layer of layers) for (const [block, credit] of layer) merged.set(block, credit);
  const live: Array<[string, LiveBlockCredit]> = [];
  for (const [block, credit] of merged) {
    if (block.parent !== fragment || !block._item || block._item.deleted) continue;
    const id: unknown = block.getAttribute('id');
    if (typeof id !== 'string' || id === '') continue;
    live.push([id, { last: credit.last, at: credit.at }]);
  }
  // fromEntries makes own properties, so an id such as `__proto__` is an ordinary key.
  return Object.fromEntries(live);
}

/** The credits by block id, for the blocks still in `fragment` with an id (the header). */
export function resolveBlockCredits(credits: TrackedBlockCredits, fragment: Y.XmlFragment): Record<string, { first: BlockCredit; last: BlockCredit }> {
  const resolved: Array<[string, { first: BlockCredit; last: BlockCredit }]> = [];
  for (const [block, credit] of credits) {
    if (block.parent !== fragment || !block._item || block._item.deleted) continue;
    const id: unknown = block.getAttribute('id');
    if (typeof id !== 'string' || id === '') continue;
    resolved.push([id, { first: person(credit.first), last: person(credit.last) }]);
  }
  // fromEntries makes own properties, so an id such as `__proto__` is an ordinary key.
  return Object.fromEntries(resolved);
}
