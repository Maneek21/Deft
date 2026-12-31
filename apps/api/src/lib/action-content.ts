import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentActions, wikiPages } from '@deft/db/schema';
import { reviewsActionSql } from './agent-action-review-gate.js';
import { db } from './db.js';
import { actionContentStateSql } from './module-action-visibility.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';

type Viewer = { id: string; org_id: string; role?: string | null };

/**
 * Which of these actions the viewer is told in full (`actionContentVisibleSql`,
 * module-action-visibility.ts). Asked after the actions were read, in
 * statements of its own: a connection keeps the memory its largest statement
 * took to plan, and one statement with every check takes the sum of them.
 *
 * `reviewed`: the caller read these actions, all of them pending, under the
 * check of the approve and reject routes, so it is not asked again.
 */
export async function contentVisibleActionIds(
  viewer: Viewer, actionIds: readonly string[], options: { reviewed?: boolean } = {},
): Promise<Set<string>> {
  const among = (ids: readonly string[]) => and(eq(agentActions.org_id, viewer.org_id), sql`${agentActions.id} = ANY(${sql.param([...new Set(ids)])}::text[])`);
  if (actionIds.length === 0) return new Set();
  const rows = await db.select({ id: agentActions.id, state: actionContentStateSql(viewer.role ?? undefined, viewer.id, viewer.org_id) })
    .from(agentActions).where(among(actionIds));
  const visible = new Set(rows.filter((row) => row.state === 'told').map((row) => row.id));
  const pending = rows.filter((row) => row.state === 'decides').map((row) => row.id);
  const decides = pending.length === 0 || options.reviewed ? pending
    : (await db.select({ id: agentActions.id }).from(agentActions)
      .where(and(among(pending), eq(agentActions.approval_status, 'pending'), reviewsActionSql(viewer.id)))).map((row) => row.id);
  for (const id of decides) visible.add(id);
  return visible;
}

/** Each action with `content_visible`, for `redactActionContent`. An action the check does not name is held back. */
export async function withContentVisible<T extends { id: string }>(
  viewer: Viewer, rows: readonly T[], options?: { reviewed?: boolean },
): Promise<Array<T & { content_visible: boolean }>> {
  const visible = await contentVisibleActionIds(viewer, rows.map((row) => row.id), options);
  return rows.map((row) => ({ ...row, content_visible: visible.has(row.id) }));
}

/** The finished card links a changed page by its slug, which is given to a person who can open that page. */
export async function withPageLinks<T extends { action: string; result?: unknown }>(viewer: Viewer, rows: T[]): Promise<T[]> {
  const pageOf = (row: T) => (row.action === 'wiki_update' && (row.result as { page_id?: string } | null)?.page_id) || '';
  const ids = rows.map(pageOf).filter(Boolean);
  if (ids.length === 0) return rows;
  const pages = new Map((await db.select({ id: wikiPages.id, slug: wikiPages.slug }).from(wikiPages).where(and(eq(wikiPages.org_id, viewer.org_id),
    inArray(wikiPages.id, ids), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(viewer.id, viewer.org_id)))).map((page) => [page.id, page.slug]));
  return rows.map((row) => (pages.has(pageOf(row)) ? { ...row, result: { ...(row.result as object), slug: pages.get(pageOf(row)) } } : row));
}
