import { and, ilike, sql, type SQL } from 'drizzle-orm';
import { messages } from '@deft/db/schema';
import { escapeSearchLike } from './search-like.js';

/** A regular expression as SQL text. */
const re = (pattern: RegExp) => sql.raw(`'${pattern.source.replace(/'/g, "''")}'`);
const without = (text: SQL, pattern: RegExp, by = '') => sql`regexp_replace(${text}, ${re(pattern)}, ${sql.raw(`'${by}'`)}, ${sql.raw(pattern.multiline ? "'gin'" : "'gi'")})`;

// Each expression reads a long message in a time that grows with its length: none looks ahead or back,
// and what one of them looks for ends where the next of its kind starts (a tag at a `<` outside quotes).

const FILE_MARKER = /\[\[file:(?:[^:\[\]]|\[[^:\[\]])*:((?:[^:\[\]]|\[[^:\[\]])*):(?:[^\[\]]|\[[^\[\]])*\]\]/;
const OTHER_MARKER = /\[\[(?:deft|clip):(?:[^\[\]]|\[[^\[\]])*\]\]/;
const HTML_BLOCK_FIRST = /^\s*<(?:pre|ul|ol|blockquote|h[1-6]|hr|img|table)[\s>]/;
const LINE_TAG = /<\/?(?:p|br|div|li|ul|ol|h[1-6]|hr|pre|blockquote|table|tr|td|th)(?:\s(?:"[^"]*"|'[^']*'|[^'"<>])*)?\/?>/;
const ANY_TAG = /<[a-z\/!](?:"[^"]*"|'[^']*'|[^'"<>])*>/;
const MARKDOWN_LINK = /!?\[([^\[\]]*)\]\((?:https?:|mailto:|\/|#)(?:\(|(?:\[[^\s()\[\]]*\])*[^\s()\[])*(?:\[[^\s()\[\]]*\])*(?:\s+"[^"]*")?\)/;
const MARKDOWN_MARK = /\*+|__|~~|`+/;
const MARKDOWN_ESCAPE = /\\([!-\/:-@[-`{-~])/;

/** An older mention, `<@id|Riya>`, as plain text writes it and as HTML does. */
const OLD_MENTION = /<@[^|<>]+\|([^<>]+)>/;
const OLD_MENTION_IN_HTML = /&lt;@[^|&<>]+\|((?:[^&<>]|(?:&(?:gt?)?)*&(?:[^&<>g]|g[^&<>t]|gt[^&<>;]))+(?:&(?:gt?)?)*|(?:&(?:gt?)?)+)&gt;/;
/** The line that opens a block of code, with its language. */
const CODE_FENCE = /(^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?```+)[^\n`]*$/m;
/** Text in which every `<` opens a tag that ends, with no other `<` or `>` in it. */
const WHOLE_TAGS = /^(?:[^<]|<[a-z\/!](?:[^<>"']|"[^<>"]*"|'[^<>']*')*>)*$/;

/** As the chat tells an editor's message (HTML) from a plain or Markdown one. */
const isHtml = (body: SQL) => sql`(${body} ~ ${re(/^\s*</)} AND (${body} ~* ${re(/<\/?(?:[a-z]|pre)[\s>]/)} OR ${body} ~* ${re(HTML_BLOCK_FIRST)}))`;
const decoded = (text: SQL) => [['&nbsp;', ' '], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "''"], ['&amp;', '&']]
  .reduce((read, [entity, sign]) => sql`replace(${read}, ${sql.raw(`'${entity}'`)}, ${sql.raw(`'${sign}'`)})`, text);
/** The message holds a marker or an older mention, which are not read as they are stored. */
const isMarked = (content: SQL) => sql`(${content} LIKE '%[[%' OR ${content} LIKE '%<@%' OR ${content} LIKE '%&lt;@%')`;

/** The words of a search with one space between them, as `shownMatch` looks for them. */
const wordsOf = (query: string) => query.replace(/[\s\u00a0]+/g, ' ').trim();

/** How a sign may be stored, as a regular expression: HTML writes some in its own way. */
const STORED_SIGN: Record<string, string> = { '"': '"|&quot;', "'": "''|&#39;", '<': '&lt;', '>': '>|&gt;', '&': '&' };

/**
 * What a stored message must hold for its words to match, and quick to look
 * for, so only few messages are read as a person sees them: the longest run
 * of letters and digits, or else one sign, and in HTML that part somewhere
 * outside the tags. It never leaves out a message that `shownMatch` finds,
 * but for a word with only a part of it in bold.
 */
export function quickMatch(query: string, content: SQL = sql`${messages.content}`): SQL[] {
  const words = wordsOf(query);
  const runs = words.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const run = runs.reduce((longest, next) => (next.length > longest.length ? next : longest), '');
  const sign = run ? '' : words.match(/[^\s&<>"']/u)?.[0] ?? words[0] ?? '';
  const stored = (like: string, entity: string) => sql`(${content} LIKE ${sql.raw(`'%${like}%'`)} OR ${content} LIKE ${sql.raw(`'%${entity}%'`)})`;
  // A search as long as an address can be is no regular expression to build.
  const outside = run ? sql`lower(${Array.from(run).slice(0, 40).join('')})`
    : sign in STORED_SIGN ? sql.raw(`'(?:${STORED_SIGN[sign]})'`) : sql`lower(${sign.replace(/[!-/:-@[-`{-~]/, String.raw`\$&`)})`;
  return [
    ...(run || !(sign in STORED_SIGN) ? [ilike(content, `%${escapeSearchLike(run || sign)}%`)] : []),
    ...(words.includes('&') ? [sql`${content} LIKE '%&%'`] : []),
    ...(words.includes('<') ? [stored('<', '&lt;')] : []),
    ...(words.includes('>') ? [stored('>', '&gt;')] : []),
    ...(words.includes('"') ? [stored('"', '&quot;')] : []),
    ...(words.includes("'") ? [stored("''", '&#39;')] : []),
    sql`(${content} LIKE '%[[%' OR NOT ${isHtml(content)} OR lower(${content}) ~ ('(?:^|>)[^<>]*' || ${outside}) OR ${content} !~* ${re(WHOLE_TAGS)})`,
  ];
}

/** The messages in which a person can read the words. Each one is read whole: see `quickMatch`. */
export function shownMatch(query: string, content: SQL = sql`${messages.content}`): SQL {
  const words = wordsOf(query);
  const pattern = `%${escapeSearchLike(words)}%`;
  // Line breaks and empty space matter only between two words.
  const spaced = (text: SQL) => (words.includes(' ') ? sql`regexp_replace(${text}, ${re(/[\s\u00a0]+/)}, ' ', 'g')` : text);
  // `OFFSET 0` keeps what is read twice from being worked out twice.
  const holds = (body: SQL, written: SQL) => {
    const unfenced = sql`CASE WHEN ${content} LIKE '%\`\`\`%' THEN ${without(body, CODE_FENCE, String.raw`\1`)} ELSE ${body} END`;
    const unlinked = sql`CASE WHEN ${content} LIKE '%](%' THEN ${without(sql`code.unfenced`, MARKDOWN_LINK, String.raw`\1`)} ELSE code.unfenced END`;
    const read = sql`md.unlinked`;
    return sql`CASE WHEN ${isHtml(written)}
      THEN ${spaced(decoded(without(without(body, LINE_TAG, ' '), ANY_TAG)))} ILIKE ${pattern}
      ELSE (SELECT ${spaced(read)} ILIKE ${pattern}
        OR ${spaced(decoded(without(without(read, MARKDOWN_MARK), MARKDOWN_ESCAPE, String.raw`\1`)))} ILIKE ${pattern}
        FROM (SELECT ${unlinked} AS unlinked FROM (SELECT ${unfenced} AS unfenced OFFSET 0) code OFFSET 0) md) END`;
  };
  const unmarked = without(without(content, FILE_MARKER, String.raw` \1 `), OTHER_MARKER);
  const named = without(without(unmarked, OLD_MENTION, String.raw`@\1`), OLD_MENTION_IN_HTML, String.raw`@\1`);
  return sql`CASE WHEN ${isMarked(content)} THEN ${holds(named, without(content, FILE_MARKER))} ELSE ${holds(content, content)} END`;
}

/**
 * Messages in which a person can read `query`: letter case, line breaks and
 * bold words make no difference; tags, ids, markers and the address behind a
 * link are not read. `%` and `_` stand for themselves. No words find nothing.
 */
export function messageSearchMatch(query: string, content: SQL = sql`${messages.content}`): SQL {
  if (!wordsOf(query)) return sql`false`;
  return and(...quickMatch(query, content), shownMatch(query, content))!;
}
