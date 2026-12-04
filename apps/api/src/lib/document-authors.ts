// Who wrote what (spec 5.6; plan Task S5). Stub: the implementation lands in the next commit.
import type { DocumentStoredEvent } from '../collab/persistence.js';

/** Who wrote a block: the person, and the agent when an agent wrote it for them. Ids only. */
export type BlockWriter = { user_id: string | null; agent_user_id: string | null };

export type BlockAuthor = { created_by: BlockWriter | null; last_by: BlockWriter; last_at: string };

export async function recordBlockAuthors(_e: DocumentStoredEvent): Promise<void> {
  throw new Error('not implemented');
}

export async function documentBlockAuthors(_orgId: string, _documentId: string): Promise<Record<string, BlockAuthor>> {
  throw new Error('not implemented');
}

export function startDocumentAuthorship(): () => void {
  return () => {};
}
