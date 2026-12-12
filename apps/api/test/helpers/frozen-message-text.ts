// Frozen reference from 142f64476d557ba3d3df524a9611920a6aa00e47.
import { frozenHtmlToText } from '../../../../packages/shared/test/helpers/frozen-rich-text.js';

// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { BROADCAST_HANDLES, parseBroadcast } from '../../src/lib/broadcast-text.js';

export function frozenParseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
  const userIds = new Set<string>();
  try {
    for (const ref of process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true' ? extractNativeMentions(content) : []) {
      if (ref.resource_type === 'person') userIds.add(ref.resource_id);
    }
  } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
  let here = false;
  let all = false;

  const mentionRegex = /<@([^|>]+)\|[^>]+>/g;
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    userIds.add(match[1]!);
  }

  // TipTap thread composers can submit the mention node before the web
  // serializer converts it to the canonical <@id|name> marker.
  const htmlMentionRegex = /<span\b[^>]*\bdata-mention-uuid=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
  while ((match = htmlMentionRegex.exec(content)) !== null) {
    const userId = match[1] ?? match[2] ?? match[3];
    if (userId) userIds.add(userId);
  }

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
