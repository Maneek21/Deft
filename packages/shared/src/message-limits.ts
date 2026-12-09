/** The longest chat message a person may post or edit, counted in string characters. Longer ones are refused, never cut. */
export const MAX_MESSAGE_CONTENT_LENGTH = 10_000;

export const MESSAGE_TOO_LONG_ERROR = `Message is too long (${MAX_MESSAGE_CONTENT_LENGTH.toLocaleString('en-US')} characters max).`;

/** The 400 body for a refused long message; the composer shows `error` as written. */
export const MESSAGE_TOO_LONG_RESPONSE = { error: MESSAGE_TOO_LONG_ERROR, code: 'MESSAGE_TOO_LONG' } as const;

export function isMessageTooLong(content: unknown): boolean {
  return typeof content === 'string' && content.length > MAX_MESSAGE_CONTENT_LENGTH;
}
