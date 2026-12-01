// History's "Changes" (DOCS-UI U13, design 3.6): a version compared with the
// document as it is now, client-side, top-level block by top-level block, by
// the blocks' ids (`attrs.id`). Blocks without an id are left out. Each row is
// a block that changed (before and after), is new (no before) or was removed
// (no after), in the current document's order, a removed block at its old
// place (after the nearest block before it that is still there). Nothing is
// credited to anyone per block.

import type { JSONContent } from '@tiptap/core';
import type { ReviewNode } from '@/lib/suggestion-review';

export type VersionChange = { block_id: string; before: ReviewNode | null; after: ReviewNode | null };

/** The top-level blocks that have an id, in order; a repeated id keeps its first block. */
function blocksById(content: JSONContent | null): Array<[string, JSONContent]> {
  const seen = new Set<string>();
  const out: Array<[string, JSONContent]> = [];
  const blocks = content?.content;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const id = block?.attrs?.id;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    out.push([id, block]);
  }
  return out;
}

/** Deep equality of two JSON values, whatever their keys' order. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((value, index) => same(value, other[index]));
  }
  const left = Object.entries(a as Record<string, unknown>).filter(([, value]) => value !== undefined);
  const right = b as Record<string, unknown>;
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return left.length === rightKeys.length && left.every(([key, value]) => key in right && same(value, right[key]));
}

/** A node as compared for equality: no block ids (at any depth), no empty attribute values or empty lists. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined || entry === null) continue;
    if (key === 'attrs' && typeof entry === 'object' && !Array.isArray(entry)) {
      const attrs = canonical(Object.fromEntries(Object.entries(entry as Record<string, unknown>).filter(([name]) => name !== 'id'))) as Record<string, unknown>;
      if (Object.keys(attrs).length > 0) out.attrs = attrs;
      continue;
    }
    if (Array.isArray(entry) && entry.length === 0) continue;
    out[key] = canonical(entry);
  }
  return out;
}

/**
 * Whether a version's content is the document's now (polish2 r1, review I3): the whole content, in order, blocks
 * without an id included. Unlike compareVersions (the display diff, which matches blocks by id and ignores order and
 * blocks without one), a reordering or a changed block without an id makes them differ. Block ids themselves don't
 * count: content that differs only in its ids reads the same, and restoring it would change nothing on screen.
 */
export function sameDocument(version: JSONContent | null, current: JSONContent | null): boolean {
  const blocks = (content: JSONContent | null) => (Array.isArray(content?.content) ? content!.content : []);
  return same(canonical(blocks(version)), canonical(blocks(current)));
}

export function compareVersions(version: JSONContent | null, current: JSONContent | null): VersionChange[] {
  const before = blocksById(version);
  const after = blocksById(current);
  const beforeById = new Map(before);
  const afterById = new Map(after);
  // Each removed block, under the nearest block before it (in the version) that is still in the document; null: first.
  const removedAfter = new Map<string | null, VersionChange[]>();
  let anchor: string | null = null;
  for (const [id, block] of before) {
    if (afterById.has(id)) {
      anchor = id;
      continue;
    }
    const list = removedAfter.get(anchor) ?? [];
    list.push({ block_id: id, before: block as ReviewNode, after: null });
    removedAfter.set(anchor, list);
  }
  const rows: VersionChange[] = [...(removedAfter.get(null) ?? [])];
  for (const [id, block] of after) {
    const old = beforeById.get(id);
    if (!old) rows.push({ block_id: id, before: null, after: block as ReviewNode });
    else if (!same(old, block)) rows.push({ block_id: id, before: old as ReviewNode, after: block as ReviewNode });
    rows.push(...(removedAfter.get(id) ?? []));
  }
  return rows;
}
