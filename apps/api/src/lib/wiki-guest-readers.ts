// Whose guests a waiting change to a page of the whole workspace concerns, for
// its approval card: a guest reads such a page through the room it came from,
// and only while all its text is from their own rooms (wiki-visibility.ts).
import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentActions, agentChannelEvents, messages, wikiPages } from '@deft/db/schema';
import { db } from './db.js';
import { askedPlace, placesOfAction, requestOfAction, textRoom } from './mcp-tools/request-space.js';
import type { RequestPlace } from './mcp-tools/types.js';
import { toPlainText } from './plain-text.js';
import { readFrozenTarget } from './wiki-proposal-target.js';
import { orgWikiPageTakesRoomTextSql } from './wiki-visibility.js';

type WaitingAction = { id: string; action: string; params: unknown; before_state: unknown };
/** `reads`: guests of the room read the page after the change. False: they read it now, and the change ends that. */
export type GuestReaders = { space_id: string; reads: boolean };

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
type PageText = { title: string; content: string; summary: string | null; tags: string[] | null };

/** Whether the change brings text the page does not have, as its writer counts it for the page's log. */
function bringsText(action: string, written: Record<string, unknown>, page: PageText): boolean {
  const patch = action === 'wiki_update';
  const title = patch && typeof written.title === 'string' ? toPlainText(written.title).slice(0, 160) : written.title;
  const body = action === 'memory_update' ? written.body : written.content;
  const content = patch && typeof body === 'string' ? body.trim() : body;
  // `wiki_write` leaves the field of an empty text as it is.
  const kept = action === 'wiki_write' ? '' : null;
  if (typeof title === 'string' && title !== kept && title !== page.title) return true;
  if (typeof content === 'string' && content !== kept && content !== page.content) return true;
  if (action === 'memory_update') return false;
  if (!patch) return typeof written.summary === 'string' && written.summary !== '' && written.summary !== page.summary;
  if (typeof written.summary === 'string' && (written.summary.trim() || null) !== (page.summary ?? null)) return true;
  if (written.summary === null && page.summary) return true;
  const tags = Array.isArray(written.tags) ? written.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0).map((tag) => tag.trim()).slice(0, 10) : null;
  return (tags !== null && JSON.stringify(tags) !== JSON.stringify(page.tags ?? [])) || Boolean(written.metadata && typeof written.metadata === 'object');
}

export async function guestReadersOfWaiting(orgId: string, actions: readonly WaitingAction[]): Promise<Map<string, GuestReaders>> {
  const found = new Map<string, GuestReaders>();
  const waiting = actions.filter(({ action }) => ['wiki_create', 'wiki_update', 'wiki_write', 'memory_update'].includes(action));
  if (waiting.length === 0) return found;
  const [cited, asked] = await Promise.all([
    roomsOfMessages(orgId, waiting.map((row) => text(record(row.params).source_message_id))),
    placesAskedIn(orgId, waiting.map((row) => row.id)),
  ]);
  for (const row of waiting) {
    const params = record(row.params);
    const patch = record(params.patch);
    const message = cited.get(text(params.source_message_id) ?? '') ?? null;
    // What its writer takes for a source: `wiki_write` only a message, `memory_update` nothing.
    const source = row.action === 'memory_update' ? null : row.action === 'wiki_write' ? message : text(params.source_space_id) ?? message;
    if (row.action === 'wiki_create') {
      const room = source ?? text(params.space_id);
      // Any scope the server does not know is the whole workspace (mcp-tools/wiki-create.ts).
      if (room && params.scope !== 'space' && params.scope !== 'user') found.set(row.id, { space_id: room, reads: true });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- a list rarely holds more than one
    const page = await pageOf(orgId, row, params);
    // A room named in the change says nothing here: a page of the whole workspace is in none (executeWikiUpdate).
    if (!page?.room || (text(patch.scope) ?? page.scope) !== 'org') continue;
    if (!page.only) continue;
    // The same answer as the page's log gets once the change is made: from the source it names and from where it was asked.
    const places = [...(source ? [{ space_id: source }] : []), ...asked.get(row.id) ?? []];
    // eslint-disable-next-line no-await-in-loop -- as above
    const from = bringsText(row.action, row.action === 'wiki_write' ? params : patch, page.text) ? await textRoom(db, orgId, places, page.room) : null;
    found.set(row.id, { space_id: page.room, reads: (from ?? page.room) === page.room });
  }
  if (found.size === 0) return found;
  const guests = new Set((await db.execute<{ space_id: string }>(sql`SELECT DISTINCT seat.space_id FROM space_members seat
    JOIN org_members person ON person.user_id = seat.user_id AND person.org_id = ${orgId} AND person.role = 'guest' AND person.is_active = true
    WHERE seat.space_id = ANY(${sql.param([...found.values()].map((entry) => entry.space_id))}::text[])`)).rows.map((seat) => seat.space_id));
  for (const [id, entry] of found) if (!guests.has(entry.space_id)) found.delete(id);
  return found;
}

/** The page a change waits for, its room, and whether all its text is from there. */
async function pageOf(orgId: string, row: WaitingAction, params: Record<string, unknown>) {
  const frozen = readFrozenTarget(row.before_state);
  const id = frozen?.mode === 'update' ? frozen.page_id : text(record(params._approval_guard).page_id) ?? text(params.page_id);
  const slug = text(params.slug);
  if (!id && (!slug || frozen)) return null;
  const [page] = await db.select({ id: wikiPages.id, scope: wikiPages.scope, space_id: wikiPages.space_id, origin_space_id: wikiPages.origin_space_id,
    title: wikiPages.title, content: wikiPages.content, summary: wikiPages.summary, tags: wikiPages.tags })
    .from(wikiPages).where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), id ? eq(wikiPages.id, id) : eq(wikiPages.slug, slug!))).limit(1);
  if (!page) return null;
  const written: PageText = page;
  const room = page.space_id ?? page.origin_space_id;
  if (!room) return { scope: page.scope, room, only: false, text: written };
  const [only] = await db.select({ id: wikiPages.id }).from(wikiPages).where(and(eq(wikiPages.id, page.id), orgWikiPageTakesRoomTextSql(room))).limit(1);
  return { scope: page.scope, room, only: Boolean(only), text: written };
}

async function roomsOfMessages(orgId: string, ids: Array<string | null>): Promise<Map<string, string>> {
  const wanted = ids.filter((id): id is string => Boolean(id));
  if (wanted.length === 0) return new Map();
  const rows = await db.select({ id: messages.id, space_id: messages.space_id }).from(messages)
    .where(and(eq(messages.org_id, orgId), inArray(messages.id, wanted)));
  return new Map(rows.map((row) => [row.id, row.space_id]));
}

async function placesAskedIn(orgId: string, actionIds: string[]): Promise<Map<string, RequestPlace[]>> {
  const rows = await db.select({ id: agentActions.id, ...askedPlace }).from(agentActions).leftJoin(agentChannelEvents, requestOfAction)
    .where(and(eq(agentActions.org_id, orgId), inArray(agentActions.id, actionIds)));
  return new Map(rows.map(({ id, ...place }) => [id, placesOfAction(place)]));
}
