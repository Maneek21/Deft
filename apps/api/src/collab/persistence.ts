// Reading and storing a document's live state (plan Task F7).
//
// A document row holds the live state (`ydoc_state`, the encoded Yjs update)
// and copies derived from it: `content_json` (with block ids, F1),
// `content_text`, and `search_vector` (filled by a trigger from the title and
// content_text). A new document has no live state until its first load, which
// builds it from `content_json` and writes it at once, so every later load
// starts from the same Yjs history and a client holding the first copy never
// sees its content doubled.
//
// Every store writes `ydoc_state` and `size_bytes` and bumps `revision`;
// derived copies are written by the stores that ask for them (collab/server.ts
// decides: on a new person mention, otherwise once a minute when the window
// ends with a change still underived; on unload, at shutdown and on every
// non-socket write). The stored listeners (`onDocumentStored`, which states
// the contract) hear each derived store after its row is written: S5
// authorship, F8 versions and H3 knowledge listen. A listener that fails is
// logged and never stops the store or the next listener.
//
// Block ids (F1): the derived JSON passes through ensureBlockIds. When that
// gives a block an id it didn't have (missing, invalid, or a later
// duplicate), only that `id` attribute is written back onto the block's
// Y.XmlElement (collab/block-ids.ts, origin SYSTEM_ORIGIN), so the stored
// JSON and the live document agree. Nothing else is written: the canonical
// JSON is never re-applied, so text runs, attribute defaults and a client's
// concurrent edits stay as they are. After that the ids are valid and
// unique, so the next derive changes nothing and nothing is written back.
// The stored content_json stays canonical (every attribute, defaults filled).
//
// Logs are fixed text: nothing a person wrote, and no ids.
import { isDeepStrictEqual } from 'node:util';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import * as Y from 'yjs';
import { orgs } from '@deft/db/schema';
import { documentSpreadsheets, documents, type DocumentKind } from '@deft/db/documents';
import { correctStrayContent, DOCUMENT_FRAGMENT, ensureBlockIds, jsonToText, jsonToYDoc, removeFileImageSources, yDocToJson } from '@deft/doc-schema';
import { removeNullCharacters, SHEET_LIMITS, type SheetComputedV1, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { db } from '../lib/db.js';
import { finishStoredValuesSoon } from '../lib/sheet-values.js';
import { writeBackBlockIds } from './block-ids.js';
import {
  applySpreadsheetSnapshotToDoc,
  deriveSpreadsheetContent,
  spreadsheetDerivedIsBehind,
} from './format-adapter.js';
import { UNSTORED_STATE_FACTOR } from './limits.js';
import { SYSTEM_ORIGIN } from './size-warning.js';

export { encodeStateWithSizeWarning, hasSizeWarning, markSizeWarning, SIZE_WARNING_BYTES, SYSTEM_ORIGIN } from './size-warning.js';

export type JSONContent = Parameters<typeof jsonToText>[0];

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Writer = Pick<typeof db, 'update' | 'select'> | Tx;

/**
 * The origin of a non-socket write applied to a live document after it was
 * stored (collab/server.ts write): already in the row, so it marks nothing to store.
 */
export const WRITER_ORIGIN = { source: 'local', skipStoreHooks: true, context: { deft: 'writer' } } as const;

/** Who a store credits for a block (S5): the person, and the agent when an agent wrote it (for that person, if one asked). */
export type BlockCredit = { userId: string | null; agentUserId: string | null };

export type DocumentStoredEvent = {
  orgId: string;
  documentId: string;
  /** Document format kind (`'document'` when omitted by legacy callers/tests). */
  kind?: DocumentKind;
  /** For spreadsheets: previous and current derived snapshots. */
  previousSheetSnapshot?: SheetSnapshotV1 | null;
  sheetSnapshot?: SheetSnapshotV1 | null;
  /** The people whose live edits this store holds, most updates first. */
  editorIds: string[];
  /**
   * Who changed each top-level block, by block id, from the live
   * transactions this store holds (S5, collab/block-credits.ts): `first` made
   * the block when one of them did, `last` changed it last. A block no live
   * transaction touched isn't here. Read it with Object.hasOwn.
   */
  blockCredits?: Record<string, { first: BlockCredit; last: BlockCredit }>;
  /** A non-socket write's credit for each block it changed: the person, or the agent and the person who asked. Null or absent for a live store. */
  writeCredit?: BlockCredit | null;
  /**
   * The blocks the write itself changed (its own transactions), by id: these
   * take `writeCredit` as their last writer, since the write came after any
   * live change the same store holds. Absent for a live store.
   */
  writeBlockIds?: string[];
  /**
   * Who put in each person's tag this store's editing session knows of, by the tagged person's id
   * (collab/mention-credits.ts): a live transaction's person, or the write's credit for a tag only the write put in.
   * It may name people whose tags an earlier store already held. Read it with Object.hasOwn.
   */
  mentionCredits?: Record<string, BlockCredit>;
  /** Agent users whose writes this store holds. */
  agentUserIds: string[];
  /** The agent actions whose writes this store holds. */
  actionIds: string[];
  /**
   * The people Defty's writes in this store were made for: a write's
   * `askerId` when it names someone other than the agent, which writeDocument
   * honours for Defty alone. Listeners that act on the content (backlinks)
   * check access as these people, never as Defty.
   */
  askerIds: string[];
  previousJson: JSONContent;
  json: JSONContent;
  sizeBytes: number;
  at: Date;
  /** The revision this store wrote (`documents.revision` once it committed); a later store's is higher. */
  revision: number;
};

type StoredListener = (e: DocumentStoredEvent) => Promise<void>;
const storedListeners = new Set<StoredListener>();

/**
 * Listens to every **derived** store, after its row is written. Returns the unsubscribe.
 *
 * The contract:
 * - A derived store writes content_json and content_text with the live state.
 *   A live document has at most one a minute (a change made inside the minute
 *   is derived when it ends, even if nobody edits again), plus one on unload
 *   and one at shutdown. Every non-socket write (writeDocument) is one.
 * - Each run carries every editor, agent and action seen since the previous
 *   run, editors ordered by how many updates they made, most first, and who
 *   changed each block (`blockCredits` for live transactions, `writeCredit`
 *   for a write).
 * - A store of ydoc_state alone bumps `revision` and runs no listener.
 * - Runs for one document go one at a time, in the order of their stores.
 *   They run with no lock held, so a listener may call writeDocument, even on
 *   the same document: while the run is still in progress, that write
 *   returns once applied, and its own run comes after the current one. Work
 *   a listener starts that writes after the run has ended waits for that
 *   write's listeners, as any write does.
 */
export function onDocumentStored(fn: (e: DocumentStoredEvent) => Promise<void>): () => void {
  storedListeners.add(fn);
  return () => { storedListeners.delete(fn); };
}

/** Runs every stored listener in turn. Never throws: a failing listener is logged, without the event. */
export async function runStoredListeners(e: DocumentStoredEvent): Promise<void> {
  for (const listener of [...storedListeners]) {
    try {
      await listener(e);
    } catch {
      console.error('[collab] a document stored listener failed');
    }
  }
}

/** A document row as a load or a write needs it. */
export type DocumentStateRow = {
  orgId: string;
  driveId: string;
  kind: DocumentKind;
  revision: number;
  computedRevision: number;
  isDeleted: boolean;
  json: JSONContent;
  state: Uint8Array | null;
  sheetSnapshot: SheetSnapshotV1 | null;
  /** For a spreadsheet: the workspace's, for TODAY() and NOW(). */
  timeZone?: string;
};

function stateRow(
  row: { org_id: string; drive_id: string; kind: DocumentKind; revision: number; is_deleted: boolean; content_json: unknown; ydoc_state: Buffer | null },
  sheetRow?: { ydoc_state: Buffer | null; snapshot_json: unknown; computed_revision: number; time_zone: string } | null,
): DocumentStateRow {
  const isSheet = row.kind === 'spreadsheet';
  const rawState = isSheet ? (sheetRow?.ydoc_state ?? null) : row.ydoc_state;
  return {
    orgId: row.org_id,
    driveId: row.drive_id,
    kind: row.kind,
    revision: Number(row.revision),
    computedRevision: isSheet ? Number(sheetRow?.computed_revision ?? 0) : Number(row.revision),
    isDeleted: row.is_deleted,
    json: row.content_json as JSONContent,
    state: rawState ? new Uint8Array(rawState) : null,
    sheetSnapshot: isSheet && sheetRow ? (sheetRow.snapshot_json as SheetSnapshotV1) : null,
    timeZone: sheetRow?.time_zone,
  };
}

const stateColumns = {
  org_id: documents.org_id, drive_id: documents.drive_id, kind: documents.kind, revision: documents.revision, is_deleted: documents.is_deleted,
  content_json: documents.content_json, ydoc_state: documents.ydoc_state,
};

/** The zone comes with the sheet, in one query; a locked read of the sheet does not lock the workspace. */
const sheetColumns = (orgId: string) => ({
  ydoc_state: documentSpreadsheets.ydoc_state,
  snapshot_json: documentSpreadsheets.snapshot_json,
  computed_revision: documentSpreadsheets.computed_revision,
  time_zone: sql<string>`(${db.select({ timezone: orgs.timezone }).from(orgs).where(eq(orgs.id, orgId))})`,
});

/** How long storing a sheet waits for its workspace's time zone, and how long the database looks for it. */
export const TIME_ZONE_WAIT_MS = 2_000;

/** The workspace's time zone as it is now; undefined when the workspace is gone. */
export async function readTimeZone(orgId: string): Promise<string | undefined> {
  const [row] = await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${TIME_ZONE_WAIT_MS}`));
    return tx.select({ workspaceTimeZone: orgs.timezone }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  });
  return row?.workspaceTimeZone;
}

/**
 * The document's kind and the encoded size of its live state, read without
 * the state itself; before the first load, an upper estimate from the JSON it
 * will be built from (`documents.size_bytes` may not have been written yet).
 * Null when it isn't in `orgId`.
 */
export async function readStoredSize(documentId: string, orgId: string): Promise<{ kind: DocumentKind; bytes: number } | null> {
  const isSheet = sql`${documents.kind} = 'spreadsheet'`;
  const state = sql`CASE WHEN ${isSheet} THEN ${documentSpreadsheets.ydoc_state} ELSE ${documents.ydoc_state} END`;
  const [row] = await db.select({
    kind: documents.kind,
    state_bytes: sql<number | null>`octet_length(${state})`,
    json_bytes: sql<number | null>`CASE WHEN ${state} IS NULL
      THEN octet_length((CASE WHEN ${isSheet} THEN ${documentSpreadsheets.snapshot_json} ELSE ${documents.content_json} END)::text) END`,
  }).from(documents)
    .leftJoin(documentSpreadsheets, and(eq(documentSpreadsheets.document_id, documents.id), eq(documentSpreadsheets.org_id, documents.org_id)))
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId))).limit(1);
  if (!row) return null;
  return { kind: row.kind, bytes: row.state_bytes ?? Math.ceil((row.json_bytes ?? 0) * UNSTORED_STATE_FACTOR) };
}

/** The document's row in `orgId`, or null. */
export async function readDocumentState(documentId: string, orgId: string, reader: Writer = db): Promise<DocumentStateRow | null> {
  const [row] = await reader.select(stateColumns).from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId))).limit(1);
  if (!row) return null;
  if (row.kind === 'spreadsheet') {
    const [sheetRow] = await reader.select(sheetColumns(orgId)).from(documentSpreadsheets)
      .where(and(eq(documentSpreadsheets.document_id, documentId), eq(documentSpreadsheets.org_id, orgId)))
      .limit(1);
    return stateRow(row, sheetRow ?? null);
  }
  return stateRow(row);
}

/** The document's row in `orgId`, locked FOR UPDATE in `tx`, or null.
 * For spreadsheets, locks `documents` first then `document_spreadsheets`
 * (canonical lock order). */
export async function lockDocumentState(tx: Tx, documentId: string, orgId: string): Promise<DocumentStateRow | null> {
  const [row] = await tx.select(stateColumns).from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId))).for('update');
  if (!row) return null;
  if (row.kind === 'spreadsheet') {
    const [sheetRow] = await tx.select(sheetColumns(orgId)).from(documentSpreadsheets)
      .where(and(eq(documentSpreadsheets.document_id, documentId), eq(documentSpreadsheets.org_id, orgId)))
      .for('update');
    return stateRow(row, sheetRow ?? null);
  }
  return stateRow(row);
}

/** Applies a row's live state to `doc`, or, before the first load, the state built from its content_json / snapshot_json. */
export function applyRowToDoc(doc: Y.Doc, row: DocumentStateRow): void {
  if (row.state) {
    Y.applyUpdate(doc, row.state);
    if (row.kind === 'spreadsheet') removeNullCharacters(doc, SYSTEM_ORIGIN);
    return;
  }
  if (row.kind === 'spreadsheet') {
    applySpreadsheetSnapshotToDoc(doc, row.sheetSnapshot);
    return;
  }
  const built = jsonToYDoc(row.json);
  try {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(built));
  } finally {
    built.destroy();
  }
}

/**
 * The first load's live state, written straight away (the header): only while
 * the row still has none. Content is unchanged, so `revision` isn't bumped.
 */
export async function writeInitialState(
  documentId: string,
  orgId: string,
  state: Uint8Array,
  kind: DocumentKind = 'document',
): Promise<void> {
  if (kind === 'spreadsheet') {
    await db.transaction(async (tx) => {
      // Canonical lock order (spec §1.2): parent `documents` FOR UPDATE first,
      // then child `document_spreadsheets`.
      const [docRow] = await tx.select({ id: documents.id }).from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId)))
        .for('update');
      if (!docRow) return;
      const updated = await tx.update(documentSpreadsheets)
        .set({ ydoc_state: Buffer.from(state), size_bytes: state.byteLength, updated_at: new Date() })
        .where(and(
          eq(documentSpreadsheets.document_id, documentId),
          eq(documentSpreadsheets.org_id, orgId),
          sql`${documentSpreadsheets.ydoc_state} IS NULL`,
        ))
        .returning({ document_id: documentSpreadsheets.document_id });
      if (updated.length > 0) {
        await tx.update(documents)
          .set({ size_bytes: state.byteLength })
          .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId)));
      }
    });
    return;
  }
  await db.update(documents)
    .set({ ydoc_state: Buffer.from(state), size_bytes: state.byteLength })
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), sql`${documents.ydoc_state} IS NULL`));
}

/** Derived copies of a document's live state. */
export type DerivedContent = {
  json: JSONContent;
  text: string;
  /** `stored`: both already as the JSON a store writes (collab/prepared-sheet-change.ts), so it isn't made here. */
  sheet?: { snapshot: SheetSnapshotV1 } & ({ computed: SheetComputedV1; stored?: undefined } | { stored: { snapshot: SQL; computed: SQL } });
};

/**
 * The id of the paragraph an empty document reads as. An empty fragment
 * reads as one empty paragraph (yDocToJson), which has no element in the live
 * document to carry an id, so ensureBlockIds would give it a new random one
 * on every derive. It gets this fixed id instead, so an empty document always
 * derives the same JSON. Nothing is written into the fragment: a block the
 * server made could race a client's first block and leave two.
 */
export const EMPTY_DOCUMENT_BLOCK_ID = '00000000-0000-8000-8000-000000000000';

/** The document's JSON (yDocToJson) and the same with block ids, as a derive gives them. Changes nothing. */
function jsonWithBlockIds(doc: Y.Doc): { json: JSONContent; withIds: JSONContent } {
  const json = yDocToJson(doc);
  if (doc.getXmlFragment(DOCUMENT_FRAGMENT).length > 0) return { json, withIds: ensureBlockIds(json) };
  const [block] = json.content ?? [];
  return { json, withIds: { ...json, content: [{ ...block, attrs: { ...block?.attrs, id: EMPTY_DOCUMENT_BLOCK_ID } }] } };
}

/**
 * The document's JSON with block ids, and its text. Ids it gave blocks are
 * written back into `doc`, the `id` attribute alone (the header); an empty
 * document's paragraph has the fixed EMPTY_DOCUMENT_BLOCK_ID and nothing to
 * write it on. A `src` a client set on an image of a Deft file is removed
 * from `doc` the same way (removeFileImageSources), so it stops reaching
 * other clients; the JSON never has it. Content that stands where no
 * editor puts any is corrected first (correctStrayContent). Throws when the
 * live state holds a node or mark outside the schema (yDocToJson).
 */
export function deriveContent(doc: Y.Doc): DerivedContent {
  correctStrayContent(doc, SYSTEM_ORIGIN);
  const { json, withIds } = jsonWithBlockIds(doc);
  removeFileImageSources(doc, SYSTEM_ORIGIN);
  if (!isDeepStrictEqual(withIds, json)) writeBackBlockIds(doc, json, withIds, SYSTEM_ORIGIN);
  return { json: withIds, text: jsonToText(withIds) };
}

/** Format-aware derivation: delegates rich-text documents to `deriveContent`
 * and spreadsheets to `deriveSpreadsheetContent`, in the workspace's `timeZone`. */
export function deriveContentForKind(doc: Y.Doc, kind: DocumentKind, timeZone?: string): DerivedContent {
  if (kind === 'spreadsheet') {
    const derived = deriveSpreadsheetContent(doc, { timeZone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
    return {
      json: derived.shellJson as unknown as JSONContent,
      text: derived.text,
      sheet: { snapshot: derived.snapshot, computed: derived.computed },
    };
  }
  return deriveContent(doc);
}

/** Format-aware staleness check between a live Y.Doc and its persisted derived row. */
export function derivedIsBehindForKind(doc: Y.Doc, row: DocumentStateRow): boolean {
  if (row.kind === 'spreadsheet') {
    if (row.computedRevision < row.revision || !row.sheetSnapshot) return true;
    if (row.computedRevision === row.revision) return false;
    return spreadsheetDerivedIsBehind(doc, row.sheetSnapshot);
  }
  return derivedIsBehind(doc, row.json);
}

/**
 * True when the stored JSON is behind the live state (a store of ydoc_state
 * alone came after the last derived one), or when that can't be told because
 * the live state holds content outside the schema. Changes nothing.
 */
export function derivedIsBehind(doc: Y.Doc, storedJson: JSONContent): boolean {
  try {
    return !isDeepStrictEqual(jsonWithBlockIds(doc).withIds, storedJson);
  } catch {
    return true;
  }
}

/**
 * Writes a store: the live state, its size and a revision bump, the derived
 * copies when given, and who edited last when someone did. Returns the new
 * revision, or null when the row is gone.
 */
export async function writeStore(writer: Writer, i: {
  documentId: string; orgId: string; kind?: DocumentKind; state: Uint8Array; derived: DerivedContent | null;
  editedBy: string | null; editedAt: Date | null;
}): Promise<number | null> {
  if (i.kind === 'spreadsheet') {
    const run = async (w: Writer): Promise<number | null> => {
      // Canonical lock/update order (spec §1.2): parent `documents` FIRST
      // (RETURNING revision), then child `document_spreadsheets` SECOND inside
      // the same transaction. Spreadsheets NEVER write documents.ydoc_state or
      // overwrite documents.content_json.
      const docSet: PgUpdateSetSource<typeof documents> = {
        size_bytes: i.state.byteLength,
        revision: sql`${documents.revision} + 1`,
      };
      if (i.derived) {
        docSet.content_text = i.derived.text;
      }
      if (i.editedBy) {
        docSet.last_edited_by = i.editedBy;
        docSet.last_edited_at = i.editedAt ?? new Date();
      }
      const [row] = await w.update(documents).set(docSet)
        .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
        .returning({ revision: documents.revision });
      if (!row) return null;
      const newRevision = Number(row.revision);

      const sheetSet: PgUpdateSetSource<typeof documentSpreadsheets> = {
        ydoc_state: Buffer.from(i.state),
        size_bytes: i.state.byteLength,
        updated_at: new Date(),
      };
      if (i.derived?.sheet) {
        const { sheet } = i.derived;
        const { snapshot } = sheet;
        sheetSet.snapshot_json = sheet.stored?.snapshot ?? snapshot;
        sheetSet.computed_json = sheet.stored ? sheet.stored.computed : sheet.computed;
        // A store never waits for a long calculation: its values are finished after it.
        if (!sheet.stored && sheet.computed.incomplete === 'time') finishStoredValuesSoon(i.orgId, i.documentId);
        sheetSet.row_count = snapshot.rows.length;
        sheetSet.col_count = snapshot.cols.length;
        sheetSet.populated_cell_count = Object.keys(snapshot.cells).length;
        sheetSet.computed_revision = newRevision;
      }
      await w.update(documentSpreadsheets).set(sheetSet)
        .where(and(eq(documentSpreadsheets.document_id, i.documentId), eq(documentSpreadsheets.org_id, i.orgId)));

      return newRevision;
    };
    return writer === db ? db.transaction((tx) => run(tx)) : run(writer);
  }
  const set: PgUpdateSetSource<typeof documents> = {
    ydoc_state: Buffer.from(i.state),
    size_bytes: i.state.byteLength,
    revision: sql`${documents.revision} + 1`,
  };
  if (i.derived) {
    set.content_json = i.derived.json;
    set.content_text = i.derived.text;
  }
  if (i.editedBy) {
    set.last_edited_by = i.editedBy;
    set.last_edited_at = i.editedAt ?? new Date();
  }
  const [row] = await writer.update(documents).set(set)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .returning({ revision: documents.revision });
  return row ? Number(row.revision) : null;
}
