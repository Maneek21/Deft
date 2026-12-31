import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc, updateYFragment, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { embedAttributeFixes, embedLinkParagraph, embedPlainLink } from './embeds';
import { getDocumentSchema } from './extensions';
import { checkTextSizes, isTextItem, MAX_JSON_CHARACTERS, plainWords, TOO_LARGE } from './live-text';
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
 * than ProseMirror's null-prototype attribute objects. The conversions below
 * return this form; what the schema has no attribute for is left out.
 */
export function normalizeJson(json: JSONContent): JSONContent {
  return plainJson(getDocumentSchema().nodeFromJSON(withoutFileImageSources(json)));
}

const isFileImage = (attrs: Record<string, unknown> | undefined): boolean =>
  typeof attrs?.fileId === 'string' && attrs.fileId !== '';

/** The attributes an image may not keep as they are: a Deft file's `src`, and what an embed's rule refuses (embedAttributeFixes). */
function imageAttributeFixes(attrs: Record<string, unknown> | undefined): Record<string, string | null> {
  if (attrs?.src == null) return {};
  return isFileImage(attrs) ? { src: null } : embedAttributeFixes(attrs);
}

/**
 * The one rule for an image's sources. An image of a Deft file (`fileId`) is
 * fetched with each viewer's own access, so it never keeps a `src`: a URL
 * stored beside the file id would reach every reader (the document JSON, live
 * editing, HTML) and could carry a link or credentials the writer chose.
 * `src` stays only on an image from elsewhere, and on an embed when its
 * reference is well formed (imageAttributeFixes). Every conversion here runs
 * JSON through this (normalizeJson, jsonToYDoc, applyJsonToYDoc), and the
 * schema's own HTML rules follow it (nodes/document-image.ts). Returns a new
 * tree where something changed and the same objects elsewhere.
 */
export function withoutFileImageSources(json: JSONContent): JSONContent {
  let node = json;
  const fixes = node.type === 'image' ? imageAttributeFixes(node.attrs) : {};
  if (Object.keys(fixes).length > 0) node = { ...node, attrs: { ...node.attrs, ...fixes } };
  if (!Array.isArray(node.content)) return node;
  let changed = false;
  const content = node.content.map((child) => {
    const next = withoutFileImageSources(child);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, content } : node;
}

/**
 * Every embed at any depth as the paragraph with its plain link, with the
 * block's id: what an agent reads, and what Markdown or HTML that isn't the
 * editor's own may bring. Returns the same objects where nothing changed.
 */
export function embedsAsLinks(json: JSONContent): JSONContent {
  const link = embedLinkParagraph(json);
  if (link) return typeof json.attrs?.id === 'string' ? { ...link, attrs: { id: json.attrs.id } } : link;
  if (!json.content) return json;
  const content = json.content.map(embedsAsLinks);
  return content.some((node, at) => node !== json.content![at]) ? { ...json, content } : json;
}

/** A Yjs XML element or fragment, read by shape so this package needs no second copy of yjs at runtime. */
type YXmlNode = {
  nodeName?: string;
  getAttribute?: (name: string) => unknown;
  removeAttribute?: (name: string) => void;
  setAttribute?: (name: string, value: string) => void;
  toArray?: () => unknown[];
};

/**
 * withoutFileImageSources for a live document: corrects the same attributes
 * of every image element in the fragment, in one transaction with
 * `origin`, so other clients get them too. Touches nothing else, and makes no
 * transaction when there is nothing to correct. Returns how many images it changed.
 */
export function removeFileImageSources(doc: Y.Doc, origin?: unknown): number {
  const found: Array<{ element: YXmlNode; fixes: Record<string, string | null> }> = [];
  // A list that grows, no recursion: blocks can stand in each other to any depth.
  const parents = [doc.getXmlFragment(DOCUMENT_FRAGMENT) as unknown as YXmlNode];
  for (const parent of parents) {
    for (const child of parent.toArray?.() ?? []) {
      const element = child as YXmlNode;
      if (typeof element?.getAttribute !== 'function') continue;
      if (element.nodeName === 'image') {
        const fixes = imageAttributeFixes(Object.fromEntries(['fileId', 'src', 'title', 'alt'].map(name => [name, element.getAttribute!(name)])));
        if (Object.keys(fixes).length > 0) found.push({ element, fixes });
      }
      parents.push(element);
    }
  }
  if (found.length > 0) {
    doc.transact(() => {
      for (const { element, fixes } of found) {
        for (const [name, value] of Object.entries(fixes)) {
          if (value === null) element.removeAttribute?.(name);
          else element.setAttribute?.(name, value);
        }
      }
    }, origin);
  }
  return found.length;
}

/**
 * Leaves only blocks in a live document, and only elements and texts in a
 * block, in one transaction with `origin`. The words that stand directly in
 * the document get a paragraph of their own; what is neither an element nor a
 * text goes, also from inside a text. The editor writes neither, can't show a
 * document that has some, and yDocToJson can't read it. Returns how many it
 * corrected.
 *
 * It goes from item to item, as finding each by its place takes longer the
 * further down it is, and takes the words without their looks.
 */
export function correctStrayContent(doc: Y.Doc, origin?: unknown): number {
  const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  const strays: Array<{ item: Y.Item; text: Y.XmlText | null }> = [];
  const parents: Array<Y.XmlFragment | Y.XmlText> = [fragment];
  for (const parent of parents) {
    for (let item = parent._start; item; item = item.right) {
      if (item.deleted) continue;
      const child = (item.content as { type?: Partial<Y.XmlElement & Y.XmlText> }).type;
      const text = typeof child?.toDelta === 'function' ? child as Y.XmlText : null;
      if ('toDelta' in parent) { if (!isTextItem(item)) strays.push({ item, text: null }); }
      else if (typeof child?.nodeName === 'string') parents.push(child as Y.XmlElement);
      else if (parent === fragment) strays.push({ item, text });
      else if (typeof text?.toDOM === 'function') parents.push(text);
      else strays.push({ item, text: null });
    }
  }
  if (strays.length === 0) return 0;
  const sample = jsonToYDoc({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '-' }] }] })
    .getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement;
  doc.transact((transaction) => {
    for (const { item, text } of strays) {
      if (text) {
        const paragraph = sample.clone();
        fragment.insertAfter(item, [paragraph]);
        const inside = paragraph.get(0) as Y.XmlText;
        inside.delete(0, 1);
        inside.insert(0, plainWords(text));
      }
      item.delete(transaction);
    }
  }, origin);
  return strays.length;
}

