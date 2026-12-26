// Frozen reference from origin/master (6690aa1c384affc16d79bd8d2bb15c92ee82d46c).
// Refreshed from master: frozenParseMentions reflects #913 (isLeadingSignLabel + mentionChipIds);
// frozenMentionSafeEnd and frozenKeywordSearchText added from master's preview-cut.ts and keyword-text.ts.
import { frozenHtmlToText } from '../../../../packages/shared/test/helpers/frozen-rich-text.js';

// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { BROADCAST_HANDLES, mentionChipIds, parseBroadcast } from '../../src/lib/broadcast-text.js';
import { isLeadingSignLabel } from '../../src/lib/mentions.js';

export function frozenParseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
  const userIds = new Set<string>();
  try {
    for (const ref of process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true' ? extractNativeMentions(content) : []) {
      if (ref.resource_type === 'person') userIds.add(ref.resource_id);
    }
  } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
  let here = false;
  let all = false;

  const mentionRegex = /<@([^|<>]{1,256})\|/g;
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    const labelStart = mentionRegex.lastIndex;
    const end = content.indexOf('>', labelStart);
    if (end < 0) break;
    mentionRegex.lastIndex = end + 1;
    if (end === labelStart) {
      const close = content.indexOf('>', end + 1);
      if (close < 0) break;
      if (!isLeadingSignLabel(content.slice(labelStart, close), content, close + 1)) continue;
      mentionRegex.lastIndex = close + 1;
    }
    userIds.add(match[1]!);
  }

  // TipTap thread composers can submit the mention node before the web
  // serializer converts it to the canonical <@id|name> marker.
  for (const userId of mentionChipIds(content)) userIds.add(userId);

  for (const id of userIds) if (BROADCAST_HANDLES.includes(id.toLowerCase())) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

/**
 * Convert TipTap/HTML-ish user text into a plain preview string.
 * Entity decoding is intentionally one-layer only: nested entity-shaped text
 * remains text instead of being reinterpreted as markup after tags are removed.
 */
export function frozenToPlainText(value: string | null | undefined): string {
  if (!value) return '';
  return frozenHtmlToText(value)
    .replace(/\s+/g, ' ')
    .trim();
}

// The two text checks that normalizeChatMentions used before querying aliases.
export const frozenHasCanonicalDeftyMention = (content: string): boolean =>
  /<@[^|]+\|Defty?>/i.test(content);
export const frozenRemoveLegacyMentionTokens = (content: string): string =>
  content.replace(/<@[^|>]+\|[^>]+>/g, '');

// From apps/api/src/lib/preview-cut.ts on origin/master (6690aa1c).
const FROZEN_MENTION_TOKEN = /\[\[deft:[a-z_]+:[^\]]*\]\]/g;
export function frozenMentionSafeEnd(text: string, end: number): number {
  for (const match of text.matchAll(FROZEN_MENTION_TOKEN)) {
    const start = match.index ?? 0;
    if (start > end) break;
    if (start === end) return start > 0 && text[start - 1] === '@' ? start - 1 : end;
    if (end < start + match[0].length) return start > 0 && text[start - 1] === '@' ? start - 1 : start;
  }
  return end;
}

// From apps/api/src/lib/keyword-text.ts on origin/master (6690aa1c).
const FROZEN_LEGACY_MENTION = /<@[^|>\s]{1,80}\|[^>]{0,200}>|&lt;@[^|&\s]{1,80}\|[^\n]{0,200}?&gt;/g;
const FROZEN_MENTION_SPAN = /<span\b[^>]{0,500}\bdata-(?:mention-uuid|deft-ref-kind)\b[^>]{0,500}>[^<]{0,200}<\/span>/gi;
const FROZEN_NATIVE_TOKEN = /\[\[deft:[a-z_]+:[^\]]*\]\]/g;
const FROZEN_AT_TAG = /(^|[^\p{L}\p{N}_.@])@[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu;
const FROZEN_HTML_CODE = /<(code|pre)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const FROZEN_MARKDOWN_CODE = /(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)/g;
const FROZEN_EMPHASIS = /(?<![\p{L}\p{M}\p{N}_])(_{1,2})(?![\s_])([^_]+?)(?<!\s)\1(?![\p{L}\p{M}\p{N}_])/gu;

export function frozenKeywordSearchText(content: string): string {
  const prose = content.replace(FROZEN_HTML_CODE, ' ').replace(FROZEN_MARKDOWN_CODE, ' ')
    .replace(FROZEN_LEGACY_MENTION, ' ').replace(FROZEN_MENTION_SPAN, ' ');
  return frozenToPlainText(prose).replace(FROZEN_NATIVE_TOKEN, ' ').replace(FROZEN_EMPHASIS, '$2').replace(FROZEN_AT_TAG, '$1 ').normalize('NFC');
}

/** conversationText as it was before it read each unfinished quote and tag once. */
export function frozenConversationText(content: string): string {
  const blank = (text: string) => ' '.repeat(text.length);
  return content
    .replace(/<(blockquote|pre|code|q)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, blank)
    .replace(/~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)|`[^`\n]*`/gu, blank)
    .replace(/^[ \t]*(?:-+[ \t]*)?(?:begin forwarded message:|forwarded message[ \t]*[-:]|original message[ \t]*-)[\s\S]*/gimu, blank)
    .replace(/^[ \t]*(?:>|&gt;)[^\n]*/gmu, blank)
    .replace(/“[^”\n]*”|"[^"\n]*"/gu, (quote, index: number, text: string) => (text[index - 1] === '=' ? quote : blank(quote)));
}
