import { htmlToText } from './strip-html';

/** Stands in for a code span while the emphasis passes run: a character no text keeps (dropped from the input first). */
const HOLD = '\u0000';

/**
 * One-line plain text for an Inbox preview: mention tokens (`<@id|Name>`)
 * read as @Name, HTML is dropped, and Markdown images, links, the list,
 * heading and quote markers at the start of a line, and paired emphasis
 * (`**`, `*`, `__`, `_`, `~~`, backticks) are flattened. Everything else is
 * the person's own text and stays: a sign ("-15%"), an identifier
 * ("snake_case_id", "plan_A"), a lone tilde ("~5 min"), a product ("2*3"),
 * and whatever a code span holds ("`__init__`" reads "__init__").
 */
export function attentionPreview(value: string | null | undefined) {
  const code: string[] = [];
  // Lines kept until the end, so that a marker is known by where it stands.
  return htmlToText((value ?? '').split(HOLD).join(''), { blockSeparator: '\n' })
    // A code span's inside is literal: it is set aside before any other pass reads it, and put back at the end.
    .replace(/(`+)(?!`)([^]*?[^`])\1(?!`)/g, (_span, _ticks, inside: string) => `${HOLD}${code.push(inside) - 1}${HOLD}`)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // A marker only when a space follows it, as Markdown reads one.
    .replace(/^[ \t]*(?:#{1,6}|>+|[-*+])[ \t]+/gm, '')
    .replace(/(\*\*|~~)(?=\S)([^]*?\S)\1/g, '$2')
    // A single star or underscore emphasises only outside a word: "2*3 and 4*5" and snake_case stay as they are.
    .replace(/(^|[^\p{L}\p{N}_*])\*(?=[^\s*])([^]*?[^\s*])\*(?![\p{L}\p{N}_*])/gu, '$1$2')
    .replace(/(^|[^\p{L}\p{N}_])(__|_)(?=\S)([^]*?\S)\2(?![\p{L}\p{N}_])/gu, '$1$3')
    .replace(/\s+/g, ' ')
    .replace(new RegExp(`${HOLD}(\\d+)${HOLD}`, 'g'), (_held, index: string) => (code[Number(index)] ?? '').replace(/\s+/g, ' '))
    .trim();
}

/**
 * A preview that may have been cut off before it got here (the Home Unread
 * card is sent the first characters of each last message, its markup
 * included): a tag or an entity cut in half at the end ("…from me.</",
 * "…we've had.</p", "&am") is dropped, so it is never shown as text.
 */
export function dropCutMarkup(value: string): string {
  return value
    .replace(/<(?:\/?[A-Za-z!][^<>]*)?\/?$/, '')
    .replace(/&(?:#x?[0-9A-Fa-f]*|[A-Za-z][A-Za-z0-9]{0,31})$/, '');
}

/** The ellipsis that ends a cut preview. */
const CUT = '…';

/**
 * One line for the Home Unread card: the markup is stripped first (a tag cut
 * in half included) and the Markdown flattened (attentionPreview), and only
 * then is the text cut to `limit` characters, on a whole character, ending
 * in "…" when cut. No "<" of a tag is ever left in it.
 */
export function unreadPreview(value: string | null | undefined, limit = 80): string {
  const text = attentionPreview(dropCutMarkup(value ?? ''));
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, Math.max(0, limit - 1)).join('').trimEnd()}${CUT}`;
}
