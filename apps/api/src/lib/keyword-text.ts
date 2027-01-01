import { z } from 'zod';
import { toPlainText } from './plain-text.js';

/**
 * A keyword is matched as a whole word or phrase: not inside a longer word,
 * any letter case. A vowel sign or accent (\p{M}) is part of its word, so in
 * Hindi "क" is not found inside "किताब". Text and keywords are compared in one
 * Unicode form (NFC), so an accent matches however it was typed.
 */
const WORD = '[\\p{L}\\p{M}\\p{N}_]';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A mention in any of the forms a message stores it: its name is who was
// tagged, not a word anyone wrote, so it is no keyword. Each form's length is
// bounded, so a long run of broken mentions is read in linear time.
const LEGACY_MENTION = /<@[^|>\s]{1,80}\|[^>]{0,200}>|&lt;@[^|&\s]{1,80}\|[^\n]{0,200}?&gt;/g;
// A mention span (older `data-mention-uuid`, or the chat composer's `data-deft-ref-kind` chip).
const MENTION_SPAN = /<span\b[^>]{0,500}\bdata-(?:mention-uuid|deft-ref-kind)\b[^>]{0,500}>[^<]{0,200}<\/span>/gi;
const NATIVE_TOKEN = /\[\[deft:[a-z_]{1,20}:[^\]]{0,300}\]\]/g;
// A voice clip marker is server markup, not words anyone wrote.
const CLIP_MARKER = /\[\[clip:[A-Za-z0-9_-]{1,128}(?::[a-z]{1,20})?\]\]/g;
// A word written as `@word` is a tag (a group's handle, @here, a name), not a
// keyword. An email address (letters before the "@") stays text.
const AT_TAG = /(^|[^\p{L}\p{N}_.@])@[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu;
// An emoji's text or picture form (U+FE0E, U+FE0F) changes how it looks, not what it is.
const PRESENTATION = /[\uFE0E\uFE0F]/g;

export const KEYWORD_TAG_ERROR = 'Remove @ from mentions in keyword alerts to match the word itself.';
export const notificationKeywordsSchema = z.array(
  z.string().trim().min(1).max(48).refine(value => value.search(AT_TAG) === -1, KEYWORD_TAG_ERROR),
).max(30);

// Remove code before flattening the message loses HTML tags and line breaks.
const HTML_CODE = /<(code|pre)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const MARKDOWN_CODE = /(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)/g;
// Paired emphasis at word boundaries only. An underscore inside an identifier stays a word character.
const EMPHASIS = /(?<![\p{L}\p{M}\p{N}_])(_{1,2})(?![\s_])([^_]+?)(?<!\s)\1(?![\p{L}\p{M}\p{N}_])/gu;

/** The text a keyword is looked for in: the message as read, without markup or mentions. */
export function keywordSearchText(content: string): string {
  const prose = content.replace(HTML_CODE, ' ').replace(MARKDOWN_CODE, ' ')
    .replace(LEGACY_MENTION, ' ').replace(MENTION_SPAN, ' ');
  return toPlainText(prose).replace(NATIVE_TOKEN, ' ').replace(CLIP_MARKER, ' ').replace(EMPHASIS, '$2').replace(AT_TAG, '$1 ').normalize('NFC');
}

/** One message's keyword patterns: each distinct keyword is compiled once, however many people saved it. */
export type KeywordPatterns = Map<string, RegExp | null>;

function keywordPattern(keyword: string, patterns: KeywordPatterns): RegExp | null {
  const key = keyword.normalize('NFC').replace(PRESENTATION, '').toLocaleLowerCase();
  let pattern = patterns.get(key);
  if (pattern === undefined) {
    const words = keyword.normalize('NFC').replace(PRESENTATION, '').trim().split(/\s+/).filter(Boolean).map(escapeRegExp);
    pattern = words.length === 0 ? null : new RegExp(`(?<!${WORD})${words.join('\\s+')}(?!${WORD})`, 'iu');
    patterns.set(key, pattern);
  }
  return pattern;
}

/** The first of `keywords` that `text` holds as a whole word or phrase, any letter case; null for none. */
export function matchedKeyword(text: string, keywords: readonly string[], patterns: KeywordPatterns = new Map()): string | null {
  const searched = text.normalize('NFC').replace(PRESENTATION, '');
  for (const keyword of keywords) {
    if (keywordPattern(keyword, patterns)?.test(searched)) return keyword;
  }
  return null;
}
