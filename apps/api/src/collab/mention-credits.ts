// Who put each person's tag in a live document (169). The server tracks it
// per transaction, as it does who changed which block (block-credits.ts): a
// block's credit can't tell who tagged whom, since several people may change
// one block between two stores.
//
// A person's tag belongs to whoever brought it into the document: the first
// transaction that inserted one while no tracked tag of that person was in it.
// An edit that takes the tag out and puts it back in one transaction (the
// editor does so when a line is split or moved) keeps the first author, and
// so does a second tag of the same person. Once every tracked tag of them is
// gone, the next one belongs to whoever inserts it.
//
// Entries live as long as the document is loaded; those whose tags are gone
// are dropped when a store reads them. Ids only.
import * as Y from 'yjs';

type TagCredit = { by: string; elements: Set<Y.XmlElement> };
/** By the tagged person's id: who put their tag in, and the tracked tag elements of them. */
export type TrackedMentionCredits = Map<string, TagCredit>;

const isTag = (type: unknown): type is Y.XmlElement => type instanceof Y.XmlElement && type.nodeName === 'nativeMention';

/** The person tag element `element` names, or null for another kind of reference. */
function taggedPerson(element: Y.XmlElement): string | null {
  const id: unknown = element.getAttribute('id');
  return element.getAttribute('kind') === 'person' && typeof id === 'string' && id !== '' ? id : null;
}

const isLive = (element: Y.XmlElement) => Boolean(element._item && !element._item.deleted);

/** The live tag elements `transaction` inserted, or whose person it changed in place. */
function changedTags(transaction: Y.Transaction): Set<Y.XmlElement> {
  const tags = new Set<Y.XmlElement>();
  for (const [client, end] of transaction.afterState) {
    const start = transaction.beforeState.get(client) ?? 0;
    if (end <= start) continue;
    const structs = transaction.doc.store.clients.get(client) ?? [];
    for (let i = structs.length - 1; i >= 0 && structs[i]!.id.clock >= start; i--) {
      const struct = structs[i]!;
      if (!(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentType)) continue;
      const type: unknown = struct.content.type;
      if (isTag(type)) tags.add(type);
    }
  }
  for (const changed of transaction.changed.keys()) {
    const type: unknown = changed;
    if (isTag(type) && isLive(type)) tags.add(type);
  }
  return tags;
}

/** Credits `userId` with the tags `transaction` brought in (the header), in `credits`. */
export function trackTransactionMentions(credits: TrackedMentionCredits, transaction: Y.Transaction, userId: string): void {
  const tags = changedTags(transaction);
  if (tags.size === 0) return;
  // Still in the document when the transaction began, even if it took them out.
  const wasThere = (element: Y.XmlElement) => isLive(element)
    || Boolean(element._item && Y.isDeleted(transaction.deleteSet, element._item.id));
  for (const tag of tags) {
    const personId = taggedPerson(tag);
    // A tag changed in place to name someone else no longer counts for the person it named.
    for (const [id, credit] of credits) if (id !== personId) credit.elements.delete(tag);
    if (personId === null) continue;
    const credit = credits.get(personId);
    if (credit && (credit.elements.has(tag) || [...credit.elements].some(wasThere))) credit.elements.add(tag);
    else credits.set(personId, { by: userId, elements: new Set([tag]) });
  }
}

/**
 * The tag `to` was made from `from`, which is gone (null when it never was in the document): it keeps the author of the
 * person's tag, or belongs to `userId` when none is tracked.
 */
export function carryMention(credits: TrackedMentionCredits, from: Y.XmlElement | null, to: Y.XmlElement, userId: string | null): void {
  const personId = taggedPerson(to);
  if (personId === null) return;
  const credit = credits.get(personId);
  if (credit && ((from !== null && credit.elements.has(from)) || [...credit.elements].some(isLive))) credit.elements.add(to);
  else if (userId !== null) credits.set(personId, { by: userId, elements: new Set([to]) });
}

/** Who put in the tag of each person tracked and still tagged, by the person's id; drops the others from `credits`. */
export function resolveMentionCredits(credits: TrackedMentionCredits): Record<string, string> {
  for (const [personId, credit] of credits) {
    for (const element of credit.elements) if (!isLive(element)) credit.elements.delete(element);
    if (credit.elements.size === 0) credits.delete(personId);
  }
  // fromEntries makes own properties, so an id such as `__proto__` is an ordinary key.
  return Object.fromEntries([...credits].map(([personId, credit]) => [personId, credit.by]));
}
