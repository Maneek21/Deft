// Carries an agent's change to a block over to the block as it is now, when
// people changed that block after the agent read it.
//
// Three versions: `read`, the block as the agent read it; `proposed`, the
// block the agent wrote; `present`, the block now. Only what differs between
// the first two is applied to the third, word by word in text and child by
// child in lists, tables and other containers, so words the agent never saw
// stay, with their formatting. When both changed the same words the answer is
// null: the caller refuses the edit and the agent reads again.
//
// An agent reads and writes Markdown, which can't say everything a block
// holds. So its change is measured from the block as Markdown gives it back
// (`shown`), not from the stored one: what Markdown leaves out is not a change.
import { blockHash, embedPlainLink, getDocumentSchema, jsonToMarkdown, markdownToJson } from '@deft/doc-schema';
import type { JSONContent } from '../collab/persistence.js';
import { blockMatches, checkedBlockDocument, EDIT_TOTAL_CELLS } from './document-edit-text.js';
import { matchingRanges, type Match } from './document-sequence.js';

type Mark = NonNullable<JSONContent['marks']>[number];
type Budget = { cells: number };

/** Both sides changed the same thing. */
class Conflict extends Error {}

const MAX_CELLS = 65_536;
const same = (a: JSONContent, b: JSONContent) => blockHash(a) === blockHash(b);
const isTextblock = (node: JSONContent) => getDocumentSchema().nodes[node.type ?? '']?.isTextblock === true;
const isLeaf = (node: JSONContent) => getDocumentSchema().nodes[node.type ?? '']?.isLeaf === true;

/**
 * The agent's change from `read` to `proposed`, applied to `present`; null
 * when both changed the same words. `prepare` is what the caller did to the
 * agent's own blocks (its image rule), so that is not taken for a change.
 */
export function mergeAgentBlock(read: JSONContent, proposed: JSONContent, present: JSONContent,
  prepare: (node: JSONContent) => JSONContent = (node) => node): JSONContent | null {
  if (same(read, present)) return proposed;
  try {
    const merged = mergeNode(read, shownToAgent(read, prepare), proposed, present, { cells: EDIT_TOTAL_CELLS });
    checkedBlockDocument(merged);
    return merged;
  } catch (error) {
    // A RangeError: the two changes together don't make a valid block.
    if (error instanceof Conflict || error instanceof RangeError) return null;
    throw error;
  }
}

const linkKey = (text: string, href: unknown) => JSON.stringify([text, href]);

/** The key of a paragraph that is one link and nothing else; null for any other node. */
function linkParagraphKey(node: JSONContent): string | null {
  if (node.type !== 'paragraph' || !node.content?.length) return null;
  const hrefs = new Set(node.content.map((child) =>
    (child.type === 'text' && child.marks?.length === 1 && child.marks[0]!.type === 'link' ? child.marks[0]!.attrs?.href : null)));
  const [href] = hrefs;
  return hrefs.size === 1 && href ? linkKey(node.content.map((child) => child.text ?? '').join(''), href) : null;
}

/**
 * `proposed` with every embed the agent wrote back as the link it read, at
 * any depth, as that embed again. `versions` are the block as the agent read
 * it and as it is now; an embed comes back as often as one of them has it, so
 * a link the agent adds stays a link.
 */
export function withEmbedsKept(proposed: JSONContent, versions: JSONContent[]): JSONContent {
  const embeds = new Map<string, JSONContent[]>();
  for (const version of versions) {
    const found = new Map<string, JSONContent[]>();
    const collect = (node: JSONContent) => {
      const link = embedPlainLink(node);
      if (link) {
        const key = linkKey(link.text, link.href);
        found.set(key, [...found.get(key) ?? [], node]);
      }
      node.content?.forEach(collect);
    };
    collect(version);
    for (const [key, nodes] of found) if (nodes.length > (embeds.get(key)?.length ?? 0)) embeds.set(key, nodes);
  }
  if (!embeds.size) return proposed;
  const restore = (node: JSONContent): JSONContent => {
    const key = linkParagraphKey(node);
    const embed = key === null ? undefined : embeds.get(key)?.shift();
    if (embed) return embed;
    return node.content ? { ...node, content: node.content.map(restore) } : node;
  };
  return restore(proposed);
}

