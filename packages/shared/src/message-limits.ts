/** The longest chat message a person may post or edit, counted in string characters. Longer ones are refused, never cut. */
export const MAX_MESSAGE_CONTENT_LENGTH = 10_000;

/** Formatting counts: the composer sends HTML, so a one-paragraph message carries 7 more characters than it shows. */
export const MESSAGE_TOO_LONG_ERROR = `This message is too long. Messages can be up to ${MAX_MESSAGE_CONTENT_LENGTH.toLocaleString('en-US')} characters, including formatting. Shorten it or split it into parts.`;

/** The 400 body for a refused long message; the composer shows `error` as written. */
export const MESSAGE_TOO_LONG_RESPONSE = { error: MESSAGE_TOO_LONG_ERROR, code: 'MESSAGE_TOO_LONG' } as const;

export function isMessageTooLong(content: unknown): boolean {
  return typeof content === 'string' && content.length > MAX_MESSAGE_CONTENT_LENGTH;
}
