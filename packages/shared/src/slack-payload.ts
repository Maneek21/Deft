/**
 * Incoming channel webhooks (167 HOOKS H1): turns a Slack-style webhook
 * payload (`text`, `blocks`, `attachments`) into Deft chat markdown.
 *
 * The guarantee is structural, not a list of known tricks:
 *
 * - Literal text from the payload has every ASCII punctuation mark that
 *   markdown gives a meaning to escaped with a backslash (CommonMark lets any
 *   ASCII punctuation be escaped), so it cannot start or end any block or
 *   inline syntax: no link, image, HTML, code, entity, emphasis, heading,
 *   list, quote, table, fence or rule. Leading spaces and tabs on every line
 *   become no-break spaces, so text cannot indent into a code block either.
 * - The only syntax in the result is what this module writes: links (only to
 *   `http:`, `https:` and `mailto:` addresses, from Slack's `<…>` forms,
 *   link elements and bare web addresses), emphasis around escaped text,
 *   one code span per line of code, and the block wrappers in block() and
 *   attachment().
 * - A link address is rebuilt from a small set of allowed characters, with
 *   everything else percent-encoded, so a link this module writes always
 *   parses as a link and none of its address is ever read as text.
 * - A last pass (harden) breaks the raw-text markers other readers look for
 *   (`[[`, escaped or not, the mention trigger literal, `<@`) everywhere,
 *   code included.
 *
 * Order, for mrkdwn: read Slack's `<…>` forms first, then undo Slack's
 * `&lt; &gt; &amp;` escapes, then make the text harmless.
 *
 * Conversion stops once the result is past the message length limit, so a
 * huge payload is refused quickly; a result is never cut.
 */

import { MAX_MESSAGE_CONTENT_LENGTH } from './message-limits';

/** Literal text, or markdown this module built (a link or code spans). */
type Piece = { md: string } | { text: string };

const ZWSP = '\u200b';
const NBSP = '\u00a0';
const SAFE_LINK_SCHEME = /^(https?:\/\/|mailto:)/i;
const TRIGGER_LITERAL = /data-deft-ref-kind/gi;
/**
 * Every ASCII punctuation mark except `"` `%` `'` `,` `/` `:` `;` `?` and
 * `@`, which start or end nothing in Deft's markdown on their own: `@` only
 * matters after `<`, which is escaped (and harden() breaks `<@` again), and
 * `:` only in a table row, which needs an unescaped `-`, or an autolink,
 * which needs an unescaped `.` in its domain.
 */
const MARKDOWN_PUNCTUATION = /[!#$&()*+\-.<=>[\\\]^_`{|}~]/g;
/** Characters a link address keeps as they are; `&` is written as `&amp;`
 * and everything else is percent-encoded. */
const HREF_KEEP = /^[A-Za-z0-9\-._~:/?#@!$'*+,;=%]$/;

/** Any character that shows: not a control, format or other default-ignorable
 * character (zero-width spaces and joiners, soft hyphens, direction marks,
 * variation selectors, fillers), the Braille blank, a space or a line
 * break. */
const VISIBLE = /[^\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}\s\u2800]/u;

/** How deep a payload's nested elements are read. */
const MAX_DEPTH = 32;

/** What is left of the length the result may reach before conversion stops. */
let budgetLeft = Infinity;

/** What is left of the text readSlackPayload lets a payload hold. */
let textLeft = Infinity;

class TextTooLong extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A payload string with its line endings made `\n`: markdown also ends a
 * line at a bare `\r`, which code spans split on `\n` would not see. Each
 * string is counted against the text cap before anything else reads it. */
function str(value: unknown): string {
  // Every field read counts at least one, so text-free elements count too.
  textLeft -= typeof value === 'string' ? Math.max(1, value.length) : 1;
  if (textLeft < 0) throw new TextTooLong();
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : '';
}

/** A converted part that goes into the result, trimmed, and counted against
 * the budget. Every part is counted once, here, by the length it keeps, so the
 * result is always at least as long as what was counted. */
function kept(part: string): string {
  const trimmed = part.trim();
  budgetLeft -= trimmed.length;
  return trimmed;
}

/** Each item through `convert`, until the result is past the length limit. */
function each(items: unknown, convert: (item: unknown) => string): string[] {
  const out: string[] = [];
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (budgetLeft < 0) break;
    const part = convert(item);
    if (part) out.push(part);
  }
  return out;
}

