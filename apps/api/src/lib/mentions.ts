// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { BROADCAST_HANDLES, mentionChipIds, parseBroadcast } from './broadcast-text.js';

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
  // Legacy labels have no escaping. "<@p|> Pat>" could also be an empty
  // marker followed by " Pat>". Match only a literal ">" or name words
  // with an optional heart. Require a tight close and a text boundary,
  // excluding numeric comparisons such as "count> 5".
  const leadingSignTail = /(?: ?[\p{L}\p{M}\p{N}]+(?:[ ._'’-][\p{L}\p{M}\p{N}]+)*(?: <3)?)?>(?=$|[\s<\p{P}])(?![ \t]*[+-]?\p{N})/uy;
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    const labelStart = mentionRegex.lastIndex;
    const end = content.indexOf('>', labelStart);
    if (end < 0) break;
    mentionRegex.lastIndex = end + 1;
    if (end === labelStart) {
      leadingSignTail.lastIndex = end + 1;
      if (!leadingSignTail.test(content)) continue;
      mentionRegex.lastIndex = leadingSignTail.lastIndex;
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
