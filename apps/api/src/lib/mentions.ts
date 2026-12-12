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

  // The name ends at the marker's first ">" and may hold more of them: only the id counts here.
  const mentionRegex = /<@([^|<>]{1,256})\|/g;
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    const end = content.indexOf('>', mentionRegex.lastIndex);
    if (end < 0) break;
    userIds.add(match[1]!);
    mentionRegex.lastIndex = end + 1;
  }

  // TipTap thread composers can submit the mention node before the web
  // serializer converts it to the canonical <@id|name> marker.
  for (const userId of mentionChipIds(content)) userIds.add(userId);

  for (const id of userIds) if (BROADCAST_HANDLES.includes(id.toLowerCase())) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

export { BROADCAST_HANDLES, parseBroadcast } from './broadcast-text.js';
