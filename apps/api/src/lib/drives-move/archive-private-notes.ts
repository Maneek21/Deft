import { and, eq } from 'drizzle-orm';
import { notes } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from '../database-transaction.js';

// An agent account retired during takeover can still have notes waiting for
// the move. Keep their history, but never move them into a new owner's drive.
export async function archivePrivateNotesInTx(tx: CoreDatabaseTransaction, orgId: string, userId: string) {
  await tx.update(notes).set({ is_deleted: true }).where(and(
    eq(notes.org_id, orgId), eq(notes.user_id, userId), eq(notes.visibility, 'private'),
  ));
}
