'use client';

import {
  Fragment,
  cloneElement,
  isValidElement,
  type ClipboardEvent as ReactClipboardEvent,
  type ReactNode,
} from 'react';
import { isActiveNonGuestRole, type CustomEmojiItem } from '@/hooks/use-custom-emoji';
import { forwardedMarkdown } from '@/lib/forwarded-answer';
import { CustomEmojiImage } from './custom-emoji';

export type ChatCustomEmojiContext = {
  byName: ReadonlyMap<string, CustomEmojiItem>;
  sessionScope: string | null;
  role: string | undefined;
};

export type CustomEmojiTextPart =
  | { type: 'text'; value: string }
  | { type: 'emoji'; raw: string; item: CustomEmojiItem };

export const MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE = 24;
export const CUSTOM_SHORTCODE_RE = /(?<![a-zA-Z0-9_]):([a-zA-Z0-9_]+):(?![a-zA-Z0-9_])/g;
const SHORTCODE_TEST_RE = /(?<![a-zA-Z0-9_]):([a-zA-Z0-9_]+):(?![a-zA-Z0-9_])/;
const PLAIN_URL_PREFIX_RE = /https?:\/\//gi;
const VALID_CUSTOM_EMOJI_NAME_RE = /^[a-zA-Z0-9_]+$/;
const REACTION_SHORTCODE_ALT_RE = /^:[a-zA-Z0-9_]+:$/;
const TRANSPARENT_STYLE_PROPS = [
  'background',
  'background-color',
  'border',
  'border-color',
  'outline-color',
] as const;
const EMPTY_BY_NAME: ReadonlyMap<string, CustomEmojiItem> = new Map();
const SKIP_TAGS = new Set(['a', 'code', 'pre', 'blockquote']);
export const INLINE_CUSTOM_EMOJI_CLASS = 'inline';

const SKIP_PLAIN_TEXT_TAGS = new Set(['svg', 'script', 'style', 'noscript', 'template']);
const PARAGRAPH_BREAK_TAGS = new Set([
  'p',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
]);
const LINE_BREAK_TAGS = new Set([
  'div',
  'article',
  'section',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'li',
  'tr',
  'dt',
  'dd',
  'figcaption',
]);
const STRUCTURAL_CONTAINER_TAGS = new Set([
  'ul',
  'ol',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'colgroup',
]);
const BLOCK_TAGS = new Set([
  ...PARAGRAPH_BREAK_TAGS,
  ...LINE_BREAK_TAGS,
  'dl',
  'thead',
  'tbody',
  'tfoot',
  'figure',
]);
const INLINE_FORMAT_TAGS = new Set([
  'a',
  'strong',
  'b',
  'em',
  'i',
  's',
  'del',
  'u',
  'code',
  'mark',
  'sub',
  'sup',
]);
const TABLE_SHELL_TAGS = new Set(['tr', 'tbody', 'thead', 'tfoot', 'table']);

export function findPlainUrlRanges(text: string): Array<[number, number]> {
  if (!text.includes('://')) {
    return [];
  }
  const ranges: Array<[number, number]> = [];
  const re = new RegExp(PLAIN_URL_PREFIX_RE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const prefixEnd = start + match[0].length;
    let i = prefixEnd;
    let openParens = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '<' || ch === '>' || /\s/.test(ch)) {
        break;
      }
      if (ch === '(') {
        openParens += 1;
      } else if (ch === ')') {
        if (openParens === 0) {
          break;
        }
        openParens -= 1;
      }
      i += 1;
    }
    if (i > prefixEnd) {
      ranges.push([start, i]);
    }
    re.lastIndex = i;
  }
  return ranges;
}

export function isInsideRanges(
  start: number,
  end: number,
  ranges: readonly (readonly [number, number])[],
): boolean {
  for (const [rStart, rEnd] of ranges) {
    if (start < rEnd && end > rStart) {
      return true;
    }
    if (rStart >= end) {
      break;
    }
  }
  return false;
}