/** Slack's own three escapes, undone in one pass. */
function unescapeSlack(text: string): string {
  return text.replace(/&(amp|lt|gt);/g, (_, name: string) => (name === 'amp' ? '&' : name === 'lt' ? '<' : '>'));
}

/** Literal text, made inert: see the guarantee at the top of this file. The
 * trigger literal gets a zero-width space first, so the text shown never
 * spells it either. */
function escapeLiteral(text: string): string {
  return text
    .replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}${ZWSP}${m.slice(13)}`)
    .replace(MARKDOWN_PUNCTUATION, (ch) => `\\${ch}`)
    .replace(/\\<@/g, `\\<${ZWSP}@`);
}

/** Code keeps its text; markers are broken here and again in harden(). */
function breakCodeTokens(code: string): string {
  return code.replace(/\[(?=\[)/g, `[${ZWSP}`);
}

/**
 * One line of code as a code span. Its backtick run is longer than any in
 * the line, so nothing inside can close it, and a span is code wherever a
 * block puts it (a heading, a quote, a list, emphasis). A code block becomes
 * one span per line: a fence would stop being code when a heading or
 * emphasis is put in front of it.
 */
function codeLine(line: string): string {
  if (!line) return '';
  let longest = 0;
  for (const run of line.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const ticks = '`'.repeat(longest + 1);
  const pad = line.startsWith('`') || line.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${breakCodeTokens(line)}${pad}${ticks}`;
}

/** A Slack code span or block (with its backticks) as code spans; '' when
 * it holds nothing. */
function codeSpans(match: string): string {
  const fenced = match.startsWith('```') && match.length >= 6;
  const inner = fenced ? match.slice(3, -3).replace(/^\n/, '').replace(/\n$/, '') : match.slice(1, -1);
  const lines = unescapeSlack(inner).split('\n').map(codeLine);
  return lines.some(Boolean) ? lines.join('\n') : '';
}

/** A link address, rebuilt from the characters HREF_KEEP allows, so it is
 * always read as one address, and with the trigger literal broken. The
 * scheme is lowercased: the chat renderer keeps only lowercase ones. */
function encodeHref(url: string): string {
  let out = '';
  for (const ch of url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:/, (scheme) => scheme.toLowerCase())) {
    if (HREF_KEEP.test(ch)) out += ch;
    else if (ch === '&') out += '&amp;';
    else {
      const code = ch.codePointAt(0)!;
      if (code < 0x80) out += `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
      else if (code >= 0xd800 && code <= 0xdfff) out += '%EF%BF%BD'; // a lone surrogate
      else out += encodeURIComponent(ch);
    }
  }
  return out.replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}%2D${m.slice(14)}`);
}

/**
 * Last pass over the whole post, whatever each part was: no `[[` (native
 * references, file and clip markers), no mention trigger literal, no `<@`
 * anywhere, even where two parts meet, and no line that starts with a space
 * or tab (an indented code block).
 */
