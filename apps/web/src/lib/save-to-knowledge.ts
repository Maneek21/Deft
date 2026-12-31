/**
 * Save to Knowledge from a message, in the channel and in a thread (170): one
 * request and the same words in both. The page cites the message, so its green
 * dot shows once the sources are read again.
 */
import { stripHtml } from '@/lib/strip-html';

export type KnowledgeSaveRequest = { type: 'decision'; title: string; content: string; source_message_id: string };

/** The messages being saved. A second save meanwhile would make a second page, also after leaving the room and coming back. */
export const savingToKnowledge = new Set<string>();

/** POST /api/spaces/:id/knowledge for a message: its first sentence names the page, its text is the page. */
export function knowledgeSaveRequest(message: { id: string; content: string }): KnowledgeSaveRequest {
  const text = stripHtml(message.content);
  return {
    type: 'decision',
    title: text.split(/[.!?\n]/)[0]?.trim().slice(0, 100) || 'Decision',
    content: text,
    source_message_id: message.id,
  };
}

/** The menu item: only the words are saved, and it says so when the message has files. */
export function knowledgeSaveLabel(hasAttachments: boolean): string {
  return hasAttachments ? 'Save message text to Knowledge' : 'Save to Knowledge';
}

/** What the toast says after a save. */
export function knowledgeSavedNotice(hasAttachments: boolean): string {
  return hasAttachments ? 'Saved message text; attachments were not included' : 'Saved to knowledge';
}
