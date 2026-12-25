// "Show changes" (spec 5.6; plan Task S5): comparing two versions of a
// document, each change credited to the person or agent whose version made it.
//
// The diff (diffJson) works on top-level blocks matched by block id (F1),
// compared by blockHash (a block that only got a new id is unchanged):
// - a block only in the later version is `added`, only in the earlier one
//   `removed`;
// - a block in both whose content differs is `changed`, with a word-level
//   diff of its text (`inline`);
// - a block in both with the same content that isn't in the longest run of
//   blocks keeping their order (a longest increasing subsequence of
//   positions) is `moved`. A block that moved and changed is `changed`.
// Changes come in the later version's order; a removed block comes where it
// stood, after the unmoved block before it.
//
// The word diff is written here, with no `diff` dependency (controller
// ruling 1): text is split into words and whitespace runs, the common ends
// are trimmed, and the middle goes through an LCS table. Over
// WORD_DIFF_MAX_CELLS token pairs (the middle's lengths multiplied), it gives
// up: a changed block then carries `before_text` and `after_text` without
// `inline`. One diffJson spends at most WORD_DIFF_TOTAL_CELLS across its
// blocks, so a comparison can't hold the event loop for long; blocks past the
// budget get no inline changes either. Changed blocks always carry both texts.
//
// Credit (compareVersions): every version after `from`, up to and including
// `to`, is compared with the one before it; each block that step changed is
// credited to that version's `created_by` and `agent_user_id`, with its id
// and kind. A version whose content was removed from history is skipped (the
// next one is compared with the one before it), and comparing from or to one
// is refused, 409 VERSION_CONTENT_REMOVED. `to: 'current'` compares with the
// current content (the live copy, every accepted edit included); a block that
// changed since the newest version is credited from who wrote what
// (document_block_authors, lib/document-authors.ts), as version_id
// `current`, kind `agent` when an agent last wrote it and `auto` otherwise.
// Two versions given newest first are compared oldest first. With
// `agentsOnly`, only changes credited to an agent version (or an agent's
// current edit) are kept, credited to those alone. A range of more than
// COMPARE_MAX_VERSIONS versions is refused, 400 COMPARE_RANGE_TOO_LARGE, and
// versions are read a page at a time, so a comparison holds two versions'
// block hashes, the last one's blocks as written (a block written the same in
// the next version isn't hashed again) and the two ends' content, never the
// whole history. All of it reads one repeatable-read snapshot, so history thinning that runs
// meanwhile can't take a page's cursor or an end away.
//
// Access is the caller's (routes/documents.ts): can edit, never a guest
// (assertHistoryDetailAccess). The text returned is version content, so it
// goes to that caller alone; nothing here logs or stores it (rule C4).
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { documentBlockAuthors, documents, documentVersions } from '@deft/db/documents';
import { blockHash, jsonToText } from '@deft/doc-schema';
import {
  diffSheetSnapshots,
  evaluateSheet,
  SHEET_LIMITS,
  type SheetSnapshotDiff,
  type SheetSnapshotV1,
  type SheetVersionEnvelopeV1,
} from '@deft/sheet-schema';
import type { JSONContent } from '../collab/persistence.js';
import { db } from './db.js';
import { longestIncreasing, matchingRanges } from './document-sequence.js';
import { DocumentRefusal } from './documents.js';
import { finishedValues } from './sheet-values.js';
import { getOrgTimezone } from './task-dates.js';
import { currentDocumentJson, type VersionKind } from './document-versions.js';

export type BlockChange = {
  block_id: string;
  change: 'added' | 'removed' | 'changed' | 'moved';
  before_text?: string;
  after_text?: string;
  inline?: Array<{ op: 'eq' | 'ins' | 'del'; text: string }>;
  credited: Array<{ user_id: string | null; agent_user_id: string | null; version_id: string; kind: VersionKind }>;
};

export type InlineChange = NonNullable<BlockChange['inline']>[number];
type Credit = BlockChange['credited'][number];