function harden(content: string): string {
  return content
    .replace(/\[(?=\[)/g, `[${ZWSP}`)
    // The escaped form too: a markdown reader that splits the text (an
    // autolinked address before it, say) may no longer know it was escaped.
    .replace(/\\\[(?=\\\[)/g, `\\[${ZWSP}`)
    .replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}${ZWSP}${m.slice(13)}`)
    .replace(/<(?=@)/g, `<${ZWSP}`)
    .replace(/^[ \t]+/gm, (ws) => ws.replace(/\t/g, NBSP.repeat(4)).replace(/ /g, NBSP));
}

/** A link this module writes. A label that shows nothing is replaced by the
 * address, so no link is invisible. The label is one line, so a blank line can
 * never split the link. Split rather than matched with a pattern, so a long
 * run of spaces costs time in step with its length. */
function link(label: string, url: string): string {
  const shown = VISIBLE.test(label) ? label : url;
  const oneLine = shown.includes('\n') ? shown.split('\n').map((part) => part.trim()).filter(Boolean).join(' ') : shown;
  return `[${escapeLiteral(oneLine)}](${encodeHref(url)})`;
}

/** Slack mrkdwn emphasis, read from the raw text: *b* → **b**, _i_ → *i*,
 * ~s~ → ~~s~~. The marks are this module's; everything between is escaped. */
const EMPHASIS: ReadonlyArray<{ re: RegExp; md: string }> = [
  { re: /(^|[\s(])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=$|[\s).,!?:;])/g, md: '**' },
  { re: /(^|[\s(])_([^\s_](?:[^_\n]*[^\s_])?)_(?=$|[\s).,!?:;])/g, md: '*' },
  { re: /(^|[\s(])~([^\s~](?:[^~\n]*[^\s~])?)~(?=$|[\s).,!?:;])/g, md: '~~' },
];

function styled(text: string, level = 0): string {
  if (level >= EMPHASIS.length) return escapeLiteral(text);
  const { re, md } = EMPHASIS[level]!;
  let out = '';
  let at = 0;
  for (const match of text.matchAll(re)) {
    const open = match.index! + match[1]!.length;
    out += styled(text.slice(at, open), level + 1) + md + styled(match[2]!, level + 1) + md;
    at = match.index! + match[0].length;
  }
  return out + styled(text.slice(at), level + 1);
}

/** One Slack `<…>` form. */
function angleForm(inner: string): Piece {
  const bar = inner.indexOf('|');
  const head = bar === -1 ? inner : inner.slice(0, bar);
  const label = bar === -1 ? '' : inner.slice(bar + 1);
  if (head.startsWith('!')) {
    const name = head.slice(1).split('^')[0]!;
    if (['channel', 'here', 'everyone'].includes(name)) return { text: `@${name}` };
    return { text: unescapeSlack(label) };
  }
  if (head.startsWith('@')) return { text: `@${unescapeSlack(label || head.slice(1))}` };
  if (head.startsWith('#')) return { text: `#${unescapeSlack(label || head.slice(1))}` };
  const url = unescapeSlack(head).trim();
  const shown = unescapeSlack(label);
  // A bare address is a link with itself as the label.
  if (SAFE_LINK_SCHEME.test(url)) return { md: link(shown || url, url) };
  return { text: shown || url };
}

/** A bare web address in text, as Slack shows it: without the punctuation
 * that ends the sentence around it, and with a `)` only when it closes a `(`
 * in the address. */
function trimBareUrl(raw: string): string {
  let end = raw.length;
  let opens = 0;
  let closes = 0;
  for (const ch of raw) {
    if (ch === '(') opens++;
    else if (ch === ')') closes++;
  }
  for (;;) {
    const last = raw[end - 1];
    if (last !== undefined && '.,;:!?\'"]}*_~'.includes(last)) end--;
    else if (last === ')' && closes > opens) { end--; closes--; }
    else return raw.slice(0, end);
  }
}

/** Literal text, with each bare web address in it made a link of its own. */
function textPieces(text: string, pieces: Piece[]): void {
  let at = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>]+/gi)) {
    const url = trimBareUrl(match[0]);
    if (!/^https?:\/\/./i.test(url)) continue;
    if (match.index! > at) pieces.push({ text: text.slice(at, match.index) });
    pieces.push({ md: link(url, url) });
    at = match.index! + url.length;
  }
  if (at < text.length) pieces.push({ text: text.slice(at) });
}

/** Slack mrkdwn outside code: literal text and the `<…>` forms. */
function prosePieces(text: string, pieces: Piece[]): void {
  let at = 0;
  for (const match of text.matchAll(/<([^<>\n]*)>/g)) {
    if (match.index! > at) textPieces(unescapeSlack(text.slice(at, match.index)), pieces);
    pieces.push(angleForm(match[1]!));
    at = match.index! + match[0].length;
  }
  if (at < text.length) textPieces(unescapeSlack(text.slice(at)), pieces);
}

/**
 * Pieces → markdown. Neighbouring literal text is joined before emphasis is
 * read, so a Slack form or an empty code span between two marks never
 * changes what is emphasised. Two code spans that touch get a zero-width
 * space between them, so their backtick runs never merge.
 */