const BAD_CHAR_RE = /[\u0000\ud800-\udfff]/;
const BAD_CHAR_GLOBAL_RE = /[\u0000\ud800-\udfff]/g;

/** Replaces NUL and lone surrogate code units with U+FFFD, keeping valid surrogate pairs intact. */
function cleanJsonString(str: string): string {
  if (!BAD_CHAR_RE.test(str)) return str;
  return str.replace(BAD_CHAR_GLOBAL_RE, (ch, idx: number, whole: string) => {
    const code = ch.charCodeAt(0);
    if (code === 0) return '\ufffd';
    if (code <= 0xdbff) {
      const next = whole.charCodeAt(idx + 1);
      if (next >= 0xdc00 && next <= 0xdfff) return ch;
      return '\ufffd';
    }
    const prev = whole.charCodeAt(idx - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) return ch;
    return '\ufffd';
  });
}

/**
 * A ProseMirror node's `toJSON`, as plain objects. PostgreSQL's JSON stores
 * neither NUL nor half a surrogate pair: each is replaced, one for one. A
 * BigInt, which Yjs can hold and JSON can't, becomes text. Throws above
 * MAX_JSON_CHARACTERS, before it is written out.
 */
export function plainJson(node: ProseMirrorNode): JSONContent {
  let size = 0;
  const charge = (n: number): void => {
    size += n;
    if (size > MAX_JSON_CHARACTERS) throw new RangeError(TOO_LARGE);
  };
  const walk = (value: unknown): unknown => {
    if (value === null || value === undefined) {
      charge(8);
      return value;
    }
    const t = typeof value;
    if (t === 'string') {
      const s = cleanJsonString(value as string);
      charge(s.length + 8);
      return s;
    }
    if (t === 'number') {
      charge(8);
      return Number.isFinite(value) ? value : null;
    }
    if (t === 'boolean') {
      charge(8);
      return value;
    }
    if (t === 'bigint') {
      const s = String(value);
      charge(s.length + 8);
      return s;
    }
    if (Array.isArray(value)) {
      charge(8);
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          charge(8);
          out[i] = null;
        } else {
          out[i] = walk(item);
        }
      }
      return out;
    }
    if (t === 'object') {
      const obj = value as Record<string, unknown>;
      if (typeof obj.toJSON === 'function') {
        return walk((obj as { toJSON: () => unknown }).toJSON());
      }
      charge(8);
      const out: Record<string, unknown> = {};
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i]!;
        const v = obj[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        const cleanKey = cleanJsonString(k);
        out[cleanKey] = walk(v);
      }
      return out;
    }
    charge(8);
    return undefined;
  };
  return walk(node.toJSON()) as JSONContent;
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
    // What is too large to be read is too large to be compared: it goes as a whole.
    try { checkTextSizes(fragment); } catch { fragment.delete(0, fragment.length); }
    updateYFragment(doc, fragment, node, { mapping: new Map(), isOMark: new Map() });
  });
}

/**
 * The document in canonical form, the same JSON the editor's `getJSON()`
 * gives. Throws when the Yjs state holds a node or mark type outside the
 * schema, or more than checkTextSizes allows. An empty fragment reads as
 * EMPTY_DOCUMENT (one empty paragraph).
 */
export function yDocToJson(doc: Y.Doc): JSONContent {
  checkTextSizes(doc.getXmlFragment(DOCUMENT_FRAGMENT));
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
