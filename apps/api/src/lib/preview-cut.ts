/**
 * Cutting a chat message's text for an alert without leaving half of a stored
 * mention `[[deft:kind:id]]` behind: a cut that falls inside one goes back to
 * before it (and the "@" typed before it), and the text ends in "…". (The
 * stored Inbox text is cut as it is shown, by messagePreviewFor.)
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
