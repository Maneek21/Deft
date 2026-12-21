import * as Y from 'yjs';
import { updateYFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import { BLOCK_ID_TYPES, getDocumentSchema, jsonToText, withoutFileImageSources } from '@deft/doc-schema';
import type { JSONContent } from '../collab/persistence.js';
import { diffTokens, WORD_DIFF_MAX_CELLS } from './document-diff.js';

type Budget = { cells: number };
type Delta = Array<{ retain: number } | { delete: number } | { insert: string }>;

// Keep the space before a word with it. A comment's left edge is anchored to that space.
const words = (s: string) => s.match(/\s*\S+|\s+/g) ?? [];

/** Above the table limit, preserve common ends and a matching stretch around the midpoint in linear time. */
function largeChange(a: string[], b: string[], delta: Delta) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const keep = (lo: number, hi: number) => {
    if (hi > lo) delta.push({ retain: a.slice(lo, hi).join('').length });
  };
  const replace = (i: number, j: number, x: number, y: number) => {
    if (j > i) delta.push({ delete: a.slice(i, j).join('').length });
    if (y > x) delta.push({ insert: b.slice(x, y).join('') });
  };
  keep(0, start);
  const mid = Math.floor((start + endA) / 2);
  let match = -1;
  for (let i = start; i < endB; i++) {
    if (a[mid] === b[i] && (match < 0 || Math.abs(i - mid) < Math.abs(match - mid))) match = i;
  }
  if (match < 0) {
    replace(start, endA, start, endB);
  } else {
    const shift = match - mid;
    let left = mid;
    let right = mid + 1;
    while (left > start && left + shift > start && a[left - 1] === b[left + shift - 1]) left--;
    while (right < endA && right + shift < endB && a[right] === b[right + shift]) right++;
    replace(start, left, start, left + shift);
    keep(left, right);
    replace(right, endA, right + shift, endB);
  }
  keep(endA, a.length);
}

/** Match whole words first, then code points within each changed span. Yjs counts UTF-16 units. */
function changes(before: string, after: string, delta: Delta, budget: Budget, letters = false): void {
  if (!before || !after) {
    if (before) delta.push({ delete: before.length });
    if (after) delta.push({ insert: after });
    return;
  }
  const a = letters ? Array.from(before) : words(before);
  const b = letters ? Array.from(after) : words(after);
  const diff = diffTokens(a, b, Math.min(WORD_DIFF_MAX_CELLS, budget.cells));
  if (!diff) return largeChange(a, b, delta);
  budget.cells -= diff.cells;
  let removed = '';
  let inserted = '';
  const flush = () => {
    if (!removed && !inserted) return;
    if (!letters) changes(removed, inserted, delta, budget, true);
    else {
      if (removed) delta.push({ delete: removed.length });
      if (inserted) delta.push({ insert: inserted });
    }
    removed = inserted = '';
  };
  for (const { op, text } of diff.ops) {
    if (op === 'del') removed += text;
    else if (op === 'ins') inserted += text;
    else {
      flush();
      delta.push({ retain: text.length });
    }
  }
  flush();
}

const blockTypes = new Set<string>(BLOCK_ID_TYPES);
const plain = (run: Y.XmlText): string => run.toDelta().map((part: { insert: string }) => part.insert).join('');

/** Adjacent text nodes (including different marks) share one Y.XmlText between inline elements. */
function runs(node: JSONContent) {
  const children: Array<string | JSONContent> = [];
  for (const child of node.content ?? []) {
    const last = children.at(-1);
    if (child.type !== 'text') children.push(child);
    else if (typeof last === 'string') children[children.length - 1] = last + child.text;
    else children.push(child.text!);
  }
  return children;
}

/** When a mention or break splits one text run, keep the side with the most matching text. */
function similarity(live: Y.XmlElement | Y.XmlText | Y.XmlHook, child: string | JSONContent): number {
  if (typeof child !== 'string') {
    if (!(live instanceof Y.XmlElement) || live.nodeName !== child.type) return 0;
    if (child.type === 'nativeMention') return live.getAttribute('id') === child.attrs?.id ? 2 : 1;
    if (!child.content?.length) return 1;
    // Distinguish e.g. two list items when a third goes between them.
    const prior = yXmlFragmentToProsemirrorJSON(live) as JSONContent;
    return jsonToText({ ...prior, type: child.type }) === jsonToText(child) ? 2 : 1;
  }
  if (!(live instanceof Y.XmlText)) return 0;
  const before = plain(live);
  const limit = Math.min(before.length, child.length);
  let head = 0;
  let tail = 0;
  while (head < limit && before[head] === child[head]) head++;
  while (tail < limit - head && before.at(-1 - tail) === child.at(-1 - tail)) tail++;
  return head + tail + 1;
}

/** Choose the gap that leaves the most text on its original runs. Each pair is compared at most twice. */
function alignChildren(element: Y.XmlElement, next: ReturnType<typeof runs>) {
  const old = element.toArray();
  const removed = Math.max(0, old.length - next.length);
  const added = Math.max(0, next.length - old.length);
  let score = 0;
  let best = 0;
  let at = 0;
  for (let i = 0; i < Math.min(old.length, next.length); i++) {
    // Moving the gap past this child exchanges a match from the end for one from the start.
    score += similarity(old[i]!, next[i]!) - similarity(old[i + removed]!, next[i + added]!);
    if (score >= best) {
      best = score;
      at = i + 1;
    }
  }
  if (removed) element.delete(at, removed);
  else element.insert(at, next.slice(at, at + added).map((child) =>
    typeof child === 'string' ? new Y.XmlText() : new Y.XmlElement(child.type)));
}

/**
 * The binding writes a single middle replacement per text run. First put the
 * text in place with smaller changes, leaving marks and attributes to the binding.
 */
function prepare(element: Y.XmlElement, node: JSONContent, budget: Budget) {
  const next = runs(node);
  if (element.length && next.length && element.length !== next.length) alignChildren(element, next);
  const current = element.toArray();
  next.forEach((child, index) => {
    const live = current[index];
    if (typeof child === 'string' && live instanceof Y.XmlText) {
      const before = plain(live);
      if (before !== child) {
        const delta: Delta = [];
        changes(before, child, delta, budget);
        live.applyDelta(delta);
      }
    } else if (typeof child !== 'string' && live instanceof Y.XmlElement && live.nodeName === child.type) {
      const id = live.getAttribute('id');
      if (id && blockTypes.has(live.nodeName) && !child.attrs?.id) child.attrs = { ...child.attrs, id };
      prepare(live, child, budget);
    }
  });
}

export function updateBlock(doc: Y.Doc, element: Y.XmlElement, block: JSONContent, budget: Budget) {
  const next = structuredClone(withoutFileImageSources(block));
  prepare(element, next, budget);
  const node = getDocumentSchema().nodeFromJSON(next);
  updateYFragment(doc, element, node, { mapping: new Map(), isOMark: new Map() });
}