function renderPieces(pieces: Piece[], literalText: (text: string) => string = styled): string {
  // Parts go into a list and are joined once; reading the end of a growing
  // string on every piece would cost time in step with its square.
  const out: string[] = [];
  let endsWithBacktick = false;
  const put = (part: string) => {
    if (!part) return;
    out.push(part);
    endsWithBacktick = part.endsWith('`');
  };
  let literal: string[] = [];
  const flush = () => {
    if (literal.length) put(literalText(literal.join('')));
    literal = [];
  };
  for (const piece of pieces) {
    if ('text' in piece) {
      literal.push(piece.text);
      continue;
    }
    flush();
    if (endsWithBacktick && piece.md.startsWith('`')) put(ZWSP);
    put(piece.md);
  }
  flush();
  return out.join('');
}

/** Slack mrkdwn (a string already read with str()) → markdown; code keeps
 * its text, as code spans. Code and
 * Slack's `<…>` forms are read from the left, so a link whose label holds
 * code stays one link, and code that holds a form stays code. */
function mrkdwnToMarkdown(text: string): string {
  const pieces: Piece[] = [];
  let at = 0;
  for (const match of text.matchAll(/```[\s\S]*?```|<[^<>\n]*>|`[^`\n]+`/g)) {
    prosePieces(text.slice(at, match.index), pieces);
    if (match[0].startsWith('<')) prosePieces(match[0], pieces);
    else {
      const code = codeSpans(match[0]);
      if (code) pieces.push({ md: code });
    }
    at = match.index! + match[0].length;
  }
  prosePieces(text.slice(at), pieces);
  return renderPieces(pieces);
}

/** A Slack text object: mrkdwn is converted, plain_text is literal. */
function textObject(value: unknown): string {
  if (typeof value === 'string') return mrkdwnToMarkdown(str(value));
  if (!isRecord(value)) return '';
  const text = str(value.text);
  return value.type === 'plain_text' ? escapeLiteral(text) : mrkdwnToMarkdown(text);
}

/**
 * A rich_text element tree as pieces. Text is literal (a bare web address in
 * it is a link); a link element is a link, label plus address, when its
 * address is http, https or mailto, and its label as text otherwise.
 */
function richTextPieces(value: unknown, pieces: Piece[], depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) richTextPieces(item, pieces, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  switch (value.type) {
    case 'text': textPieces(str(value.text), pieces); return;
    case 'link': {
      const url = str(value.url).trim();
      const label = str(value.text);
      pieces.push(SAFE_LINK_SCHEME.test(url) ? { md: link(label || url, url) } : { text: label || url });
      return;
    }
    case 'user': pieces.push({ text: `@${str(value.user_id)}` }); return;
    case 'usergroup': pieces.push({ text: `@${str(value.usergroup_id)}` }); return;
    case 'channel': pieces.push({ text: `#${str(value.channel_id)}` }); return;
    case 'broadcast': pieces.push({ text: `@${str(value.range)}` }); return;
    case 'emoji': pieces.push({ text: `:${str(value.name)}:` }); return;
    case 'rich_text_list': {
      if (!Array.isArray(value.elements)) return;
      value.elements.forEach((item, i) => {
        if (i > 0) pieces.push({ text: '\n' });
        richTextPieces(item, pieces, depth + 1);
      });
      return;
    }
    default: richTextPieces(value.elements, pieces, depth + 1);
  }
}

/** A rich_text block → markdown. Its text has no Slack emphasis syntax (the
 * style is in each element), so literal text is only escaped. */
function richTextToMarkdown(elements: unknown): string {
  const pieces: Piece[] = [];
  richTextPieces(elements, pieces);
  return renderPieces(pieces, escapeLiteral);
}

function imageAsLink(url: string, alt: string): string {
  return SAFE_LINK_SCHEME.test(url) && !/^mailto:/i.test(url) ? link(alt || url, url) : escapeLiteral(alt);
}

