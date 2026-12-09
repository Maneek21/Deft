// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';

export function parseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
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

  for (const id of BROADCAST_IDS) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

const BROADCAST_IDS = ['here', 'all', 'channel'];

/**
 * @here / @all from either composer: the legacy token (<@here|here>) or plain
 * text. Plain text counts only as a word of its own: never inside code, and
 * never inside an address such as ops@here.com. @channel is an alias of @all.
 */
export function parseBroadcast(content: string): { here: boolean; all: boolean } {
  const text = content
    .replace(/```[\s\S]*?```|`[^`\n]*`/g, ' ')
    .replace(/<(pre|code)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<@(here|all|channel)\|[^>]*>/gi, ' @$1 ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ');
  const found = new Set(Array.from(
    text.matchAll(/(?<![\p{L}\p{N}_@.+-])@(here|all|channel)(?![\p{L}\p{N}_@-]|\.[\p{L}\p{N}])/giu),
    (match) => match[1]!.toLowerCase(),
  ));
  return { here: found.has('here'), all: found.has('all') || found.has('channel') };
}
