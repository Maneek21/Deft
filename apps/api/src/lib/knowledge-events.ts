// What a chat's room hears when Knowledge changes (170): which page, which
// chat and which message it came from, and nothing of the page itself.
//
// The notice never carries a title, slug, content or author: each listener
// reads again through the endpoints that check what that person may open (the
// Knowledge panel's list, the green dot's sources). And it goes to the room
// only when the room may read the page (a workspace page that came out of
// that room, or a page of that room). Once a workspace page also holds text of
// another room, the guests in the room no longer read it and only its members
// hear of it. A private page made from a message, or another room's page, is told
// to its author alone, and only when the author may open the page and read
// the chat the notice names; otherwise nobody hears of it, not even its id.
// Every 'knowledge:*' event is sent through emitKnowledgeChange.

export type KnowledgeChangeEvent = 'knowledge:created' | 'knowledge:updated' | 'knowledge:deleted';

export type KnowledgeChangeNotice = { id: string; space_id: string; source_message_id: string | null };

/** What the sender knows of the page: the stored row, as the emitters hold it. */
export type KnowledgeChangePage = {
  id: string;
  org_id?: string | null;
  scope?: string | null;
  space_id?: string | null;
  origin_space_id?: string | null;
  user_id?: string | null;
  agent_employee_id?: string | null;
};

/** The notice for one page, built field by field: whatever else `page` holds stays out. */
export function knowledgeChangeNotice(page: { id: string }, spaceId: string, sourceMessageId?: string | null): KnowledgeChangeNotice {
  return { id: page.id, space_id: spaceId, source_message_id: sourceMessageId ?? null };
}

/**
 * Who may hear about `page` from the chat `spaceId`: the chat's room when
 * everyone in it may read the page through it (wiki-visibility.ts); otherwise
 * the page's author, as a candidate still to be checked (deliverKnowledgeChange);
 * otherwise nobody (null). A page whose reach the sender does not know is told
 * to nobody. (The senders are Save to Knowledge, memory extraction and the MCP
 * wiki tool; none makes a routed email or app copy.)
 */
export function knowledgeChangeAudience(page: KnowledgeChangePage, spaceId: string): string | { author: string; org: string } | null {
  const readThroughRoom = page.scope === 'space'
    || (page.scope === 'user' && !page.user_id && !page.agent_employee_id);
  // A guest in the room reads a workspace page only when it came out of one of
  // their own rooms (orgWikiPageReadableSql), so the room hears only of those
  // that came out of it; any other room's guests learn not even the page's id.
  // Whether the guests of this room still read it is asked when it is sent.
  const fromThisRoom = page.space_id === spaceId || page.origin_space_id === spaceId;
  if ((page.scope === 'org' && fromThisRoom) || (readThroughRoom && page.space_id === spaceId)) return `space:${spaceId}`;
  if (page.org_id && page.user_id && page.scope) return { author: page.user_id, org: page.org_id };
  return null;
}

export type KnowledgeChangeDeps = {
  /** Whether `userId` may open the page and read the chat `spaceId`, now. */
  authorMayHear: (pageId: string, orgId: string, userId: string, spaceId: string) => Promise<boolean>;
  /** Whether the guests in the chat `spaceId` may read this workspace page: all its text is from there. */
  guestsMayHear: (pageId: string, spaceId: string) => Promise<boolean>;
  /** `membersOf`: only to those in the room `to` who are members of this workspace, not to its guests. */
  send: (to: string, event: KnowledgeChangeEvent, notice: KnowledgeChangeNotice, membersOf?: string) => void;
};

/**
 * Sends the notice to whoever may hear it (knowledgeChangeAudience), checking an author first. Never rejects: the
 * senders call it without waiting, and an unhandled rejection stops the API. On any failure nothing is sent and the
 * warning names no page, person, room or error text.
 */
export async function deliverKnowledgeChange(event: KnowledgeChangeEvent, spaceId: string | null | undefined, page: KnowledgeChangePage, sourceMessageId: string | null | undefined, deps: KnowledgeChangeDeps): Promise<void> {
  try {
    if (!spaceId) return;
    const audience = knowledgeChangeAudience(page, spaceId);
    if (!audience) return;
    let to = typeof audience === 'string' ? audience : null;
    if (typeof audience === 'object') {
      if (!(await deps.authorMayHear(page.id, audience.org, audience.author, spaceId))) return;
      to = `org-user:${audience.org}:${audience.author}`;
    }
    if (!to) return;
    const notice = knowledgeChangeNotice(page, spaceId, sourceMessageId);
    if (typeof audience === 'string' && page.scope === 'org' && !(await deps.guestsMayHear(page.id, spaceId))) {
      if (page.org_id) deps.send(to, event, notice, page.org_id);
      return;
    }
    deps.send(to, event, notice);
  } catch {
    console.warn('[knowledge-events] a Knowledge notice was not sent: the check or the send failed');
  }
}

// Loaded when first needed, as the MCP tools load the socket server, so this file adds no import cycle and needs no
// database until an author is checked.
async function authorMayHear(pageId: string, orgId: string, userId: string, spaceId: string): Promise<boolean> {
  const [{ and, eq }, { wikiPages }, { db }, { visibleWikiPageCondition }, { canReadSpace }] = await Promise.all([
    import('drizzle-orm'), import('@deft/db/schema'), import('./db.js'), import('./wiki-visibility.js'), import('./space-membership.js'),
  ]);
  const [open] = await db.select({ id: wikiPages.id }).from(wikiPages)
    .where(and(eq(wikiPages.id, pageId), eq(wikiPages.org_id, orgId), visibleWikiPageCondition(userId, orgId)))
    .limit(1);
  return Boolean(open) && await canReadSpace(spaceId, userId, orgId);
}

async function guestsMayHear(pageId: string, spaceId: string): Promise<boolean> {
  const [{ and, eq }, { wikiPages }, { db }, { orgWikiPageTakesRoomTextSql }] = await Promise.all([
    import('drizzle-orm'), import('@deft/db/schema'), import('./db.js'), import('./wiki-visibility.js'),
  ]);
  const [page] = await db.select({ id: wikiPages.id }).from(wikiPages)
    .where(and(eq(wikiPages.id, pageId), orgWikiPageTakesRoomTextSql(spaceId))).limit(1);
  return Boolean(page);
}

/** Tells whoever may hear (knowledgeChangeAudience) that the page changed. No room, no server: nothing is sent. */
export async function emitKnowledgeChange(event: KnowledgeChangeEvent, spaceId: string | null | undefined, page: KnowledgeChangePage, sourceMessageId?: string | null): Promise<void> {
  const io = await import('../socket.js').then(({ getIO }) => getIO(), () => null);
  if (!io) return;
  await deliverKnowledgeChange(event, spaceId, page, sourceMessageId, {
    authorMayHear,
    guestsMayHear,
    send: (to, name, notice, membersOf) => {
      const { rooms } = io.sockets.adapter;
      const members = membersOf ? rooms.get(`org-members:${membersOf}`) : undefined;
      const guests = membersOf ? [...rooms.get(to) ?? []].filter((socket) => !members?.has(socket)) : [];
      io.to(to).except(guests).emit(name, notice);
    },
  });
}
