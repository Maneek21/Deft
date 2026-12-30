import type { JSONContent } from '@tiptap/core';
import { chatDraftKey, readChatDraft, writeChatDraft } from './chat-drafts';

/** Place prefix for a task comment draft in sessionStorage (lib/chat-drafts.ts). */
export const TASK_COMMENT_DRAFT = 'task-comment:';

export function taskCommentDraftKey(who: { orgId: string; userId: string } | null, taskId: string | null | undefined): string | null {
  if (!taskId) return null;
  return chatDraftKey(who, `${TASK_COMMENT_DRAFT}${taskId}`);
}

export function readTaskCommentDraft(key: string | null): JSONContent | null {
  return readChatDraft(key);
}

/** Keeps `doc` when `text` has non-whitespace content; clears the draft when empty. */
export function writeTaskCommentDraft(key: string | null, doc: JSONContent | null, text: string): boolean {
  return writeChatDraft(key, text.trim() ? doc : null);
}

export function dropTaskCommentDraft(key: string | null): void {
  writeChatDraft(key, null);
}