/** The block as its Markdown reads back, or as it is when that isn't one block of the same type. */
function shownToAgent(read: JSONContent, prepare: (node: JSONContent) => JSONContent): JSONContent {
  const blocks = markdownToJson(jsonToMarkdown({ type: 'doc', content: [read] })).content ?? [];
  return blocks.length === 1 && blocks[0]!.type === read.type ? withEmbedsKept(prepare(blocks[0]!), [read]) : read;
}

function mergeNode(read: JSONContent, shown: JSONContent, mine: JSONContent, present: JSONContent, budget: Budget): JSONContent {
  if (same(shown, mine)) return present;
  if (same(read, present)) return mine;
  if (same(mine, present)) return present;

  const { type, attrs } = mergeAttrs(read, shown, mine, present);
  const nodes = [read, mine, present];
  let content: JSONContent[] | undefined;
  if (nodes.every(isTextblock)) content = mergeText(read, shown, mine, present, budget);
  else if (nodes.some((node) => node.type !== read.type)) throw new Conflict();
  else if (!isLeaf(read)) content = mergeChildren(read, shown, mine, present, budget);
  return { type, ...(attrs ? { attrs } : {}), ...(content?.length ? { content } : {}) };
}

const valueKey = (value: unknown) => JSON.stringify(value ?? null);

function mergeAttrs(read: JSONContent, shown: JSONContent, mine: JSONContent, present: JSONContent) {
  if (mine.type !== shown.type) {
    if (present.type !== read.type && present.type !== mine.type) throw new Conflict();
    return { type: mine.type, attrs: { ...mine.attrs, id: present.attrs?.id ?? null } };
  }
  // A person changed the type; the agent's attributes belong to the old one.
  if (present.type !== read.type) return { type: present.type, attrs: present.attrs };
  const attrs: Record<string, unknown> = { ...present.attrs };
  for (const name of Object.keys(mine.attrs ?? {})) {
    const next = valueKey(mine.attrs![name]);
    if (name === 'id') continue;
    if (next === valueKey(shown.attrs?.[name]) || next === valueKey(attrs[name])) continue;
    if (valueKey(attrs[name]) !== valueKey(read.attrs?.[name])) throw new Conflict();
    attrs[name] = mine.attrs![name];
  }
  return { type: present.type, attrs: Object.keys(attrs).length ? attrs : undefined };
}

// ---------------------------------------------------------------------------
// Two changes to one sequence

/** Items `start` to `end` of what was read were replaced with `items` (none: deleted; an empty range: added). */
type Hunk<T> = { start: number; end: number; items: T[] };

function hunksOf<T>(length: number, next: T[], matches: Match[]): Hunk<T>[] {
  const hunks: Hunk<T>[] = [];
  let a = 0;
  let b = 0;
  for (const match of [...matches, { a: length, b: next.length, length: 0 }]) {
    if (a < match.a || b < match.b) hunks.push({ start: a, end: match.a, items: next.slice(b, match.b) });
    a = match.a + match.length;
    b = match.b + match.length;
  }
  return hunks;
}

/** For each item read, where it is in the other version, or -1. */
function places(length: number, matches: Match[]): number[] {
  const at = new Array<number>(length).fill(-1);
  for (const match of matches) for (let k = 0; k < match.length; k++) at[match.a + k] = match.b + k;
  return at;
}

/** Two ranges that share items, or something added inside a replaced range. At its edges both can stand. */
const overlap = (x: Hunk<unknown>, y: Hunk<unknown>) => x.start < y.end && y.start < x.end;

/** The agent's hunks to apply beside the people's: one both made is left out, and one that meets another change is a conflict. */
function agentHunks<T>(mine: Hunk<T>[], theirs: Hunk<T>[], key: (item: T) => string): Hunk<T>[] {
  const keys = (hunk: Hunk<T>) => JSON.stringify([hunk.start, hunk.end, hunk.items.map(key)]);
  const made = new Set(theirs.map(keys));
  const own = mine.filter((hunk) => !made.has(keys(hunk)));
  // Hunks are in order, so one pass over both finds every meeting pair.
  let first = 0;
  for (const hunk of own) {
    while (first < theirs.length && theirs[first]!.end < hunk.start) first++;
    for (let k = first; k < theirs.length && theirs[k]!.start <= hunk.end; k++) {
      const other = theirs[k]!;
      if (overlap(hunk, other) && (hunk.items.length || other.items.length)) throw new Conflict();
    }
  }
  return own;
}

