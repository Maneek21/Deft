// Durable document notices (owner review (a), after Connected Documents A5's
// expired-suggestion notice, lib/document-suggestions.ts).
//
// A write that tells people about itself (a comment, a reply, a comment's
// edit, an agent comment's publication, a request for access, a decline)
// queues one `document-notice` job in its own transaction, so the job exists
// exactly when the write committed. The job carries ids only: never a
// comment's text, a quote or a document's title.
//
// The job writes each notice in its own transaction, under an advisory lock
// on that notice's key (writeNoticeOnce): a second delivery of the job, or one
// running alongside, waits, then finds the notice stored and writes nothing.
// Before writing, the delivery checks everything again for its recipient (the
// caller's `write`), and writes nothing when a check fails. A failure throws,
// so the queue runs the job again. Each stored notice is then projected to
// attention, and the new ones get their live event (finishNotices).
import { sql } from 'drizzle-orm';
import type { notifications } from '@deft/db/schema';
import { syncNotificationToAttention } from './attention.js';
import { db } from './db.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { enqueue, QUEUE_NAMES } from './queues.js';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Notification = typeof notifications.$inferSelect;

/** The job's name (workers/index.ts, workers/handlers/document-notice.ts). */
export const DOCUMENT_NOTICE_JOB = 'document-notice';

/** The ids a comment's notices need (lib/document-comments.ts). */
export type CommentNoticeJob = {
  kind: 'comment'; orgId: string; documentId: string; commentId: string; replyId: string | null; actorId: string;
  /** The people the write mentions (newly, for an edit), worked out at write time. */
  mentioned: string[];
  /** The thread's people and the document's creator, worked out at write time; none for an edit. */
  commenters: string[];
};
/** The ids a request's reviewer notices need (lib/document-access-requests.ts). */
export type AccessRequestNoticeJob = { kind: 'access_request'; orgId: string; documentId: string; requestId: string; requesterId: string };
/** The ids a decline's notice needs (lib/document-access-requests.ts). */
export type DeclineNoticeJob = { kind: 'access_request_declined'; orgId: string; requestId: string; requesterId: string };
export type DocumentNoticeJob = CommentNoticeJob | AccessRequestNoticeJob | DeclineNoticeJob;

/** Queues `job` in the write's transaction `tx`, once per `key` (the queue's dedupe key). */
export async function enqueueDocumentNoticeInTx(tx: Tx, job: DocumentNoticeJob, key: string): Promise<void> {
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, DOCUMENT_NOTICE_JOB, job as unknown as Record<string, unknown>, {
    orgId: job.orgId, dedupeKey: `${DOCUMENT_NOTICE_JOB}:${job.orgId}:${key}`, executor: tx,
  });
}

/** One notice the delivery found or wrote: `fresh` when this delivery wrote it. */
export type WrittenNotice = { row: Notification; fresh: boolean };

/**
 * One notice, at most once: in its own transaction, under an advisory lock
 * on `key`. `find` returns the notice already stored, if any; otherwise
 * `write` checks everything again and writes it on the transaction it is
 * given (createNotificationIfAllowed with that executor), or returns null to
 * write nothing. Throws on a failure, rolling the write back.
 */
export async function writeNoticeOnce(
  key: string,
  find: (tx: Tx) => Promise<Notification | null>,
  write: (tx: Tx) => Promise<Notification | null>,
): Promise<WrittenNotice | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const stored = await find(tx);
    if (stored) return { row: stored, fresh: false };
    const row = await write(tx);
    return row ? { row, fresh: true } : null;
  });
}

const NOTICE_CONCURRENCY = 4;

async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index]!, index);
    }
  }));
}

/**
 * Delivers each of `items` with `deliver` (a writeNoticeOnce), going on past
 * a failure so one recipient never stops the rest; then finishes what was
 * written, and throws the first failure, so the queue runs the job again.
 */
export async function deliverNotices<T>(items: readonly T[], deliver: (item: T) => Promise<WrittenNotice | null>): Promise<void> {
  const results: Array<WrittenNotice | null> = new Array(items.length).fill(null);
  const failures: Array<{ index: number; error: unknown }> = [];
  await runBounded(items, NOTICE_CONCURRENCY, async (item, index) => {
    try {
      results[index] = await deliver(item);
    } catch (error) {
      failures.push({ index, error });
    }
  });
  const written = results.filter((notice): notice is WrittenNotice => notice !== null);
  await finishNotices(written);
  if (failures.length > 0) {
    failures.sort((a, b) => a.index - b.index);
    throw failures[0]!.error;
  }
}

/**
 * After the notices' commits: each is projected to attention (safe to repeat:
 * the projection keeps one event per notification), and the new ones get
 * their live event. One stored before and read since is left alone: its entry
 * and that event may be gone, a year after it was closed (attention-maintenance.ts),
 * and it would be raised as new. Throws on a failure, so the queue runs the job again.
 */
export async function finishNotices(written: ReadonlyArray<WrittenNotice>): Promise<void> {
  const toSync = written.filter((notice) => notice.fresh || !notice.row.is_read);
  await runBounded(toSync, NOTICE_CONCURRENCY, async (notice) => {
    await syncNotificationToAttention(notice.row);
  });
  const fresh = written.filter((notice) => notice.fresh).map((notice) => notice.row);
  if (fresh.length > 0) await emitVisibleNotifications(fresh.map((row) => ({ id: row.id, org_id: row.org_id, user_id: row.user_id })));
}