export function hasCustomShortcodeCandidate(text: string): boolean {
  if (!text || !text.includes(':')) {
    return false;
  }
  if (!text.includes('://')) {
    return SHORTCODE_TEST_RE.test(text);
  }
  const urlRanges = findPlainUrlRanges(text);
  if (urlRanges.length === 0) {
    return SHORTCODE_TEST_RE.test(text);
  }
  for (const match of text.matchAll(new RegExp(CUSTOM_SHORTCODE_RE.source, 'g'))) {
    const start = match.index!;
    const end = start + match[0].length;
    if (!isInsideRanges(start, end, urlRanges)) {
      return true;
    }
  }
  return false;
}

export const isUsableCustomEmojiContext = (
  context: ChatCustomEmojiContext | null | undefined,
): context is ChatCustomEmojiContext =>
  Boolean(
    context &&
      context.sessionScope &&
      isActiveNonGuestRole(context.role) &&
      context.byName.size > 0,
  );

export function buildCustomEmojiByName(
  items: readonly CustomEmojiItem[],
): ReadonlyMap<string, CustomEmojiItem> {
  if (items.length === 0) {
    return EMPTY_BY_NAME;
  }
  const byName = new Map<string, CustomEmojiItem>();
  for (const item of items) {
    if (!byName.has(item.name)) {
      byName.set(item.name, item);
    }
  }
  return byName;
}

export function isNonForwardedMessageMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return true;
  }
  const meta = metadata as Record<string, unknown>;
  return (
    meta.is_agent_reply !== true &&
    !meta.forwarded &&
    !meta.forwarded_from &&
    meta.forwarded_answer !== true &&
    meta.kind !== 'system_note'
  );
}

export const isEligibleCustomEmojiMessage = (
  msg: { content: string; is_deleted?: boolean; is_agent?: boolean; metadata?: unknown },
  sender: { kind: string; isAgent: boolean; isDefty: boolean },
): boolean =>
  !msg.is_deleted &&
  !msg.is_agent &&
  sender.kind === 'human' &&
  !sender.isAgent &&
  !sender.isDefty &&
  isNonForwardedMessageMetadata(msg.metadata) &&
  !forwardedMarkdown(msg.content);

export function InlineCustomEmoji({
  emoji,
  context,
}: {
  emoji: CustomEmojiItem;
  context: ChatCustomEmojiContext;
}) {
  return (
    <span data-custom-emoji={emoji.name} className={INLINE_CUSTOM_EMOJI_CLASS}>
      <CustomEmojiImage
        emoji={emoji}
        size={18}
        sessionScope={context.sessionScope}
        role={context.role}
        inline
      />
    </span>
  );
}

export function splitCustomEmojiText(
  text: string,
  byName: ReadonlyMap<string, CustomEmojiItem>,
  maxCount = Infinity,
): CustomEmojiTextPart[] {
  if (!text) {
    return [];
  }
  if (byName.size === 0 || !text.includes(':') || maxCount <= 0) {
    return [{ type: 'text', value: text }];
  }
  const urlRanges = findPlainUrlRanges(text);
  const parts: CustomEmojiTextPart[] = [];
  let offset = 0;
  let matched = 0;
  for (const match of text.matchAll(new RegExp(CUSTOM_SHORTCODE_RE.source, 'g'))) {
    if (matched >= maxCount) {
      break;
    }
    const start = match.index!;
    const end = start + match[0].length;
    if (urlRanges.length > 0 && isInsideRanges(start, end, urlRanges)) {
      continue;
    }
    const item = byName.get(match[1]!);
    if (!item) {
      continue;
    }
    if (start > offset) {
      parts.push({ type: 'text', value: text.slice(offset, start) });
    }
    parts.push({ type: 'emoji', raw: match[0], item });
    matched += 1;
    offset = end;
  }
  if (parts.length === 0) {
    return [{ type: 'text', value: text }];
  }
  if (offset < text.length) {
    parts.push({ type: 'text', value: text.slice(offset) });
  }
  return parts;
}

