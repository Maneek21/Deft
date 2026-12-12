// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { BROADCAST_HANDLES, mentionChipIds, parseBroadcast } from './broadcast-text.js';

/**
 * Legacy labels have no escaping. "<@p|> Pat>" can mean a name or an empty
 * marker followed by " Pat>". Prefer the name when it has a tight close on
 * the same line, without crossing a tag, another marker, or an arrow.
 * Treat "A>B" and "count> 5" as comparisons. A time like "2pm" and emoji
 * can follow a name. An exact typed alias can avoid this ambiguity entirely.
 */
export function isLeadingSignLabel(label: string, text: string, after: number): boolean {
  if (/<(?!3)|[>\r\n]/.test(label.slice(1)) || /[\s=-]$/.test(label)) return false;
  const comparison = /[\p{L}\p{M}]|[ \t]*[+-]?\p{N}+(?![\p{L}\p{M}\p{N}])/uy;
  comparison.lastIndex = after;
  return !comparison.test(text);
}

export function parseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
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

export { BROADCAST_HANDLES, parseBroadcast } from './broadcast-text.js';
