import { and, eq, inArray, sql } from 'drizzle-orm';
import { messages } from '@deft/db/schema';
import { getIO } from '../socket.js';
import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
import { db } from './db.js';
import { extractUrls, fetchLinkPreview, type LinkPreview } from './link-preview.js';
import { isConversationMessageSql, isNotHiddenMessageSql } from './thread-turns.js';

/**
 * Stores fetched link previews on a message and tells the space. The previews
 * are fetched after the response, so the message may have been deleted in the
 * meantime: then nothing is written and nothing is sent. Returns whether the
 * previews were stored.
 */
export async function storeLinkPreviews(
  io: { to(room: string): { emit(event: string, payload: unknown): unknown } },
  spaceId: string,
  messageId: string,
  previews: LinkPreview[],
): Promise<boolean> {
  // Merged into the metadata already there, in this one statement, so what
  // the message carries (its documents, F13) is kept.
  const stored = await db.update(messages)
    .set({ metadata: sql`(CASE WHEN jsonb_typeof(${messages.metadata}) = 'object' THEN ${messages.metadata} ELSE '{}'::jsonb END)
      || jsonb_build_object('link_previews', ${JSON.stringify(previews)}::jsonb)` })
    .where(and(eq(messages.id, messageId), eq(messages.is_deleted, false)))
    .returning({ id: messages.id });
  if (stored.length === 0) return false;
  io.to(`space:${spaceId}`).emit('message:link_previews', { message_id: messageId, previews });
  return true;
}

// Reply counts and latest_reply_at for a set of message IDs
export async function getReplyStats(messageIds: string[]) {
  if (messageIds.length === 0) return new Map();

  const rows = await db.select({
    parent_id: messages.parent_id,
    count: sql<number>`count(*)::int`,
    latest: sql<string>`to_char(max(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  })
    .from(messages)
    .where(
      and(
        inArray(messages.parent_id, messageIds),
        eq(messages.is_deleted, false),
        isConversationMessageSql(messages.metadata),
        isNotHiddenMessageSql(messages.metadata),
      )
    )
    .groupBy(messages.parent_id);

  const result = new Map<string, { reply_count: number; latest_reply_at: string | null }>();
  for (const row of rows) {
    if (row.parent_id) {
      result.set(row.parent_id, {
        reply_count: row.count,
        latest_reply_at: row.latest,
      });
    }
  }

  return result;
}

/**
 * Shows a chat message a person just posted, from the web or from their own
 * app: the live message with its unread signal, its thread's new counts, and
 * link previews. The people to tell are told by the job queued in the
 * message's own transaction (message-alerts.ts).
 *
 * Call it once, after that transaction has committed, and never for a
 * replayed request.
 */
export async function announceChatMessage(input: {
  spaceId: string;
  /** The saved message with its sender, as the live event carries it. */
  message: typeof messages.$inferSelect & Record<string, unknown>;
  /** What the person wrote; link previews are read from it. */
  typedContent: string;
  /** The thread's root, for a reply. */
  parentId: string | null;
}): Promise<void> {
  const { spaceId, message, typedContent, parentId } = input;
  const io = getIO();
  if (!io) return;

  await emitCurrentMessageToSpaceViewers(io, spaceId, 'message:new', message);
  if (parentId) {
    try {
      const stats = (await getReplyStats([parentId])).get(parentId);
      io.to(`space:${spaceId}`).emit('thread:updated', {
        parent_id: parentId,
        reply_count: stats?.reply_count ?? 1,
        latest_reply_at: stats?.latest_reply_at ?? message.created_at,
      });
    } catch {
      console.error('Failed to update the thread:');
    }
  }

  // Async link preview fetch — don't block the response
  const urls = extractUrls(typedContent);
  if (urls.length === 0) return;
  // Fire and forget — fetch previews and update message metadata
  void (async () => {
    try {
      const previews: LinkPreview[] = [];
      for (const url of urls.slice(0, 3)) { // Max 3 previews per message
        const preview = await fetchLinkPreview(url);
        if (preview) previews.push(preview);
      }
      if (previews.length > 0) await storeLinkPreviews(io, spaceId, message.id, previews);
    } catch {
      console.error('Link preview fetch failed:');
    }
  })();
}