/** Both sides' hunks applied: people's additions before the agent's at the same place; `keep` gives an item neither removed. */
function combine<T>(length: number, mine: Hunk<T>[], theirs: Hunk<T>[], keep: (index: number) => T): T[] {
  const added = (hunks: Hunk<T>[]) => new Map(hunks.map((hunk) => [hunk.start, hunk.items]));
  const removed = new Set<number>();
  for (const hunk of [...mine, ...theirs]) for (let i = hunk.start; i < hunk.end; i++) removed.add(i);
  const fromAgent = added(mine);
  const fromPeople = added(theirs);
  const out: T[] = [];
  for (let i = 0; i <= length; i++) {
    out.push(...fromPeople.get(i) ?? [], ...fromAgent.get(i) ?? []);
    if (i < length && !removed.has(i)) out.push(keep(i));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Containers

const cellCounts = (table: JSONContent) => (table.content ?? []).map((row) => row.content?.length ?? 0);

function mergeChildren(read: JSONContent, shown: JSONContent, mine: JSONContent, present: JSONContent, budget: Budget): JSONContent[] {
  const before = read.content ?? [];
  const shownChildren = shown.content ?? [];
  const seen = shownChildren.length === before.length && shownChildren.every((child, i) => child.type === before[i]!.type) ? shownChildren : before;
  const own = mine.content ?? [];
  const now = present.content ?? [];
  const toMine = blockMatches(seen, own, budget);
  const toPresent = blockMatches(before, now, budget);
  const inMine = places(before.length, toMine);
  const inPresent = places(before.length, toPresent);
  // A child one side removed and the other changed is a change to the same words.
  before.forEach((child, i) => {
    if (inMine[i]! < 0 && inPresent[i]! >= 0 && !same(child, now[inPresent[i]!]!)) throw new Conflict();
    if (inPresent[i]! < 0 && inMine[i]! >= 0 && !same(seen[i]!, own[inMine[i]!]!)) throw new Conflict();
  });
  const theirs = hunksOf(before.length, now, toPresent);
  const agent = agentHunks(hunksOf(before.length, own, toMine), theirs, blockHash);
  const content = combine(before.length, agent, theirs,
    (i) => mergeNode(before[i]!, seen[i]!, own[inMine[i]!]!, now[inPresent[i]!]!, budget));
  if (read.type === 'table') {
    // A column added on one side and a row on the other leave rows of different lengths.
    const counts = cellCounts({ content });
    if (new Set(counts).size > 1 && valueKey(counts) !== valueKey(cellCounts(present))) throw new Conflict();
  }
  return content;
}

// ---------------------------------------------------------------------------
// Text

/** A word with the whitespace before it (each letter with its marks), whitespace with no word after it, or an inline node. */
type Token = { key: string; space: string; word: string; marks: Mark[][]; node?: JSONContent };

const SPACE = ' ';

function tokensOf(block: JSONContent): Token[] {
  const tokens: Token[] = [];
  let text = '';
  let marks: Mark[][] = [];
  const flush = () => {
    let at = 0;
    for (const part of text.match(/\s*\S+|\s+/g) ?? []) {
      const word = part.trimStart();
      tokens.push({ key: word ? `word:${word}` : SPACE, space: part.slice(0, part.length - word.length), word, marks: marks.slice(at, at + part.length) });
      at += part.length;
    }
    text = '';
    marks = [];
  };
  for (const child of block.content ?? []) {
    if (child.type === 'text') {
      const part = child.text ?? '';
      text += part;
      for (let i = 0; i < part.length; i++) marks.push(child.marks ?? []);
    } else {
      flush();
      tokens.push({ key: `node:${blockHash(child)}`, space: '', word: '', marks: [], node: child });
    }
  }
  flush();
  return tokens;
}

function wordMatches(a: Token[], b: Token[], budget: Budget): Match[] {
  const { matches, cells } = matchingRanges(a.map((t) => t.key), b.map((t) => t.key), Math.min(MAX_CELLS, budget.cells), true)!;
  budget.cells -= cells;
  return matches;
}

/** A mark as text, without attributes that say nothing. */
const markKey = (mark: Mark | undefined) => (mark
  ? JSON.stringify([mark.type, Object.entries(mark.attrs ?? {}).filter(([, value]) => value != null).sort(([a], [b]) => (a < b ? -1 : 1))])
  : '');

/** The marks of one letter all three have: what the agent added, changed or removed, on the marks it has now. */
function mergeMarks(read: Mark[], shown: Mark[], mine: Mark[], present: Mark[]): Mark[] {
  if (shown === mine || (!shown.length && !mine.length)) return present;
  const find = (marks: Mark[], type: string) => marks.find((mark) => mark.type === type);
  let result = present;
  for (const type of new Set([...shown, ...mine].map((mark) => mark.type))) {
    const next = find(mine, type);
    if (markKey(find(shown, type)) === markKey(next)) continue;
    const now = find(present, type);
    if (markKey(now) === markKey(next)) continue;
    if (markKey(now) !== markKey(find(read, type))) throw new Conflict();
    result = [...result.filter((mark) => mark.type !== type), ...(next ? [next] : [])];
  }
  return result;
}

function mergeText(read: JSONContent, shown: JSONContent, mine: JSONContent, present: JSONContent, budget: Budget): JSONContent[] {
  const before = tokensOf(read);
  const own = tokensOf(mine);
  const now = tokensOf(present);
  // Markdown drops the space a line ends with. The agent never saw it, so it didn't remove it.
  const shownTokens = tokensOf(shown);
  const length = before.at(-1)?.key === SPACE && shownTokens.length === before.length - 1 ? before.length - 1 : before.length;
  const seen = shownTokens.length === length && shownTokens.every((token, i) => token.key === before[i]!.key) ? shownTokens : before;

  const toMine = wordMatches(seen, own, budget);
  const toPresent = wordMatches(before, now, budget);
  const inMine = places(before.length, toMine);
  const inPresent = places(before.length, toPresent);
  const theirs = hunksOf(before.length, now, toPresent);
  const agent = agentHunks(hunksOf(seen.length, own, toMine), theirs, (token) => token.key);
  const code = read.type === 'codeBlock';

  const merged = combine(before.length, agent, theirs, (i) => {
    const current = now[inPresent[i]!]!;
    const next = own[inMine[i]!];
    const was = before[i]!;
    const saw = seen[i];
    if (!next || !saw || current.node) return current;
    const wordMarks = (token: Token, k: number) => token.marks[token.space.length + k]!;
    const word = current.word.split('').map((_, k) => mergeMarks(wordMarks(was, k), wordMarks(saw, k), wordMarks(next, k), wordMarks(current, k)));
    if (saw.space === next.space) {
      const alike = [was, saw, current].every((token) => token.space.length === next.space.length);
      const space = current.space.split('').map((_, k) => (alike
        ? mergeMarks(was.marks[k]!, saw.marks[k]!, next.marks[k]!, current.marks[k]!) : current.marks[k]!));
      return { ...current, marks: [...space, ...word] };
    }
    if (current.space !== was.space && current.space !== next.space) {
      if (code) throw new Conflict();
      return { ...current, marks: [...current.marks.slice(0, current.space.length), ...word] };
    }
    return { ...current, space: next.space, marks: [...next.marks.slice(0, next.space.length), ...word] };
  });
  return contentOf(merged, code);
}

/** Text nodes and inline nodes for the tokens, with one space kept between words that come from different sides. */
function contentOf(tokens: Token[], code: boolean): JSONContent[] {
  const schema = getDocumentSchema();
  const content: JSONContent[] = [];
  let last: { key: string; node: JSONContent } | null = null;
  const push = (text: string, marks: Mark[]) => {
    const key = marks.map(markKey).sort().join();
    if (last?.key === key) last.node.text += text;
    else {
      // The schema's own order of marks.
      const ordered = marks.reduce((set, mark) => schema.marks[mark.type]!.create(mark.attrs).addToSet(set),
        [] as readonly ReturnType<(typeof schema.marks)[string]['create']>[]);
      const node: JSONContent = { type: 'text', text, ...(ordered.length ? { marks: ordered.map((mark) => mark.toJSON() as Mark) } : {}) };
      content.push(node);
      last = { key, node };
    }
  };
  tokens.forEach((token, i) => {
    if (token.node) {
      content.push(token.node);
      last = null;
      return;
    }
    const previous = tokens[i - 1];
    let from = 0;
    if (!code && token.word) {
      if (previous?.word && !token.space) push(' ', []);
      if (previous?.key === SPACE) from = token.space.length;
    }
    const text = token.space + token.word;
    for (let k = from; k < text.length; k++) push(text[k]!, token.marks[k]!);
  });
  return content;
}
