// "Show changes" (spec 5.6; plan Task S5). Stub: the implementation lands in the next commit.
import type { JSONContent } from '../collab/persistence.js';
import type { VersionKind } from './document-versions.js';

export type BlockChange = {
  block_id: string;
  change: 'added' | 'removed' | 'changed' | 'moved';
  before_text?: string;
  after_text?: string;
  inline?: Array<{ op: 'eq' | 'ins' | 'del'; text: string }>;
  credited: Array<{ user_id: string | null; agent_user_id: string | null; version_id: string; kind: VersionKind }>;
};

export type InlineChange = NonNullable<BlockChange['inline']>[number];

/** The word diff's size cap: above this many token pairs (after the common ends are trimmed), a changed block gets no inline changes. */
export const WORD_DIFF_MAX_CELLS = 1_000_000;

/** The most versions one comparison walks. */
export const COMPARE_MAX_VERSIONS = 1000;

export function diffWords(_before: string, _after: string, _maxCells: number = WORD_DIFF_MAX_CELLS): InlineChange[] | null {
  throw new Error('not implemented');
}

export function diffJson(_a: JSONContent, _b: JSONContent): Array<Omit<BlockChange, 'credited'>> {
  throw new Error('not implemented');
}

export async function compareVersions(_i: {
  orgId: string; documentId: string; fromVersionId: string; toVersionId: string | 'current'; agentsOnly: boolean;
}): Promise<BlockChange[]> {
  throw new Error('not implemented');
}
