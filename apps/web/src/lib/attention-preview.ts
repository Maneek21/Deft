import { stripHtml } from './strip-html';

/**
 * One-line plain text for an Inbox preview: mention tokens (`<@id|Name>`)
 * read as @Name, HTML is dropped, and Markdown images, links, list and
 * heading markers and emphasis are flattened.
 */
export function attentionPreview(value: string) {
  return stripHtml(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[\s#>*+-]+/gm, ' ')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
