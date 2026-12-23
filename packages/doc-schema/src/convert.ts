import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc, updateYFragment, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { claimsEmbed, embedFromRef, embedPlainLink } from './embeds';
import { getDocumentSchema } from './extensions';
import { nativeMentionText } from './nodes/native-mention';

/** The Yjs XML fragment that holds a document; the name `@tiptap/extension-collaboration` uses by default. */
export const DOCUMENT_FRAGMENT = 'default';

export const EMPTY_DOCUMENT: JSONContent = Object.freeze({
  type: 'doc',
  content: Object.freeze([Object.freeze({ type: 'paragraph' })]) as JSONContent[],
});

/**
 * JSON in the schema's canonical form (ProseMirror's `toJSON`: every
 * attribute present, marks in schema order), made of plain objects rather
 * than ProseMirror's null-prototype attribute objects. Not exported from the
 * package; the conversions below return this form.
 */
export function normalizeJson(json: JSONContent): JSONContent {
  return plainJson(getDocumentSchema().nodeFromJSON(withoutFileImageSources(json)));
}

const isFileImage = (attrs: Record<string, unknown> | undefined): boolean =>
  typeof attrs?.fileId === 'string' && attrs.fileId !== '';

/**
 * The attributes an image may not keep: a Deft file's `src`, a `deft-embed:`
 * reference that isn't in its exact form, and any title beside a reference
 * (embeds.ts), where an address could be kept.
 */
function refusedImageAttributes(attrs: Record<string, unknown> | undefined): Array<'src' | 'title'> {
  if (attrs?.src == null) return [];
  if (isFileImage(attrs)) return ['src'];
  if (!claimsEmbed(attrs.src)) return [];
  const refused: Array<'src' | 'title'> = embedFromRef(attrs.src) ? [] : ['src'];
  return attrs.title == null ? refused : [...refused, 'title'];
}

/**
 * The one rule for an image's sources. An image of a Deft file (`fileId`) is
 * fetched with each viewer's own access, so it never keeps a `src`: a URL
 * stored beside the file id would reach every reader (the document JSON, live
 * editing, HTML) and could carry a link or credentials the writer chose.
 * `src` stays only on an image from elsewhere, and on an embed when its
 * reference is well formed (refusedImageAttributes). Every conversion here runs
 * JSON through this (normalizeJson, jsonToYDoc, applyJsonToYDoc), and the
 * schema's own HTML rules follow it (nodes/document-image.ts). Returns a new
 * tree where something changed and the same objects elsewhere.
 */
export function withoutFileImageSources(json: JSONContent): JSONContent {
  let node = json;
  const refused = node.type === 'image' ? refusedImageAttributes(node.attrs) : [];
  if (refused.length > 0) {
    node = { ...node, attrs: { ...node.attrs, ...Object.fromEntries(refused.map(name => [name, null])) } };
  }
  if (!Array.isArray(node.content)) return node;
  let changed = false;
  const content = node.content.map((child) => {
    const next = withoutFileImageSources(child);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, content } : node;
}

/** A Yjs XML element or fragment, read by shape so this package needs no second copy of yjs at runtime. */
type YXmlNode = {
  nodeName?: string;
  getAttribute?: (name: string) => unknown;
  removeAttribute?: (name: string) => void;
  toArray?: () => unknown[];
};

/**
 * withoutFileImageSources for a live document: removes the same attributes
 * from every image element in the fragment, in one transaction with
 * `origin`, so other clients drop them too. Touches nothing else, and makes no
 * transaction when there is nothing to remove. Returns how many images it changed.
 */
export function removeFileImageSources(doc: Y.Doc, origin?: unknown): number {
  const found: Array<{ element: YXmlNode; refused: Array<'src' | 'title'> }> = [];
  const visit = (parent: YXmlNode) => {
    for (const child of parent.toArray?.() ?? []) {
      const element = child as YXmlNode;
      if (typeof element.getAttribute !== 'function') continue;
      if (element.nodeName === 'image') {
        const refused = refusedImageAttributes({
          fileId: element.getAttribute('fileId'), src: element.getAttribute('src'), title: element.getAttribute('title'),
        });
        if (refused.length > 0) found.push({ element, refused });
      }
      visit(element);
    }
  };
  visit(doc.getXmlFragment(DOCUMENT_FRAGMENT) as unknown as YXmlNode);
  if (found.length > 0) {
    doc.transact(() => {
      for (const { element, refused } of found) for (const name of refused) element.removeAttribute?.(name);
    }, origin);
  }
  return found.length;
}

/** A ProseMirror node's `toJSON`, as plain objects. */
export function plainJson(node: ProseMirrorNode): JSONContent {
  return JSON.parse(JSON.stringify(node.toJSON())) as JSONContent;
}

/** EMPTY_DOCUMENT in canonical form, as a fresh object. */
export const emptyDocument = (): JSONContent => normalizeJson(EMPTY_DOCUMENT);

export function jsonToYDoc(json: JSONContent): Y.Doc {
  return prosemirrorJSONToYDoc(getDocumentSchema(), withoutFileImageSources(json), DOCUMENT_FRAGMENT);
}

/**
 * Makes the document's fragment equal `json` in one Yjs transaction, so it
 * reaches other clients as one update. It uses the binding's own
 * reconciliation (the code the editor runs on every local change), so blocks
 * that did not change keep their Yjs items and other people's cursors in them.
 * Throws, before touching `doc`, when `json` uses a type outside the schema.
 */
export function applyJsonToYDoc(doc: Y.Doc, json: JSONContent): void {
  const node = getDocumentSchema().nodeFromJSON(withoutFileImageSources(json));
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  doc.transact(() => {
    updateYFragment(doc, fragment, node, { mapping: new Map(), isOMark: new Map() });
  });
}

/**
 * The document in canonical form, the same JSON the editor's `getJSON()`
 * gives. Throws when the Yjs state holds a node or mark type outside the
 * schema. An empty fragment reads as EMPTY_DOCUMENT (one empty paragraph).
 */
export function yDocToJson(doc: Y.Doc): JSONContent {
  const raw = yDocToProsemirrorJSON(doc, DOCUMENT_FRAGMENT);
  if (!raw.content.length) return emptyDocument();
  return normalizeJson(raw);
}

const LINE_SEPARATED = new Set(['bulletList', 'orderedList', 'taskList', 'listItem', 'taskItem', 'table']);

function inlineText(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'nativeMention') return nativeMentionText(node.attrs?.kind, node.attrs?.id);
  return (node.content ?? []).map(inlineText).join('');
}

function blockText(node: JSONContent): string {
  const type = node.type ? getDocumentSchema().nodes[node.type] : undefined;
  if (type?.isTextblock) return (node.content ?? []).map(inlineText).join('');
  const embed = embedPlainLink(node);
  if (embed) return `${embed.text}: ${embed.href}`;
  if (node.type === 'image') return typeof node.attrs?.alt === 'string' ? node.attrs.alt : '';
  const separator = node.type === 'tableRow' ? '\t' : LINE_SEPARATED.has(node.type ?? '') ? '\n' : '\n\n';
  return (node.content ?? []).map(blockText).filter(Boolean).join(separator);
}

/**
 * Plain text for search and previews: blocks joined by a blank line, list
 * items (and table rows) by a line break, table cells by a tab. A native
 * mention is its `[[deft:kind:id]]` token; an embed is its name and its address.
 */
export function jsonToText(json: JSONContent): string {
  return blockText(json);
}
