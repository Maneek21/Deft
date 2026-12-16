import { sql } from 'drizzle-orm';
import { db } from './db.js';

/**
 * The Inbox list's per-person memo (routes/attention.ts GET /): two answers
 * that depend only on what the database holds, each kept with the database
 * snapshot it was read on (`pg_current_snapshot()`), and used again only
 * while the database's current snapshot is that same snapshot.
 *
 * - The open counts per lane, under the Inbox rule (visibleAttentionCondition).
 * - "The back-fill has nothing to do" (ensureAttentionBackfillForUser).
 *
 * Two equal snapshots see exactly the same committed transactions: none that
 * writes has started or ended in between, in this process or any other (a
 * transaction that changes a row takes a transaction id, which moves the
 * snapshot's upper bound; one that ends leaves its in-progress list). So
 * while the snapshot is unchanged, every row the rule reads is as it was:
 * the person's items and every input of their visibility (rooms and their
 * members, messages, roles, tasks and projects, drives, documents and their
 * shares, access requests, mentions, approvals and their reviewers, wiki
 * pages). Any committed write anywhere, through the API, a worker, a script
 * or psql, ends every entry at the next read. The rule reads no clock
 * (attention-read-memo-db.test.ts checks its SQL), so time alone changes
 * nothing it answers.
 *
 * The memo is in-process (the app runs as one instance), bounded
 * (`MAX_ENTRIES`, least recently used first out) and keyed by workspace and
 * person.
 */

export type AttentionLaneCounts = {
  needs_you: { count: number; unseen: number };
  updates: { count: number; unseen: number };
};

type Entry = {
  /** The snapshot the counts were read on (inside their own read-only transaction). */
  countsSnapshot?: string;
  counts?: AttentionLaneCounts;
  /** A snapshot on which a whole back-fill ran and nothing committed meanwhile, so it changed nothing. */
  quietBackfillSnapshot?: string;
};

export const ATTENTION_READ_MEMO_MAX_ENTRIES = 2_000;

const entries = new Map<string, Entry>();
const stats = { countHits: 0, countReads: 0, backfillSkips: 0, backfillRuns: 0 };

type SnapshotReader = { execute: typeof db.execute };

/** The database's current snapshot as text (`xmin:xmax:xip,...`); inside a REPEATABLE READ transaction, its snapshot. */
export async function currentDatabaseSnapshot(executor: SnapshotReader = db): Promise<string> {
  const result = await executor.execute(sql`SELECT pg_current_snapshot()::text AS snapshot`);
  const [row] = (result as unknown as { rows: Array<{ snapshot: string }> }).rows;
  if (!row?.snapshot) throw new Error('No database snapshot');
  return row.snapshot;
}

const keyOf = (orgId: string, userId: string) => `${orgId}\u0000${userId}`;

function read(orgId: string, userId: string): Entry | undefined {
  const key = keyOf(orgId, userId);
  const entry = entries.get(key);
  if (entry) {
    // Most recently used last, so the first key is the one to evict.
    entries.delete(key);
    entries.set(key, entry);
  }
  return entry;
}

function write(orgId: string, userId: string, change: Partial<Entry>) {
  const key = keyOf(orgId, userId);
  const entry = { ...entries.get(key), ...change };
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > ATTENTION_READ_MEMO_MAX_ENTRIES) entries.delete(entries.keys().next().value!);
}

/** The counts read on `snapshot`, when the memo holds counts read on exactly that snapshot. */
export function memoizedAttentionCounts(orgId: string, userId: string, snapshot: string): AttentionLaneCounts | null {
  const entry = read(orgId, userId);
  if (entry?.counts && entry.countsSnapshot === snapshot) {
    stats.countHits += 1;
    return entry.counts;
  }
  return null;
}

export function rememberAttentionCounts(orgId: string, userId: string, snapshot: string, counts: AttentionLaneCounts) {
  stats.countReads += 1;
  write(orgId, userId, { countsSnapshot: snapshot, counts });
}

/** Whether a whole back-fill already ran on `snapshot` and changed nothing. */
export function backfillQuietAt(orgId: string, userId: string, snapshot: string): boolean {
  const quiet = read(orgId, userId)?.quietBackfillSnapshot === snapshot;
  if (quiet) stats.backfillSkips += 1;
  else stats.backfillRuns += 1;
  return quiet;
}

export function rememberQuietBackfill(orgId: string, userId: string, snapshot: string) {
  write(orgId, userId, { quietBackfillSnapshot: snapshot });
}

/** For tests: what the memo served and read since the last reset. */
export function attentionReadMemoStats() {
  return { ...stats, entries: entries.size };
}

/** For tests: forget every entry and zero the counters. */
export function resetAttentionReadMemo() {
  entries.clear();
  stats.countHits = 0;
  stats.countReads = 0;
  stats.backfillSkips = 0;
  stats.backfillRuns = 0;
}
