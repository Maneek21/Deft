/** The server's mark on a forwarded message whose text is an answer of Defty (`POST /api/messages/forward`). */
export const isForwardedAnswer = (metadata: unknown): boolean =>
  (metadata as { forwarded_answer?: unknown } | null | undefined)?.forwarded_answer === true;

const OPEN = '<blockquote>';
const CLOSE = '</blockquote>';

/**
 * A forwarded answer in Markdown, taken out of the quote it was forwarded in: how many quotes stand around it, and the
 * line that says where it comes from. Null for any other text, also for an answer in HTML, which is drawn as it is.
 */
export function forwardedMarkdown(content: string): { quotes: number; answer: string; label: string } | null {
  const end = content.lastIndexOf('<p><em>Forwarded from ');
  let quotes = 0;
  while (content.startsWith(OPEN, quotes * OPEN.length)) quotes += 1;
  if (end < 0 || !quotes || !content.slice(0, end).endsWith(CLOSE.repeat(quotes))) return null;
  const answer = content.slice(quotes * OPEN.length, end - quotes * CLOSE.length).trim();
  return !answer || (answer.startsWith('<') && /<\/?(?:[a-z]|pre)[\s>]/i.test(answer)) ? null : { quotes, answer, label: content.slice(end) };
}