function isBlockElement(node: Node | null): boolean {
  return (
    node !== null &&
    node.nodeType === Node.ELEMENT_NODE &&
    BLOCK_TAGS.has((node as Element).tagName.toLowerCase())
  );
}

function isInterBlockWhitespace(node: Text): boolean {
  const value = node.nodeValue ?? '';
  if (!value || /\S/.test(value)) {
    return false;
  }
  const parent = node.parentElement;
  if (parent && STRUCTURAL_CONTAINER_TAGS.has(parent.tagName.toLowerCase())) {
    return true;
  }
  const prev = node.previousSibling;
  const next = node.nextSibling;
  const prevIsBlockOrEdge = prev === null || isBlockElement(prev);
  const nextIsBlockOrEdge = next === null || isBlockElement(next);
  return prevIsBlockOrEdge && nextIsBlockOrEdge && (isBlockElement(prev) || isBlockElement(next));
}

function isEmptyBoundaryElement(node: Node): boolean {
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return false;
  }
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br' || tag === 'img' || tag === 'hr' || tag === 'td' || tag === 'th') {
    return false;
  }
  if (el.hasAttribute('data-custom-emoji')) {
    return false;
  }
  if (el.querySelector('img, br, hr, td, th, [data-custom-emoji]')) {
    return false;
  }
  return (el.textContent ?? '').length === 0;
}

function isDirectlyRemovableBoundaryNode(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return isInterBlockWhitespace(node as Text);
  }
  return node.nodeType === Node.ELEMENT_NODE && isEmptyBoundaryElement(node);
}

function pruneEmptyBoundaryNodes(
  root: Element,
  edge: 'start' | 'end' | 'both' = 'both',
): void {
  const pruneSide = (side: 'firstChild' | 'lastChild', mode: 'start' | 'end'): void => {
    while (root[side]) {
      const child = root[side]!;
      if (isDirectlyRemovableBoundaryNode(child)) {
        root.removeChild(child);
        continue;
      }
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        pruneEmptyBoundaryNodes(el, mode);
        if (isEmptyBoundaryElement(el)) {
          root.removeChild(el);
          continue;
        }
      }
      break;
    }
  };

  if (edge === 'start') {
    pruneSide('firstChild', 'start');
    return;
  }
  if (edge === 'end') {
    pruneSide('lastChild', 'end');
    return;
  }

  while (root.firstChild && isDirectlyRemovableBoundaryNode(root.firstChild)) {
    root.removeChild(root.firstChild);
  }
  while (root.lastChild && isDirectlyRemovableBoundaryNode(root.lastChild)) {
    root.removeChild(root.lastChild);
  }
  if (!root.firstChild) {
    return;
  }
  if (root.firstChild === root.lastChild) {
    const only = root.firstChild;
    if (only.nodeType === Node.ELEMENT_NODE) {
      const el = only as Element;
      pruneEmptyBoundaryNodes(el, 'both');
      if (isEmptyBoundaryElement(el)) {
        root.removeChild(el);
      }
    }
    return;
  }

  while (root.firstChild && root.firstChild !== root.lastChild) {
    const child = root.firstChild;
    if (isDirectlyRemovableBoundaryNode(child)) {
      root.removeChild(child);
      continue;
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      pruneEmptyBoundaryNodes(el, 'start');
      if (isEmptyBoundaryElement(el)) {
        root.removeChild(el);
        continue;
      }
    }
    break;
  }

  if (!root.firstChild) {
    return;
  }
  if (root.firstChild === root.lastChild) {
    const only = root.firstChild;
    if (only.nodeType === Node.ELEMENT_NODE) {
      const el = only as Element;
      pruneEmptyBoundaryNodes(el, 'both');
      if (isEmptyBoundaryElement(el)) {
        root.removeChild(el);
      }
    }
    return;
  }

  while (root.lastChild && root.firstChild !== root.lastChild) {
    const child = root.lastChild;
    if (isDirectlyRemovableBoundaryNode(child)) {
      root.removeChild(child);
      continue;
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      pruneEmptyBoundaryNodes(el, 'end');
      if (isEmptyBoundaryElement(el)) {
        root.removeChild(el);
        continue;
      }
    }
    break;
  }

  if (root.firstChild && root.firstChild === root.lastChild) {
    const only = root.firstChild;
    if (only.nodeType === Node.ELEMENT_NODE) {
      const el = only as Element;
      pruneEmptyBoundaryNodes(el, 'end');
      if (isEmptyBoundaryElement(el)) {
        root.removeChild(el);
      }
    }
  }
}

