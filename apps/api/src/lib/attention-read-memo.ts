import { sql } from 'drizzle-orm';
import { attentionRuleSettings } from './attention.js';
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
 * On one primary's history, two equal snapshots see exactly the same
 * committed transactions. The snapshot is the oldest running transaction
 * (xmin), one past the highest completed transaction id (xmax) and the
 * transactions in progress below it (xip). A transaction that changes a row
 * takes an id; when it commits it either moves xmax (it was the highest
 * completed) or leaves the in-progress list (it was listed there), and
 * neither comes back. Starting a writer alone can leave the text unchanged,
 * which is fine: nothing it wrote is visible until it commits. So while the
 * snapshot is unchanged, every row the rule reads is as it was: the person's
 * items and every input of their visibility (rooms and their members,
 * messages, roles, tasks and projects, drives, documents and their shares,
 * access requests, mentions, approvals and their reviewers, wiki pages). Any
 * committed write anywhere, through the API, a worker, a script or psql, ends
 * every entry at the next read.
 *
 * A standby (a server in recovery) does not list its in-progress transactions
 * in that text, so equal text there proves nothing: a snapshot read during
 * recovery is no state at all (null). It is never found and never kept, and
 * the back-fill always runs.
 *
 * The rule reads no clock (attention-read-memo-db.test.ts checks its SQL),
 * so time alone changes nothing it answers. Its only inputs outside the
 * database are the settings in attentionRuleSettings (lib/attention.ts), so
 * each entry is also kept with those settings (`attentionRuleKey`), sampled
 * where the answer is read, and used only while they are the same.
 *
 * The memo is in-process (the app runs as one instance), bounded
 * (`ATTENTION_READ_MEMO_MAX_ENTRIES`, least recently used first out) and keyed by workspace and
 * person.
 */

export type AttentionLaneCounts = {
  readonly needs_you: { readonly count: number; readonly unseen: number };
  readonly updates: { readonly count: number; readonly unseen: number };
};

/** What an entry is kept with (attentionReadState); null is no state: never found, never kept. */
export type AttentionReadState = string | null;

type Entry = {
  /** The rule's settings and the snapshot the counts were read on (inside their own read-only transaction). */
  countsState?: string;
  counts?: AttentionLaneCounts;
  /** The rule's settings and a snapshot on which a whole back-fill ran and nothing committed meanwhile, so it changed nothing. */
  quietBackfillState?: string;
};

export const ATTENTION_READ_MEMO_MAX_ENTRIES = 2_000;

const entries = new Map<string, Entry>();
const stats = { countHits: 0, countReads: 0, backfillSkips: 0, backfillRuns: 0 };

type SnapshotReader = { execute: typeof db.execute };

/**
 * The database's current snapshot as text (`xmin:xmax:xip,...`); inside a
 * REPEATABLE READ transaction, its snapshot. Null while the database is in
 * recovery (a standby), read in the same statement.
 */
export async function currentDatabaseSnapshot(executor: SnapshotReader = db): Promise<string | null> {
  const result = await executor.execute(sql`SELECT pg_current_snapshot()::text AS snapshot, pg_is_in_recovery() AS recovery`);
  const [row] = (result as unknown as { rows: Array<{ snapshot: string; recovery: boolean }> }).rows;
  if (!row?.snapshot) throw new Error('No database snapshot');
  return row.recovery === false ? row.snapshot : null;
}

/** The rule's settings outside the database (attentionRuleSettings), as one value. */
export function attentionRuleKey(): string {
  const settings = attentionRuleSettings();
  return `sheets=${settings.sheets ? 1 : 0}`;
}

/**
 * What a memo entry is kept with: the rule's settings (`ruleKey`, sampled by
 * the caller) and the database's current snapshot (inside a REPEATABLE READ
 * transaction, its snapshot). Null in recovery.
 */
export async function attentionReadState(ruleKey: string, executor: SnapshotReader = db): Promise<AttentionReadState> {
  const snapshot = await currentDatabaseSnapshot(executor);
  return snapshot === null ? null : `${ruleKey} ${snapshot}`;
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

/** The counts kept with `state` (attentionReadState), when the memo holds counts kept with exactly that state. */
export function memoizedAttentionCounts(orgId: string, userId: string, state: AttentionReadState): AttentionLaneCounts | null {
  if (state === null) return null;
  const entry = read(orgId, userId);
  if (entry?.counts && entry.countsState === state) {
    stats.countHits += 1;
    return entry.counts;
  }
  return null;
}

/** Keeps `counts` (frozen, so no reader can change the kept answer) with `state`; nothing is kept without a state. */
export function rememberAttentionCounts(orgId: string, userId: string, state: AttentionReadState, counts: AttentionLaneCounts) {
  stats.countReads += 1;
  if (state === null) return;
  const kept: AttentionLaneCounts = Object.freeze({
    needs_you: Object.freeze({ ...counts.needs_you }),
    updates: Object.freeze({ ...counts.updates }),
  });
  write(orgId, userId, { countsState: state, counts: kept });
}

/** Whether a whole back-fill already ran on `state` (attentionReadState) and changed nothing. */
export function backfillQuietAt(orgId: string, userId: string, state: AttentionReadState): boolean {
  const quiet = state !== null && read(orgId, userId)?.quietBackfillState === state;
  if (quiet) stats.backfillSkips += 1;
  else stats.backfillRuns += 1;
  return quiet;
}

export function rememberQuietBackfill(orgId: string, userId: string, state: AttentionReadState) {
  if (state === null) return;
  write(orgId, userId, { quietBackfillState: state });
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