/** The word diff's size cap: above this many token pairs (after the common ends are trimmed), a changed block gets no inline changes. */
export const WORD_DIFF_MAX_CELLS = 1_000_000;

/** The word diff's budget for one diffJson, across its changed blocks: once spent, the remaining changed blocks get no inline changes. */
export const WORD_DIFF_TOTAL_CELLS = 20_000_000;

/** The most versions one comparison walks. */
export const COMPARE_MAX_VERSIONS = 1000;

/** Versions read per page while walking a range (each up to the 2 MB document cap). */
const COMPARE_PAGE = 10;

// ---------------------------------------------------------------------------
// The word diff

const tokenize = (text: string): string[] => text.match(/\s+|[^\s]+/g) ?? [];

/**
 * The word-level changes from `before` to `after`, adjacent changes of one
 * kind merged into a run; null when the part between the common ends is over
 * `maxCells` token pairs (the header).
 */
export function diffWords(before: string, after: string, maxCells: number = WORD_DIFF_MAX_CELLS): InlineChange[] | null {
  return countedWordDiff(before, after, maxCells)?.ops ?? null;
}

/** diffWords, with the token pairs it used. */
function countedWordDiff(before: string, after: string, maxCells: number): { ops: InlineChange[]; cells: number } | null {
  const a = tokenize(before);
  const b = tokenize(after);
  const result = matchingRanges(a, b, maxCells);
  if (!result) return null;
  const ops: InlineChange[] = [];
  let i = 0;
  let j = 0;
  for (const match of [...result.matches, { a: a.length, b: b.length, length: 0 }]) {
    if (i < match.a) ops.push({ op: 'del', text: a.slice(i, match.a).join('') });
    if (j < match.b) ops.push({ op: 'ins', text: b.slice(j, match.b).join('') });
    i = match.a + match.length;
    j = match.b + match.length;
    if (match.length) ops.push({ op: 'eq', text: a.slice(match.a, i).join('') });
  }
  return { ops, cells: result.cells };
}

// ---------------------------------------------------------------------------
// The block diff

type KeyedBlock = { key: string; hash: string };
type DocumentBlock = KeyedBlock & { node: JSONContent };
type BlockStep = { key: string; change: BlockChange['change']; beforeIndex?: number; afterIndex?: number };

/**
 * blockHash of each block given to it, computed once for a block written
 * exactly as one of the document before: from one version to the next most
 * are. Holds one document's blocks at a time.
 */
function hashesFromLast(): (nodes: JSONContent[]) => string[] {
  let last = new Map<string, string>();
  return (nodes) => {
    const now = new Map<string, string>();
    const hashes = nodes.map((node) => {
      const written = JSON.stringify(node);
      const hash = last.get(written) ?? blockHash(node);
      now.set(written, hash);
      return hash;
    });
    last = now;
    return hashes;
  };
}

/** A document's top-level blocks, keyed by block id; a block with no id (or a repeated one) by its position. */
function keyedBlocks(json: JSONContent, hashesOf = (nodes: JSONContent[]) => nodes.map(blockHash)): DocumentBlock[] {
  const seen = new Set<string>();
  const nodes = json.content ?? [];
  const hashes = hashesOf(nodes);
  return nodes.map((node, index) => {
    const id: unknown = node.attrs?.id;
    const key = typeof id === 'string' && id !== '' && !seen.has(id) ? id : `#${index}`;
    seen.add(key);
    return { key, hash: hashes[index]!, node };
  });
}

