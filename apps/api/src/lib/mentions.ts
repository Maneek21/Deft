// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { legacyMentionTokens } from './legacy-mention-tokens.js';
import { BROADCAST_HANDLES, parseBroadcast } from './broadcast-text.js';

export function parseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
  const userIds = new Set<string>();
  try {
    for (const ref of process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true' ? extractNativeMentions(content) : []) {
      if (ref.resource_type === 'person') userIds.add(ref.resource_id);
    }
  } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
  let here = false;
  let all = false;

  for (const { start, separator } of legacyMentionTokens(content)) {
    userIds.add(content.slice(start + 2, separator));
  }

  // TipTap thread composers can submit the mention node before the web
  // serializer converts it to the canonical <@id|name> marker.
  const spans = /<span\b/gi;
  const lastEnd = content.lastIndexOf('>');
  for (let span = spans.exec(content); span; span = spans.exec(content)) {
    const start = spans.lastIndex;
    if (start > lastEnd) break;
    const end = content.indexOf('>', start);
    const attributes = content.slice(start, end);
    let valueStart = -1;
    // The old greedy prefix used the last attribute with a nonempty value
    // before the first raw bracket, even inside another attribute's quotes.
    for (const attribute of attributes.matchAll(/\bdata-mention-uuid=(?=[^\s>])/gi)) {
      valueStart = start + attribute.index + attribute[0].length;
    }
    spans.lastIndex = end + 1;
    if (valueStart === -1) continue;

    const quote = content[valueStart];
    if (quote === '"' || quote === "'") {
      const close = content.indexOf(quote, valueStart + 1);
      if (close > valueStart + 1 && close < lastEnd) {
        userIds.add(content.slice(valueStart + 1, close));
        spans.lastIndex = content.indexOf('>', close + 1) + 1;
        continue;
      }
    }
    userIds.add(/^[^\s>]+/.exec(content.slice(valueStart, end))![0]);
  }

  for (const id of userIds) if (BROADCAST_HANDLES.includes(id.toLowerCase())) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

export { BROADCAST_HANDLES, parseBroadcast } from './broadcast-text.js';
