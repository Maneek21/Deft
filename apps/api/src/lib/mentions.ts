// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { decodeHtmlEntitiesOnce } from '@deft/shared/rich-text';

export function parseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
  const userIds = new Set<string>();
  try {
    for (const ref of process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true' ? extractNativeMentions(content) : []) {
      if (ref.resource_type === 'person') userIds.add(ref.resource_id);
    }
  } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
  let here = false;
  let all = false;

  const mentionRegex = /<@([^|>]+)\|[^>]+>/g;
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    userIds.add(match[1]!);
  }

  // TipTap thread composers can submit the mention node before the web
  // serializer converts it to the canonical <@id|name> marker.
  const htmlMentionRegex = /<span\b[^>]*\bdata-mention-uuid=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
  while ((match = htmlMentionRegex.exec(content)) !== null) {
    const userId = match[1] ?? match[2] ?? match[3];
    if (userId) userIds.add(userId);
  }

  for (const id of userIds) if (BROADCAST_HANDLES.includes(id.toLowerCase())) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

/** Handles that always mean a broadcast: never a person, an agent alias or a group. */
export const BROADCAST_HANDLES = ['here', 'all', 'channel'];

const isBroadcastHandle = (id: string) => BROADCAST_HANDLES.includes(id.toLowerCase());
// Letters, digits and combining marks on either side make it part of a longer word.
const BROADCAST_WORD = /(?<![\p{L}\p{M}\p{N}_@.+-])@(here|all|channel)(?![\p{L}\p{M}\p{N}_@-]|\.[\p{L}\p{M}\p{N}])/giu;
// Elements that start a new line in the rendered message; other tags join the words around them.
const BLOCK_TAGS = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']);
// Elements whose content is never shown.
const OMITTED_TAGS = new Set(['noscript', 'script', 'style', 'template']);
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_MARKER = /[-*+]|\d{1,9}[.)]/y;
const TEXT_STOP = /[<`\n]/g;
// Stands in for a person's chip or token: it keeps the next word joined, as the message reads.
const HIDDEN = 'x';
// Code shows its characters, never as words; whitespace stays.
// Only its two ends can touch a word outside it, so only they are kept.
const isWhite = (char: string) => char === ' ' || char === '\n' || char === '\t' || char === '\f' || (char > '\x7f' && /\s/.test(char));
const codeEnd = (char: string) => (isWhite(char) ? ' ' : 'x');
const maskCode = (shown: string) => (shown.length > 1 ? codeEnd(shown[0]!) + codeEnd(shown[shown.length - 1]!) : shown && codeEnd(shown));
const decodeText = (raw: string) => (raw.includes('&') ? decodeHtmlEntitiesOnce(raw) : raw);
// A message shows as rich text when it starts with a tag (as the web client decides); otherwise as markdown.
const isRichText = (text: string) => text.startsWith('<') && /<\/?[a-z][\s>]/i.test(text);
const LINK_LABEL = String.raw`(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\])*`;
const LINK_TITLE = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)`;
// An inline markdown link or image: [text](destination "title").
const MARKDOWN_LINK = new RegExp(String.raw`(!?)\[(${LINK_LABEL})\]\([ \t\n]*(?:<[^<>\n]*>|(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*)(?:[ \t\n]+(?:${LINK_TITLE}))?[ \t\n]*\)`, 'g');
const INNER_LINK = new RegExp(MARKDOWN_LINK.source, 'g'); // for an image inside a link's text
// A full reference link: [text][label].
const REFERENCE_LINK = new RegExp(String.raw`\[(${LINK_LABEL})\]\[((?:[^\[\]\\]|\\.)+)\]`, 'g');
// A link definition on a line of its own: [label]: destination "title".
const DEFINITION = new RegExp(String.raw`^ {0,3}\[((?:[^\[\]\\]|\\.)+)\]:[ \t]*(?:<[^<>]*>|\S+)(?:[ \t]+(?:${LINK_TITLE}))?[ \t]*$`);
const DEFINITIONS = new RegExp(DEFINITION.source.slice(1, -1), 'gm');
const HEADING = /^#{1,6}(?:\s|$)/;
const referenceKey = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * @here / @all from either composer: the legacy token (<@here|here>) or plain
 * text. Plain text counts only when it shows as a word of its own in the
 * message as read: never inside code (backtick spans of any length, ``` or ~~~
 * fences, indented lines, <code>, <pre>), never in a comment, a script or an
 * unfinished tag, never inside an address such as ops@here.com, and never as
 * the label of a person's token or chip. @channel is an alias of @all.
 * A message that does not start with a tag shows as markdown: a link shows
 * only its text, an image and a link definition show nothing. "@**all**"
 * shows a bold @all but is doubtful, so it stays quiet.
 *
 * The message is read once, in order: whichever of code or markup starts
 * first wins, so a backtick inside a tag or a tag inside a code span is just
 * text. A long or deeply nested message costs time in proportion to its length.
 */
export function parseBroadcast(content: string): { here: boolean; all: boolean } {
  const words = visibleText(content).matchAll(BROADCAST_WORD);
  const found = new Set(Array.from(words, (match) => match[1]!.toLowerCase()));
  return { here: found.has('here'), all: found.has('all') || found.has('channel') };
}

/** The message as it reads, with hidden parts removed and broadcast tokens as plain words. */
function visibleText(source: string): string {
  const text = source.replace(/\r\n?/g, '\n');
  let out = '';
  const ticks = new BacktickRuns(text);
  const legacy = new LegacyTokens(text);
  const links = isRichText(text) ? null : new MarkdownLinks(text);
  const codeStack: string[] = [];
  const openCount = new Map<string, number>();
  let chipDepth = 0;
  let fence: string | null = null;
  let lineStart = true;
  let afterParagraph = false; // a link definition cannot break into a paragraph
  let stop = -1; // where the next "<", "`" or newline is
  let i = 0;
  while (i < text.length) {
    const hidden = codeStack.length > 0 || chipDepth > 0;
    if (!hidden && lineStart) {
      // Fences and indented code are read at the start of a line, inside quotes and list items.
      lineStart = false;
      const newline = text.indexOf('\n', i);
      const end = newline < 0 ? text.length : newline;
      const line = lineContent(text.slice(i, end));
      const opened: string | null = fence ? null : fenceOpening(line);
      if (fence || opened || /^ {4}/.test(line)) {
        if (fence && closesFence(line, fence)) fence = null;
        else if (!fence) fence = opened;
        afterParagraph = false;
        i = end;
        continue;
      }
      if (links && !afterParagraph && DEFINITION.test(line)) { i = end; continue; }
      afterParagraph = !!line.trim() && !HEADING.test(line);
    }
    if (hidden) {
      const next = text.indexOf('<', i);
      // Code shows its characters; a chip's own text is replaced by its stand-in.
      if (chipDepth === 0) out += maskCode(decodeText(text.slice(i, next < 0 ? text.length : next)));
      if (next < 0) break;
      i = next;
    } else {
      // The next stop is found again only once it is passed, so hidden markdown never rescans the text.
      if (stop < i) {
        TEXT_STOP.lastIndex = i;
        stop = TEXT_STOP.exec(text)?.index ?? text.length;
      }
      let next = stop;
      const link = links?.from(i);
      if (link && link.start < next) next = link.start;
      if (next > i) { out += decodeText(text.slice(i, next)); i = next; continue; }
      if (link?.start === i) { i = link.end; continue; } // markdown that shows nothing
      if (text[i] === '\n') { out += '\n'; lineStart = true; i++; continue; }
      if (text[i] === '`') {
        const run = ticks.at(i);
        const end = ticks.end(run);
        const close = ticks.close(run);
        if (close >= 0) {
          out += maskCodeSpan(text, end, close - (end - i));
          i = close;
        } else { out += text.slice(i, end); i = end; }
        continue;
      }
      const token = legacy.at(i);
      if (token) {
        out += isBroadcastHandle(token.id) ? ` @${token.id} ` : HIDDEN;
        i = token.end;
        continue;
      }
    }
    const tag = readTag(text, i);
    if (!tag) {
      if (!hidden) out += '<';
      else if (!chipDepth) out += HIDDEN; // a "<" shown in code
      i++;
      continue;
    }
    if (!tag.complete) break; // unfinished: the rest of the message is inside it
    i = tag.end;
    if (tag.comment) continue; // a comment shows nothing and joins the words around it
    if (!tag.closing && OMITTED_TAGS.has(tag.name)) {
      // Never shown, and adds nothing between the words around it.
      const end = tag.name === 'template' ? templateEnd(text, i) : closingTagEnd(text, tag.name, i);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (chipDepth) {
      if (tag.name === 'span') chipDepth += tag.closing ? -1 : 1;
      continue;
    }
    if (tag.name === 'pre' || tag.name === 'code') {
      const before = codeStack.length;
      if (!tag.closing) {
        codeStack.push(tag.name);
        openCount.set(tag.name, (openCount.get(tag.name) ?? 0) + 1);
      } else if (openCount.get(tag.name)) {
        // Closing an element closes everything opened inside it.
        for (let popped = ''; popped !== tag.name;) {
          popped = codeStack.pop()!;
          openCount.set(popped, openCount.get(popped)! - 1);
        }
      }
      if ((before === 0) !== (codeStack.length === 0) && tag.name === 'pre') out += '\n';
      continue;
    }
    if (codeStack.length) continue;
    if (tag.name === 'span' && !tag.closing) {
      const chip = chipId(tag.attributes);
      if (chip !== null) {
        out += isBroadcastHandle(chip) ? ` @${chip} ` : HIDDEN;
        chipDepth = 1;
        continue;
      }
    }
    if (BLOCK_TAGS.has(tag.name)) out += '\n';
  }
  return out;
}

/** A line without its quote and list markers. Five or more spaces after a list marker leave indented code. */
function lineContent(raw: string): string {
  const line = raw.includes('\t') ? expandTabs(raw) : raw;
  let i = 0;
  for (;;) {
    let j = i;
    while (j < i + 3 && line[j] === ' ') j++;
    if (line[j] === '>') {
      i = j + 1;
      if (line[i] === ' ') i++;
      continue;
    }
    LIST_MARKER.lastIndex = j;
    const marker = LIST_MARKER.exec(line);
    if (!marker) return line.slice(i);
    const after = j + marker[0].length;
    let k = after;
    while (line[k] === ' ') k++;
    if (k === line.length) return '';
    if (k === after) return line.slice(i); // "-x" is text, not a list item
    i = k - after >= 5 ? after + 1 : k;
  }
}

function expandTabs(line: string): string {
  let out = '';
  for (const char of line) out += char === '\t' ? ' '.repeat(4 - (out.length % 4)) : char;
  return out;
}

function fenceOpening(line: string): string | null {
  const found = FENCE_LINE.exec(line);
  // A backtick fence carries no backticks after it; such a line is inline code.
  if (!found || (found[1]![0] === '`' && found[2]!.includes('`'))) return null;
  return found[1]!;
}

function closesFence(line: string, fence: string): boolean {
  const found = FENCE_LINE.exec(line);
  return !!found && found[1]![0] === fence[0] && found[1]!.length >= fence.length && !found[2]!.trim();
}

/** A code span's stand-in. It drops one space or line break at each end when both are there and it is not all of them. */
function maskCodeSpan(text: string, start: number, end: number): string {
  if (end - start > 1 && isSpanBlank(text.charCodeAt(start)) && isSpanBlank(text.charCodeAt(end - 1))) {
    let k = start;
    while (k < end && isSpanBlank(text.charCodeAt(k))) k++;
    if (k < end) { start++; end--; }
  }
  if (end <= start) return '';
  return end - start === 1 ? codeEnd(text[start]!) : codeEnd(text[start]!) + codeEnd(text[end - 1]!);
}
const isSpanBlank = (code: number) => code === 32 || code === 10;

/** Backtick runs: a run opens a code span only if a later run of the same length closes it. */
class BacktickRuns {
  private starts: Int32Array;
  private ends: Int32Array;
  // For each run, the next run of the same length (-1 if none): where a code span it opens would close.
  private closer: Int32Array;
  private cursor = 0;

  constructor(text: string) {
    let count = 0;
    for (let i = text.indexOf('`'); i >= 0; i = text.indexOf('`', i)) {
      count++;
      while (text.charCodeAt(i) === 96) i++;
    }
    this.starts = new Int32Array(count);
    this.ends = new Int32Array(count);
    this.closer = new Int32Array(count);
    for (let i = text.indexOf('`'), index = 0; i >= 0; i = text.indexOf('`', i), index++) {
      this.starts[index] = i;
      while (text.charCodeAt(i) === 96) i++;
      this.ends[index] = i;
    }
    // The latest run seen of each length, walking back: short lengths in an array, long ones in a map.
    const short = new Int32Array(64).fill(-1);
    const long = new Map<number, number>();
    for (let index = count - 1; index >= 0; index--) {
      const length = this.ends[index]! - this.starts[index]!;
      if (length < 64) { this.closer[index] = short[length]!; short[length] = index; }
      else { this.closer[index] = long.get(length) ?? -1; long.set(length, index); }
    }
  }

  /** The run starting at `start` (asked in rising order). */
  at(start: number): number {
    while (this.starts[this.cursor]! < start) this.cursor++;
    return this.cursor;
  }

  end(run: number): number { return this.ends[run]!; }

  /** Where a code span opened by this run closes; -1 if it never does. */
  close(run: number): number {
    const closer = this.closer[run]!;
    return closer >= 0 ? this.ends[closer]! : -1;
  }
}

/**
 * Legacy tokens <@id|label>. The label ends at the first ">" outside any tag
 * written inside it (and outside that tag's quoted values), so a person's
 * token stays that person whatever its label holds.
 */
class LegacyTokens {
  // Label reading states that ended at the end of the message; any later read reaching one ends there too.
  private dead: Uint8Array | null = null;

  constructor(private readonly text: string) {}

  at(start: number): { id: string; end: number } | null {
    const text = this.text;
    if (text[start + 1] !== '@') return null;
    let bar = start + 2;
    while (bar < text.length && !'|<>'.includes(text[bar]!)) bar++;
    if (text[bar] !== '|' || bar === start + 2) return null;
    this.dead ??= new Uint8Array((text.length + 1) * 4);
    // 0 label text, 1 inside a tag, 2 inside "…", 3 inside '…'.
    let state = 0;
    for (let i = bar + 1; i < text.length; i++) {
      const key = i * 4 + state;
      if (this.dead[key]) return null;
      this.dead[key] = 1;
      const char = text[i]!;
      if (state === 0) {
        if (char === '>') return { id: text.slice(start + 2, bar), end: i + 1 };
        if (char === '<' && /[A-Za-z/!]/.test(text[i + 1] ?? '')) state = 1;
      } else if (state === 1) {
        if (char === '"') state = 2;
        else if (char === "'") state = 3;
        else if (char === '>') state = 0;
      } else if (char === (state === 2 ? '"' : "'")) state = 1;
    }
    return null;
  }
}

type Tag = { end: number; name: string; closing: boolean; comment: boolean; complete: boolean; attributes: string };

const TAG_NAME = /[A-Za-z0-9:-]*/y;

/** One tag, comment or declaration at `start`; an unfinished one runs to the end. */
function readTag(text: string, start: number): Tag | null {
  if (text.startsWith('<!--', start)) {
    const close = text.indexOf('-->', start + 4);
    return { end: close < 0 ? text.length : close + 3, name: '', closing: false, comment: true, complete: close >= 0, attributes: '' };
  }
  let i = start + 1;
  const closing = text[i] === '/';
  if (closing) i++;
  const declaration = !closing && (text[i] === '!' || text[i] === '?');
  if (!declaration && !/[A-Za-z]/.test(text[i] ?? '')) return null;
  const nameStart = i;
  if (declaration) i++;
  else { TAG_NAME.lastIndex = i; TAG_NAME.test(text); i = TAG_NAME.lastIndex; }
  const name = declaration ? '' : text.slice(nameStart, i).toLowerCase();
  const attributesStart = i;
  let quote = '';
  for (; i < text.length; i++) {
    const char = text[i]!;
    if (quote) { if (char === quote) quote = ''; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return { end: i + 1, name, closing, comment: declaration, complete: true, attributes: text.slice(attributesStart, i) };
  }
  return { end: text.length, name, closing, comment: declaration, complete: false, attributes: '' };
}

const closingTags = new Map<string, RegExp>();

/** Where the closing tag of an element whose content is never shown ends; -1 if it never closes. */
function closingTagEnd(text: string, name: string, from: number): number {
  let closer = closingTags.get(name);
  if (!closer) closingTags.set(name, closer = new RegExp(`</${name}(?=[\\s/>]|$)`, 'gi'));
  closer.lastIndex = from;
  const found = closer.exec(text);
  const tag = found ? readTag(text, found.index) : null;
  return tag?.complete ? tag.end : -1;
}

const TEMPLATE_TAG = /<(\/?)template(?=[\s/>]|$)/gi;

/** Where a template ends: a template inside it closes first. -1 if it never closes. */
function templateEnd(text: string, from: number): number {
  TEMPLATE_TAG.lastIndex = from;
  for (let depth = 1, found; (found = TEMPLATE_TAG.exec(text));) {
    const tag = readTag(text, found.index);
    if (!tag?.complete) return -1;
    TEMPLATE_TAG.lastIndex = tag.end;
    if (!found[1]) depth++;
    else if (--depth === 0) return tag.end;
  }
  return -1;
}

/** Markdown that shows nothing, in order: a link's brackets and destination, an image, a reference link's label. */
class MarkdownLinks {
  private starts: number[] = [];
  private ends: number[] = [];
  private cursor = 0;

  constructor(text: string) {
    const inline: number[] = [];
    if (text.includes('](')) collectLinks(text, 0, inline, MARKDOWN_LINK);
    const references: number[] = [];
    const defined = new Set(text.includes(']:') ? Array.from(text.matchAll(DEFINITIONS), (match) => referenceKey(match[1]!)) : []);
    if (defined.size) for (const match of text.matchAll(REFERENCE_LINK)) {
      if (!defined.has(referenceKey(match[2]!))) continue;
      const labelEnd = match.index! + 1 + match[1]!.length;
      references.push(match.index!, match.index! + 1, labelEnd, match.index! + match[0].length);
    }
    // Both lists are in order already: merge them.
    for (let a = 0, b = 0; a < inline.length || b < references.length;) {
      const fromInline = b >= references.length || (a < inline.length && inline[a]! <= references[b]!);
      const list = fromInline ? inline : references;
      const at = fromInline ? a : b;
      this.starts.push(list[at]!);
      this.ends.push(list[at + 1]!);
      if (fromInline) a += 2; else b += 2;
    }
  }

  /** The first part starting at `at` or later (asked in rising order). */
  from(at: number): { start: number; end: number } | null {
    while (this.cursor < this.starts.length && this.starts[this.cursor]! < at) this.cursor++;
    return this.cursor < this.starts.length ? { start: this.starts[this.cursor]!, end: this.ends[this.cursor]! } : null;
  }
}

/** A link shows only its text (and an image inside it shows nothing); an image shows no text. */
function collectLinks(text: string, offset: number, found: number[], pattern: RegExp) {
  pattern.lastIndex = 0;
  for (let match; (match = pattern.exec(text));) {
    const start = offset + match.index;
    const end = start + match[0].length;
    if (match[1]) { found.push(start, end); continue; }
    const labelEnd = start + 1 + match[2]!.length;
    found.push(start, start + 1);
    if (pattern === MARKDOWN_LINK && match[2]!.includes('[')) collectLinks(match[2]!, start + 1, found, INNER_LINK);
    found.push(labelEnd, end);
  }
}

const isSpace = (char: string | undefined) => char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r';
const ATTRIBUTE_NAME_END = /[\s"'>/=]/;
const UNQUOTED_VALUE_END = /[\s"'=<>`]/;

/**
 * A person's or a reference's chip: its mention id ('' for a reference), or
 * null for any other span. Attributes are read left to right as a browser
 * does, so a quoted value never stands in for an attribute.
 */
function chipId(attributes: string): string | null {
  const n = attributes.length;
  // A quote with no partner after it never closes; knowing where each kind last appears keeps this linear.
  const lastQuote = { '"': attributes.lastIndexOf('"'), "'": attributes.lastIndexOf("'") };
  let uuid: string | null = null;
  let reference = false;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(attributes[i]) || attributes[i] === '/')) i++;
    const nameStart = i;
    while (i < n && !ATTRIBUTE_NAME_END.test(attributes[i]!)) i++;
    if (i === nameStart) { i++; continue; }
    const name = attributes.slice(nameStart, i).toLowerCase();
    let value = '';
    let j = i;
    while (isSpace(attributes[j])) j++;
    if (attributes[j] === '=') {
      j++;
      while (isSpace(attributes[j])) j++;
      const quote = attributes[j];
      if (quote === '"' || quote === "'") {
        if (lastQuote[quote] > j) {
          const close = attributes.indexOf(quote, j + 1);
          value = attributes.slice(j + 1, close);
          i = close + 1;
        }
      } else {
        let k = j;
        while (k < n && !UNQUOTED_VALUE_END.test(attributes[k]!)) k++;
        if (k > j) { value = attributes.slice(j, k); i = k; }
      }
    }
    // The first of a repeated attribute is the one that counts, as in a browser.
    if (name === 'data-mention-uuid' && uuid === null) uuid = value;
    else if (name === 'data-deft-ref-kind') reference = true;
  }
  return uuid ?? (reference ? '' : null);
}