function closestCustomEmoji(node: Node | null): HTMLElement | null {
  if (!node) {
    return null;
  }
  const element =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  return element?.closest<HTMLElement>('[data-custom-emoji]') ?? null;
}

function isAtStartOfHost(container: Node, offset: number, host: HTMLElement): boolean {
  if (offset > 0) {
    return false;
  }
  let current: Node | null = container;
  while (current && current !== host) {
    if (current.previousSibling !== null) {
      return false;
    }
    current = current.parentNode;
  }
  return current === host;
}

function isAtEndOfHost(container: Node, offset: number, host: HTMLElement): boolean {
  const maxOffset =
    container.nodeType === Node.TEXT_NODE
      ? (container.nodeValue?.length ?? 0)
      : container.childNodes.length;
  if (offset < maxOffset) {
    return false;
  }
  let current: Node | null = container;
  while (current && current !== host) {
    if (current.nextSibling !== null) {
      return false;
    }
    current = current.parentNode;
  }
  return current === host;
}

function normalizeRangeForCustomEmoji(range: Range): Range | null {
  if (range.collapsed) {
    return null;
  }
  const adjusted = range.cloneRange();
  const startHost = closestCustomEmoji(adjusted.startContainer);
  const endHost = closestCustomEmoji(adjusted.endContainer);

  if (
    startHost &&
    startHost === endHost &&
    isAtStartOfHost(adjusted.startContainer, adjusted.startOffset, startHost) &&
    isAtEndOfHost(adjusted.endContainer, adjusted.endOffset, startHost)
  ) {
    adjusted.setStartBefore(startHost);
    adjusted.setEndAfter(startHost);
    return adjusted.collapsed ? null : adjusted;
  }

  if (startHost) {
    if (isAtEndOfHost(adjusted.startContainer, adjusted.startOffset, startHost)) {
      adjusted.setStartAfter(startHost);
    } else if (startHost.querySelector('img, span') !== null) {
      adjusted.setStartBefore(startHost);
    }
  }
  if (endHost) {
    if (isAtStartOfHost(adjusted.endContainer, adjusted.endOffset, endHost)) {
      adjusted.setEndBefore(endHost);
    } else if (endHost.querySelector('img, span') !== null) {
      adjusted.setEndAfter(endHost);
    }
  }
  return adjusted.collapsed ? null : adjusted;
}

function isBlockDisplay(el: Element): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  const display = window.getComputedStyle(el).display;
  return Boolean(
    display &&
      display !== 'inline' &&
      display !== 'contents' &&
      !display.startsWith('inline-'),
  );
}

