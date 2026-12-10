/**
 * Incoming channel webhooks (167 HOOKS H1): turns a Slack-style webhook
 * payload (`text`, `blocks`, `attachments`) into Deft chat markdown.
 *
 * Literal text from the payload can never become a link, an image, raw
 * HTML, code, a native reference (`[[deft:…]]`), a file or clip marker, or
 * the `data-deft-ref-kind` literal the mention trigger looks for (see
 * escapeLiteral and harden). The only links in the result are the ones this
 * module builds itself, and only for `http:`, `https:` and `mailto:`
 * addresses. Code keeps its text as code spans; the raw-text markers are
 * broken with a zero-width space everywhere, code included.
 *
 * Order, for mrkdwn: read Slack's `<…>` forms first, then undo Slack's
 * `&lt; &gt; &amp;` escapes, then make the text harmless.
 */

/** Literal text, or markdown this module built (a link or code spans). */
type Piece = { md: string } | { text: string };

const ZWSP = '\u200B';
const SAFE_LINK_SCHEME = /^(https?:\/\/|mailto:)/i;
const ENTITY_START = /&(?=#?[A-Za-z0-9]+;)/g;
const TRIGGER_LITERAL = /data-deft-ref-kind/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A payload string with its line endings made `\n`: markdown also ends a
 * line at a bare `\r`, which code spans split on `\n` would not see. */
function str(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : '';
}

/** How deep a payload's nested elements are read. */
const MAX_DEPTH = 32;

/** Slack's own three escapes, undone in one pass. */
function unescapeSlack(text: string): string {
  return text.replace(/&(amp|lt|gt);/g, (_, name: string) => (name === 'amp' ? '&' : name === 'lt' ? '<' : '>'));
}

/**
 * Literal text, made inert for Deft's markdown renderer: every character
 * that could start a link, an image, HTML, code, a table cell or a fence is
 * escaped, and so is `&` where it starts an entity. `<@` keeps a zero-width
 * space so the chat renderer's person form never matches the text.
 */
function escapeLiteral(text: string): string {
  return text
    .replace(/[\\[\]<!`|]/g, (ch) => `\\${ch}`)
    .replace(/~{3,}/g, (run) => run.replace(/~/g, '\\~'))
    .replace(ENTITY_START, '\\&')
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

/** A link address in markdown, with characters that could end it, or start
 * code next to it, encoded, and the trigger literal broken. */
function encodeHref(url: string): string {
  return url
    .replace(/[()<>\s\\[\]`]/g, (ch) => encodeURIComponent(ch).replace(/[()]/g, (p) => (p === '(' ? '%28' : '%29')))
    .replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}%2D${m.slice(14)}`);
}

/**
 * Last pass over the whole post, whatever each part was: no `[[` (native
 * references, file and clip markers), no mention trigger literal, and no
 * `<@` anywhere, even where two parts meet.
 */
function harden(content: string): string {
  return content
    .replace(/\[(?=\[)/g, `[${ZWSP}`)
    .replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}${ZWSP}${m.slice(13)}`)
    .replace(/<(?=@)/g, `<${ZWSP}`);
}

function link(label: string, url: string): string {
  return `[${escapeLiteral(label)}](${encodeHref(url)})`;
}

/** Slack mrkdwn emphasis in literal text: *b* → **b**, _i_ → *i*, ~s~ → ~~s~~. */
function emphasis(text: string): string {
  // A closing mark may sit before an escaped character (`*done*!` is `*done*\!`).
  const around = (mark: string) => new RegExp(
    `(^|[\\s(])\\${mark}([^\\s${mark}](?:[^${mark}\\n]*[^\\s${mark}])?)\\${mark}(?=$|[\\s).,!?:;\\\\])`, 'g',
  );
  return text
    .replace(around('*'), '$1**$2**')
    .replace(around('_'), '$1*$2*')
    .replace(around('~'), '$1~~$2~~');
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
  // A bare address is a link with itself as the label, so its last
  // character (`!`, `&`) can never join the part that follows it.
  if (SAFE_LINK_SCHEME.test(url)) return { md: link(shown || url, url) };
  return { text: shown || url };
}

/** Slack mrkdwn outside code: literal text and the `<…>` forms. */
function prosePieces(text: string, pieces: Piece[]): void {
  let at = 0;
  for (const match of text.matchAll(/<([^<>\n]*)>/g)) {
    if (match.index! > at) pieces.push({ text: unescapeSlack(text.slice(at, match.index)) });
    pieces.push(angleForm(match[1]!));
    at = match.index! + match[0].length;
  }
  if (at < text.length) pieces.push({ text: unescapeSlack(text.slice(at)) });
}

/**
 * Pieces → markdown. All neighbouring literal text is joined and escaped as
 * one, so nothing that escaping would break (an entity, a fence, `<@`) can
 * be split across a Slack form or an empty code span and joined again
 * afterwards. Two code spans that touch get a zero-width space between them,
 * so their backtick runs never merge.
 */
function renderPieces(pieces: Piece[]): string {
  let out = '';
  let literal = '';
  const flush = () => {
    if (literal) out += emphasis(escapeLiteral(literal));
    literal = '';
  };
  for (const piece of pieces) {
    if ('text' in piece) {
      literal += piece.text;
      continue;
    }
    flush();
    if (out.endsWith('`') && piece.md.startsWith('`')) out += ZWSP;
    out += piece.md;
  }
  flush();
  return out;
}

/** Slack mrkdwn → markdown; code keeps its text, as code spans. */
export function mrkdwnToMarkdown(input: string): string {
  const text = str(input);
  const pieces: Piece[] = [];
  let at = 0;
  for (const match of text.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)) {
    prosePieces(text.slice(at, match.index), pieces);
    const code = codeSpans(match[0]);
    if (code) pieces.push({ md: code });
    at = match.index! + match[0].length;
  }
  prosePieces(text.slice(at), pieces);
  return renderPieces(pieces);
}

/** A Slack text object: mrkdwn is converted, plain_text is literal. */
function textObject(value: unknown): string {
  if (typeof value === 'string') return mrkdwnToMarkdown(value);
  if (!isRecord(value)) return '';
  const text = str(value.text);
  return value.type === 'plain_text' ? escapeLiteral(text) : mrkdwnToMarkdown(text);
}

/** The plain text of a rich_text element tree. */
function richTextPlain(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) return '';
  if (Array.isArray(value)) return value.map((item) => richTextPlain(item, depth + 1)).join('');
  if (!isRecord(value)) return '';
  switch (value.type) {
    case 'text': return str(value.text);
    case 'link': return str(value.text) || str(value.url);
    case 'user': return `@${str(value.user_id)}`;
    case 'usergroup': return `@${str(value.usergroup_id)}`;
    case 'channel': return `#${str(value.channel_id)}`;
    case 'broadcast': return `@${str(value.range)}`;
    case 'emoji': return `:${str(value.name)}:`;
    case 'rich_text_list': return Array.isArray(value.elements) ? value.elements.map((item) => richTextPlain(item, depth + 1)).join('\n') : '';
    default: return richTextPlain(value.elements, depth + 1);
  }
}

