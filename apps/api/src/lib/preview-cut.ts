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
// A voice clip message's content is wholly one server marker `[[clip:<id>:<status>]]`.
const VOICE_CLIP_MARKER = /^\s*\[\[clip:[A-Za-z0-9_-]{1,128}(?::(?:uploading|processing|transcribing|summarizing|ready|failed))?\]\]\s*$/;

/** The preview of a voice message, whose stored text is only its clip's marker. */
export const VOICE_MESSAGE_PREVIEW = 'Voice message';

/** Whether a message's stored text is only a voice clip's marker. */
export const isVoiceMessageText = (content: string) => VOICE_CLIP_MARKER.test(content);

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
 * `text` in at most `max` UTF-16 units. A longer text is cut and ends in "…":
 * never inside a mention token, nor inside a character as a person sees it.
 */
export function cutStoredPreview(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = mentionSafeEnd(text, wholeCharacterEnd(text, max - 1));
  return `${text.slice(0, end).trimEnd()}…`;
}

/**
 * A chat message's (or a task comment's) text as a notice about it stores it,
 * from its content alone (the same for every recipient):
 * - its text, read as HTML once, at most 200 characters as shown, cut by
 *   cutStoredPreview;
 * - each mention kept as its token, including the chat composer's chip
 *   (nativeMentionChipsToTokens), so every reader names it for themselves when
 *   they read it (mention-preview-text.ts withMentionNames): a rename or a lost
 *   access shows at once;
 * - written as HTML text (escapeHtmlText), since a notification's body is HTML
 *   and the Inbox reads a body as HTML once: what was typed reads exactly as
 *   typed.
 */
export function storedMessagePreview(content: string): string {
  if (isVoiceMessageText(content)) return VOICE_MESSAGE_PREVIEW;
  return escapeHtmlText(cutStoredPreview(toPlainText(nativeMentionChipsToTokens(content)), 200));
}