function wrapFragmentWithContext(
  fragment: DocumentFragment,
  commonAncestor: Node,
  doc: Document,
  hostContainer: Node | null = null,
): Node {
  let current: Node = fragment;
  let ancestor: Element | null =
    commonAncestor.nodeType === Node.ELEMENT_NODE
      ? (commonAncestor as Element)
      : commonAncestor.parentElement;

  while (ancestor) {
    if (ancestor === hostContainer || ancestor.classList.contains('message-content')) {
      break;
    }
    const tag = ancestor.tagName.toLowerCase();
    if (tag === 'span') {
      if (isBlockDisplay(ancestor)) {
        break;
      }
      ancestor = ancestor.parentElement;
      continue;
    }
    if (!INLINE_FORMAT_TAGS.has(tag)) {
      break;
    }
    if (!ancestor.hasAttribute('data-custom-emoji')) {
      const clone = doc.importNode(ancestor, false) as Element;
      clone.appendChild(current);
      current = clone;
    }
    ancestor = ancestor.parentElement;
  }

  if (ancestor && ancestor !== hostContainer) {
    const tag = ancestor.tagName.toLowerCase();
    if (tag === 'ul' || tag === 'ol') {
      const listClone = doc.importNode(ancestor, false) as Element;
      listClone.appendChild(current);
      current = listClone;
    } else if (TABLE_SHELL_TAGS.has(tag)) {
      let tableAncestor: Element | null = ancestor;
      while (tableAncestor && tableAncestor !== hostContainer) {
        const tTag = tableAncestor.tagName.toLowerCase();
        if (!TABLE_SHELL_TAGS.has(tTag)) {
          break;
        }
        const clone = doc.importNode(tableAncestor, false) as Element;
        clone.appendChild(current);
        current = clone;
        if (tTag === 'table') {
          break;
        }
        tableAncestor = tableAncestor.parentElement;
      }
    }
  }

  return current;
}

export function serializeFragmentPlainText(root: Node): string {
  const chunks: string[] = [];
  let hasContent = false;
  let pendingNewlines = 0;

  const trailingNewlines = (): number => {
    let count = 0;
    for (let i = chunks.length - 1; i >= 0; i -= 1) {
      const chunk = chunks[i]!;
      for (let j = chunk.length - 1; j >= 0; j -= 1) {
        if (chunk[j] === '\n') {
          count += 1;
        } else {
          return count;
        }
      }
    }
    return count;
  };

  const requestBreak = (count: 1 | 2): void => {
    if (!hasContent) {
      return;
    }
    const existing = trailingNewlines();
    const needed = Math.max(0, count - existing);
    if (needed > pendingNewlines) {
      pendingNewlines = needed;
    }
  };

  const emitText = (text: string): void => {
    if (!text) {
      return;
    }
    if (pendingNewlines > 0) {
      chunks.push('\n'.repeat(pendingNewlines));
      pendingNewlines = 0;
    }
    chunks.push(text);
    hasContent = true;
  };

  const walkChildren = (parent: Node, inPre: boolean, inListItem: boolean): void => {
    let child = parent.firstChild;
    while (child) {
      walk(child, inPre, inListItem);
      child = child.nextSibling;
    }
  };

  const walk = (node: Node, inPre: boolean, inListItem: boolean): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const value = textNode.nodeValue ?? '';
      if (!value) {
        return;
      }
      if (!inPre && isInterBlockWhitespace(textNode)) {
        return;
      }
      emitText(value);
      return;
    }

    if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      walkChildren(node, inPre, inListItem);
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (SKIP_PLAIN_TEXT_TAGS.has(tag) || el.hasAttribute('hidden')) {
      return;
    }

    if (tag === 'br') {
      emitText('\n');
      return;
    }

    if (tag === 'pre') {
      requestBreak(2);
      walkChildren(el, true, false);
      requestBreak(2);
      return;
    }

    if (tag === 'tr') {
      requestBreak(1);
      const cells: string[] = [];
      let child = el.firstChild;
      while (child) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const cellTag = (child as Element).tagName.toLowerCase();
          if (cellTag === 'td' || cellTag === 'th') {
            cells.push(serializeFragmentPlainText(child));
          }
        }
        child = child.nextSibling;
      }
      if (cells.length > 0) {
        emitText(cells.join('\t'));
      }
      requestBreak(1);
      return;
    }

    if (tag === 'li') {
      requestBreak(1);
      walkChildren(el, inPre, true);
      requestBreak(1);
      return;
    }

    if (tag === 'p') {
      if (inListItem) {
        const isFirstElementInLi = el.previousElementSibling === null;
        requestBreak(isFirstElementInLi ? 1 : 2);
        walkChildren(el, inPre, false);
        requestBreak(1);
      } else {
        requestBreak(2);
        walkChildren(el, inPre, false);
        requestBreak(2);
      }
      return;
    }

    if ((tag === 'ul' || tag === 'ol') && inListItem) {
      requestBreak(1);
      walkChildren(el, inPre, false);
      requestBreak(1);
      return;
    }

    if (PARAGRAPH_BREAK_TAGS.has(tag)) {
      requestBreak(2);
      walkChildren(el, inPre, false);
      requestBreak(2);
      return;
    }

    if (LINE_BREAK_TAGS.has(tag)) {
      requestBreak(1);
      walkChildren(el, inPre, false);
      requestBreak(1);
      return;
    }

    walkChildren(el, inPre, inListItem);
  };

  walkChildren(root, false, false);
  return chunks.join('');
}

