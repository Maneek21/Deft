import * as Y from 'yjs';
import { updateYFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import { BLOCK_ID_TYPES, getDocumentSchema, jsonToText, withoutFileImageSources } from '@deft/doc-schema';
import type { JSONContent } from '../collab/persistence.js';
import { matchingRanges, type Match } from './document-sequence.js';

type Budget = { cells: number };
type Delta = Array<{ retain: number } | { delete: number } | { insert: string }>;
const MAX_CELLS = 65_536;
export const EDIT_TOTAL_CELLS = 1_000_000;

/** Words, letters and nested blocks all spend from the same edit budget. */
function matches(a: string[], b: string[], budget: Budget) {
  const result = matchingRanges(a, b, Math.min(MAX_CELLS, budget.cells), true)!;
  budget.cells -= result.cells;
  result.matches.push({ a: a.length, b: b.length, length: 0 });
  return result.matches;
}

// Keep the space before a word with it. A comment's left edge is anchored to that space.
const words = (s: string): string[] => s.match(/\s*\S+|\s+/g) ?? [];

/** Ignore leading whitespace when deciding whether this is a small edit within one word. */
function similarWord(a: string, b: string) {
  const left = Array.from(a.trimStart());
  const right = Array.from(b.trimStart());
  const limit = Math.min(left.length, right.length);
  let head = 0;
  let tail = 0;
  while (head < limit && left[head] === right[head]) head++;
  while (tail < limit - head && left.at(-1 - tail) === right.at(-1 - tail)) tail++;
  return limit > 0 && 2 * (head + tail) >= Math.max(left.length, right.length);
}

/** Only a close one-word edit may retain individual letters. Yjs counts UTF-16 units. */
function changes(before: string, after: string, delta: Delta, budget: Budget, letters = false) {
  const a = letters ? Array.from(before) : words(before);
  const b = letters ? Array.from(after) : words(after);
  const keys = (tokens: string[]) => letters ? tokens : tokens.map((token) => token.trimStart());
  let i = 0;
  let j = 0;
  const replace = (removed: string, inserted: string) => {
    // Put new words before the deleted items so both selection ends resolve behind them.
    if (inserted) delta.push({ insert: inserted });
    if (removed) delta.push({ delete: removed.length });
  };
  for (const match of matches(keys(a), keys(b), budget)) {
    if (!letters && match.a === i + 1 && match.b === j + 1 && similarWord(a[i]!, b[j]!)) {
      changes(a[i]!, b[j]!, delta, budget, true);
    } else if (i < match.a || j < match.b) {
      replace(a.slice(i, match.a).join(''), b.slice(j, match.b).join(''));
    }
    i = match.a;
    j = match.b;
    let retain = 0;
    for (let k = 0; k < match.length; k++) {
      const old = a[i++]!;
      const next = b[j++]!;
      if (old === next) retain += old.length;
      else {
        // The word still exists but gained or lost whitespace, e.g. at the start of a paragraph.
        if (retain) delta.push({ retain });
        const word = old.trimStart();
        replace(old.slice(0, old.length - word.length), next.slice(0, next.length - word.length));
        retain = word.length;
      }
    }
    if (retain) delta.push({ retain });
  }
}

/** Reserve explicit ids at every depth before generating or carrying over block ids. */
export function idsIn(json: JSONContent): Set<string> {
  const ids = new Set<string>();
  const stack: JSONContent[] = [json];
  while (stack.length) {
    const node = stack.pop()!;
    const id = node.attrs?.id;
    if (typeof id === 'string') ids.add(id);
    if (node.content) stack.push(...node.content);
  }
  return ids;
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

/** Number of matching characters at both ends, for a split run or an edited neighbour. */
function similarity(before: string, after: string) {
  const limit = Math.min(before.length, after.length);
  let head = 0;
  let tail = 0;
  while (head < limit && before[head] === after[head]) head++;
  while (tail < limit - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return head + tail + 1;
}

/** Choose which side to keep when a mention or break splits a run, or a new sibling adjoins an edit. */
function bestGap(n: number, m: number, score: (i: number, j: number) => number): Match[] {
  if (n === m) return [{ a: 0, b: 0, length: n }];
  const removed = Math.max(0, n - m);
  const added = Math.max(0, m - n);
  let total = 0;
  let best = 0;
  let at = 0;
  const length = Math.min(n, m);
  for (let i = 0; i < length; i++) {
    total += score(i, i) - score(i + removed, i + added);
    if (total >= best) {
      best = total;
      at = i + 1;
    }
  }
  return [{ a: 0, b: 0, length: at }, { a: at + removed, b: at + added, length: length - at }];
}

/** Match type and text first, then pair edited children by type only within the remaining gaps. */
export function blockMatches(before: JSONContent[], after: JSONContent[], budget: Budget) {
  const key = (child: JSONContent) => child.type + ':' + jsonToText(child);
  const a = before.map(key);
  const b = after.map(key);
  const result: Match[] = [];
  let i = 0;
  let j = 0;
  for (const match of matches(a, b, budget)) {
    if (i < match.a && j < match.b) {
      const left = before.slice(i, match.a).map((child) => child.type!);
      const right = after.slice(j, match.b).map((child) => child.type!);
      const sameType = left.every((type) => type === left[0]) && right.every((type) => type === left[0]);
      const gaps = sameType
        ? bestGap(left.length, right.length, (x, y) => similarity(a[i + x]!, b[j + y]!))
        : matches(left, right, budget);
      for (const gap of gaps) {
        if (gap.length) result.push({ a: gap.a + i, b: gap.b + j, length: gap.length });
      }
    }
    result.push(match);
    i = match.a + match.length;
    j = match.b + match.length;
  }
  return result;
}

type Write = () => void;

/** Plan small text changes and child insertions without touching the live block. */
function prepare(element: Y.XmlElement, node: JSONContent, budget: Budget, writes: Write[], usedIds: Set<string>, prior?: JSONContent) {
  if (!element.length || !node.content?.length) return;
  const old = element.toArray();
  const inline = getDocumentSchema().nodes[element.nodeName]?.isTextblock;
  const next = inline ? runs(node) : node.content;
  let ranges: Match[];
  let previous: JSONContent[] | undefined;
  if (old.length === 1 && next.length === 1) {
    ranges = [{ a: 0, b: 0, length: 1 }];
    previous = prior?.content;
  } else if (inline) {
    ranges = bestGap(old.length, next.length, (i, j) => {
      const live = old[i]!;
      const child = next[j]!;
      if (typeof child === 'string') return live instanceof Y.XmlText ? similarity(plain(live), child) : 0;
      if (!(live instanceof Y.XmlElement) || live.nodeName !== child.type) return 0;
      return child.type === 'nativeMention' && live.getAttribute('id') === child.attrs?.id ? 2 : 1;
    });
    ranges.push({ a: old.length, b: next.length, length: 0 });
  } else {
    // Serialize the parent once. The binding flattens marked text inside its children.
    previous = prior?.content ?? yXmlFragmentToProsemirrorJSON(element).content as JSONContent[];
    ranges = blockMatches(previous, node.content, budget);
  }

  let i = 0;
  let j = 0;
  for (const match of ranges) {
    const at = j;
    const removed = match.a - i;
    if (removed) writes.push(() => element.delete(at, removed));
    if (match.b > at) {
      const added = next.slice(at, match.b).map((child) =>
        typeof child === 'string' ? new Y.XmlText() : new Y.XmlElement(child.type));
      writes.push(() => element.insert(at, added));
    }
    i = match.a;
    j = match.b;
    for (let k = 0; k < match.length; k++, i++, j++) {
      const live = old[i];
      const child = next[j]!;
      if (typeof child === 'string' && live instanceof Y.XmlText) {
        const before = plain(live);
        if (before !== child) {
          const delta: Delta = [];
          changes(before, child, delta, budget);
          writes.push(() => live.applyDelta(delta));
        }
      } else if (typeof child !== 'string' && live instanceof Y.XmlElement && live.nodeName === child.type) {
        const id = live.getAttribute('id');
        if (id && blockTypes.has(live.nodeName) && !child.attrs?.id && !usedIds.has(id)) {
          child.attrs = { ...child.attrs, id };
          usedIds.add(id);
        }
        prepare(live, child, budget, writes, usedIds, previous?.[i]);
      }
    }
  }
}

/** Check the block in its document context, including allowed children and marks. */
export function checkedBlockDocument(
  block: JSONContent,
): ReturnType<ReturnType<typeof getDocumentSchema>['nodeFromJSON']> {
  const root = getDocumentSchema().nodeFromJSON({ type: 'doc', content: [withoutFileImageSources(block)] });
  root.check();
  return root;
}

/** Yjs does not roll back a failed transaction. Build the schema node before applying any writes. */
export function planBlock(doc: Y.Doc, element: Y.XmlElement, block: JSONContent, budget: Budget, usedIds = idsIn(block)): Write {
  if (element.nodeName !== block.type) throw new RangeError('Block type mismatch');
  const next = structuredClone(block);
  const writes: Write[] = [];
  budget.cells = Math.min(EDIT_TOTAL_CELLS, budget.cells);
  prepare(element, next, budget, writes, usedIds);
  const node = checkedBlockDocument(next).child(0);
  return () => {
    for (const write of writes) write();
    updateYFragment(doc, element, node, { mapping: new Map(), isOMark: new Map() });
  };
}

export function updateBlock(doc: Y.Doc, element: Y.XmlElement, block: JSONContent, budget: Budget) {
  doc.transact(planBlock(doc, element, block, budget));
}
