import { legacyMentionTokens, removeLegacyMentionTokens } from './legacy-mention-tokens.js';

// Keep offsets into the original message, so resolving a handle never edits
// a quoted example, a forwarded message or a code sample.
const blank = (text: string) => ' '.repeat(text.length);

export function conversationText(content: string): string {
  return content
    .replace(/<(blockquote|pre|code|q)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, blank)
    .replace(/~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)|`[^`\n]*`/gu, blank)
    .replace(/^[ \t]*(?:-+[ \t]*)?(?:begin forwarded message:|forwarded message[ \t]*[-:]|original message[ \t]*-)[\s\S]*/gimu, blank)
    .replace(/^[ \t]*(?:>|&gt;)[^\n]*/gmu, blank)
    .replace(/^[ \t]*[\p{L}\p{M}.'’-]+:[ \t]+[^\n]+\r?\n[ \t]*\r?\n/u, blank)
    .replace(/“[^”\n]*”|"[^"\n]*"/gu, (quote, index: number, text: string) =>
      // Attribute values belong to rich-text mention chips.
      text[index - 1] === '=' ? quote : blank(quote));
}

// A whole handle, including combining marks. A package scope, time, email
// address or part of a longer handle is never an addressee.
export const HANDLE_TOKEN = /^[\p{L}\p{M}\p{N}_-]+$/u;
const HANDLE = /(?<![\p{L}\p{M}\p{N}_@.+<-])@([\p{L}_][\p{L}\p{M}\p{N}_-]*)(?![\p{L}\p{M}\p{N}_@/-]|\.[\p{L}\p{M}\p{N}])/gu;

export function plainHandles(content: string): string[] {
  if (!content.includes('@')) return [];
  const text = removeLegacyMentionTokens(conversationText(content));
  return Array.from(text.matchAll(HANDLE), match => match[1]!.toLowerCase());
}

export function replaceHandles(
  content: string,
  replace: (match: string, token: string, offset: number) => string,
): string {
  if (!content.includes('@')) return content;
  const visible = conversationText(content);
  const legacy = legacyMentionTokens(content);
  let marker = legacy.next();
  return content.replace(HANDLE, (match, token: string, offset: number) => {
    while (!marker.done && marker.value.end <= offset) marker = legacy.next();
    if (!marker.done && marker.value.start <= offset) return match;
    return visible[offset] === '@' ? replace(match, token, offset) : match;
  });
}
