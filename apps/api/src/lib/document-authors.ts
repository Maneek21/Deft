// Who wrote what (spec 5.6 "Hover a block to see who wrote it and when";
// plan Task S5). `document_block_authors` holds, for each top-level block of
// a document, who created it (when known) and who wrote it last, and when.
//
// recordBlockAuthors is a stored listener (onDocumentStored, F7): it compares
// the store's `previousJson` with its `json` by blockHash, top-level blocks
// by id. A block new to the store gets `created_by_*` and `last_*`; a changed
// block gets `last_*` (a block from before S5, or from a copy or an import,
// keeps an unknown creator). A removed block's row is kept (nothing is hard
// deleted; an undo or a restore that brings the block back keeps who created
// it), and the route lists only blocks still in the stored content.
//
// Credit is by transaction (consult change): the store says who changed each
// block. For live editing, `blockCredits` names, per block, the person whose
// transaction made it and the one whose transaction changed it last
// (collab/block-credits.ts), so two people typing in different blocks in one
// save window are each credited for their own block. A write through the
// one writer credits the blocks it changed itself (`writeBlockIds`) to its
// actor (`writeCredit`): a person; an agent and the person who asked, stored
// as `*_user_id` (the asker) and `*_agent_id` (the agent). The write came
// after any live change its store also holds, so its credit is the last one
// for its own blocks; a live change made first still names who created a
// block new to the store. Other blocks in a write's store take their live
// credit. Only where a store carries neither,
// which no store from the live editing server does today, the fallback is
// the store's first editor (most updates), else the person who asked, with
// its first agent; a store naming nobody records nothing.
//
// Listener runs for one document come one at a time, in store order (F7), so
// each run applies its own store's change. The route reads ids only
// (listBlockAuthors): the web names people through the members list,
// which applies the people-visibility rules. Logs are fixed text.
import { and, eq, sql } from 'drizzle-orm';
import { documentBlockAuthors } from '@deft/db/documents';
import { blockHash } from '@deft/doc-schema';
import type { LiveBlockCredit } from '../collab/block-credits.js';
import { onDocumentStored, type BlockCredit, type DocumentStoredEvent, type JSONContent } from '../collab/persistence.js';
import { db } from './db.js';

/** Who wrote a block: the person, and the agent when an agent wrote it for them. Ids only. */
export type BlockWriter = { user_id: string | null; agent_user_id: string | null };

export type BlockAuthor = { created_by: BlockWriter | null; last_by: BlockWriter; last_at: string };

/** Rows per insert, well under Postgres's parameter limit. */
const INSERT_CHUNK = 500;

/** The top-level blocks of `json` with an id, by id, with their hashes. */
function blockHashes(json: JSONContent): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const node of json.content ?? []) {
    const id: unknown = node.attrs?.id;
    if (typeof id === 'string' && id !== '' && !hashes.has(id)) hashes.set(id, blockHash(node));
  }
  return hashes;
}

/** The fallback credit (the header), or null when the store names nobody. */
function fallbackCredit(e: DocumentStoredEvent): BlockCredit | null {
  const userId = e.editorIds[0] ?? e.askerIds[0] ?? null;
  const agentUserId = e.agentUserIds[0] ?? null;
  return userId === null && agentUserId === null ? null : { userId, agentUserId };
}

/** Who created (for a new block) and last wrote block `id` in this store, or null. */
function creditFor(e: DocumentStoredEvent, writeIds: Set<string> | undefined, id: string, isNew: boolean): { created: BlockCredit | null; last: BlockCredit } | null {
  const live = e.blockCredits && Object.hasOwn(e.blockCredits, id) ? e.blockCredits[id] : undefined;
  // The write's own blocks: the write is the last change (it applied after the live changes in this store).
  if (e.writeCredit && writeIds?.has(id)) return { created: isNew ? (live?.first ?? e.writeCredit) : null, last: e.writeCredit };
  if (live) return { created: isNew ? live.first : null, last: live.last };
  // A store that says which blocks the write changed credits only those to it; an older event credits every block.
  const credit = (writeIds === undefined ? e.writeCredit : null) ?? fallbackCredit(e);
  return credit ? { created: isNew ? credit : null, last: credit } : null;
}

