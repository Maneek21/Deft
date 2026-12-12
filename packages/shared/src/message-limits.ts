/** The longest chat message a person may post, counted in string characters. Longer ones are refused, never cut. */
export const MAX_MESSAGE_CONTENT_LENGTH = 10_000;

export const MESSAGE_TOO_LONG_ERROR = `Message is too long (${MAX_MESSAGE_CONTENT_LENGTH.toLocaleString('en-US')} characters max).`;

/** The 400 body for a refused long message; the composer shows `error` as written. */
export const MESSAGE_TOO_LONG_RESPONSE = { error: MESSAGE_TOO_LONG_ERROR, code: 'MESSAGE_TOO_LONG' } as const;

export function isMessageTooLong(content: unknown): boolean {
  return typeof content === 'string' && content.length > MAX_MESSAGE_CONTENT_LENGTH;
}

/** The longest comment on a task, counted the same way. */
export const MAX_TASK_COMMENT_LENGTH = 50_000;

export const TASK_COMMENT_TOO_LONG_ERROR = `Comment is too long (${MAX_TASK_COMMENT_LENGTH.toLocaleString('en-US')} characters max).`;

export function isTaskCommentTooLong(content: unknown): boolean {
  return typeof content === 'string' && content.length > MAX_TASK_COMMENT_LENGTH;
}

/** The longest Knowledge page, counted the same way. */
export const MAX_KNOWLEDGE_PAGE_LENGTH = 500_000;

export const KNOWLEDGE_PAGE_TOO_LONG_ERROR = `Page is too long (${MAX_KNOWLEDGE_PAGE_LENGTH.toLocaleString('en-US')} characters max).`;

/** A page already longer than the limit can still be saved, as long as it gets no longer than it is (`stored`). */
export function isKnowledgePageTooLong(content: unknown, stored: string | null = null): boolean {
  return typeof content === 'string' && content.length > Math.max(MAX_KNOWLEDGE_PAGE_LENGTH, stored?.length ?? 0);
}
