// The points of a list an agent's suggested edit changes, each a change of its
// own: the person who asked takes some and leaves the others. No TipTap import,
// so the browser loads it through `@deft/doc-schema/list-points`; the review
// there and the server that applies it split a list by these same rules.
import { BLOCK_ID_TYPES } from './block-id-types';

type ListNode = { type?: string; attrs?: Record<string, unknown> | null; content?: ListNode[] | null };

/** A point as it was (null: the edit adds it) and as the edit makes it (null: the edit removes it). */
export type ListPointChange<T> = { id: string; before: T | null; after: T | null };

const LIST_TYPES: ReadonlySet<string> = new Set(['bulletList', 'orderedList', 'taskList']);
const ID_TYPES: ReadonlySet<string> = new Set(BLOCK_ID_TYPES);
/** The most pairs of points compared: a longer list stays one change. */
const MAX_PAIRS = 250_000;

/** A change's id: the list's block id and the change's place among the list's changes. A block id holds no dot. */
const pointId = (blockId: string, at: number) => `${blockId}.p${at}`;

/** The block a change's id is of: the list for one of its points, else the id itself. */
export const blockOfChange = (id: string): string => id.replace(/\.p\d+$/, '');

/** A node's content without its blocks' own ids, which an edit gives anew. */
function contentOf(node: ListNode): string {
  return JSON.stringify(node, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    const { type, attrs } = value as ListNode;
    if (typeof type !== 'string' || !ID_TYPES.has(type) || !attrs) return value;
    const { id: _id, ...rest } = attrs;
    return { ...value, attrs: rest };
  });
}

type Step<T> = { same: T } | ListPointChange<T>;

/** The two lists side by side: the points both have, and between them what changed, the first removed point against the first added one. */
function steps<T extends ListNode>(blockId: string, before: T | null | undefined, after: T | null | undefined): Step<T>[] | null {
  if (!before || !after || before.type !== after.type || !LIST_TYPES.has(before.type ?? '')) return null;
  if (contentOf({ ...before, content: [] }) !== contentOf({ ...after, content: [] })) return null;
  const old = (before.content ?? []) as T[];
  const next = (after.content ?? []) as T[];
  if (old.length === 0 || next.length === 0 || old.length * next.length > MAX_PAIRS) return null;
  const oldKeys = old.map(contentOf);
  const nextKeys = next.map(contentOf);
  // The longest run of points both lists have, in order.
  const longest = Array.from({ length: old.length + 1 }, () => new Uint32Array(next.length + 1));
  for (let i = old.length - 1; i >= 0; i -= 1) {
    for (let j = next.length - 1; j >= 0; j -= 1) {
      longest[i]![j] = oldKeys[i] === nextKeys[j] ? longest[i + 1]![j + 1]! + 1 : Math.max(longest[i + 1]![j]!, longest[i]![j + 1]!);
    }
  }
  const out: Step<T>[] = [];
  let count = 0;
  let removed: T[] = [];
  let added: T[] = [];
  const flush = () => {
    for (let at = 0; at < Math.max(removed.length, added.length); at += 1) {
      out.push({ id: pointId(blockId, count), before: removed[at] ?? null, after: added[at] ?? null });
      count += 1;
    }
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && oldKeys[i] === nextKeys[j]) {
      flush();
      out.push({ same: old[i]! });
      i += 1;
      j += 1;
    } else if (j >= next.length || (i < old.length && longest[i + 1]![j]! >= longest[i]![j + 1]!)) {
      removed.push(old[i]!);
      i += 1;
    } else {
      added.push(next[j]!);
      j += 1;
    }
  }
  flush();
  return count > 1 ? out : null;
}

/** The changes of the list `blockId`, point by point, or null when it is no list, or its change is one and the same thing. */
export function listPointChanges<T extends ListNode>(blockId: string, before: T | null | undefined, after: T | null | undefined): ListPointChange<T>[] | null {
  return steps(blockId, before, after)?.filter((step): step is ListPointChange<T> => 'id' in step) ?? null;
}

/** The list with only the `chosen` changes made; every other point as it was. Null when it can't be split. */
export function listWithPoints<T extends ListNode>(blockId: string, before: T, after: T, chosen: ReadonlySet<string>): T | null {
  const all = steps(blockId, before, after);
  if (!all) return null;
  const points = all.map((step) => ('same' in step ? step.same : chosen.has(step.id) ? step.after : step.before));
  return { ...before, content: points.filter((point) => point !== null) };
}