function block(value: unknown): string {
  if (!isRecord(value)) return '';
  switch (value.type) {
    case 'header': {
      const text = kept(textObject(value.text));
      return text ? `### ${text}` : '';
    }
    case 'section': {
      const lines = [kept(textObject(value.text)), ...each(value.fields, (field) => kept(textObject(field)))];
      return lines.filter(Boolean).join('\n');
    }
    case 'context': {
      const parts = each(value.elements, (el) => kept(isRecord(el) && el.type === 'image' ? escapeLiteral(str(el.alt_text)) : textObject(el)));
      return parts.length ? `*${parts.join(' · ')}*` : '';
    }
    case 'divider': return '---';
    case 'rich_text': return kept(richTextToMarkdown(value.elements));
    case 'image': return kept(imageAsLink(str(value.image_url), str(value.alt_text)));
    default: return '';
  }
}

function attachment(value: unknown): string {
  if (!isRecord(value)) return '';
  const lines: string[] = [];
  const pretext = kept(mrkdwnToMarkdown(str(value.pretext)));
  if (pretext) lines.push(pretext);
  const title = str(value.title);
  const titleLink = str(value.title_link).trim();
  if (title) {
    const shown = kept(SAFE_LINK_SCHEME.test(titleLink) ? link(title, titleLink) : escapeLiteral(title));
    if (shown) lines.push(shown);
  }
  const text = kept(mrkdwnToMarkdown(str(value.text)));
  if (text) lines.push(text);
  lines.push(...each(value.fields, (field) => {
    if (!isRecord(field)) return '';
    const fieldTitle = kept(escapeLiteral(str(field.title)));
    const fieldValue = kept(mrkdwnToMarkdown(str(field.value)));
    return fieldTitle ? `**${fieldTitle}**: ${fieldValue}` : fieldValue;
  }));
  if (lines.length === 0) {
    const fallback = kept(escapeLiteral(str(value.fallback)));
    if (fallback) lines.push(fallback);
  }
  return lines.join('\n');
}

/** Deft's chat renderer reads a post that starts with `<` as HTML. */
function neverStartsWithTag(content: string): string {
  const visible = content.replace(/\[\[file:[^\]]*\]\]/g, '').trim();
  return visible.startsWith('<') ? `\\${content}` : content;
}

/**
 * Slack-style payload → Deft markdown, or null when it has nothing to post.
 * Blocks win over `text` (as in Slack, where `text` is the notification
 * fallback); attachments follow. `username`, `icon_*` and `channel` are
 * ignored by design. Conversion stops once the result is longer than
 * `maxLength`; the caller refuses such a result, so it is never cut.
 */
export function slackPayloadToMarkdown(body: unknown, maxLength: number = MAX_MESSAGE_CONTENT_LENGTH): string | null {
  if (!isRecord(body)) return null;
  budgetLeft = maxLength;
  try {
    const fromBlocks = each(body.blocks, block).join('\n\n').trim();
    const main = fromBlocks || kept(mrkdwnToMarkdown(str(body.text)));
    const attachments = each(body.attachments, attachment);
    const content = [main, ...attachments].filter(Boolean).join('\n\n').trim();
    return content && VISIBLE.test(content) ? harden(neverStartsWithTag(content)) : null;
  } finally {
    budgetLeft = Infinity;
  }
}

/** The most text a payload may hold, all fields together: Slack's own message
 * limit. Reading stops past it, before the rest is converted, so a large
 * payload costs little; a stored post is still limited by `maxLength`. */
export const SLACK_PAYLOAD_TEXT_MAX = 40_000;

export type SlackPayloadRead = { content: string | null; textTooLong: boolean };

/** slackPayloadToMarkdown, with the payload's text capped at
 * SLACK_PAYLOAD_TEXT_MAX. Past the cap the payload is refused unconverted:
 * `textTooLong` is true and `content` null. */
export function readSlackPayload(body: unknown, maxLength: number = MAX_MESSAGE_CONTENT_LENGTH): SlackPayloadRead {
  textLeft = SLACK_PAYLOAD_TEXT_MAX;
  try {
    return { content: slackPayloadToMarkdown(body, maxLength), textTooLong: false };
  } catch (err) {
    if (err instanceof TextTooLong) return { content: null, textTooLong: true };
    throw err;
  } finally {
    textLeft = Infinity;
  }
}
