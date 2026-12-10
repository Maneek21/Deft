// DOCS-UI U3: the review's preview places new blocks with proposalOrder
// (@deft/doc-schema/proposal-order), by id only; applying places them with
// applyProposalToJson. For every choice of blocks of each fixture, the two
// give the same top-level order. Pure: nothing connects to a database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposalOrder, type ProposalChange } from '@deft/doc-schema/proposal-order';
import type { JSONContent } from '../collab/persistence.js';
import { applyOpsToJson, applyProposalToJson, type DocumentEditOp } from './document-edit.js';

const paragraph = (id: string, text: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const docOf = (...ids: string[]): JSONContent => ({ type: 'doc', content: ids.map((id) => paragraph(id, `Text of ${id}`)) });
const idOf = (node: JSONContent): string | null => (typeof node.attrs?.id === 'string' ? node.attrs.id : null);
const ids = (json: JSONContent): string[] => (json.content ?? []).flatMap((node) => { const id = idOf(node); return id === null ? [] : [id]; });

/** The review's changes, as reviewSuggestion derives them from the proposed document. */
function reviewChanges(proposed: JSONContent, changedBlockIds: readonly string[]): ProposalChange[] {
  const blocks = proposed.content ?? [];
  const proposedAt = new Map<string, number>();
  blocks.forEach((node, at) => {
    const id = idOf(node);
    if (id !== null && !proposedAt.has(id)) proposedAt.set(id, at);
  });
  return changedBlockIds.map((id) => {
    const at = proposedAt.get(id);
    return {
      block_id: id,
      removed: at === undefined,
      previous_block_id: at === undefined || at === 0 ? null : idOf(blocks[at - 1]!),
    };
  });
}

/** Every subset of `items`, each in the items' order. */
function subsets<T>(items: readonly T[]): T[][] {
  return Array.from({ length: 2 ** items.length }, (_, mask) => items.filter((_, k) => (mask & (1 << k)) !== 0));
}

type Fixture = { name: string; base: JSONContent; ops: DocumentEditOp[]; current: (base: JSONContent) => JSONContent };

const FIXTURES: Fixture[] = [
  {
    // Insert X after A, then replace A with "A + Z": proposed A, Z, X, B; the review lists X, A, Z.
    name: 'the A/Z/X ops',
    base: docOf('A', 'B'),
    ops: [
      { op: 'insert_after', block_id: 'A', markdown: 'X' },
      { op: 'replace', block_id: 'A', markdown: 'A again\n\nZ' },
    ],
    current: (base) => base,
  },
  {
    name: 'three consecutive inserts after the same block, and a delete',
    base: docOf('A', 'B', 'C'),
    ops: [
      { op: 'insert_after', block_id: 'A', markdown: 'P' },
      { op: 'insert_after', block_id: 'A', markdown: 'Q' },
      { op: 'insert_after', block_id: 'A', markdown: 'R' },
      { op: 'delete', block_id: 'B' },
    ],
    current: (base) => base,
  },
  {
    // Someone has since deleted B, the anchor of N1 and N2 and a block the proposal replaces.
    name: 'the current document has lost the anchor block',
    base: docOf('A', 'B', 'C', 'D'),
    ops: [
      { op: 'replace', block_id: 'B', markdown: 'B again' },
      { op: 'insert_after', block_id: 'B', markdown: 'N1\n\nN2' },
      { op: 'replace', block_id: 'C', markdown: 'C again' },
      { op: 'delete', block_id: 'D' },
    ],
    current: () => docOf('A', 'C', 'D'),
  },
  {
    // Appends, an insert, a replace and a delete, on a document someone has since reordered and cut.
    name: 'appends and an insert on a reordered document',
    base: docOf('A', 'B', 'C'),
    ops: [
      { op: 'append', markdown: 'E1\n\nE2' },
      { op: 'insert_after', block_id: 'C', markdown: 'F' },
      { op: 'replace', block_id: 'A', markdown: 'A again' },
      { op: 'delete', block_id: 'B' },
    ],
    current: () => docOf('C', 'A'),
  },
  {
    // The A/Z/X ops after someone deleted A: X waits on Z, which waits on A, so the chain's root Z goes to the end
    // first, though the review lists X before it.
    name: 'the A/Z/X ops on a document that has lost A',
    base: docOf('A', 'B'),
    ops: [
      { op: 'insert_after', block_id: 'A', markdown: 'X' },
      { op: 'replace', block_id: 'A', markdown: 'A again\n\nZ' },
    ],
    current: () => docOf('B'),
  },
];

for (const fixture of FIXTURES) {
  test(`proposalOrder matches applyProposalToJson for every choice of blocks: ${fixture.name}`, () => {
    const preview = applyOpsToJson(fixture.base, fixture.ops, { idSeed: 'u3-equivalence' });
    assert.deepEqual(preview.missingBlockIds, []);
    const changedIds = preview.changedBlockIds;
    assert.ok(changedIds.length >= 2 && changedIds.length <= 6, `${changedIds.length} changes`);
    const changes = reviewChanges(preview.json, changedIds);
    const current = fixture.current(fixture.base);
    const all = subsets(changedIds);
    assert.equal(all.length, 2 ** changedIds.length);
    for (const subset of all) {
      const applied = applyProposalToJson(current, preview.json, subset);
      assert.deepEqual(proposalOrder(ids(current), changes, subset), ids(applied.json), `selected: ${JSON.stringify(subset)}`);
    }
    // Everything chosen on the unchanged base is the proposed document itself.
    if (current === fixture.base) {
      assert.deepEqual(proposalOrder(ids(fixture.base), changes, changedIds), ids(preview.json));
    }
  });
}

test('the A/Z/X ops: the review lists X before Z, and both orders still put Z before X', () => {
  const base = docOf('A', 'B');
  const preview = applyOpsToJson(base, FIXTURES[0]!.ops, { idSeed: 'u3-equivalence' });
  const [x, a, z] = preview.changedBlockIds as [string, string, string];
  assert.equal(a, 'A');
  const changes = reviewChanges(preview.json, preview.changedBlockIds);
  assert.deepEqual(changes, [
    { block_id: x, removed: false, previous_block_id: z },
    { block_id: 'A', removed: false, previous_block_id: null },
    { block_id: z, removed: false, previous_block_id: 'A' },
  ]);
  assert.deepEqual(proposalOrder(['A', 'B'], changes, [x, 'A', z]), ['A', z, x, 'B']);
  assert.deepEqual(proposalOrder(['A', 'B'], changes, [x]), ['A', 'B', x]);
});