/** Records who wrote each block the store created or changed (the header). Removed blocks keep their rows. */
export async function recordBlockAuthors(e: DocumentStoredEvent): Promise<void> {
  if (e.kind === 'spreadsheet') return;
  const before = blockHashes(e.previousJson);
  const after = blockHashes(e.json);
  const writeIds = e.writeBlockIds === undefined ? undefined : new Set(e.writeBlockIds);
  const rows: Array<typeof documentBlockAuthors.$inferInsert> = [];
  for (const [id, hash] of after) {
    const previous = before.get(id);
    if (previous === hash) continue;
    const credit = creditFor(e, writeIds, id, previous === undefined);
    if (!credit) continue;
    rows.push({
      org_id: e.orgId, document_id: e.documentId, block_id: id,
      created_by_user_id: credit.created?.userId ?? null, created_by_agent_id: credit.created?.agentUserId ?? null,
      last_user_id: credit.last.userId, last_agent_id: credit.last.agentUserId, last_written_at: e.at,
    });
  }
  if (rows.length === 0) return;
  await db.transaction(async (tx) => {
    for (let k = 0; k < rows.length; k += INSERT_CHUNK) {
      await tx.insert(documentBlockAuthors).values(rows.slice(k, k + INSERT_CHUNK)).onConflictDoUpdate({
        target: [documentBlockAuthors.document_id, documentBlockAuthors.block_id],
        set: {
          // A known creator stays; a block that comes back (an undo, a restore) keeps the one it had.
          created_by_user_id: sql`CASE WHEN ${documentBlockAuthors.created_by_user_id} IS NULL AND ${documentBlockAuthors.created_by_agent_id} IS NULL
            THEN excluded.created_by_user_id ELSE ${documentBlockAuthors.created_by_user_id} END`,
          created_by_agent_id: sql`CASE WHEN ${documentBlockAuthors.created_by_user_id} IS NULL AND ${documentBlockAuthors.created_by_agent_id} IS NULL
            THEN excluded.created_by_agent_id ELSE ${documentBlockAuthors.created_by_agent_id} END`,
          last_user_id: sql`excluded.last_user_id`,
          last_agent_id: sql`excluded.last_agent_id`,
          last_written_at: sql`excluded.last_written_at`,
          updated_at: new Date(),
        },
        // A row is only ever this document's (the unique key); never one another workspace could hold.
        setWhere: sql`${documentBlockAuthors.org_id} = ${e.orgId}`,
      });
    }
  });
}

/**
 * `stored` with the live credits laid over it (VID-Q2): a block a person
 * changed live and not yet recorded is last written by them, at that time,
 * until a store's listener records it; who created it stays as recorded
 * (unknown for a block with no record yet). A live credit is always newer than
 * the record (collab/server.ts liveBlockCreditsOf), so it wins without
 * comparing clocks: a store's completion time, which is what it records, may
 * be later than an edit made while it ran. Ids only.
 */
export function withLiveCredits(stored: Record<string, BlockAuthor>, live: Record<string, LiveBlockCredit> | null): Record<string, BlockAuthor> {
  if (!live) return stored;
  // fromEntries makes own properties, so a block id such as `__proto__` is an ordinary key (VID-Q2 review 4).
  return Object.fromEntries([
    ...Object.entries(stored),
    ...Object.entries(live).map(([id, credit]): [string, BlockAuthor] => [id, {
      created_by: (Object.hasOwn(stored, id) ? stored[id] : undefined)?.created_by ?? null,
      last_by: { user_id: credit.last, agent_user_id: null },
      last_at: new Date(credit.at).toISOString(),
    }]),
  ]);
}

/**
 * Who wrote each top-level block of the document's stored content, by block
 * id: ids only (the header). Checks no access: the caller does.
 */
export async function listBlockAuthors(orgId: string, documentId: string): Promise<Record<string, BlockAuthor>> {
  const rows = await db.select({
    block_id: documentBlockAuthors.block_id,
    created_by_user_id: documentBlockAuthors.created_by_user_id, created_by_agent_id: documentBlockAuthors.created_by_agent_id,
    last_user_id: documentBlockAuthors.last_user_id, last_agent_id: documentBlockAuthors.last_agent_id, last_written_at: documentBlockAuthors.last_written_at,
  }).from(documentBlockAuthors).where(and(
    eq(documentBlockAuthors.org_id, orgId), eq(documentBlockAuthors.document_id, documentId),
    // Blocks still in the stored content: a removed block's row is kept, and left out here.
    sql`${documentBlockAuthors.block_id} IN (SELECT authored_block->'attrs'->>'id'
      FROM documents authored_document, jsonb_array_elements(COALESCE(authored_document.content_json->'content', '[]'::jsonb)) AS authored_block
      WHERE authored_document.id = ${documentId} AND authored_document.org_id = ${orgId})`,
  ));
  // fromEntries makes own properties, so a block id such as `__proto__` is an ordinary key.
  return Object.fromEntries(rows.map((row): [string, BlockAuthor] => [row.block_id, {
    created_by: row.created_by_user_id === null && row.created_by_agent_id === null
      ? null
      : { user_id: row.created_by_user_id, agent_user_id: row.created_by_agent_id },
    last_by: { user_id: row.last_user_id, agent_user_id: row.last_agent_id },
    last_at: row.last_written_at.toISOString(),
  }]));
}

let stopListening: (() => void) | null = null;

/** Registers the stored listener (recordBlockAuthors) once. Returns the stop. */
export function startDocumentAuthorship(): () => void {
  if (!stopListening) {
    const off = onDocumentStored(recordBlockAuthors);
    stopListening = () => {
      off();
      stopListening = null;
    };
  }
  return stopListening;
}
