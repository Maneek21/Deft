import { htmlToText } from './strip-html';

/**
 * One-line plain text for an Inbox preview: mention tokens (`<@id|Name>`)
 * read as @Name, HTML is dropped, and Markdown images, links, the list,
 * heading and quote markers at the start of a line, and paired emphasis
 * (`**`, `*`, `__`, `_`, `~~`, backticks) are flattened. Everything else is
 * the person's own text and stays: a sign ("-15%"), an identifier
 * ("snake_case_id", "plan_A"), a lone tilde ("~5 min").
 */
export function attentionPreview(value: string | null | undefined) {
  // Lines kept until the end, so that a marker is known by where it stands.
  return htmlToText(value ?? '', { blockSeparator: '\n' })
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // A marker only when a space follows it, as Markdown reads one.
    .replace(/^[ \t]*(?:#{1,6}|>+|[-*+])[ \t]+/gm, '')
    .replace(/(\*\*|\*|~~|`)(?=\S)([^]*?\S)\1/g, '$2')
    // Underscores emphasise only outside a word: snake_case stays as it is.
    .replace(/(^|[^\p{L}\p{N}_])(__|_)(?=\S)([^]*?\S)\2(?![\p{L}\p{N}_])/gu, '$1$3')
    .replace(/\s+/g, ' ')
    .trim();
}
