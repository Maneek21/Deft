import * as Y from 'yjs';

export type DeriveSchedule = {
  changeCounter: number;
  derivedDirty: boolean;
  deriveFailedAt: number | null;
  lastDerivedAt: number;
  /** Latest change that set a person tag, until a derived store covers it. */
  pendingMentionAt?: number;
};

// Inserting a tag (even inside a pasted block) and retargeting an existing
// one both write its kind or id. Inspect only new Yjs items, not the body.
function setsPersonTag(transaction: Y.Transaction, fragment: Y.XmlFragment): boolean {
  for (const [client, end] of transaction.afterState) {
    const start = transaction.beforeState.get(client) ?? 0;
    if (end <= start) continue;
    const structs = transaction.doc.store.clients.get(client)!;
    for (let i = structs.length - 1; i >= 0 && structs[i]!.id.clock >= start; i--) {
      const item = structs[i]!;
      if (!(item instanceof Y.Item) || item.deleted || (item.parentSub !== 'kind' && item.parentSub !== 'id')) continue;
      const tag = item.parent;
      if (tag instanceof Y.XmlElement && tag.nodeName === 'nativeMention' && tag.getAttribute('kind') === 'person'
        && tag.getAttribute('id') && Y.isParentOf(fragment, item)) return true;
    }
  }
  return false;
}

export function trackLiveChange(slot: DeriveSchedule, transaction: Y.Transaction, fragment: Y.XmlFragment | null): void {
  slot.changeCounter += 1;
  slot.derivedDirty = true;
  if (fragment && setsPersonTag(transaction, fragment)) slot.pendingMentionAt = slot.changeCounter;
}

export function deriveDue(slot: DeriveSchedule, auto: boolean, windowMs: number): boolean {
  const windowPassed = Date.now() - slot.lastDerivedAt >= windowMs;
  // A derive that failed for this content isn't tried again until it changes.
  return slot.derivedDirty && slot.deriveFailedAt !== slot.changeCounter
    && (!auto || windowPassed || slot.pendingMentionAt !== undefined);
}

export function markDerived(slot: DeriveSchedule, counter: number): void {
  slot.lastDerivedAt = Date.now();
  // Edits can arrive while the database write is in flight.
  if (slot.pendingMentionAt !== undefined && slot.pendingMentionAt <= counter) delete slot.pendingMentionAt;
  if (slot.changeCounter === counter) slot.derivedDirty = false;
}
