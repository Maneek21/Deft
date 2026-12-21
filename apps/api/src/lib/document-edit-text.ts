import * as Y from 'yjs';
import { updateYFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import { BLOCK_ID_TYPES, getDocumentSchema, jsonToText, withoutFileImageSources } from '@deft/doc-schema';
import type { JSONContent } from '../collab/persistence.js';
import { matchingRanges } from './document-sequence.js';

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
  budget.cells = Math.min(EDIT_TOTAL_CELLS, budget.cells);
  prepare(element, next, budget);
  const node = getDocumentSchema().nodeFromJSON(next);
  updateYFragment(doc, element, node, { mapping: new Map(), isOMark: new Map() });
}