function isEditableNode(node: Node | null): boolean {
  if (!node) {
    return false;
  }
  const element =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  if (!element) {
    return false;
  }
  if (element instanceof HTMLElement && element.isContentEditable) {
    return true;
  }
  if (element.closest('input, textarea, select')) {
    return true;
  }
  const editableAncestor = element.closest('[contenteditable]');
  if (editableAncestor) {
    const value = (editableAncestor.getAttribute('contenteditable') ?? '').trim().toLowerCase();
    if (value !== 'false') {
      return true;
    }
  }
  return false;
}

function fragmentHasEditableElement(fragment: DocumentFragment): boolean {
  for (const el of fragment.querySelectorAll('input, textarea, select, [contenteditable]')) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      return true;
    }
    const value = (el.getAttribute('contenteditable') ?? '').trim().toLowerCase();
    if (value !== 'false') {
      return true;
    }
  }
  return false;
}

function stripTransparentChromeStyles(root: Element): void {
  for (const el of root.querySelectorAll('[style]')) {
    if (!(el instanceof HTMLElement || el instanceof SVGElement)) {
      continue;
    }
    const { style } = el;
    for (const prop of TRANSPARENT_STYLE_PROPS) {
      const value = style.getPropertyValue(prop);
      if (value && /transparent/i.test(value)) {
        style.removeProperty(prop);
      }
    }
    if (style.length === 0 || (el.getAttribute('style') ?? '').trim() === '') {
      el.removeAttribute('style');
    }
  }
}

