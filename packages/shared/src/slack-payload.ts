/**
 * Incoming channel webhooks (167 HOOKS H1): turns a Slack-style webhook
 * payload (`text`, `blocks`, `attachments`) into Deft chat markdown.
 *
 * Literal text from the payload can never become a link, an image, raw
 * HTML, a native reference (`[[deft:…]]`), a file or clip marker, or the
 * `data-deft-ref-kind` literal the mention trigger looks for: `\`, `[`, `]`
 * and `<` are escaped, and so is `&` where it starts an entity. The only
 * links in the result are the ones this module builds itself, and only for
 * `http:`, `https:` and `mailto:` addresses. Code keeps its text; inside it,
 * markers and the trigger literal are broken with a zero-width space.
 *
 * Order, for mrkdwn: read Slack's `<…>` forms first, then undo Slack's
 * `&lt; &gt; &amp;` escapes, then make the text harmless.
 */

type Piece = { md: string } | { text: string };

const ZWSP = '\u200B';
const SAFE_LINK_SCHEME = /^(https?:\/\/|mailto:)/i;
const ENTITY_START = /&(?=#?[A-Za-z0-9]+;)/g;
const TRIGGER_LITERAL = /data-deft-ref-kind/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Slack's own three escapes, undone in one pass. */
function unescapeSlack(text: string): string {
  return text.replace(/&(amp|lt|gt);/g, (_, name: string) => (name === 'amp' ? '&' : name === 'lt' ? '<' : '>'));
}

/** Literal text, made inert for Deft's markdown renderer and its triggers. */
function escapeLiteral(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/[[\]<]/g, (ch) => `\\${ch}`)
    .replace(ENTITY_START, '\\&')
    .replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}\\${m.slice(13)}`);
}

/** Code keeps its text; only markers and the trigger literal are broken. */
function breakCodeTokens(code: string): string {
  return code
    .replace(/\[\[/g, `[${ZWSP}[`)
    .replace(TRIGGER_LITERAL, (m) => `${m.slice(0, 13)}${ZWSP}${m.slice(13)}`);
}

/** A link address in markdown, with characters that could end it encoded. */
function encodeHref(url: string): string {
  return url.replace(/[()<>\s\\[\]]/g, (ch) => encodeURIComponent(ch).replace(/[()]/g, (p) => (p === '(' ? '%28' : '%29')));
}

function link(label: string, url: string): string {
  return `[${escapeLiteral(label)}](${encodeHref(url)})`;
}

/** Slack mrkdwn emphasis in literal text: *b* → **b**, _i_ → *i*, ~s~ → ~~s~~. */
function emphasis(text: string): string {
  const around = (mark: string, to: string) => new RegExp(
    `(^|[\\s(])\\${mark}([^\\s${mark}](?:[^${mark}\\n]*[^\\s${mark}])?)\\${mark}(?=$|[\\s).,!?:;])`, 'g',
  );
  return text
    .replace(around('*', '**'), '$1**$2**')
    .replace(around('_', '*'), '$1*$2*')
    .replace(around('~', '~~'), '$1~~$2~~');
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
  if (SAFE_LINK_SCHEME.test(url)) return shown ? { md: link(shown, url) } : { md: encodeHref(url) };
  return { text: shown || url };
}

/** Slack mrkdwn outside code → markdown. */
function mrkdwnProse(text: string): string {
  const pieces: Piece[] = [];
  let at = 0;
  for (const match of text.matchAll(/<([^<>\n]*)>/g)) {
    if (match.index! > at) pieces.push({ text: unescapeSlack(text.slice(at, match.index)) });
    pieces.push(angleForm(match[1]!));
    at = match.index! + match[0].length;
  }
  if (at < text.length) pieces.push({ text: unescapeSlack(text.slice(at)) });
  return pieces.map((piece) => ('md' in piece ? piece.md : emphasis(escapeLiteral(piece.text)))).join('');
}

/** Slack mrkdwn → markdown, keeping code spans and blocks as they are. */
export function mrkdwnToMarkdown(text: string): string {
  let out = '';
  let at = 0;
  for (const match of text.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)) {
    out += mrkdwnProse(text.slice(at, match.index));
    out += breakCodeTokens(unescapeSlack(match[0]));
    at = match.index! + match[0].length;
  }
  return out + mrkdwnProse(text.slice(at));
}

/** A Slack text object: mrkdwn is converted, plain_text is literal. */
function textObject(value: unknown): string {
  if (typeof value === 'string') return mrkdwnToMarkdown(value);
  if (!isRecord(value)) return '';
  const text = str(value.text);
  return value.type === 'plain_text' ? escapeLiteral(text) : mrkdwnToMarkdown(text);
}

/** The plain text of a rich_text element tree. */
function richTextPlain(value: unknown): string {
  if (Array.isArray(value)) return value.map(richTextPlain).join('');
  if (!isRecord(value)) return '';
  switch (value.type) {
    case 'text': return str(value.text);
    case 'link': return str(value.text) || str(value.url);
    case 'user': return `@${str(value.user_id)}`;
    case 'usergroup': return `@${str(value.usergroup_id)}`;
    case 'channel': return `#${str(value.channel_id)}`;
    case 'broadcast': return `@${str(value.range)}`;
    case 'emoji': return `:${str(value.name)}:`;
    case 'rich_text_list': return Array.isArray(value.elements) ? value.elements.map(richTextPlain).join('\n') : '';
    default: return richTextPlain(value.elements);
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
      if (Array.isArray(value.fields)) lines.push(...value.fields.map((field) => textObject(field).trim()));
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
  return content ? neverStartsWithTag(content) : null;
}
