// What a chat's room hears when Knowledge changes (170): which page, which
// chat and which message it came from, and nothing of the page itself.
//
// The notice never carries a title, slug, content or author: each listener
// reads again through the endpoints that check what that person may open (the
// Knowledge panel's list, the green dot's sources). And it goes to the room
// only when the room may read the page (a workspace page, or a page of that
// room): a private page made from a message, or another room's page, tells
// its owner alone, and the room hears nothing, not even its id. Every
// 'knowledge:*' event is sent through emitKnowledgeChange.

export type KnowledgeChangeEvent = 'knowledge:created' | 'knowledge:updated' | 'knowledge:deleted';

export type KnowledgeChangeNotice = { id: string; space_id: string; source_message_id: string | null };

/** What the sender knows of the page: the stored row, as the emitters hold it. */
export type KnowledgeChangePage = {
  id: string;
  org_id?: string | null;
  scope?: string | null;
  space_id?: string | null;
  user_id?: string | null;
  agent_employee_id?: string | null;
};

/** The notice for one page, built field by field: whatever else `page` holds stays out. */
export function knowledgeChangeNotice(page: { id: string }, spaceId: string, sourceMessageId?: string | null): KnowledgeChangeNotice {
  return { id: page.id, space_id: spaceId, source_message_id: sourceMessageId ?? null };
}

/**
 * Who may hear about `page` from the chat `spaceId`: the chat's room when
 * everyone in it may read the page through it (wiki-visibility.ts), otherwise
 * the page's author in this workspace, otherwise nobody (null). A page whose
 * reach the sender does not know is told to nobody. (The senders are Save to
 * Knowledge, memory extraction and the MCP wiki tool; none makes a routed
 * email or app copy.)
 */
export function knowledgeChangeAudience(page: KnowledgeChangePage, spaceId: string): string | null {
  const readThroughRoom = page.scope === 'space'
    || (page.scope === 'user' && !page.user_id && !page.agent_employee_id);
  if (page.scope === 'org' || (readThroughRoom && page.space_id === spaceId)) return `space:${spaceId}`;
  if (page.org_id && page.user_id && page.scope) return `org-user:${page.org_id}:${page.user_id}`;
  return null;
}

/**
 * Tells whoever may hear (knowledgeChangeAudience) that the page changed. No room, no server: nothing is sent.
 * The socket server is loaded when first needed, as the MCP tools load it, so this file adds no import cycle.
 */
export async function emitKnowledgeChange(event: KnowledgeChangeEvent, spaceId: string | null | undefined, page: KnowledgeChangePage, sourceMessageId?: string | null): Promise<void> {
  if (!spaceId) return;
  const audience = knowledgeChangeAudience(page, spaceId);
  if (!audience) return;
  const { getIO } = await import('../socket.js');
  const io = getIO();
  if (!io) return;
  io.to(audience).emit(event, knowledgeChangeNotice(page, spaceId, sourceMessageId));
}