function imageAsLink(url: string, alt: string): string {
  return SAFE_LINK_SCHEME.test(url) && !/^mailto:/i.test(url) ? link(alt || url, url) : escapeLiteral(alt);
}

function block(value: unknown): string {
  if (!isRecord(value)) return '';
  switch (value.type) {
    case 'header': {
      const text = textObject(value.text).trim();
      return text ? `### ${text}` : '';
    }
    case 'section': {
      const lines = [textObject(value.text).trim()];
      if (Array.isArray(value.fields)) for (const field of value.fields) lines.push(textObject(field).trim());
      return lines.filter(Boolean).join('\n');
    }
    case 'context': {
      const parts = Array.isArray(value.elements)
        ? value.elements.map((el) => (isRecord(el) && el.type === 'image' ? escapeLiteral(str(el.alt_text)) : textObject(el).trim())).filter(Boolean)
        : [];
      return parts.length ? `*${parts.join(' · ')}*` : '';
    }
    case 'divider': return '---';
    case 'rich_text': return escapeLiteral(richTextPlain(value.elements)).trim();
    case 'image': return imageAsLink(str(value.image_url), str(value.alt_text));
    default: return '';
  }
}

function attachment(value: unknown): string {
  if (!isRecord(value)) return '';
  const lines: string[] = [];
  const pretext = mrkdwnToMarkdown(str(value.pretext)).trim();
  if (pretext) lines.push(pretext);
  const title = str(value.title);
  const titleLink = str(value.title_link).trim();
  if (title) lines.push(SAFE_LINK_SCHEME.test(titleLink) ? link(title, titleLink) : escapeLiteral(title));
  const text = mrkdwnToMarkdown(str(value.text)).trim();
  if (text) lines.push(text);
  if (Array.isArray(value.fields)) {
    for (const field of value.fields) {
      if (!isRecord(field)) continue;
      const fieldTitle = escapeLiteral(str(field.title)).trim();
      const fieldValue = mrkdwnToMarkdown(str(field.value)).trim();
      if (fieldTitle || fieldValue) lines.push(fieldTitle ? `**${fieldTitle}**: ${fieldValue}` : fieldValue);
    }
  }
  if (lines.length === 0) {
    const fallback = escapeLiteral(str(value.fallback)).trim();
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
 * ignored by design.
 */
export function slackPayloadToMarkdown(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const fromBlocks = Array.isArray(body.blocks) ? body.blocks.map(block).filter(Boolean).join('\n\n').trim() : '';
  const main = fromBlocks || mrkdwnToMarkdown(str(body.text)).trim();
  const attachments = Array.isArray(body.attachments) ? body.attachments.map(attachment).filter(Boolean) : [];
  const content = [main, ...attachments].filter(Boolean).join('\n\n').trim();
  return content ? harden(neverStartsWithTag(content)) : null;
}
