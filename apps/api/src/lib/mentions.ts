// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { toPlainText } from './plain-text.js';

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

  for (const id of userIds) if (BROADCAST_HANDLES.includes(id.toLowerCase())) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

/** Handles that always mean a broadcast: never a person, an agent alias or a group. */
export const BROADCAST_HANDLES = ['here', 'all', 'channel'];

/**
 * @here / @all from either composer: the legacy token (<@here|here>) or plain
 * text. Plain text counts only as a word of its own, as the message reads:
 * never inside code (backtick spans of any length, ``` or ~~~ fences, indented
 * lines, <code>, <pre>) and never inside an address such as ops@here.com.
 * @channel is an alias of @all.
 */
export function parseBroadcast(content: string): { here: boolean; all: boolean } {
  // Quote markers go first, so quoted code is still code. An unclosed fence or
  // <pre>/<code> runs to the end; nested tags close from the inside out, and a
  // closing tag inside a quoted attribute does not close anything.
  let masked = content
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]{0,3}>[ \t]?)+/gm, '')
    .replace(/(^|\n) {0,3}((`|~)\3{2,})[\s\S]*?(?:\n {0,3}\2\3*[ \t]*(?=\n|$)|$)/g, '$1 ')
    .replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
    .replace(/^(?: {4}|\t).*$/gm, ' ');
  for (let previous = ''; previous !== masked;) {
    previous = masked;
    masked = masked.replace(/<(pre|code)\b(?:"[^"]*"|'[^']*'|[^'">])*>(?:(?!<\1\b)[\s\S])*?<\/\1\s*>/gi, ' ');
  }
  // A person's token or mention chip is that person, whatever its name says.
  masked = masked.replace(/<(?:pre|code)\b[\s\S]*$/i, ' ')
    .replace(/<@(here|all|channel)\|[^>]*>|<@[^|>]+\|[^>]*>/gi, (_token, handle?: string) => (handle ? ` @${handle} ` : ' '))
    .replace(/<span\b[^>]*\bdata-mention-uuid=["']?(?:(here|all|channel)(?=["'\s>]))?[^>]*>[\s\S]*?<\/span>/gi,
      (_chip, handle?: string) => (handle ? ` @${handle} ` : ' '));
  // As text: inline tags join their neighbours, blocks break words, entities decode once.
  const found = new Set(Array.from(
    toPlainText(masked).matchAll(/(?<![\p{L}\p{N}_@.+-])@(here|all|channel)(?![\p{L}\p{N}_@-]|\.[\p{L}\p{N}])/giu),
    (match) => match[1]!.toLowerCase(),
  ));
  return { here: found.has('here'), all: found.has('all') || found.has('channel') };
}
