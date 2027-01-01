'use client';

import {
  Fragment,
  cloneElement,
  isValidElement,
  useEffect,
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

const EXCLUDED_COPY_TAGS = new Set([
  'input',
  'textarea',
  'select',
  'option',
  'optgroup',
  'datalist',
  'script',
  'style',
  'noscript',
  'template',
]);
const SKIP_PLAIN_TEXT_TAGS = new Set([
  'svg',
  'script',
  'style',
  'noscript',
  'template',
  'input',
  'textarea',
  'select',
  'option',
  'optgroup',
  'datalist',
]);
const VOID_COPY_TAGS = new Set(['br', 'hr', 'img', 'wbr']);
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
const LIST_SHELL_TAGS = new Set(['ul', 'ol', 'li']);
const TABLE_SHELL_TAGS = new Set(['tr', 'tbody', 'thead', 'tfoot', 'table']);
const POSITIVE_INT_ATTR_RE = /^[1-9]\d*$/;
const SIGNED_INT_ATTR_RE = /^-?\d+$/;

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
  let urlIdx = 0;
  for (const match of text.matchAll(new RegExp(CUSTOM_SHORTCODE_RE.source, 'g'))) {
    const start = match.index!;
    const end = start + match[0].length;
    while (urlIdx < urlRanges.length && urlRanges[urlIdx]![1] <= start) {
      urlIdx += 1;
    }
    if (urlIdx >= urlRanges.length || urlRanges[urlIdx]![0] >= end) {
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
  let urlIdx = 0;
  for (const match of text.matchAll(new RegExp(CUSTOM_SHORTCODE_RE.source, 'g'))) {
    if (matched >= maxCount) {
      break;
    }
    const start = match.index!;
    const end = start + match[0].length;
    while (urlIdx < urlRanges.length && urlRanges[urlIdx]![1] <= start) {
      urlIdx += 1;
    }
    if (urlIdx < urlRanges.length && urlRanges[urlIdx]![0] < end) {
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

function isTableCell(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return tag === 'td' || tag === 'th';
}

function isIntrinsicBoundaryContent(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return (
    tag === 'br' ||
    tag === 'img' ||
    tag === 'hr' ||
    el.hasAttribute('data-custom-emoji')
  );
}

function pruneEdge(parent: Element, edge: 'start' | 'end'): void {
  const side = edge === 'start' ? 'firstChild' : 'lastChild';
  while (parent[side]) {
    const child = parent[side]!;
    if (child.nodeType === Node.TEXT_NODE) {
      if (isInterBlockWhitespace(child as Text) || (child.nodeValue ?? '').length === 0) {
        parent.removeChild(child);
        continue;
      }
      break;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) {
      parent.removeChild(child);
      continue;
    }
    const el = child as Element;
    if (isIntrinsicBoundaryContent(el)) {
      break;
    }
    pruneEdge(el, edge);
    if (isTableCell(el)) {
      break;
    }
    if (el.firstChild === null) {
      parent.removeChild(el);
      continue;
    }
    break;
  }
}

function pruneEmptyBoundaryNodes(root: Element): void {
  pruneEdge(root, 'start');
  pruneEdge(root, 'end');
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

function getComputedStyleSafe(
  el: Element,
  view: Window | null,
): CSSStyleDeclaration | null {
  if (!view || typeof view.getComputedStyle !== 'function') {
    return null;
  }
  try {
    return view.getComputedStyle(el);
  } catch {
    return null;
  }
}

function isSubtreeExcluded(el: Element, view: Window | null): boolean {
  if (
    el.hasAttribute('hidden') ||
    el.hasAttribute('inert') ||
    Boolean((el as Partial<HTMLElement>).inert) ||
    EXCLUDED_COPY_TAGS.has(el.tagName.toLowerCase())
  ) {
    return true;
  }
  const style = getComputedStyleSafe(el, view);
  if (!style) {
    return false;
  }
  const contentVisibility =
    style.getPropertyValue('content-visibility') ||
    (style as CSSStyleDeclaration & { contentVisibility?: string }).contentVisibility;
  return style.display === 'none' || contentVisibility === 'hidden';
}

function createNeutralTableElement(el: Element, tag: string, doc: Document): Element {
  const neutral = doc.createElement(tag);
  if (tag === 'td' || tag === 'th') {
    const colspan = el.getAttribute('colspan')?.trim() ?? '';
    if (POSITIVE_INT_ATTR_RE.test(colspan)) {
      neutral.setAttribute('colspan', colspan);
    }
    const rowspan = el.getAttribute('rowspan')?.trim() ?? '';
    if (POSITIVE_INT_ATTR_RE.test(rowspan)) {
      neutral.setAttribute('rowspan', rowspan);
    }
  }
  return neutral;
}

function createNeutralListElement(el: Element, tag: string, doc: Document): Element {
  const neutral = doc.createElement(tag);
  if (tag === 'ol') {
    const start = el.getAttribute('start')?.trim() ?? '';
    if (SIGNED_INT_ATTR_RE.test(start)) {
      neutral.setAttribute('start', start);
    }
  } else if (tag === 'li') {
    const value = el.getAttribute('value')?.trim() ?? '';
    if (SIGNED_INT_ATTR_RE.test(value)) {
      neutral.setAttribute('value', value);
    }
  }
  return neutral;
}

function isVisibilityHidden(el: Element, view: Window | null): boolean {
  const style = getComputedStyleSafe(el, view);
  if (!style) {
    return false;
  }
  return style.visibility === 'hidden' || style.visibility === 'collapse';
}

function hasExcludedAncestor(start: Element | null, view: Window | null): boolean {
  let current: Element | null = start;
  while (current) {
    if (isSubtreeExcluded(current, view)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

type BoundaryPath = {
  nodes: Node[];
  childIndices: number[];
  offset: number;
};

function buildBoundaryPath(common: Node, target: Node, offset: number): BoundaryPath | null {
  const reversedNodes: Node[] = [];
  const reversedIndices: number[] = [];
  let current: Node | null = target;

  while (current && current !== common) {
    const parent: Node | null = current.parentNode;
    if (!parent) {
      return null;
    }
    let idx = 0;
    let sib = current.previousSibling;
    while (sib) {
      idx += 1;
      sib = sib.previousSibling;
    }
    if (parent.childNodes[idx] !== current) {
      return null;
    }
    reversedNodes.push(current);
    reversedIndices.push(idx);
    current = parent;
  }

  if (current !== common) {
    return null;
  }
  reversedNodes.push(common);
  reversedNodes.reverse();
  reversedIndices.reverse();
  return {
    nodes: reversedNodes,
    childIndices: reversedIndices,
    offset,
  };
}

function cloneVisibleRangeContents(range: Range, doc: Document): DocumentFragment {
  const result = doc.createDocumentFragment();
  if (range.collapsed) {
    return result;
  }
  const view = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const common = range.commonAncestorContainer;

  if (common.nodeType === Node.TEXT_NODE) {
    const parentEl = common.parentElement;
    if (hasExcludedAncestor(parentEl, view)) {
      return result;
    }
    if (parentEl && isVisibilityHidden(parentEl, view)) {
      return result;
    }
    if (range.startContainer !== common || range.endContainer !== common) {
      return result;
    }
    const rawText = common.nodeValue ?? '';
    if (range.endOffset > range.startOffset) {
      const sliced = rawText.slice(range.startOffset, range.endOffset);
      if (sliced.length > 0) {
        result.appendChild(doc.createTextNode(sliced));
      }
    }
    return result;
  }

  if (
    common.nodeType !== Node.ELEMENT_NODE &&
    common.nodeType !== Node.DOCUMENT_NODE &&
    common.nodeType !== Node.DOCUMENT_FRAGMENT_NODE
  ) {
    return result;
  }

  const startAncestor =
    common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
  if (hasExcludedAncestor(startAncestor, view)) {
    return result;
  }

  const startPath = buildBoundaryPath(common, range.startContainer, range.startOffset);
  const endPath = buildBoundaryPath(common, range.endContainer, range.endOffset);
  if (!startPath || !endPath) {
    return result;
  }

  const hiddenPlaceholderCells = new WeakSet<Element>();
  const hasKeptRowContent = (fragment: DocumentFragment): boolean => {
    let child = fragment.firstChild;
    while (child) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (/\S/.test(child.nodeValue ?? '')) {
          return true;
        }
      } else if (
        child.nodeType !== Node.ELEMENT_NODE ||
        !hiddenPlaceholderCells.has(child as Element)
      ) {
        return true;
      }
      child = child.nextSibling;
    }
    return false;
  };
  const hasStructuralContent = (fragment: DocumentFragment): boolean => {
    let child = fragment.firstChild;
    while (child) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (/\S/.test(child.nodeValue ?? '')) {
          return true;
        }
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        return true;
      }
      child = child.nextSibling;
    }
    return false;
  };

  const cloneChildren = (
    parent: Node,
    depth: number,
    activeStart: BoundaryPath | null,
    activeEnd: BoundaryPath | null,
  ): DocumentFragment => {
    const out = doc.createDocumentFragment();
    const childCount = parent.childNodes.length;
    if (childCount === 0) {
      return out;
    }

    const startIsHere = activeStart !== null && depth === activeStart.nodes.length - 1;
    const startDescends = activeStart !== null && depth < activeStart.nodes.length - 1;
    const endIsHere = activeEnd !== null && depth === activeEnd.nodes.length - 1;
    const endDescends = activeEnd !== null && depth < activeEnd.nodes.length - 1;

    const firstChildIdx = startIsHere
      ? Math.max(0, activeStart.offset)
      : startDescends
        ? activeStart.childIndices[depth]!
        : 0;
    const lastChildIdx = endIsHere
      ? Math.min(childCount, activeEnd.offset) - 1
      : endDescends
        ? activeEnd.childIndices[depth]!
        : childCount - 1;

    if (firstChildIdx > lastChildIdx || firstChildIdx >= childCount || lastChildIdx < 0) {
      return out;
    }

    const parentLiveEl = parent.nodeType === Node.ELEMENT_NODE ? (parent as Element) : null;
    const parentHidden = parentLiveEl !== null && isVisibilityHidden(parentLiveEl, view);

    let child: Node | null = parent.childNodes[firstChildIdx] ?? null;
    for (
      let i = firstChildIdx;
      i <= lastChildIdx && child !== null;
      i += 1, child = child.nextSibling
    ) {
      const childStart = startDescends && i === firstChildIdx ? activeStart : null;
      const childEnd = endDescends && i === lastChildIdx ? activeEnd : null;

      if (child.nodeType === Node.TEXT_NODE) {
        if (parentHidden) {
          continue;
        }
        const rawText = child.nodeValue ?? '';
        const sliceStart =
          childStart && depth + 1 === childStart.nodes.length - 1 ? childStart.offset : 0;
        const sliceEnd =
          childEnd && depth + 1 === childEnd.nodes.length - 1 ? childEnd.offset : rawText.length;
        if (sliceEnd > sliceStart) {
          const sliced = rawText.slice(sliceStart, sliceEnd);
          if (sliced.length > 0) {
            out.appendChild(doc.createTextNode(sliced));
          }
        }
        continue;
      }

      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }

      const el = child as Element;
      if (isSubtreeExcluded(el, view)) {
        continue;
      }

      const tag = el.tagName.toLowerCase();
      const hidden = isVisibilityHidden(el, view);

      if (VOID_COPY_TAGS.has(tag)) {
        if (!hidden) {
          out.appendChild(doc.importNode(el, false));
        }
        continue;
      }

      const inner = cloneChildren(el, depth + 1, childStart, childEnd);
      if (hidden) {
        if (isTableCell(el)) {
          const neutral = createNeutralTableElement(el, tag, doc);
          if (inner.firstChild === null) {
            hiddenPlaceholderCells.add(neutral);
          }
          neutral.appendChild(inner);
          out.appendChild(neutral);
        } else if (tag === 'tr') {
          if (hasKeptRowContent(inner)) {
            const neutral = createNeutralTableElement(el, 'tr', doc);
            neutral.appendChild(inner);
            out.appendChild(neutral);
          }
        } else if (TABLE_SHELL_TAGS.has(tag)) {
          if (inner.firstChild !== null) {
            const neutral = createNeutralTableElement(el, tag, doc);
            neutral.appendChild(inner);
            out.appendChild(neutral);
          }
        } else if (LIST_SHELL_TAGS.has(tag)) {
          if (inner.firstChild !== null) {
            const neutral = createNeutralListElement(el, tag, doc);
            neutral.appendChild(inner);
            out.appendChild(neutral);
          }
        } else if (inner.firstChild !== null) {
          out.appendChild(inner);
        }
      } else if (tag === 'tr') {
        if (hasKeptRowContent(inner)) {
          const clone = doc.importNode(el, false);
          clone.appendChild(inner);
          out.appendChild(clone);
        }
      } else if (STRUCTURAL_CONTAINER_TAGS.has(tag)) {
        if (hasStructuralContent(inner)) {
          const clone = doc.importNode(el, false);
          clone.appendChild(inner);
          out.appendChild(clone);
        }
      } else if (inner.firstChild !== null || isTableCell(el)) {
        const clone = doc.importNode(el, false);
        clone.appendChild(inner);
        out.appendChild(clone);
      }
    }

    return out;
  };

  const cloned = cloneChildren(common, 0, startPath, endPath);
  if (common.nodeType === Node.ELEMENT_NODE) {
    const commonTag = (common as Element).tagName.toLowerCase();
    if (commonTag === 'tr' && !hasKeptRowContent(cloned)) {
      return doc.createDocumentFragment();
    }
    if (
      commonTag !== 'tr' &&
      STRUCTURAL_CONTAINER_TAGS.has(commonTag) &&
      !hasStructuralContent(cloned)
    ) {
      return doc.createDocumentFragment();
    }
  }
  return cloned;
}

function isBlockDisplay(el: Element, view: Window | null): boolean {
  const style = getComputedStyleSafe(el, view);
  if (!style) {
    return false;
  }
  const display = style.display;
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
  stopAt: Node | null = doc.body,
): Node {
  const view = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
  let current: Node = fragment;
  let ancestor: Element | null =
    commonAncestor.nodeType === Node.ELEMENT_NODE
      ? (commonAncestor as Element)
      : commonAncestor.parentElement;

  while (ancestor) {
    if (
      ancestor === stopAt ||
      ancestor === doc.body ||
      ancestor.classList.contains('message-content')
    ) {
      break;
    }
    const tag = ancestor.tagName.toLowerCase();
    if (tag === 'span') {
      if (isBlockDisplay(ancestor, view)) {
        break;
      }
      ancestor = ancestor.parentElement;
      continue;
    }
    if (!INLINE_FORMAT_TAGS.has(tag)) {
      break;
    }
    if (!ancestor.hasAttribute('data-custom-emoji') && !isVisibilityHidden(ancestor, view)) {
      const clone = doc.importNode(ancestor, false) as Element;
      clone.appendChild(current);
      current = clone;
    }
    ancestor = ancestor.parentElement;
  }

  if (ancestor && ancestor !== stopAt && ancestor !== doc.body) {
    const tag = ancestor.tagName.toLowerCase();
    if (tag === 'ul' || tag === 'ol') {
      const listClone = isVisibilityHidden(ancestor, view)
        ? createNeutralListElement(ancestor, tag, doc)
        : (doc.importNode(ancestor, false) as Element);
      listClone.appendChild(current);
      current = listClone;
    } else if (TABLE_SHELL_TAGS.has(tag)) {
      let tableAncestor: Element | null = ancestor;
      while (tableAncestor && tableAncestor !== stopAt && tableAncestor !== doc.body) {
        const tTag = tableAncestor.tagName.toLowerCase();
        if (!TABLE_SHELL_TAGS.has(tTag)) {
          break;
        }
        const clone = isVisibilityHidden(tableAncestor, view)
          ? createNeutralTableElement(tableAncestor, tTag, doc)
          : (doc.importNode(tableAncestor, false) as Element);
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

function isExplicitlyEditable(el: Element): boolean {
  if (!el.hasAttribute('contenteditable')) {
    return false;
  }
  const value = (el.getAttribute('contenteditable') ?? '').trim().toLowerCase();
  return value === '' || value === 'true' || value === 'plaintext-only';
}

function isExplicitlyNonEditable(el: Element): boolean {
  if (!el.hasAttribute('contenteditable')) {
    return false;
  }
  return (el.getAttribute('contenteditable') ?? '').trim().toLowerCase() === 'false';
}

function closestEditableHost(node: Node | null): HTMLElement | null {
  if (!node) {
    return null;
  }
  const element =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  if (!element) {
    return null;
  }
  const formControl = element.closest<HTMLElement>('input, textarea, select');
  if (formControl) {
    return formControl;
  }
  let cur: Element | null = element;
  let rootHost: HTMLElement | null = null;
  while (cur) {
    if (isExplicitlyNonEditable(cur)) {
      return rootHost;
    }
    if (isExplicitlyEditable(cur) && cur instanceof HTMLElement) {
      rootHost = cur;
    }
    cur = cur.parentElement;
  }
  return rootHost;
}

function isWholeSelectionInSingleEditable(
  selection: Selection,
  target: EventTarget | null,
): boolean {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true;
  }
  if (selection.rangeCount === 0) {
    return false;
  }
  const firstHost = closestEditableHost(selection.getRangeAt(0).startContainer);
  if (!firstHost) {
    return false;
  }
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    if (
      closestEditableHost(range.startContainer) !== firstHost ||
      closestEditableHost(range.endContainer) !== firstHost
    ) {
      return false;
    }
  }
  return true;
}

let documentCopyRefCount = 0;
let documentCopyListenerCount = 0;

export function getDocumentCustomEmojiCopyListenerCount(): number {
  return documentCopyListenerCount;
}

export function useDocumentCustomEmojiCopy(): void {
  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    documentCopyRefCount += 1;
    if (documentCopyRefCount === 1) {
      document.addEventListener('copy', handleCustomEmojiCopy);
      documentCopyListenerCount += 1;
    }
    return () => {
      documentCopyRefCount = Math.max(0, documentCopyRefCount - 1);
      if (documentCopyRefCount === 0 && documentCopyListenerCount > 0) {
        document.removeEventListener('copy', handleCustomEmojiCopy);
        documentCopyListenerCount -= 1;
      }
    };
  }, []);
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
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return;
  }
  if (isWholeSelectionInSingleEditable(selection, event.target)) {
    return;
  }

  const doc = document;
  const stopAt = event.currentTarget instanceof Element ? event.currentTarget : doc.body;
  const container = doc.createElement('div');

  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = normalizeRangeForCustomEmoji(selection.getRangeAt(i));
    if (!range) {
      continue;
    }
    const fragment = cloneVisibleRangeContents(range, doc);
    if (fragment.firstChild === null) {
      continue;
    }
    const wrapped = wrapFragmentWithContext(
      fragment,
      range.commonAncestorContainer,
      doc,
      stopAt,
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
    if (
      (img.hasAttribute('data-custom-emoji-reaction') ||
        img.closest('[data-reaction-token]') !== null) &&
      REACTION_SHORTCODE_ALT_RE.test(img.alt)
    ) {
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
