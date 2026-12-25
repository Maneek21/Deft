import { and, ilike, or, sql, type Column, type SQL } from 'drizzle-orm';
import { messages } from '@deft/db/schema';
import { escapeSearchLike } from './search-like.js';

/** A regular expression as SQL text. */
const re = (pattern: RegExp) => sql.raw(`'${pattern.source.replace(/'/g, "''")}'`);
const without = (text: SQL, pattern: RegExp, by = '') => sql`regexp_replace(${text}, ${re(pattern)}, ${sql.raw(`'${by}'`)}, 'gi')`;

const FILE_MARKER = /\[\[file:[^:\]]*:([^:\]]*):[^\]]*\]\]/;
const OTHER_MARKER = /\[\[(?:deft|clip):[^\]]*\]\]/;
const HTML_BLOCK_FIRST = /^\s*<(?:pre|ul|ol|blockquote|h[1-6]|hr|img|table)[\s>]/;
const LINE_TAG = /<\/?(?:p|br|div|li|ul|ol|h[1-6]|hr|pre|blockquote|table|tr|td|th)(?:\s(?:"[^"]*"|'[^']*'|[^'">])*)?\/?>/;
const ANY_TAG = /<[a-z\/!](?:"[^"]*"|'[^']*'|[^'">])*>/;
const MARKDOWN_LINK = /!?\[([^\]]*)\]\((?:https?:|mailto:|\/|#)[^)\s]*(?:\s+"[^"]*")?\)/;
const MARKDOWN_MARK = /\*+|__|~~|`+/;
const MARKDOWN_ESCAPE = /\\([!-\/:-@[-`{-~])/;

/** As the chat tells an editor's message (HTML) from a plain or Markdown one. */
const isHtml = (body: SQL) => sql`(${body} ~ ${re(/^\s*</)} AND ${body} ~* ${re(/<\/?[a-z][\s>]/)} OR ${body} ~* ${re(HTML_BLOCK_FIRST)})`;
const decoded = (text: SQL) => [['&nbsp;', ' '], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "''"], ['&amp;', '&']]
  .reduce((read, [entity, sign]) => sql`replace(${read}, ${sql.raw(`'${entity}'`)}, ${sql.raw(`'${sign}'`)})`, text);
const oneSpace = (text: SQL) => sql`regexp_replace(translate(${text}, chr(160), ' '), ${re(/\s+/)}, ' ', 'g')`;

/**
 * What a stored message must hold for its words to match, and quick to look
 * for, so only few messages are read as a person sees them: the longest run
 * of letters and digits, or else a sign that is always stored as typed, and
 * the signs HTML writes in its own way. (A word with only a part of it in bold
 * is therefore not found.)
 */
function storedParts(words: string): SQL[] {
  const content = messages.content;
  const runs = words.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const part = runs.length > 0
    ? runs.reduce((longest, run) => (run.length > longest.length ? run : longest))
    : words.match(/[^\s&<>"'\\]/u)?.[0];
  return [
    ...(part ? [ilike(content, `%${escapeSearchLike(part)}%`)] : []),
    ...(words.includes('&') ? [sql`${content} LIKE '%&%'`] : []),
    ...(words.includes('<') ? [sql`(${content} LIKE '%&lt;%' OR ${content} NOT LIKE '<%' AND ${content} LIKE '%<%')`] : []),
    ...(words.includes('>') ? [sql`(${content} LIKE '%&gt;%' OR ${content} NOT LIKE '<%' AND ${content} LIKE '%>%')`] : []),
  ];
}

/**
 * Messages in which a person can read `query`: letter case, line breaks and
 * bold words make no difference; tags, ids, markers and the address behind a
 * link are not read. `%` and `_` stand for themselves.
 */
export function messageSearchMatch(query: string): SQL {
  const words = query.replace(/[\s\u00a0]+/g, ' ');
  const pattern = `%${escapeSearchLike(words)}%`;
  const body = sql`shown.body`;
  const unlinked = without(body, MARKDOWN_LINK, String.raw`\1`);
  const content = sql`${messages.content}`;
  const visible = sql`(SELECT CASE WHEN ${isHtml(sql`shown.written`)}
      THEN ${oneSpace(decoded(without(without(body, LINE_TAG, ' '), ANY_TAG)))} ILIKE ${pattern}
      ELSE ${oneSpace(unlinked)} ILIKE ${pattern}
        OR ${oneSpace(decoded(without(without(unlinked, MARKDOWN_MARK), MARKDOWN_ESCAPE, String.raw`\1`)))} ILIKE ${pattern} END
    FROM (SELECT ${without(without(content, FILE_MARKER, String.raw` \1 `), OTHER_MARKER)} AS body, ${without(content, FILE_MARKER)} AS written) shown)`;
  return and(...storedParts(words), visible)!;
}

/** Webhooks escape literal hyphens and dots in Markdown. Keep the original match for all messages. */
export function withWebhookMatch(query: string, plain: SQL, content: Column | SQL, metadata: Column | SQL): SQL {
  if (!/[.-]/.test(query)) return plain;
  // A literal backslash is itself doubled in webhook Markdown.
  const stored = query.replace(/[\\.-]/g, '\\$&');
  return or(plain, and(
    sql`jsonb_typeof(${metadata} -> 'channel_hook') = 'object'`,
    ilike(content, `%${escapeSearchLike(stored)}%`),
  ))!;
}
