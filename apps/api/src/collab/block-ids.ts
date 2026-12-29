// Block ids in a live document (plan Task F7; F7 consult, finding 1).
//
// The derived JSON carries a valid, unique id on every block-id node (F1's
// ensureBlockIds). The live Y.Doc gets exactly those ids back, and nothing
// else: only the `id` attribute, set directly on the Y.XmlElements whose id
// is missing, invalid or a later duplicate, and only where it differs. The
// canonical JSON is never re-applied, so formatted text runs, attribute
// defaults and the structure stay as the clients wrote them, and a client's
// concurrent edit inside a run is never undone by a server rewrite.
//
// The JSON and the Y tree line up node for node: every Y.XmlElement is one
// JSON node, and a Y.XmlText is zero or more consecutive JSON text nodes
// (formatted runs, which ProseMirror may also join across neighbouring
// Y.XmlTexts). So the non-text JSON nodes and the Y.XmlElements of one
// parent correspond in order. A table may be read with its cells in other rows
// (@deft/doc-schema's plain-values.ts), so the blocks in one are paired
// whatever row they are in: they are the same ones, in the same order.
import * as Y from 'yjs';
import { BLOCK_ID_TYPES, DOCUMENT_FRAGMENT, getDocumentSchema } from '@deft/doc-schema';
import type { JSONContent } from './persistence.js';

const blockIdTypes = new Set<string>(BLOCK_ID_TYPES);

/** A block id ensureBlockIds keeps (packages/doc-schema/src/blocks.ts, BLOCK_ID). */
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

const isValidId = (id: unknown): id is string => typeof id === 'string' && VALID_ID.test(id);

function elementsOf(parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] {
  return parent.toArray().filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);
}

const blocksIn = (parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] =>
  elementsOf(parent).flatMap((element) => [...(blockIdTypes.has(element.nodeName) ? [element] : []), ...blocksIn(element)]);
const blockNodesIn = (parent: JSONContent): JSONContent[] =>
  (parent.content ?? []).flatMap((node) => [...(blockIdTypes.has(node.type ?? '') ? [node] : []), ...blockNodesIn(node)]);

/**
 * Sets the ids `withIds` (ensureBlockIds of `json`, the JSON read from
 * `doc`) gave blocks whose id changed, on their Y.XmlElements, in one
 * transaction with `origin`. Returns how many it set. Where neither the trees
 * nor the blocks in them line up (they always should), that subtree is left
 * alone.
 */
export function writeBackBlockIds(doc: Y.Doc, json: JSONContent, withIds: JSONContent, origin: unknown): number {
  const changes: Array<[Y.XmlElement, string]> = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement, before: JSONContent, after: JSONContent) => {
    const elements = elementsOf(parent);
    const beforeNodes = (before.content ?? []).filter((node) => node.type !== 'text');
    const afterNodes = (after.content ?? []).filter((node) => node.type !== 'text');
    if (before.type === 'table' || elements.length !== beforeNodes.length || afterNodes.length !== beforeNodes.length) {
      const blocks = blocksIn(parent);
      const ids = blockNodesIn(after);
      if (blocks.length !== ids.length || blocks.some((block, i) => block.nodeName !== ids[i]!.type)) return;
      blocks.forEach((block, i) => {
        const id: unknown = ids[i]!.attrs?.id;
        if (typeof id === 'string' && block.getAttribute('id') !== id) changes.push([block, id]);
      });
      return;
    }
    elements.forEach((element, i) => {
      const was = beforeNodes[i]!;
      const now = afterNodes[i]!;
      if (element.nodeName !== was.type || now.type !== was.type) return;
      const id: unknown = now.attrs?.id;
      if (blockIdTypes.has(element.nodeName) && typeof id === 'string' && element.getAttribute('id') !== id) changes.push([element, id]);
      visit(element, was, now);
    });
  };
  visit(doc.getXmlFragment('default'), json, withIds);
  if (changes.length > 0) doc.transact(() => { for (const [element, id] of changes) element.setAttribute('id', id); }, origin);
  return changes.length;
}

/**
 * How many block elements a write-back would give an id: block-id nodes
 * whose `id` is missing, invalid, or a valid id an earlier block (in
 * document order) already holds. Walks the Y tree only (no yDocToJson), so
 * it counts in a state holding content outside the schema too.
 */
export function blocksNeedingIds(doc: Y.Doc): number {
  const seen = new Set<string>();
  let count = 0;
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const element of elementsOf(parent)) {
      if (blockIdTypes.has(element.nodeName)) {
        const id: unknown = element.getAttribute('id');
        if (isValidId(id) && !seen.has(id)) seen.add(id);
        else count += 1;
      }
      visit(element);
    }
  };
  visit(doc.getXmlFragment('default'));
  return count;
}

/** True when every run of `text` is plain text with marks the schema has. Reads the items, so no text is copied. */
function hasOnlySchemaText(text: Y.XmlText, marks: Record<string, unknown>): boolean {
  for (let item = text._start; item !== null; item = item.right) {
    if (item.deleted || item.content instanceof Y.ContentString) continue;
    if (!(item.content instanceof Y.ContentFormat) || !Object.hasOwn(marks, item.content.key)) return false;
  }
  return true;
}

/**
 * The ids of the top-level blocks a derive of `doc` gives (deriveContent),
 * read from the Y tree alone: no JSON is built and nothing is changed. A
 * block that has no id yet is left out: a derive gives it a new random one,
 * which nothing can name. Null when the tree can't tell, and the caller
 * derives instead: an empty document, an invalid or repeated id (a derive
 * replaces it), or anything outside the schema (a derive refuses it).
 */
export function topLevelBlockIds(doc: Y.Doc): Set<string> | null {
  const { nodes, marks } = getDocumentSchema();
  const seen = new Set<string>();
  const topLevel = new Set<string>();
  const visit = (parent: Y.XmlFragment | Y.XmlElement, top: boolean): boolean => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText && !top) {
        if (!hasOnlySchemaText(child, marks)) return false;
        continue;
      }
      if (!(child instanceof Y.XmlElement) || child.nodeName === 'text' || !Object.hasOwn(nodes, child.nodeName)) return false;
      if (blockIdTypes.has(child.nodeName)) {
        const id: unknown = child.getAttribute('id');
        if (id !== undefined && id !== null && id !== '') {
          if (!isValidId(id) || seen.has(id)) return false;
          seen.add(id);
          if (top) topLevel.add(id);
        }
      } else if (top) return false;
      if (!visit(child, false)) return false;
    }
    return true;
  };
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  return fragment.length > 0 && visit(fragment, true) ? topLevel : null;
}

/** How many structs Yjs holds back in `doc` (waiting for a missing clock). */
export function heldBackStructs(doc: Y.Doc): number {
  const pending = doc.store.pendingStructs;
  if (!pending) return 0;
  return Y.decodeUpdateV2(pending.update).structs.filter((struct) => struct instanceof Y.Item).length;
}