/** The block changes from `before` to `after`, in order (the header). */
function blockSteps(before: KeyedBlock[], after: KeyedBlock[]): BlockStep[] {
  const beforeIndex = new Map(before.map((block, index) => [block.key, index]));
  const afterKeys = new Set(after.map((block) => block.key));
  const common = after.flatMap((block, afterIndex) => {
    const index = beforeIndex.get(block.key);
    return index === undefined ? [] : [{ afterIndex, beforeIndex: index }];
  });
  const inOrder = longestIncreasing(common.map((pair) => pair.beforeIndex));
  const anchors = new Set(common.filter((_, k) => inOrder.has(k)).map((pair) => pair.afterIndex));

  const steps: BlockStep[] = [];
  let nextBefore = 0;
  const removedUpTo = (limit: number) => {
    for (; nextBefore < limit; nextBefore += 1) {
      const block = before[nextBefore]!;
      if (!afterKeys.has(block.key)) steps.push({ key: block.key, change: 'removed', beforeIndex: nextBefore });
    }
  };
  after.forEach((block, afterIndex) => {
    const index = beforeIndex.get(block.key);
    if (index === undefined) {
      steps.push({ key: block.key, change: 'added', afterIndex });
      return;
    }
    const anchored = anchors.has(afterIndex);
    if (anchored) {
      removedUpTo(index);
      nextBefore = Math.max(nextBefore, index + 1);
    }
    if (before[index]!.hash !== block.hash) steps.push({ key: block.key, change: 'changed', beforeIndex: index, afterIndex });
    else if (!anchored) steps.push({ key: block.key, change: 'moved', beforeIndex: index, afterIndex });
  });
  removedUpTo(before.length);
  return steps;
}

/** The changes from `a` to `b`: top-level blocks by id, a word diff inside each changed block (the header). */
export function diffJson(a: JSONContent, b: JSONContent): Array<Omit<BlockChange, 'credited'>> {
  return diffBlocks(keyedBlocks(a), keyedBlocks(b));
}

