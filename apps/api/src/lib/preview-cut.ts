/**
 * Cutting a chat message's text for a preview (the stored Inbox text, an
 * alert) without leaving half of a stored mention `[[deft:kind:id]]` behind:
 * a cut that falls inside one goes back to before it (and the "@" typed
 * before it), and the text ends in "…".
 */
import { escapeHtmlText, nativeMentionChipsToTokens, wholeCharacterEnd } from '@deft/shared';
import { toPlainText } from './plain-text.js';

// Bounded (an id is at most 256 characters), so a long run of openings is read in linear time.
const MENTION_TOKEN = /\[\[deft:[a-z_]{1,20}:[^\]]{0,300}\]\]/g;

/**
 * `end`, or, when `end` falls inside a mention token of `text`, where that
 * token (or the "@" before it) starts. A cut just before a token, after the
 * "@" typed before it, goes back before the "@": no bare "@" is left.
 */
export function mentionSafeEnd(text: string, end: number): number {
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const start = match.index ?? 0;
    if (start > end) break;
    if (start === end) return start > 0 && text[start - 1] === '@' ? start - 1 : end;
    if (end < start + match[0].length) return start > 0 && text[start - 1] === '@' ? start - 1 : start;
  }
  return end;
}

/**
 * The first `max` UTF-16 units of `text`, as `text.slice(0, max)` gives them
 * (a chat mention's stored body), except that a cut inside a mention token, or
 * inside a character as a person sees it, goes back before it and ends in "…".
 */
export function cutStoredPreview(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = mentionSafeEnd(text, wholeCharacterEnd(text, max));
  return end === max ? text.slice(0, max) : `${text.slice(0, end).trimEnd()}…`;
}

/**
 * A chat message's text as a mention's Inbox row stores it, from the
 * message's content alone (the same for every recipient):
 * - its text, read as HTML once, at most 200 characters as shown, cut by
 *   cutStoredPreview;
 * - each mention kept as its token, including the chat composer's chip
 *   (nativeMentionChipsToTokens), so every reader names it for themselves when
 *   they read it (mention-preview-text.ts withMentionNames): a rename or a lost
 *   access shows at once;
 * - written as HTML text (escapeHtmlText), since a notification's body is HTML
 *   (an ordinary chat mention stores the message's HTML, and the Inbox reads a
 *   body as HTML once): what was typed reads exactly as typed.
 */
export function storedMessagePreview(content: string): string {
  return escapeHtmlText(cutStoredPreview(toPlainText(nativeMentionChipsToTokens(content)), 200));
}
