import { htmlToText } from './strip-html';

/** A preview is one line, so later text is never seen. This also bounds the patterns below. */
const MAX_PREVIEW_SOURCE = 2_000;
const STAR_EMPHASIS = /(?<![\p{L}\p{N}*)\]/])(\*{1,3})(?=[^\s*./])([^\n]*?[^\s*])\1(?![\p{L}\p{N}*])/gu;

/**
 * One-line plain text for an Inbox preview: mention tokens (`<@id|Name>`)
 * read as @Name, HTML is dropped, and Markdown formatting is flattened. A
 * marker goes only when it formats something: a pair around words, or a
 * heading, list or quote marker followed by a space. Typed ones stay. A
 * missing value reads as empty.
 */
export function attentionPreview(value: string | null | undefined) {
  const code: string[] = [];
  const keep = (text: string) => `\uE000${code.push(text) - 1}\uE001`;
  return htmlToText((value ?? '').slice(0, MAX_PREVIEW_SOURCE * 2), { blockSeparator: '\n', keepTypeArguments: true })
    .replace(/[\uE000\uE001]/g, '')
    .slice(0, MAX_PREVIEW_SOURCE)
    .replace(/^ {0,3}(`{3,}|~{3,})[^`~\n]*\n([\s\S]*?)\n {0,3}\1[ \t]*$/gm, (_, _fence, body: string) => keep(body))
    .replace(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g, (_, _marks, body: string) => keep(body))
    .replace(/!\[([^[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/\[([^[\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/^(?:[ \t]*(?:#{1,6}|[>*+-])[ \t]+)+/gm, '')
    .replace(/(?<![\p{L}\p{N}\p{M}_])__(?=\S)(?!\w+__(?!\w))([^\n]*?\S)__(?![\p{L}\p{N}_])/gu, '$1')
    .replace(STAR_EMPHASIS, '$2')
    .replace(STAR_EMPHASIS, '$2')
    .replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])([^\n]*?[^\s_])_(?![\p{L}\p{N}_])/gu, '$1')
    .replace(/(?<!~)~~(?=[^\s~])([^\n]*?[^\s~])~~(?!~)/g, '$1')
    .replace(/\uE000(\d+)\uE001/g, (_, index: string) => code[Number(index)]!)
    .replace(/\s+/g, ' ')
    .trim();
}