/** diffJson, of blocks already hashed. */
function diffBlocks(before: DocumentBlock[], after: DocumentBlock[]): Array<Omit<BlockChange, 'credited'>> {
  let budget = WORD_DIFF_TOTAL_CELLS;
  return blockSteps(before, after).map((step): Omit<BlockChange, 'credited'> => {
    const beforeText = step.beforeIndex === undefined ? undefined : jsonToText(before[step.beforeIndex]!.node);
    const afterText = step.afterIndex === undefined ? undefined : jsonToText(after[step.afterIndex]!.node);
    switch (step.change) {
      case 'added': return { block_id: step.key, change: 'added', after_text: afterText! };
      case 'removed': return { block_id: step.key, change: 'removed', before_text: beforeText! };
      case 'moved': return { block_id: step.key, change: 'moved', after_text: afterText! };
      case 'changed': {
        const counted = countedWordDiff(beforeText!, afterText!, Math.min(WORD_DIFF_MAX_CELLS, budget));
        if (counted) budget -= counted.cells;
        const inline = counted?.ops;
        return { block_id: step.key, change: 'changed', before_text: beforeText!, after_text: afterText!, ...(inline ? { inline } : {}) };
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Comparing versions

const versionNotFound = () => new DocumentRefusal(404, 'VERSION_NOT_FOUND', 'Version not found');
const contentRemoved = () => new DocumentRefusal(409, 'VERSION_CONTENT_REMOVED', 'This version’s content was removed from history');

type VersionEnd = { id: string; content_removed_at: Date | null };

/** A version as a comparison's page reads it. */
type PageVersion = {
  id: string; kind: VersionKind; created_by: string | null; agent_user_id: string | null; content_removed_at: Date | null; content_json: unknown;
};

/** `(created_at, id)` of the version `id`, compared in SQL, so a stored time's microseconds never round through JavaScript. */
const positionOf = (orgId: string, documentId: string, id: string) => sql`(SELECT compare_end.created_at, compare_end.id
  FROM document_versions compare_end WHERE compare_end.id = ${id} AND compare_end.org_id = ${orgId} AND compare_end.document_id = ${documentId})`;
const position = sql`(${documentVersions.created_at}, ${documentVersions.id})`;

/** The keys of the blocks `before` → `after` changed in any way. */
function stepKeys(before: KeyedBlock[], after: KeyedBlock[]): string[] {
  return blockSteps(before, after).map((step) => step.key);
}

const light = (blocks: DocumentBlock[]): KeyedBlock[] => blocks.map(({ key, hash }) => ({ key, hash }));

let comparePageHook: ((page: number) => Promise<void>) | null = null;

/** Tests only: awaited after each page of versions a comparison reads (0 first), inside its snapshot. */
export function setComparePageHookForTest(hook: ((page: number) => Promise<void>) | null): void {
  comparePageHook = hook;
}

/**
 * The changes from version `fromVersionId` to `toVersionId` (or the current
 * content), each credited to the versions that made it (the header). Checks
 * no access: the caller does. 404 VERSION_NOT_FOUND for a version that isn't
 * the document's, 409 VERSION_CONTENT_REMOVED, 400 COMPARE_RANGE_TOO_LARGE.
 */
function extractSheetSnapshot(value: unknown): SheetSnapshotV1 | null {
  if (!value || typeof value !== 'object') return null;
  const env = value as Partial<SheetVersionEnvelopeV1>;
  if (env.format === 'sheet.v1' && !env.removed && 'sheet' in env && env.sheet) {
    return env.sheet;
  }
  return null;
}

/** Collects cell keys whose raw value or column formatting changed between two adjacent sheet snapshots (O(cells), no formula eval). */
function changedSheetKeysBetween(prev: SheetSnapshotV1, next: SheetSnapshotV1): string[] {
  const changed: string[] = [];
  const changedCols = new Set<string>();
  const allCols = new Set([...prev.cols, ...next.cols]);
  for (const colId of allCols) {
    if (JSON.stringify(prev.colMeta[colId] ?? null) !== JSON.stringify(next.colMeta[colId] ?? null)) {
      changedCols.add(colId);
    }
  }
  const allKeys = new Set([...Object.keys(prev.cells), ...Object.keys(next.cells)]);
  for (const key of allKeys) {
    if (prev.cells[key] !== next.cells[key]) {
      changed.push(key);
      continue;
    }
    if (changedCols.size > 0) {
      const sep = key.indexOf(':');
      if (sep > 0 && changedCols.has(key.slice(sep + 1))) changed.push(key);
    }
  }
  return changed;
}

export type CompareVersionsResult = {
  changes: BlockChange[];
  sheetDiff?: SheetSnapshotDiff;
};

export async function compareVersionsDetailed(i: {
  orgId: string; documentId: string; fromVersionId: string; toVersionId: string | 'current'; agentsOnly: boolean; signal?: AbortSignal;
}): Promise<CompareVersionsResult> {
  // One repeatable-read snapshot for the ends, the count, every page and the current content: a version deleted
  // meanwhile (history thinning, S5) is still there for this read, so a page's cursor and the ends stay valid.
  // A spreadsheet's values are compared after the read, so a long calculation holds no connection.
  const compared = await db.transaction(async (tx): Promise<CompareVersionsResult | (() => Promise<CompareVersionsResult>)> => {
    const [docKindRow] = await tx.select({ kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId))).limit(1);
    const isSpreadsheet = docKindRow?.kind === 'spreadsheet';

    const toCurrent = i.toVersionId === 'current';
    const wanted = toCurrent ? [i.fromVersionId] : [i.fromVersionId, i.toVersionId];
    const ofDocument = and(eq(documentVersions.org_id, i.orgId), eq(documentVersions.document_id, i.documentId));
    // Oldest first, so two versions given newest first are compared oldest first.
    const ends: VersionEnd[] = await tx.select({ id: documentVersions.id, content_removed_at: documentVersions.content_removed_at })
      .from(documentVersions).where(and(ofDocument, inArray(documentVersions.id, wanted)))
      .orderBy(asc(documentVersions.created_at), asc(documentVersions.id));
    const from = ends.find((e) => e.id === i.fromVersionId);
    const to = toCurrent ? null : ends.find((e) => e.id === i.toVersionId);
    if (!from || to === undefined) throw versionNotFound();
    if (from.content_removed_at || to?.content_removed_at) throw contentRemoved();
    if (to && to.id === from.id) return { changes: [] };
    const [start, end] = to ? [ends[0]!, ends[1]!] : [from, null];

    const afterStart = sql`${position} > ${positionOf(i.orgId, i.documentId, start.id)}`;
    const upToEnd = end ? sql`${position} <= ${positionOf(i.orgId, i.documentId, end.id)}` : undefined;
    const [counted] = await tx.select({ n: sql<number>`count(*)::int` }).from(documentVersions).where(and(ofDocument, afterStart, upToEnd));
    if ((counted?.n ?? 0) > COMPARE_MAX_VERSIONS) {
      throw new DocumentRefusal(400, 'COMPARE_RANGE_TOO_LARGE', 'Those versions are too far apart to compare. Pick two closer together.');
    }

    const [startRow] = await tx.select({ content_json: documentVersions.content_json }).from(documentVersions)
      .where(and(ofDocument, eq(documentVersions.id, start.id))).limit(1);
    if (!startRow) throw versionNotFound();
    const startJson = startRow.content_json as JSONContent;

    if (isSpreadsheet) {
      const startSheet = extractSheetSnapshot(startJson);
      if (!startSheet) return { changes: [] };

      const sheetCredits = new Map<string, Credit[]>();
      const addSheetCredit = (key: string, c: Credit) => {
        const list = sheetCredits.get(key);
        if (list) list.push(c);
        else sheetCredits.set(key, [c]);
      };

      let prevSnap: SheetSnapshotV1 = startSheet;
      let endSheet: SheetSnapshotV1 | null = null;
      let cursor: string | null = null;
      let pages = 0;
      for (;;) {
        const after: SQL = cursor ? sql`${position} > ${positionOf(i.orgId, i.documentId, cursor)}` : afterStart;
        const page: PageVersion[] = await tx.select({
          id: documentVersions.id, kind: documentVersions.kind, created_by: documentVersions.created_by, agent_user_id: documentVersions.agent_user_id,
          content_removed_at: documentVersions.content_removed_at, content_json: documentVersions.content_json,
        }).from(documentVersions).where(and(ofDocument, after, upToEnd))
          .orderBy(asc(documentVersions.created_at), asc(documentVersions.id)).limit(COMPARE_PAGE);
        for (const version of page) {
          if (version.content_removed_at) continue;
          const nextSnap = extractSheetSnapshot(version.content_json);
          if (!nextSnap) continue;
          for (const key of changedSheetKeysBetween(prevSnap, nextSnap)) {
            addSheetCredit(key, {
              user_id: version.created_by,
              agent_user_id: version.agent_user_id,
              version_id: version.id,
              kind: version.kind,
            });
          }
          prevSnap = nextSnap;
          if (end && version.id === end.id) endSheet = nextSnap;
        }
        await comparePageHook?.(pages);
        pages += 1;
        if (page.length < COMPARE_PAGE) break;
        cursor = page[page.length - 1]!.id;
      }

      if (!end) {
        const currentEnv = await currentDocumentJson(i.orgId, i.documentId, tx);
        endSheet = extractSheetSnapshot(currentEnv);
      }
      if (!endSheet) throw versionNotFound();

      const lastSheet = endSheet;
      const timeZone = await getOrgTimezone(i.orgId, tx);
      return async () => {
        const valuesOf = (sheet: SheetSnapshotV1) => finishedValues(sheet, evaluateSheet(sheet, { timeZone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs }), timeZone, i.signal);
        const fullDiff = diffSheetSnapshots(startSheet, lastSheet, {
          fromComputed: await valuesOf(startSheet),
          toComputed: await valuesOf(lastSheet),
          ...(i.agentsOnly
            ? { filterCellKey: (key: string) => (sheetCredits.get(key)?.some((c) => c.kind === 'agent') ?? false) }
            : {}),
        });
        const changes: BlockChange[] = [];
        for (const cell of fullDiff.cellChanges) {
          const all = sheetCredits.get(cell.cellKey) ?? [];
          const credited = i.agentsOnly ? all.filter((c) => c.kind === 'agent') : all;
          if (i.agentsOnly && credited.length === 0) continue;
          changes.push({
            block_id: cell.cellKey,
            change: cell.change,
            ...(cell.change !== 'added' ? { before_text: `${cell.cellRef}: ${cell.beforeDisplay}` } : {}),
            ...(cell.change !== 'removed' ? { after_text: `${cell.cellRef}: ${cell.afterDisplay}` } : {}),
            credited,
          });
        }
        return { changes, sheetDiff: fullDiff };
      };
    }

    const credits = new Map<string, Credit[]>();
    const credit = (key: string, c: Credit) => {
      const list = credits.get(key);
      if (list) list.push(c);
      else credits.set(key, [c]);
    };
    const hashesOf = hashesFromLast();
    const startBlocks = keyedBlocks(startJson, hashesOf);
    let previous = light(startBlocks);
    let endBlocks: DocumentBlock[] | null = null;
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const after: SQL = cursor ? sql`${position} > ${positionOf(i.orgId, i.documentId, cursor)}` : afterStart;
      const page: PageVersion[] = await tx.select({
        id: documentVersions.id, kind: documentVersions.kind, created_by: documentVersions.created_by, agent_user_id: documentVersions.agent_user_id,
        content_removed_at: documentVersions.content_removed_at, content_json: documentVersions.content_json,
      }).from(documentVersions).where(and(ofDocument, after, upToEnd))
        .orderBy(asc(documentVersions.created_at), asc(documentVersions.id)).limit(COMPARE_PAGE);
      for (const version of page) {
        if (version.content_removed_at) continue;
        const blocks = keyedBlocks(version.content_json as JSONContent, hashesOf);
        const next = light(blocks);
        for (const key of stepKeys(previous, next)) {
          credit(key, { user_id: version.created_by, agent_user_id: version.agent_user_id, version_id: version.id, kind: version.kind });
        }
        previous = next;
        if (end && version.id === end.id) endBlocks = blocks;
      }
      await comparePageHook?.(pages);
      pages += 1;
      if (page.length < COMPARE_PAGE) break;
      cursor = page[page.length - 1]!.id;
    }

    if (!end) {
      endBlocks = keyedBlocks(await currentDocumentJson(i.orgId, i.documentId, tx), hashesOf);
      const changedSince = stepKeys(previous, endBlocks);
      if (changedSince.length > 0) {
        const written = await tx.select({
          block_id: documentBlockAuthors.block_id, user_id: documentBlockAuthors.last_user_id, agent_user_id: documentBlockAuthors.last_agent_id,
        }).from(documentBlockAuthors).where(and(
          eq(documentBlockAuthors.org_id, i.orgId), eq(documentBlockAuthors.document_id, i.documentId), inArray(documentBlockAuthors.block_id, changedSince),
        ));
        for (const row of written) {
          credit(row.block_id, { user_id: row.user_id, agent_user_id: row.agent_user_id, version_id: 'current', kind: row.agent_user_id ? 'agent' : 'auto' });
        }
      }
    }
    if (!endBlocks) throw versionNotFound();

    const changes: BlockChange[] = [];
    for (const change of diffBlocks(startBlocks, endBlocks)) {
      const all = credits.get(change.block_id) ?? [];
      const credited = i.agentsOnly ? all.filter((c) => c.kind === 'agent') : all;
      if (i.agentsOnly && credited.length === 0) continue;
      changes.push({ ...change, credited });
    }
    return { changes };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  return typeof compared === 'function' ? compared() : compared;
}

export async function compareVersions(i: {
  orgId: string; documentId: string; fromVersionId: string; toVersionId: string | 'current'; agentsOnly: boolean;
}): Promise<BlockChange[]> {
  return (await compareVersionsDetailed(i)).changes;
}
