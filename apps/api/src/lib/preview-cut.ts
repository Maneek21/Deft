/**
 * Cutting a chat message's text for a preview (an Inbox body, an alert)
 * without leaving half of a stored mention `[[deft:kind:id]]` behind: a cut
 * that falls inside one goes back to before it (and the "@" typed before it),
 * and the text ends in "…".
 */
const MENTION_TOKEN = /\[\[deft:[a-z_]+:[^\]]*\]\]/g;

/** `end`, or, when `end` falls inside a mention token of `text`, where that token (or the "@" before it) starts. */
export function mentionSafeEnd(text: string, end: number): number {
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const start = match.index ?? 0;
    if (start >= end) break;
    if (end < start + match[0].length) return start > 0 && text[start - 1] === '@' ? start - 1 : start;
  }
  return end;
}

/**
 * The first `max` UTF-16 units of `text`, as `text.slice(0, max)` gives them
 * (a chat mention's stored body), except that a cut inside a mention token
 * goes back to before the token and ends in "…": never more than `max`.
 */
export function cutStoredPreview(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = mentionSafeEnd(text, max);
  return end === max ? text.slice(0, max) : `${text.slice(0, end).trimEnd()}…`;
}
