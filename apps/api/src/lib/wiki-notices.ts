import { createHash } from 'node:crypto';
import { and, eq, gt, ne } from 'drizzle-orm';
import { orgMembers, wikiPages } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { createNotificationsIfAllowed } from './notification-policy.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';

type WikiChange = { orgId: string; actorId: string; title: string; body: string; slug: string; pageId: string; /** One notice for each person under this name, however often it is written. */ once?: string };

/** Notify current wiki readers (except the actor), using the GET/list rule. */
export async function writeWikiNotices({ orgId, actorId, title, body, slug, pageId, once }: WikiChange, executor: Pick<CoreDatabaseTransaction, 'select' | 'insert' | 'execute'>) {
  const batchSize = 500;
  let cursor: string | undefined;
  for (;;) {
    const members = await executor.select({ user_id: orgMembers.user_id, scope: wikiPages.scope, space_id: wikiPages.space_id })
      .from(orgMembers)
      .innerJoin(wikiPages, and(eq(wikiPages.id, pageId), eq(wikiPages.org_id, orgId)))
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), ne(orgMembers.user_id, actorId),
        cursor === undefined ? undefined : gt(orgMembers.user_id, cursor),
        eq(wikiPages.is_deleted, false), visibleWikiPageCondition(orgMembers.user_id, orgId)))
      .orderBy(orgMembers.user_id).limit(batchSize);
    const page = members[0];
    if (!page) return;
    // Knowledge mentions use the chat preference too. Ordinary updates also respect room mute and mentions-only.
    await createNotificationsIfAllowed(members.map(({ user_id }) => ({
      ...(once && { id: noticeId(once, user_id) }),
      org_id: orgId, user_id, type: 'wiki_update' as const, title, body,
      link: `/knowledge?slug=${slug}`, metadata: { wiki_page_id: pageId },
    })), { channel: 'chat', spaceId: page.scope === 'space' ? page.space_id : null, onConflictDoNothing: Boolean(once) }, executor);
    if (members.length < batchSize) return;
    cursor = members[members.length - 1]!.user_id;
  }
}

function noticeId(once: string, userId: string): string {
  const hex = createHash('sha256').update(`${once}:${userId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** What is said of a page that somebody made. */
export const newWikiPageNotices = (orgId: string, actorId: string, page: { id: string; slug: string; title: string; type: string }): WikiChange => ({
  orgId, actorId, pageId: page.id, slug: page.slug, title: `New wiki page: ${page.title}`, body: `A new ${page.type} page was created`,
  once: `wiki-page-new:${page.id}`,
});

export const WIKI_PAGE_NOTICES_JOB = 'wiki-page-notices';
type NewWikiPageJob = { orgId: string; actorId: string; pageId: string };

/** Leaves the notices about a new page to the job queue, in the transaction that makes the page. */
export async function queueNewWikiPageNotices(tx: CoreDatabaseTransaction, job: NewWikiPageJob): Promise<void> {
  await enqueue(QUEUE_NAMES.AGENT_JOBS, WIKI_PAGE_NOTICES_JOB, job, { dedupeKey: `${WIKI_PAGE_NOTICES_JOB}:${job.pageId}`, maxAttempts: 5, executor: tx });
}

/** Tells those who may read the page now. All of them or, to be tried again, none. */
export async function deliverNewWikiPageNotices({ orgId, actorId, pageId }: NewWikiPageJob): Promise<void> {
  const [page] = await db.select({ id: wikiPages.id, slug: wikiPages.slug, title: wikiPages.title, type: wikiPages.type }).from(wikiPages)
    .where(and(eq(wikiPages.id, pageId), eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false))).limit(1);
  if (page) await db.transaction((tx) => writeWikiNotices(newWikiPageNotices(orgId, actorId, page), tx));
}
