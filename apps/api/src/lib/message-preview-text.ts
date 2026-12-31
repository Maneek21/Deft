/**
 * A chat message's preview as plain text, the one made for a push alert and
 * for Home → Unread alike.
 *
 * The whole message is read first and only then cut: the composer's mention
 * chips become tokens, the HTML is read once (tags out, entities decoded once,
 * an older `<@id|Name>` as its name), common Markdown marks come out, and each
 * mention is named for the reader (lib/mention-preview-text.ts). The cut then
 * falls on text as shown: on whole characters (an emoji, a flag, a letter and
 * its accent), never inside a name, and it ends in "…" only when something was
 * left out. A cut can therefore never land in markup, and nothing a person
 * typed ("Q&A", "a<b", "<3") is taken for markup.
 *
 * This module loads only text helpers, so the push sender and the dashboard
 * route can both import it; the mention lookup is loaded on first use.
 */
import { nativeMentionChipsToTokens } from '@deft/shared';
import type { MentionLabelResolver, MentionPreviewReader } from './mention-preview-text.js';
import { toPlainText } from './plain-text.js';
import { isVoiceMessageText, VOICE_MESSAGE_PREVIEW } from './preview-cut.js';

/** `text` without common Markdown marks, on one line. */
export function withoutMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`+)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(#{1,6}|>)\s+/, '');
}

/** A chat message as plain text, its mentions still tokens: chips to tokens, HTML read once, Markdown marks out. A voice message is named as one. */
export function plainMessageText(content: string): string {
  if (isVoiceMessageText(content)) return VOICE_MESSAGE_PREVIEW;
  return withoutMarkdown(toPlainText(nativeMentionChipsToTokens(content)));
}

/**
 * The preview of each of `contents` for one reader: plain text with each
 * mention named as the reader may be told, at most `max` characters, ending
 * in "…" only when cut. One lookup of names for all of them, and one more
 * only for those that are cut. A null content stays null.
 */
export async function messagePreviewTexts(
  reader: MentionPreviewReader, contents: ReadonlyArray<string | null>, max: number, resolve?: MentionLabelResolver,
): Promise<Array<string | null>> {
  const { mentionPreviewStarts, mentionPreviewTexts } = await import('./mention-preview-text.js');
  const plains = contents.map((content) => (typeof content === 'string' ? plainMessageText(content) : null));
  const wholes = await mentionPreviewTexts(reader, plains, resolve);
  const cut = wholes.map((whole) => whole !== null && Array.from(whole).length > max);
  if (!cut.some(Boolean)) return wholes;
  const starts = await mentionPreviewStarts(reader, plains.map((plain, at) => (cut[at] ? plain : null)), max - 1, resolve);
  return wholes.map((whole, at) => (cut[at] ? `${(starts[at] ?? '').trimEnd()}…` : whole));
}

/** One message's preview for `reader`: messagePreviewTexts for one. */
export async function messagePreviewText(
  reader: MentionPreviewReader, content: string, max: number, resolve?: MentionLabelResolver,
): Promise<string> {
  return (await messagePreviewTexts(reader, [content], max, resolve))[0] ?? '';
}