export function handleCustomEmojiCopy(
  event: ClipboardEvent | ReactClipboardEvent<HTMLElement>,
): void {
  if (event.defaultPrevented || !event.clipboardData) {
    return;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  if (isEditableNode(event.target instanceof Node ? event.target : null)) {
    return;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return;
  }

  const hostContainer = event.currentTarget instanceof Node ? event.currentTarget : null;
  const doc = document;
  const container = doc.createElement('div');

  for (let i = 0; i < selection.rangeCount; i += 1) {
    const rawRange = selection.getRangeAt(i);
    if (
      hostContainer &&
      (!hostContainer.contains(rawRange.startContainer) ||
        !hostContainer.contains(rawRange.endContainer))
    ) {
      return;
    }
    if (isEditableNode(rawRange.startContainer) || isEditableNode(rawRange.endContainer)) {
      return;
    }
    const range = normalizeRangeForCustomEmoji(rawRange);
    if (!range) {
      continue;
    }
    if (
      hostContainer &&
      (!hostContainer.contains(range.startContainer) ||
        !hostContainer.contains(range.endContainer))
    ) {
      return;
    }
    if (isEditableNode(range.startContainer) || isEditableNode(range.endContainer)) {
      return;
    }
    const fragment = range.cloneContents();
    if (fragmentHasEditableElement(fragment)) {
      return;
    }
    const wrapped = wrapFragmentWithContext(
      fragment,
      range.commonAncestorContainer,
      doc,
      hostContainer,
    );
    if (selection.rangeCount > 1) {
      const segment = doc.createElement('div');
      segment.appendChild(wrapped);
      container.appendChild(segment);
    } else {
      container.appendChild(wrapped);
    }
  }

  for (const el of container.querySelectorAll('[hidden]')) {
    el.remove();
  }

  const emojiNodes = [...container.querySelectorAll<HTMLElement>('[data-custom-emoji]')];
  const hasValidCustomEmoji = emojiNodes.some((el) => {
    const name = el.dataset.customEmoji ?? el.getAttribute('data-custom-emoji') ?? '';
    return VALID_CUSTOM_EMOJI_NAME_RE.test(name);
  });
  if (!hasValidCustomEmoji) {
    return;
  }

  for (const el of emojiNodes) {
    const name = el.dataset.customEmoji ?? el.getAttribute('data-custom-emoji') ?? '';
    const hasVisualChild = el.querySelector('img, span') !== null;
    if (VALID_CUSTOM_EMOJI_NAME_RE.test(name)) {
      const replacement =
        !hasVisualChild && el.textContent && el.textContent !== `:${name}:`
          ? el.textContent
          : `:${name}:`;
      el.replaceWith(doc.createTextNode(replacement));
    } else {
      el.replaceWith(doc.createTextNode(el.textContent ?? ''));
    }
  }

  for (const img of container.querySelectorAll('img')) {
    const rawSrc = (img.getAttribute('src') ?? '').trim();
    if (!/^blob:/i.test(rawSrc)) {
      continue;
    }
    if (img.closest('button, [data-reaction-token]') && REACTION_SHORTCODE_ALT_RE.test(img.alt)) {
      img.replaceWith(doc.createTextNode(img.alt));
    } else {
      img.remove();
    }
  }

  stripTransparentChromeStyles(container);
  pruneEmptyBoundaryNodes(container);

  container.normalize();
  const plainText = serializeFragmentPlainText(container);
  event.clipboardData.setData('text/html', container.innerHTML);
  event.clipboardData.setData('text/plain', plainText);
  event.preventDefault();
}

export function renderCustomEmojiChildren(
  children: ReactNode,
  context: ChatCustomEmojiContext | null | undefined,
  maxCount = MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
): ReactNode {
  if (!isUsableCustomEmojiContext(context) || maxCount <= 0) {
    return children;
  }
  let remaining = maxCount;
  const visit = (node: ReactNode, prefix: string): ReactNode => {
    if (remaining <= 0) {
      return node;
    }
    if (typeof node === 'string') {
      const parts = splitCustomEmojiText(node, context.byName, remaining);
      let used = 0;
      for (const p of parts) {
        if (p.type === 'emoji') {
          used += 1;
        }
      }
      if (used === 0) {
        return node;
      }
      remaining -= used;
      return parts.map((part, idx) =>
        part.type === 'text' ? (
          part.value
        ) : (
          <InlineCustomEmoji
            key={`${prefix}-${idx}-${part.item.id}`}
            emoji={part.item}
            context={context}
          />
        ),
      );
    }
    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((child, idx) => {
        const mapped = visit(child, `${prefix}-${idx}`);
        if (mapped !== child) {
          changed = true;
        }
        return mapped;
      });
      return changed ? next : node;
    }
    if (
      isValidElement<{
        children?: ReactNode;
        'data-deft-ref-kind'?: unknown;
        'data-deft-display'?: unknown;
        'data-mention-id'?: unknown;
        'data-mention-name'?: unknown;
      }>(node)
    ) {
      if (
        node.type !== Fragment &&
        (typeof node.type !== 'string' ||
          SKIP_TAGS.has(node.type) ||
          node.props['data-deft-ref-kind'] != null ||
          node.props['data-deft-display'] != null ||
          node.props['data-mention-id'] != null ||
          node.props['data-mention-name'] != null ||
          node.props.children === undefined)
      ) {
        return node;
      }
      const next = visit(node.props.children, `${prefix}-${node.type === Fragment ? 'f' : 'e'}`);
      return next === node.props.children
        ? node
        : cloneElement(node, undefined, ...(Array.isArray(next) ? next : [next]));
    }
    return node;
  };
  return visit(children, 'ce');
}
