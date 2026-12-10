// Where the blocks of an agent's suggested edit go when some of them are
// applied, by block id only (DOCS-UI U3; design 3.8 and A3). It has no
// imports, so the browser loads it through `@deft/doc-schema/proposal-order`
// without the editor schema.
//
// It mirrors applyProposalToJson (apps/api/src/lib/document-edit.ts), which
// applies the chosen blocks on the server: the review's preview places a new
// block where applying it would. apps/api/src/lib/proposal-order-equivalence.test.ts
// pins the two together for every choice of blocks.

export type ProposalChange = {
  block_id: string;
  /** The proposal deletes this block (it isn't in the proposed document). */
  removed: boolean;
  /** The block just before it in the proposed document (any block, new or not); null when it is first or removed. */
  previous_block_id: string | null;
};

/**
 * The top-level block ids, in order, after applying `selected` (in review order) of `changes` to a document whose
 * top-level ids are `currentIds`, placed exactly as apps/api applyProposalToJson places them:
 * - a selected block present in `currentIds` and not removed stays where it is;
 * - a selected removed block is dropped;
 * - a selected block not in `currentIds` goes in after its `previous_block_id` (first when null), which may itself be
 *   going in; when no waiting block can be placed, the root of a waiting chain (one whose previous isn't waiting) goes
 *   to the end, and the others follow it.
 * A selected id that `changes` doesn't list changes nothing (the server refuses to apply it). No input is changed.
 */
export function proposalOrder(currentIds: readonly string[], changes: readonly ProposalChange[], selected: readonly string[]): string[] {
  const byId = new Map<string, ProposalChange>();
  for (const change of changes) if (!byId.has(change.block_id)) byId.set(change.block_id, change);
  const working = [...currentIds];
  const seen = new Set<string>();
  const goingIn: Array<{ id: string; previous: string | null }> = [];

  for (const id of selected) {
    const change = byId.get(id);
    if (seen.has(id) || change === undefined) continue;
    seen.add(id);
    const i = working.indexOf(id);
    if (change.removed) {
      if (i >= 0) working.splice(i, 1);
    } else if (i < 0) {
      goingIn.push({ id, previous: change.previous_block_id });
    }
  }

  // As applyProposalToJson: after the previous block, which may be going in too; a chain whose outside neighbour is
  // gone starts at the end.
  let waiting = goingIn;
  while (waiting.length > 0) {
    const still: typeof goingIn = [];
    for (const entry of waiting) {
      const at = entry.previous === null ? 0 : working.indexOf(entry.previous) + 1;
      if (entry.previous !== null && at === 0) still.push(entry);
      else working.splice(at, 0, entry.id);
    }
    if (still.length === waiting.length) {
      const stillIds = new Set(still.map((entry) => entry.id));
      const root = still.find((entry) => entry.previous === null || !stillIds.has(entry.previous)) ?? still[0]!;
      working.push(root.id);
      still.splice(still.indexOf(root), 1);
    }
    waiting = still;
  }
  return working;
}
