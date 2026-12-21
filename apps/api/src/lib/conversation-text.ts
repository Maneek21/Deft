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
    .replace(/“[^”\n]*”|"[^"\n]*"/gu, (quote, index: number, text: string) =>
      // Attribute values belong to rich-text mention chips.
      text[index - 1] === '=' ? quote : blank(quote));
}

// A whole handle, including combining marks. A package scope, time, email
// address or part of a longer handle is never an addressee.
export const HANDLE_TOKEN = /^[\p{L}\p{M}\p{N}_-]+$/u;

// Accept <@name> and both handles in @one-@two without treating
// a marker ID (<@id|label>) or an email ending in -@name as a handle.
const ordinaryStart = /(?<![\p{L}\p{M}\p{N}_@.+<-])@/u;
const bracketedStart = /(?<=<)@(?=[\p{L}\p{M}\p{N}_-]+>)/u;
const adjacentStart = /@(?<=@[\p{L}\p{M}\p{N}_-]+-@)/u;
const handleName = /([\p{L}_][\p{L}\p{M}\p{N}_-]*)(?=-@[\p{L}_]|(?![\p{L}\p{M}\p{N}_@/-]|\.[\p{L}\p{M}\p{N}]))/u;
const HANDLE = new RegExp(`(?:${ordinaryStart.source}|${bracketedStart.source}|${adjacentStart.source})${handleName.source}`, 'gu');

export function plainHandles(content: string): string[] {
  if (!content.includes('@')) return [];
  // Selecting the second handle in the picker replaces it with a chip.
  // Keep the separator out of the first name even after stripping that chip.
  const text = removeLegacyMentionTokens(conversationText(content).replace(
    /-(?=<@[^|<>]+\||\[\[deft:person:|<span\b[^<>]*\bdata-deft-ref-kind=["']person["'])/giu, ' ',
  ));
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
    if (visible[offset] !== '@') return match;
    if (token.endsWith('-') && !marker.done && marker.value.start === offset + match.length) {
      return replace(match.slice(0, -1), token.slice(0, -1), offset) + '-';
    }
    return replace(match, token, offset);
  });
}
