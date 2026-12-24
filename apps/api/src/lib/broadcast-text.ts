// @here, @all and @channel as a chat message shows them.
//
// A message that starts with a tag shows as rich text (the web client's rule);
// any other message shows as markdown, through react-markdown with remark-gfm.
// A broadcast word counts only where the reader sees it as a word of its own.
//
// Markdown is read with CommonMark's own block and inline rules, by hand, in
// time proportional to the message. Corners of markdown may remain: the
// reader here is linear by design, not a full parser.
import { markdownTypeArguments } from '@deft/shared/rich-text';
import { characterEntities } from 'character-entities';
import { characterEntitiesLegacy } from 'character-entities-legacy';
import { characterReferenceInvalid } from 'character-reference-invalid';

/** Handles that always mean a broadcast: never a person, an agent alias or a group. */
export const BROADCAST_HANDLES = ['here', 'all', 'channel'];

const isBroadcastHandle = (id: string) => BROADCAST_HANDLES.includes(id.toLowerCase());
// Letters, digits and combining marks on either side make it part of a longer word.
const BROADCAST_WORD = /(?<![\p{L}\p{M}\p{N}_@.+-])@(here|all|channel)(?![\p{L}\p{M}\p{N}_@-]|\.[\p{L}\p{M}\p{N}])/giu;
// The same word for one handle, once the other has been found.
const HERE_WORD = new RegExp(BROADCAST_WORD.source.replace('(here|all|channel)', '(here)'), 'giu');
const ALL_WORD = new RegExp(BROADCAST_WORD.source.replace('(here|all|channel)', '(all|channel)'), 'giu');
// A web address, as the reader sees it: a scheme and "//", or "www.", up to the next space. The web shows it as one
// link, so a handle inside it (".../@all", "?to=@here", "#@all") is part of the address, not a word. A scheme is
// at most 32 characters.
const WEB_ADDRESS = /(?<![\p{L}\p{M}\p{N}])(?:[a-z][a-z\d+.-]{0,31}:\/\/|www\.)[^\s<>]*/giu;
const mayHoldWebAddress = (text: string) => text.includes('://') || /www\./i.test(text);
/**
 * Where each web address in the text starts and ends: start, end, start, end... in order. Code (its ranges given the
 * same way) is never part of an address: the web links only plain text.
 */
export function webAddressSpans(text: string, codes: number[] = []): number[] {
  const spans: number[] = [];
  if (!mayHoldWebAddress(text)) return spans;
  let plain = text;
  if (codes.length > 0) {
    const pieces: string[] = [];
    let at = 0;
    for (let k = 0; k < codes.length; k += 2) {
      pieces.push(text.slice(at, codes[k]), ' '.repeat(codes[k + 1]! - codes[k]!));
      at = codes[k + 1]!;
    }
    pieces.push(text.slice(at));
    plain = pieces.join('');
  }
  WEB_ADDRESS.lastIndex = 0;
  for (let match; (match = WEB_ADDRESS.exec(plain));) {
    if (match[0].length === 0) { WEB_ADDRESS.lastIndex++; continue; }
    spans.push(match.index, match.index + match[0].length);
  }
  return spans;
}
// Stands in for a person's chip or token: it keeps the next word joined, as the message reads.
const HIDDEN = 'x';

/**
 * @here / @all from either composer: the legacy token (<@here|here>), a
 * broadcast chip, or plain text. Plain text counts only when it shows as a
 * word of its own: never inside code, a comment, a script or an unfinished
 * tag, never inside an address such as ops@here.com, never as the label of a
 * person's token or chip, never in a link's destination, an image or a link
 * definition. In markdown a word counts only inside one run of text: "@**all**"
 * shows a bold "all" after a plain "@", so it stays quiet, as the web's own
 * broadcast highlight sees it. @channel is an alias of @all.
 */
export function parseBroadcast(content: string): { here: boolean; all: boolean } {
  if (!mayBroadcast(content)) return { here: false, all: false };
  const text = content.replace(/\r\n?/g, '\n');
  const shown = new Shown();
  try {
    if (isRichText(text)) readRich(text, shown);
    else readMarkdown(text, shown);
    return shown.broadcasts();
  } finally {
    commentSearches.clear();
    titleText = '';
    titleMemo = [null, null, null];
  }
}

/** Only an "@", a numeric or "&commat;" reference, or a chip's attribute can show a broadcast. */
const mayBroadcast = (text: string) => text.includes('@') || text.includes('&#') || text.includes('&commat;') || /data-mention-uuid/i.test(text);

// Inside a markdown paragraph, only a reference or a chip can make a character that is not written there. Everything
// else that markdown takes out (marks, brackets, tags) ends the run of text, and an escape's backslash only comes
// before punctuation, so a handle that shows is written whole: "@" and its letters, side by side.
const PARAGRAPH_MAY_BROADCAST = /@(?:here|all|channel)|&|data-mention-uuid/iu;
const paragraphMayBroadcast = (text: string) => PARAGRAPH_MAY_BROADCAST.test(text);

// A message shows as rich text when it starts with "<" and holds a one-letter tag such as <p> or <b>, exactly as the
// web client decides (space-chat.tsx and thread-panel.tsx; a test keeps them the same); otherwise as markdown.
export const isRichText = (text: string) => text.startsWith('<') && /<\/?[a-z][\s>]/i.test(text);

/** The message as it reads, and where one run of text ends and the next begins. */
class Shown {
  private parts: string[] = [];
  private length = 0;
  private breaks: number[] = [];
  /** Where code stands in the text: start, end, start, end... */
  private codes: number[] = [];

  add(text: string) {
    if (!text) return;
    this.parts.push(text);
    this.length += text.length;
  }

  /** Text with run breaks, and where code stands (start, end, ...), at the given offsets in it. */
  addRuns(text: string, breaks: number[], codes: number[] = []) {
    const offset = this.length;
    for (let k = 0; k < breaks.length; k++) this.breaks.push(offset + breaks[k]!);
    for (let k = 0; k < codes.length; k++) this.codes.push(offset + codes[k]!);
    this.add(text);
  }

  /** A line break between two blocks, a run of its own. */
  lineBreak() {
    this.split();
    this.parts.push('\n');
    this.length++;
    this.breaks.push(this.length);
  }

  /** A run of text ends here: a broadcast word cannot cross this point. */
  split() {
    if (this.breaks[this.breaks.length - 1] !== this.length) this.breaks.push(this.length);
  }

  /** Code shows its characters, never as words. Only its two ends can touch a word outside it, so only they are kept. */
  code(code: string) {
    if (!code) return;
    this.split();
    const from = this.length;
    this.add(edges(code));
    this.codes.push(from, this.length);
    this.split();
  }

  broadcasts(): { here: boolean; all: boolean } {
    const text = this.parts.join('');
    const breaks = this.breaks;
    let here = false;
    let all = false;
    let b = 0;
    const addresses = webAddressSpans(text, this.codes);
    let a = 0;
    let pattern = BROADCAST_WORD;
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(text));) {
      const start = match.index;
      while (b < breaks.length && breaks[b]! <= start) b++;
      if (b < breaks.length && breaks[b]! < start + match[0].length) continue; // split by formatting
      while (a < addresses.length && addresses[a + 1]! <= start) a += 2;
      if (a < addresses.length && addresses[a]! <= start) continue; // inside a web address
      if (match[1]!.toLowerCase() === 'here') here = true;
      else all = true;
      if (here && all) break;
      // Only the other handle is still worth finding.
      const other = here ? ALL_WORD : HERE_WORD;
      if (pattern !== other) {
        other.lastIndex = pattern.lastIndex;
        pattern = other;
      }
    }
    return { here, all };
  }
}

/**
 * What a word outside code can touch: its first two characters (a handle before code is judged on "-", or "." and a
 * letter) and its last one, as whole code points, line breaks read as spaces. Three characters can never spell a
 * handle, and code is a run of its own, so nothing inside it broadcasts.
 */
function edges(code: string): string {
  const n = code.length;
  let headEnd = pointEnd(code, 0);
  if (headEnd < n) headEnd = pointEnd(code, headEnd);
  let tailStart = n - 1;
  const unit = code.charCodeAt(tailStart);
  if (tailStart > headEnd && unit >= 0xdc00 && unit <= 0xdfff) {
    const before = code.charCodeAt(tailStart - 1);
    if (before >= 0xd800 && before <= 0xdbff) tailStart--;
  }
  const kept = tailStart <= headEnd ? code : code.slice(0, headEnd) + code.slice(tailStart);
  return kept.indexOf('\n') < 0 ? kept : kept.replace(/\n/g, ' ');
}

/** Where the code point starting at `at` ends. */
function pointEnd(text: string, at: number): number {
  const high = text.charCodeAt(at);
  if (high >= 0xd800 && high <= 0xdbff && at + 1 < text.length) {
    const low = text.charCodeAt(at + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return at + 2;
  }
  return at + 1;
}

// ---------------------------------------------------------------------------
// Entities

const hasOwn = (object: object, key: string | number) => Object.prototype.hasOwnProperty.call(object, key);
const LEGACY_NAMES = new Set(characterEntitiesLegacy);
const named = characterEntities as Record<string, string>;
const remapped = characterReferenceInvalid as Record<number, string>;

/** A numeric reference as markdown reads it (micromark's rules). */
function markdownNumeric(code: number): string {
  if (code < 9 || code === 11 || (code > 13 && code < 32) || (code > 126 && code < 160) || (code > 0xd7ff && code < 0xe000)
    || (code > 0xfdcf && code < 0xfdf0) || (code & 0xffff) === 0xffff || (code & 0xffff) === 0xfffe || code > 0x10ffff) {
    return '�';
  }
  return String.fromCodePoint(code);
}

/** A numeric reference as a browser reads it: C1 values are windows-1252, invalid ones a replacement character. */
function htmlNumeric(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
  if (hasOwn(remapped, code)) return remapped[code]!;
  return String.fromCodePoint(code);
}

const isDigit = (c: number) => c >= 48 && c <= 57;
const isHexDigit = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isAlnum = (c: number) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/**
 * Entities decoded as a browser decodes them: numeric references with or
 * without a semicolon, named references with one, and the legacy names
 * without one. In an attribute value a legacy name followed by "=" or a
 * letter or digit stays as written.
 */
/** A hex (or decimal) digit's value. */
const hexValue = (code: number) => (code <= 57 ? code - 48 : (code | 32) - 87);

export function decodeHtml(raw: string, attribute: boolean): string {
  let i = raw.indexOf('&');
  if (i < 0) return raw;
  let out = '';
  let last = 0;
  while (i >= 0) {
    let j = i + 1;
    let decoded: string | null = null;
    if (raw.charCodeAt(j) === 35) { // #
      j++;
      const hex = raw.charCodeAt(j) === 120 || raw.charCodeAt(j) === 88;
      if (hex) j++;
      const digits = j;
      let value = 0;
      while (j < raw.length && (hex ? isHexDigit(raw.charCodeAt(j)) : isDigit(raw.charCodeAt(j)))) {
        value = Math.min(value * (hex ? 16 : 10) + hexValue(raw.charCodeAt(j)), 0x110000);
        j++;
      }
      if (j > digits) {
        if (raw.charCodeAt(j) === 59) j++;
        decoded = htmlNumeric(value);
      }
    } else {
      let k = j;
      while (k < raw.length && k - j < 32 && isAlnum(raw.charCodeAt(k))) k++;
      if (k > j && raw.charCodeAt(k) === 59 && hasOwn(named, raw.slice(j, k))) {
        decoded = named[raw.slice(j, k)]!;
        j = k + 1;
      } else {
        let m = Math.min(k, j + 6); // the longest legacy name has six letters
        while (m > j && !LEGACY_NAMES.has(raw.slice(j, m))) m--;
        const next = raw.charCodeAt(m);
        if (m > j && !(attribute && (next === 61 || isAlnum(next)))) {
          decoded = named[raw.slice(j, m)]!;
          j = m;
        }
      }
    }
    if (decoded === null) {
      i = raw.indexOf('&', i + 1);
      continue;
    }
    out += raw.slice(last, i) + decoded;
    last = j;
    i = raw.indexOf('&', j);
  }
  return out + raw.slice(last);
}

// The text of the last reference read by markdownReference.
let referenceText = '';

/**
 * A markdown reference at `at`: "&#" and 1-7 digits, "&#x" and 1-6 hex
 * digits, or "&" and a known name of up to 31 letters and digits, each
 * closed by a semicolon. Its end (its text is left in `referenceText`), or -1.
 */
function markdownReference(text: string, at: number): number {
  let j = at + 1;
  if (text.charCodeAt(j) === 35) {
    j++;
    const hex = text.charCodeAt(j) === 120 || text.charCodeAt(j) === 88;
    if (hex) j++;
    const digits = j;
    let value = 0;
    while (j - digits < (hex ? 6 : 7) && (hex ? isHexDigit(text.charCodeAt(j)) : isDigit(text.charCodeAt(j)))) {
      value = value * (hex ? 16 : 10) + parseInt(text[j]!, 16);
      j++;
    }
    if (j === digits || text.charCodeAt(j) !== 59) return -1;
    referenceText = markdownNumeric(value);
    return j + 1;
  }
  while (j - at <= 31 && isAlnum(text.charCodeAt(j))) j++;
  if (j === at + 1 || text.charCodeAt(j) !== 59) return -1;
  const name = text.slice(at + 1, j);
  if (!hasOwn(named, name)) return -1;
  referenceText = named[name]!;
  return j + 1;
}

export const isAsciiPunctuation = (c: number) => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);

/** Markdown text as it shows: escapes and references decoded. */
export function decodeMarkdown(raw: string): string {
  if (!raw.includes('&') && !raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length;) {
    const c = raw.charCodeAt(i);
    if (c === 92 && isAsciiPunctuation(raw.charCodeAt(i + 1))) { out += raw[i + 1]; i += 2; continue; }
    if (c === 38) {
      const end = markdownReference(raw, i);
      if (end >= 0) { out += referenceText; i = end; continue; }
    }
    out += raw[i];
    i++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tags, shared by both readers

// Elements that start a new line in rich text; other tags join the words around them.
const BLOCK_TAGS = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']);
// Elements whose content is never shown.
const OMITTED_TAGS = new Set(['noscript', 'script', 'style', 'template']);

type Tag = { end: number; name: string; closing: boolean; comment: boolean; complete: boolean; attributes: string };

const TAG_NAME = /[A-Za-z0-9:-]*/y;

/**
 * One tag, comment or declaration at `start`; an unfinished one runs to the end.
 * `dead` (optional) remembers reading states that ran to the end, so a later
 * read that reaches one stops there: unfinished tags are never read twice.
 * Comments: in markdown (`dead` given) as micromark reads them; otherwise as a browser does.
 */
export function readTag(text: string, start: number, dead?: TagMemory): Tag | null {
  if (text.startsWith('<!--', start)) {
    const end = dead ? dead.commentEnd(start) : browserCommentEnd(text, start);
    return { end: end < 0 ? text.length : end, name: '', closing: false, comment: true, complete: end >= 0, attributes: '' };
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
  let quote = 0;
  const visited = dead ? i : -1;
  for (; i < text.length; i++) {
    if (dead?.isDead(i, quote)) break;
    const char = text.charCodeAt(i);
    if (quote) { if (char === quote) quote = 0; }
    else if (char === 34 || char === 39) quote = char;
    else if (char === 62) return { end: i + 1, name, closing, comment: declaration, complete: true, attributes: text.slice(attributesStart, i) };
  }
  dead?.markDead(text, visited, i);
  return { end: text.length, name, closing, comment: declaration, complete: false, attributes: '' };
}

// The last search for each comment end: the text, where it searched from, and what it found (-1: nothing after it).
const commentSearches = new Map<string, [text: string, from: number, at: number]>();

/** text.indexOf(needle, from), answered from the last search when it already covers this one. */
function findCommentEnd(text: string, needle: string, from: number): number {
  const last = commentSearches.get(needle);
  // The last search found nothing between its start and `at`, so it answers any search that starts in that range.
  if (last && last[0] === text && from >= last[1] && (last[2] < 0 || from <= last[2])) return last[2];
  const at = text.indexOf(needle, from);
  commentSearches.set(needle, [text, from, at]);
  return at;
}

/**
 * Where a comment opened at `start` ends, as a browser reads it, or -1 if it runs to the end of the text.
 * "<!-->" and "<!--->" are empty comments; otherwise the first "-->" or "--!>" ends it.
 */
function browserCommentEnd(text: string, start: number): number {
  const dashes = findCommentEnd(text, '-->', start + 2);
  const bangAt = findCommentEnd(text, '--!>', start + 4);
  let end = dashes < 0 ? -1 : dashes + 3;
  if (bangAt >= 0 && (end < 0 || bangAt + 4 < end)) end = bangAt + 4;
  return end;
}

const isAsciiAlpha = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isMarkdownSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/** Where the first `needle` at or after `from` ends, or -1. */
function endAfter(memory: TagMemory, needle: string, from: number): number {
  const at = memory.find(needle, from);
  return at < 0 ? -1 : at + needle.length;
}

/**
 * Where raw HTML at `i` ends if micromark's html-text reads it (an open or closing tag, a comment, a declaration,
 * a processing instruction or CDATA), or -1: then it is plain text. Names, unquoted values and spaces cannot hold
 * "<", so a failed read stops before the next "<"; the open-ended searches go through `memory`, so the reads of a
 * paragraph stay linear.
 */
export function markdownTagEnd(s: string, i: number, memory: TagMemory): number {
  const next = s.charCodeAt(i + 1);
  if (next === 33) { // !
    if (s.startsWith('<!--', i)) return memory.commentEnd(i);
    if (s.startsWith('<![CDATA[', i)) return endAfter(memory, ']]>', i + 9);
    return isAsciiAlpha(s.charCodeAt(i + 2)) ? endAfter(memory, '>', i + 3) : -1;
  }
  if (next === 63) return endAfter(memory, '?>', i + 2); // ?
  let k = i + 1;
  const closing = next === 47; // /
  if (closing) k++;
  if (!isAsciiAlpha(s.charCodeAt(k))) return -1;
  k++;
  while (isAlnum(s.charCodeAt(k)) || s.charCodeAt(k) === 45) k++;
  if (closing) {
    while (isMarkdownSpace(s.charCodeAt(k))) k++;
    return s.charCodeAt(k) === 62 ? k + 1 : -1;
  }
  for (;;) {
    const spaced = k;
    while (isMarkdownSpace(s.charCodeAt(k))) k++;
    const c = s.charCodeAt(k);
    if (c === 62) return k + 1; // >
    if (c === 47) return s.charCodeAt(k + 1) === 62 ? k + 2 : -1; // />
    // An attribute: after a space, a name, then perhaps "=" and a value.
    if (k === spaced || !(isAsciiAlpha(c) || c === 58 || c === 95)) return -1;
    k++;
    for (let n = s.charCodeAt(k); isAlnum(n) || n === 95 || n === 46 || n === 58 || n === 45; n = s.charCodeAt(++k));
    let v = k;
    while (isMarkdownSpace(s.charCodeAt(v))) v++;
    if (s.charCodeAt(v) !== 61) continue; // no value
    v++;
    while (isMarkdownSpace(s.charCodeAt(v))) v++;
    const quote = s.charCodeAt(v);
    if (quote === 34 || quote === 39) {
      const close = memory.find(quote === 34 ? '"' : "'", v + 1);
      if (close < 0) return -1;
      k = close + 1;
      const n = s.charCodeAt(k);
      if (!(isMarkdownSpace(n) || n === 47 || n === 62)) return -1;
      continue;
    }
    // The first character is taken as it is, even "/"; only the end, "<", "=", ">" and "`" refuse it.
    const first = s.charCodeAt(v);
    if (v >= s.length || first === 60 || first === 61 || first === 62 || first === 96) return -1;
    v++;
    for (let n = s.charCodeAt(v); v < s.length && !(isMarkdownSpace(n) || n === 34 || n === 39 || n === 61 || n === 60 || n === 62 || n === 96 || n === 47); n = s.charCodeAt(++v));
    const n = s.charCodeAt(v);
    if (n === 34 || n === 39 || n === 61 || n === 60 || n === 96) return -1;
    k = v;
  }
}

/** Reading states (position, quote) known to run to the end of the text without closing a tag. */
export class TagMemory {
  private dead: Uint8Array | null = null;
  private noCommentEnd = Infinity;
  // Per needle: where the last search started and what it found (-1: nothing from there on).
  private searches = new Map<string, [number, number]>();

  constructor(private readonly text: string) {}

  /** The first `needle` at or after `from`, or -1. A search answers every later one that starts at or before its find. */
  find(needle: string, from: number): number {
    const last = this.searches.get(needle);
    if (last && from >= last[0] && (last[1] < 0 || from <= last[1])) return last[1];
    const at = this.text.indexOf(needle, from);
    this.searches.set(needle, [from, at]);
    return at;
  }

  isDead(at: number, quote: number): boolean {
    return !!this.dead && this.dead[at * 3 + (quote === 34 ? 1 : quote === 39 ? 2 : 0)] === 1;
  }

  /** Replays a failed read from `from` to `to`, marking each state it passed through. */
  markDead(text: string, from: number, to: number) {
    if (from < 0) return;
    this.dead ??= new Uint8Array((text.length + 1) * 3);
    let quote = 0;
    for (let i = from; i < to; i++) {
      this.dead[i * 3 + (quote === 34 ? 1 : quote === 39 ? 2 : 0)] = 1;
      const char = text.charCodeAt(i);
      if (quote) { if (char === quote) quote = 0; }
      else if (char === 34 || char === 39) quote = char;
    }
  }

  /**
   * Where a markdown comment opened at `start` ends, or -1 (then it is not a comment): micromark ends one only at
   * "-->", and "<!-->" and "<!--->" are empty comments. A failed search answers every later one.
   */
  commentEnd(start: number): number {
    if (start >= this.noCommentEnd) return -1;
    const close = this.text.indexOf('-->', start + 2);
    if (close < 0) this.noCommentEnd = start;
    return close < 0 ? -1 : close + 3;
  }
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

/** Where an element whose content is never shown ends, from the end of its opening tag; -1 if never. */
const omittedEnd = (text: string, name: string, from: number) => (name === 'template' ? templateEnd(text, from) : closingTagEnd(text, name, from));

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

const SPAN_TAG = /<span(?![A-Za-z0-9:-])/gi;

/** The mention ids in the text's chips, wherever they stand, whatever the other attributes hold. */
export function mentionChipIds(text: string): string[] {
  const ids: string[] = [];
  SPAN_TAG.lastIndex = 0;
  for (let found; (found = SPAN_TAG.exec(text));) {
    const tag = readTag(text, found.index);
    // An unfinished tag runs to the end: nothing after it is a tag of its own.
    if (!tag?.complete) break;
    SPAN_TAG.lastIndex = tag.end;
    const id = chipId(tag.attributes);
    if (id) ids.push(id);
  }
  return ids;
}

const isSpace = (char: string | undefined) => char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r';
const ATTRIBUTE_NAME_END = /[\s"'>/=]/;
const UNQUOTED_VALUE_END = /[\s"'=<>`]/;

/**
 * A person's or a reference's chip: its mention id ('' for a reference), or
 * null for any other span. Attributes are read left to right as a browser
 * does, so a quoted value never stands in for an attribute, and the id's
 * entities are decoded as a browser decodes an attribute value.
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
    if (name === 'data-mention-uuid' && uuid === null) uuid = decodeHtml(value, true);
    else if (name === 'data-deft-ref-kind') reference = true;
  }
  return uuid ?? (reference ? '' : null);
}

// ---------------------------------------------------------------------------
// Rich text

/**
 * A rich-text message, read once, in order. Markdown means nothing here.
 * Code and pre show their characters; script, style, noscript and template
 * show nothing; a person's chip is that person; an unfinished tag hides the
 * rest of the message, as a browser shows it.
 */
function readRich(text: string, shown: Shown) {
  const legacy = new LegacyTokens(text);
  const codeStack: string[] = [];
  const openCount = new Map<string, number>();
  let chipDepth = 0;
  let i = 0;
  while (i < text.length) {
    const hidden = codeStack.length > 0 || chipDepth > 0;
    let next = text.indexOf('<', i);
    if (next < 0) next = text.length;
    if (next > i) {
      // Entities are read inside their own piece of text.
      const piece = decodeHtml(text.slice(i, next), false);
      if (!hidden) shown.add(piece);
      else if (!chipDepth) shown.code(piece);
      i = next;
      continue;
    }
    if (!hidden) {
      const token = legacy.at(i);
      if (token) {
        const id = decodeHtml(token.id, false);
        shown.add(isBroadcastHandle(id) ? ` @${id} ` : HIDDEN);
        i = token.end;
        continue;
      }
    }
    const tag = readTag(text, i);
    if (!tag) {
      if (!hidden) shown.add('<');
      else if (!chipDepth) shown.code('<');
      i++;
      continue;
    }
    if (!tag.complete) break; // unfinished: the rest of the message is inside it
    i = tag.end;
    if (tag.comment) continue; // a comment shows nothing and joins the words around it
    if (!tag.closing && OMITTED_TAGS.has(tag.name)) {
      // Never shown, and adds nothing between the words around it.
      const end = omittedEnd(text, tag.name, i);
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
      if ((before === 0) !== (codeStack.length === 0) && tag.name === 'pre') shown.add('\n');
      continue;
    }
    if (codeStack.length) continue;
    if (tag.name === 'span' && !tag.closing) {
      const chip = chipId(tag.attributes);
      if (chip !== null) {
        shown.add(isBroadcastHandle(chip) ? ` @${chip} ` : HIDDEN);
        chipDepth = 1;
        continue;
      }
    }
    if (BLOCK_TAGS.has(tag.name)) shown.add('\n');
  }
}

// ---------------------------------------------------------------------------
// Markdown: blocks

function readMarkdown(text: string, shown: Shown) {
  const blocks = new MarkdownBlocks(text);
  const inline = new Inline(blocks.definitions, shown);
  for (const chunk of blocks.chunks) {
    shown.lineBreak();
    inline.read(chunk);
  }
}

const enum Leaf { None, Paragraph, Fence, Indented, Html, Table }

const isRowSpace = (c: number) => c === 32 || c === 9;

/**
 * A table row's cells, as GFM splits them before reading their text: at every "|" not escaped by a backslash
 * (inside code or brackets too), without a leading or trailing "|", each cell trimmed of spaces.
 */
function tableCells(row: string): string[] {
  let start = 0;
  let end = row.length;
  while (start < end && isRowSpace(row.charCodeAt(start))) start++;
  while (end > start && isRowSpace(row.charCodeAt(end - 1))) end--;
  if (row.charCodeAt(start) === 124) start++;
  const cells: string[] = [];
  let divider = -1;
  for (let k = start; k < end; k++) {
    const c = row.charCodeAt(k);
    if (c === 92 && (row.charCodeAt(k + 1) === 92 || row.charCodeAt(k + 1) === 124)) { k++; continue; }
    if (c === 124) {
      cells.push(trimRow(row.slice(start, k)));
      start = k + 1;
      divider = k;
    }
  }
  if (start < end || divider !== end - 1) cells.push(trimRow(row.slice(start, end)));
  return cells;
}

function trimRow(cell: string): string {
  let a = 0;
  let b = cell.length;
  while (a < b && isRowSpace(cell.charCodeAt(a))) a++;
  while (b > a && isRowSpace(cell.charCodeAt(b - 1))) b--;
  return cell.slice(a, b);
}

/** How many columns a GFM delimiter row ("| :-- | --: |") at `p` declares, or 0 if it is not one. */
function delimiterRow(line: string, p: number, lastText: number): number {
  let k = p;
  let columns = 0;
  let seen = false; // a "|" or ":" somewhere: a lone "---" is not a delimiter row
  if (line.charCodeAt(k) === 124) { seen = true; k = skipRowSpaces(line, k + 1, lastText); }
  while (k <= lastText) {
    if (line.charCodeAt(k) === 58) { seen = true; k++; }
    if (line.charCodeAt(k) !== 45) return 0;
    while (line.charCodeAt(k) === 45) k++;
    if (line.charCodeAt(k) === 58) { seen = true; k++; }
    columns++;
    k = skipRowSpaces(line, k, lastText);
    if (k > lastText) break;
    if (line.charCodeAt(k) !== 124) return 0;
    seen = true;
    k = skipRowSpaces(line, k + 1, lastText);
  }
  return seen ? columns : 0;
}

function skipRowSpaces(line: string, k: number, lastText: number): number {
  while (k <= lastText && isRowSpace(line.charCodeAt(k))) k++;
  return k;
}

const HTML_RAW = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_RAW_END = /<\/(?:pre|script|style|textarea)>/i;
const HTML_BLOCK = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/>|$)/i;
const HTML_TAG_LINE = /^(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
const HTML_RAW_NAME = /^<\/?(?:pre|script|style|textarea)(?:[ \t>/]|$)/i;

/** What ends an HTML block: a line it accepts. A RegExp is one. */
interface HtmlBlockEnd {
  test(line: string): boolean;
}

/** A comment block (type 2) ends on the first line that contains "-->". */
const COMMENT_BLOCK_END: HtmlBlockEnd = { test: (line) => line.includes('-->') };

/**
 * Where an HTML block starts at `at`: what ends it (null: a blank line ends
 * it), or undefined if no block starts here. The web client drops raw HTML,
 * so an HTML block shows nothing.
 */
function htmlBlockStart(line: string, at: number, interrupting: boolean): HtmlBlockEnd | null | undefined {
  const head = line.slice(at, at + 16);
  if (HTML_RAW.test(head)) return HTML_RAW_END;
  if (head.startsWith('<!--')) return COMMENT_BLOCK_END;
  if (head.startsWith('<?')) return /\?>/;
  if (head.startsWith('<![CDATA[')) return /\]\]>/;
  if (/^<![A-Za-z]/.test(head)) return />/;
  if (HTML_BLOCK.test(head)) return null;
  if (!interrupting && !HTML_RAW_NAME.test(head)) {
    const rest = line.slice(at);
    if (HTML_TAG_LINE.test(rest)) return null;
  }
  return undefined;
}

/**
 * The block structure: quotes and list items hold paragraphs, headings, code
 * and HTML. Paragraph and heading text is kept for the inline reader; link
 * definitions are collected, outside code only.
 */
export class MarkdownBlocks {
  readonly chunks: string[] = [];
  /** Each definition's label, and its destination as written. */
  readonly definitions = new Map<string, string>();
  // -1 is a quote; any other value is a list item's content indent.
  private containers: number[] = [];
  private quotes: number[] = []; // where the quotes are in `containers`
  private leaf = Leaf.None;
  private lines: string[] = [];
  private fence = '';
  private htmlEnd: HtmlBlockEnd | null = null;
  private paragraphText = false; // the open paragraph has text besides link definitions (checked only when it matters)
  private lastLineIndented = false; // the open paragraph's last line was indented four columns or more
  private emptyItem = -1; // the innermost container, when it is a list item that opened empty and holds nothing yet
  // Per line: the last character that is not a space, and for "-", "*" and "_" the last character that is neither it nor a space.
  private lastText = -1;
  private lastOther = [-2, -2, -2]; // for "-", "*" and "_"; -2 not yet known
  private line = '';
  private columns = 0; // an open table's

  constructor(text: string) {
    for (let start = 0; ;) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline;
      const raw = text.slice(start, end);
      this.read(raw.includes('\t') ? expandTabs(raw) : raw);
      if (newline < 0) break;
      start = newline + 1;
    }
    this.closeLeaf();
  }

  private read(line: string) {
    this.line = line;
    let lastText = line.length - 1;
    for (let c = line.charCodeAt(lastText); lastText >= 0 && (c === 32 || c === 9); c = line.charCodeAt(--lastText));
    this.lastText = lastText;
    this.lastOther[0] = this.lastOther[1] = this.lastOther[2] = -2;
    const containers = this.containers;
    let at = 0;
    let matched = 0;
    while (matched < containers.length) {
      const indent = containers[matched]!;
      if (indent < 0) {
        let p = at;
        while (p < at + 3 && line.charCodeAt(p) === 32) p++;
        if (line.charCodeAt(p) !== 62) break;
        at = p + 1;
        if (line.charCodeAt(at) === 32) at++;
        matched++;
        continue;
      }
      if (at > lastText) { // a blank line stays in every list item up to the next quote...
        const next = this.nextQuote(matched);
        // ...but an item that opened empty and holds nothing ends there: an item may start with one blank line only.
        if (this.emptyItem >= matched && this.emptyItem < next) { matched = this.emptyItem; break; }
        matched = next;
        continue;
      }
      let p = at;
      while (p < at + indent && line.charCodeAt(p) === 32) p++;
      if (p < at + indent) break;
      at = p;
      matched++;
    }
    if (lastText >= 0 && matched > this.emptyItem) this.emptyItem = -1; // the item now holds this line
    if (matched < containers.length) {
      // A lazy line: it continues the open paragraph unless it starts a block of its own.
      if (this.leaf === Leaf.Paragraph && at <= lastText && !this.startsBlock(at)) {
        const p = this.indentEnd(at);
        // As micromark reads it, a lazy line that opens an HTML block of any other tag ends the paragraph and opens the
        // block inside the open quotes and items; the next line that does not continue them ends it.
        const html = p - at < 4 && line.charCodeAt(p) === 60 ? htmlBlockStart(line, p, false) : undefined;
        if (html !== undefined) {
          this.closeLeaf();
          this.leaf = Leaf.Html;
          this.htmlEnd = html;
          if (html && html.test(line.slice(p))) this.leaf = Leaf.None;
          return;
        }
        this.lines.push(line.slice(p));
        this.lastLineIndented = p - at >= 4;
        return;
      }
      this.closeLeaf();
      this.truncate(matched);
    }
    if (this.leaf === Leaf.Fence) {
      if (closesFence(line, at, this.fence)) this.leaf = Leaf.None;
      return;
    }
    if (this.leaf === Leaf.Html) {
      if (this.htmlEnd) {
        if (this.htmlEnd.test(line.slice(at))) this.leaf = Leaf.None;
      } else if (at > lastText) this.leaf = Leaf.None;
      return;
    }
    if (this.leaf === Leaf.Indented) {
      if (at > lastText || this.indentEnd(at) - at >= 4) return;
      this.leaf = Leaf.None;
    }
    if (this.leaf === Leaf.Table) {
      // Any line is the next row, unless it is blank or starts a block of its own (indented code included).
      const p = this.indentEnd(at);
      if (p > lastText || p - at >= 4 || this.startsFreshBlock(at, p)) this.leaf = Leaf.None;
      else { this.tableRow(line.slice(p)); return; }
    }
    // New quotes and list items.
    let newItem = -1;
    // Whether this line interrupts a paragraph is settled once, as micromark does: a quote opened on the line does not
    // reset it, so an item after "a\n> " must still be one that may interrupt (not empty, numbered from 1).
    const interrupting = this.leaf === Leaf.Paragraph;
    for (;;) {
      const p = this.indentEnd(at);
      if (p - at >= 4 || p > lastText) break;
      if (line.charCodeAt(p) === 62) {
        this.closeLeaf();
        this.push(-1);
        newItem = -1;
        at = p + 1;
        if (line.charCodeAt(at) === 32) at++;
        continue;
      }
      const item = this.listItem(at, p, interrupting);
      if (!item) break;
      this.closeLeaf();
      this.push(item[1]);
      newItem = containers.length - 1;
      at = item[0];
    }
    const p = this.indentEnd(at);
    if (p > lastText) { // blank
      if (this.leaf === Leaf.Paragraph) this.closeLeaf();
      if (newItem >= 0 && newItem === containers.length - 1) this.emptyItem = newItem; // an item opened empty
      return;
    }
    if (p - at >= 4) {
      // Indented code cannot interrupt a paragraph: the line continues it.
      if (this.leaf === Leaf.Paragraph) {
        this.lines.push(line.slice(p));
        this.lastLineIndented = true;
      } else this.leaf = Leaf.Indented;
      return;
    }
    const c = line.charCodeAt(p);
    if (c === 96 || c === 126) {
      const fence = fenceOpening(line, p);
      if (fence) { this.closeLeaf(); this.leaf = Leaf.Fence; this.fence = fence; return; }
    }
    if (c === 35) {
      const heading = atxHeading(line, p);
      if (heading !== null) { this.closeLeaf(); if (heading) this.chunks.push(heading); return; }
    }
    if ((c === 124 || c === 45 || c === 58) && this.leaf === Leaf.Paragraph && !this.lastLineIndented) {
      // (A line indented four columns or more stays paragraph text: it cannot head a table.)
      // A delimiter row under a paragraph line makes that line a table's header, if their columns agree.
      const columns = delimiterRow(line, p, lastText);
      const header = columns ? tableCells(this.lines[this.lines.length - 1]!) : [];
      if (columns && header.length === columns) {
        const head = this.lines.pop()!;
        this.closeLeaf();
        // The table ends the paragraph, but its header line is read first as a block of its own: an HTML block (any
        // tag, too) holds the header and the delimiter row, and shows nothing.
        const html = head.charCodeAt(0) === 60 ? htmlBlockStart(head, 0, false) : undefined;
        if (html !== undefined) {
          this.leaf = Leaf.Html;
          this.htmlEnd = html;
          if (html && (html.test(head) || html.test(line.slice(at)))) this.leaf = Leaf.None;
          return;
        }
        for (const cell of header) this.chunks.push(cell); // a spread would overflow the stack on a wide header
        this.leaf = Leaf.Table;
        this.columns = columns;
        return;
      }
    }
    if ((c === 61 || c === 45) && this.leaf === Leaf.Paragraph && setextUnderline(line, p, lastText) && this.hasParagraphText()) {
      this.closeLeaf();
      return;
    }
    if ((c === 45 || c === 42 || c === 95) && this.thematic(p)) { this.closeLeaf(); return; }
    if (c === 60) {
      const end = htmlBlockStart(line, p, this.leaf === Leaf.Paragraph);
      if (end !== undefined) {
        this.closeLeaf();
        this.leaf = Leaf.Html;
        this.htmlEnd = end;
        if (end && end.test(line.slice(p))) this.leaf = Leaf.None;
        return;
      }
    }
    if (this.leaf !== Leaf.Paragraph) { this.closeLeaf(); this.leaf = Leaf.Paragraph; }
    this.lines.push(line.slice(p));
    this.lastLineIndented = false;
  }

  /** A body row's cells, as many as the header has: the web shows no more. */
  private tableRow(row: string) {
    const cells = tableCells(row);
    for (let k = 0; k < cells.length && k < this.columns; k++) this.chunks.push(cells[k]!);
  }

  /** Would this line, read on its own, start a block other than a paragraph? */
  private startsFreshBlock(at: number, p: number): boolean {
    const line = this.line;
    const c = line.charCodeAt(p);
    if (c === 62 || this.listItem(at, p, false)) return true;
    if ((c === 96 || c === 126) && fenceOpening(line, p)) return true;
    if (c === 35 && atxHeading(line, p) !== null) return true;
    if ((c === 45 || c === 42 || c === 95) && this.thematic(p)) return true;
    return c === 60 && htmlBlockStart(line, p, false) !== undefined;
  }

  private indentEnd(at: number): number {
    let p = at;
    while (this.line.charCodeAt(p) === 32) p++;
    return p;
  }

  /** Would this (lazy) line start a block of its own rather than continue a paragraph? */
  private startsBlock(at: number): boolean {
    const line = this.line;
    const p = this.indentEnd(at);
    if (p - at >= 4) return false;
    const c = line.charCodeAt(p);
    if (c === 62) return true;
    if ((c === 96 || c === 126) && fenceOpening(line, p)) return true;
    if (c === 35 && atxHeading(line, p) !== null) return true;
    if ((c === 45 || c === 42 || c === 95) && this.thematic(p)) return true;
    // An HTML block that may interrupt a paragraph opens outside the quotes and items; any other tag is read in place.
    if (c === 60 && htmlBlockStart(line, p, true) !== undefined) return true;
    return this.listItem(at, p, false) !== null; // as on a fresh line: micromark opens even an empty item here
  }

  /**
   * A list item's marker at `p`: [where its content starts, its content
   * indent from `at`], or null. Interrupting a paragraph, an item must not be
   * empty and an ordered one must start at 1.
   */
  private listItem(at: number, p: number, interrupting: boolean): [number, number] | null {
    const line = this.line;
    const c = line.charCodeAt(p);
    let markerEnd: number;
    let notOne = false;
    if (c === 45 || c === 43 || c === 42) {
      if (c !== 43 && this.thematic(p)) return null;
      markerEnd = p + 1;
    } else if (isDigit(c)) {
      let q = p;
      while (q < p + 9 && isDigit(line.charCodeAt(q))) q++;
      const d = line.charCodeAt(q);
      if (d !== 46 && d !== 41) return null;
      notOne = Number(line.slice(p, q)) !== 1;
      markerEnd = q + 1;
    } else return null;
    if (markerEnd < line.length && line.charCodeAt(markerEnd) !== 32) return null;
    let s = markerEnd;
    while (line.charCodeAt(s) === 32) s++;
    const empty = s > this.lastText;
    if (interrupting && (empty || notOne)) return null;
    const content = empty || s - markerEnd >= 5 ? Math.min(markerEnd + 1, line.length) : s;
    return [content, (empty || s - markerEnd >= 5 ? markerEnd + 1 : s) - at];
  }

  /** "***", "- - -" or "___" (three or more, spaces allowed) and nothing else on the line. */
  private thematic(p: number): boolean {
    const line = this.line;
    const c = line.charCodeAt(p);
    const slot = c === 45 ? 0 : c === 42 ? 1 : 2;
    let last = this.lastOther[slot]!;
    if (last === -2) {
      last = line.length - 1;
      while (last >= 0 && (line.charCodeAt(last) === c || isRowSpace(line.charCodeAt(last)))) last--;
      this.lastOther[slot] = last;
    }
    if (last >= p) return false;
    let count = 0;
    for (let k = p; k < line.length && count < 3; k++) if (line.charCodeAt(k) === c) count++;
    return count >= 3;
  }

  /** Does the open paragraph hold text besides link definitions? Once it does, it always will. */
  private hasParagraphText(): boolean {
    if (!this.paragraphText) {
      const lines = this.lines;
      this.paragraphText = takeDefinitions(lines.length === 1 ? lines[0]! : lines.join('\n'), new Map()) !== '';
    }
    return this.paragraphText;
  }

  private closeLeaf() {
    this.paragraphText = false;
    if (this.leaf === Leaf.Paragraph) {
      const lines = this.lines;
      const body = takeDefinitions(lines.length === 1 ? lines[0]! : lines.join('\n'), this.definitions);
      if (body) this.chunks.push(body);
      lines.length = 0;
    }
    this.leaf = Leaf.None;
  }

  private push(container: number) {
    if (container < 0) this.quotes.push(this.containers.length);
    this.containers.push(container);
  }

  private truncate(length: number) {
    this.containers.length = length;
    if (this.emptyItem >= length) this.emptyItem = -1;
    while (this.quotes.length && this.quotes[this.quotes.length - 1]! >= length) this.quotes.pop();
  }

  /** The first quote at or after `from` in the container stack, or the stack's length. */
  private nextQuote(from: number): number {
    const quotes = this.quotes;
    let low = 0;
    let high = quotes.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (quotes[mid]! < from) low = mid + 1; else high = mid;
    }
    return low < quotes.length ? quotes[low]! : this.containers.length;
  }
}

/**
 * Widens the tabs in a line's lead (indentation, quote marks and block markers) to the next multiple of four columns.
 * From the first other character on, tabs stay tabs, as CommonMark keeps them in content: a code span that ends in a
 * tab keeps the space it starts with.
 */
function expandTabs(line: string): string {
  let out = '';
  let column = 0;
  let i = 0;
  for (; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 9) {
      const width = 4 - (column % 4);
      out += ' '.repeat(width);
      column += width;
    } else if (isLeadMark(c)) {
      out += line[i];
      column++;
    } else break;
  }
  return i < line.length ? out + line.slice(i) : out;
}

/** Space, ">", list and break marks ("-", "+", "*", "_", digits, ".", ")"), "#", "=" and "~". */
function isLeadMark(c: number): boolean {
  return c === 32 || c === 62 || c === 45 || c === 43 || c === 42 || c === 95 || (c >= 48 && c <= 57)
    || c === 46 || c === 41 || c === 35 || c === 61 || c === 126;
}

/** A fence's marker run at `p`, or null. A backtick fence carries no backticks after it. */
function fenceOpening(line: string, p: number): string | null {
  const c = line.charCodeAt(p);
  let q = p;
  while (line.charCodeAt(q) === c) q++;
  if (q - p < 3) return null;
  if (c === 96 && line.indexOf('`', q) >= 0) return null;
  return line.slice(p, q);
}

function closesFence(line: string, at: number, fence: string): boolean {
  let p = at;
  while (p < at + 3 && line.charCodeAt(p) === 32) p++;
  const c = fence.charCodeAt(0);
  let q = p;
  while (line.charCodeAt(q) === c) q++;
  if (q - p < fence.length) return false;
  while (isRowSpace(line.charCodeAt(q))) q++;
  return q >= line.length;
}

/** An ATX heading's text at `p` ('' if empty), or null. */
function atxHeading(line: string, p: number): string | null {
  let q = p;
  while (q < p + 7 && line.charCodeAt(q) === 35) q++;
  if (q - p > 6 || (q < line.length && !isRowSpace(line.charCodeAt(q)))) return null;
  let end = line.length;
  while (end > q && isRowSpace(line.charCodeAt(end - 1))) end--;
  let hashes = end;
  while (hashes > q && line.charCodeAt(hashes - 1) === 35) hashes--;
  if (hashes < end && (hashes === q || isRowSpace(line.charCodeAt(hashes - 1)))) end = hashes;
  return line.slice(q, end).trim();
}

function setextUnderline(line: string, p: number, lastText: number): boolean {
  const c = line.charCodeAt(p);
  let q = p;
  while (line.charCodeAt(q) === c) q++;
  return q > lastText;
}

// Link definitions at the start of a paragraph.

export const normalizeLabel = (label: string) => label.replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase();

/** The paragraph without the link definitions it starts with; each definition is collected, the first of a label. */
function takeDefinitions(body: string, definitions: Map<string, string>): string {
  let at = 0;
  while (body.charCodeAt(at) === 91) {
    const end = definitionEnd(body, at, definitions);
    if (end < 0) break;
    at = end;
  }
  return at ? body.slice(at) : body;
}

function definitionEnd(s: string, at: number, definitions: Map<string, string>): number {
  const labelEnd = labelEndAt(s, at);
  if (labelEnd < 0 || labelEnd - at <= 2 || s.charCodeAt(labelEnd) !== 58) return -1;
  const label = s.slice(at + 1, labelEnd - 1);
  const start = skipSpacesAndOneLineEnding(s, labelEnd + 1);
  const destination = destinationEnd(s, start, Infinity);
  if (destination < 0) return -1;
  const define = () => { const key = normalizeLabel(label); if (!definitions.has(key)) definitions.set(key, s.slice(start, destination)); };
  const titleStart = skipSpacesAndOneLineEnding(s, destination);
  if (titleStart > destination && isTitleOpener(s.charCodeAt(titleStart))) {
    const title = titleEndAt(s, titleStart);
    const end = title < 0 ? -1 : lineEndAfterSpaces(s, title);
    if (end >= 0) { define(); return end; }
  }
  const end = lineEndAfterSpaces(s, destination);
  if (end < 0) return -1;
  define();
  return end;
}

/** After "[label]" at `at` (up to 999 characters, no unescaped brackets, not blank), or -1. */
export function labelEndAt(s: string, at: number): number {
  let blank = true;
  for (let i = at + 1; i < s.length && i - at <= 1000; i++) {
    const c = s.charCodeAt(i);
    if (c === 93) return blank && i > at + 1 ? -1 : i + 1;
    if (c === 91) return -1;
    if (c === 92 && i + 1 < s.length) { blank = false; i++; continue; }
    if (c !== 32 && c !== 10 && c !== 9) blank = false;
  }
  return -1;
}

const isTitleOpener = (c: number) => c === 34 || c === 39 || c === 40;

function skipSpacesAndOneLineEnding(s: string, at: number): number {
  let i = at;
  while (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9) i++;
  if (s.charCodeAt(i) === 10) {
    i++;
    while (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9) i++;
  }
  return i;
}

export function skipWhitespace(s: string, at: number): number {
  let i = at;
  for (let c = s.charCodeAt(i); c === 32 || c === 9 || c === 10; c = s.charCodeAt(++i));
  return i;
}

/** After the spaces and the line ending that follow `at`, or -1 if something else is on the line. */
function lineEndAfterSpaces(s: string, at: number): number {
  let i = at;
  while (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9) i++;
  if (i >= s.length) return s.length;
  return s.charCodeAt(i) === 10 ? i + 1 : -1;
}

/**
 * After a link destination at `at`, or -1. "<…>" on one line, or raw text
 * with balanced parentheses, nested at most `depth` deep (32 in a link, as
 * micromark reads it; unlimited in a definition).
 */
export function destinationEnd(s: string, at: number, depth: number): number {
  if (s.charCodeAt(at) === 60) {
    for (let k = at + 1; k < s.length; k++) {
      const c = s.charCodeAt(k);
      if (c === 62) return k + 1;
      if (c === 10 || c === 60) return -1;
      if (c === 92 && k + 1 < s.length) {
        const next = s.charCodeAt(k + 1);
        if (next === 60 || next === 62 || next === 92) k++;
      }
    }
    return -1;
  }
  let open = 0;
  let k = at;
  for (; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if (c === 40) {
      if (open >= depth) return -1;
      open++;
    } else if (c === 41) {
      if (open === 0) break;
      open--;
    } else if (c <= 32 || c === 127) {
      if (open === 0 && (c === 32 || c === 10 || c === 9)) break;
      return -1;
    } else if (c === 92 && k + 1 < s.length) {
      const next = s.charCodeAt(k + 1);
      if (next === 40 || next === 41 || next === 92) k++;
    }
  }
  return k === at || open !== 0 ? -1 : k;
}

/** After a title opened at `at` ("…", '…' or (…)), or -1. */
// What a title read finds from each position it reached outside an escape, per closer (")", '"', "'"):
// 0 not read yet, -1 no closer, otherwise the end + 1. A later read reaching that position ends the same way.
let titleText = '';
let titleMemo: (Int32Array | null)[] = [null, null, null];

function titleEndAt(s: string, at: number): number {
  const opener = s.charCodeAt(at);
  const closer = opener === 40 ? 41 : opener;
  if (titleText !== s) {
    titleText = s;
    titleMemo = [null, null, null];
  }
  const kind = closer === 41 ? 0 : closer === 34 ? 1 : 2;
  const memo = (titleMemo[kind] ??= new Int32Array(s.length + 1));
  let found = -1;
  let k = at + 1;
  for (; k < s.length; k++) {
    const known = memo[k]!;
    if (known) { found = known > 0 ? known - 1 : -1; break; }
    const c = s.charCodeAt(k);
    if (c === closer) { found = k + 1; break; }
    if (c === 92 && k + 1 < s.length) {
      const next = s.charCodeAt(k + 1);
      if (next === closer || next === 92) k++;
    }
  }
  // Remember the answer at every position this read passed outside an escape.
  const answer = found < 0 ? -1 : found + 1;
  for (let j = at + 1; j < k; j++) {
    memo[j] = answer;
    const c = s.charCodeAt(j);
    if (c === 92 && j + 1 < s.length) {
      const next = s.charCodeAt(j + 1);
      if (next === closer || next === 92) j++;
    }
  }
  return found;
}

/** After a link's "(destination title)" opened at `at`, or -1. */
export function inlineLinkEnd(s: string, at: number): number {
  let k = skipWhitespace(s, at + 1);
  if (s.charCodeAt(k) === 41) return k + 1;
  const destination = destinationEnd(s, k, 32);
  if (destination < 0) return -1;
  k = skipWhitespace(s, destination);
  if (s.charCodeAt(k) === 41) return k + 1;
  if (k === destination || !isTitleOpener(s.charCodeAt(k))) return -1;
  const title = titleEndAt(s, k);
  if (title < 0) return -1;
  k = skipWhitespace(s, title);
  return s.charCodeAt(k) === 41 ? k + 1 : -1;
}

// ---------------------------------------------------------------------------
// Markdown: inline

// Characters that may mean something in text: 1 always, 2 "]" while a bracket is open,
// 3 "!" before "[", 4 a possible bare web address outside brackets.
const SPECIAL = new Uint8Array(128);
for (const char of '\\`&<*_~[') SPECIAL[char.charCodeAt(0)] = 1;
SPECIAL[93] = 2;
SPECIAL[33] = 3;
for (const char of 'hHwW') SPECIAL[char.charCodeAt(0)] = 4;

// GFM keeps references and formatting marks inside bare web addresses literal.
// A URL can start after a non-letter, but www. has fewer allowed predecessors.
export const BARE_ADDRESS_START = /(?<![a-z])https?:\/\/[^\p{P}\p{S}\p{Cc}\s]|(?<![^\s(*_[\]~])www\./iuy;
const BARE_HOST = /[\p{L}\p{M}\p{N}._-]+/uy;
const ANGLE_HTTP = /<https?:\/\/[^\s<>]*>/iy;

// GFM can already have consumed "http" as the end of an email like a@work.http.
// Look back only at a complete protocol prefix, so successive scans stop at its slashes.
function protocolInEmail(s: string, at: number): boolean {
  let dotted = false;
  while (at > 0 && /[\w.-]/.test(s[at - 1]!)) {
    if (s[--at] === '.') {
      if (!/[a-z0-9]/i.test(s[at + 1]!)) return false;
      dotted = true;
    }
  }
  if (!dotted || s[at - 1] !== '@') return false;
  const end = --at;
  while (at > 0 && /[\w.+-]/.test(s[at - 1]!)) at--;
  return at < end && s[at - 1] !== '/';
}

/** The first character at or after `at` that may mean something, or the text's length. */
function nextSpecial(s: string, at: number, bracketOpen: boolean): number {
  for (let i = at; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128) continue;
    const kind = SPECIAL[c];
    if (kind === 1 || (kind === 2 && bracketOpen) || (kind === 3 && s.charCodeAt(i + 1) === 91)) return i;
    if (kind === 4 && !bracketOpen) {
      BARE_ADDRESS_START.lastIndex = i;
      if (BARE_ADDRESS_START.test(s) && (c === 87 || c === 119 || !protocolInEmail(s, i))) return i;
    }
  }
  return s.length;
}
const isMarker = (c: number) => c === 42 || c === 95 || c === 126;

// A delimiter run's fields: its character, how many marks are left, flags, the previous and the next run in the list,
// where it starts in the output, its length, and how many of its marks closed a pair.
const DELIMITER = 8;
const CAN_OPEN = 1;
const CAN_CLOSE = 2;
// An open bracket's fields: its output slot, the last run and the run count when it opened, where its text starts, image (1) or not, its number.
const BRACKET = 6;

const ASCII_CLASS = new Uint8Array(128);
for (let code = 0; code < 128; code++) ASCII_CLASS[code] = code === 32 || (code >= 9 && code <= 13) ? 1 : isAsciiPunctuation(code) ? 2 : 0;

/** Whitespace (or nothing) 1, punctuation or a symbol 2, anything else 0: as micromark classifies a neighbour. */
function classify(code: number): 0 | 1 | 2 {
  if (code < 0 || code !== code) return 1;
  if (code < 128) return ASCII_CLASS[code] as 0 | 1 | 2;
  const char = String.fromCodePoint(code);
  if (/\s/.test(char)) return 1;
  return /[\p{P}\p{S}]/u.test(char) ? 2 : 0;
}

function codePointBefore(s: string, at: number): number {
  if (at <= 0) return -1;
  const low = s.charCodeAt(at - 1);
  if (low >= 0xdc00 && low <= 0xdfff && at >= 2) {
    const high = s.charCodeAt(at - 2);
    if (high >= 0xd800 && high <= 0xdbff) return s.codePointAt(at - 2)!;
  }
  return low;
}

/**
 * One paragraph or heading's text, read with CommonMark's inline rules:
 * escapes, references, code spans, links and images (a bracket stack), and
 * emphasis, strong and strikethrough (a delimiter list, matched as micromark
 * matches it). Marks that match show nothing and end the run of text there.
 * Raw tags show nothing and end the run; code, pre, script and person chips
 * hide what they hold, as in rich text.
 */
class Inline {
  private s = '';
  // What the paragraph shows, one character per slot; `gone` marks a slot taken out later (a matched mark,
  // a link's bracket); `ends` marks where one run of text ends (before that slot).
  private buffer = new Uint16Array(1024);
  private gone = new Uint8Array(1024);
  private ends = new Uint8Array(1025);
  private length = 0;
  // Where code stands among the slots: start, end, start, end...
  private codes: number[] = [];
  // Delimiter runs, DELIMITER fields each (see above); run 0 is the list's head.
  private runs = new Int32Array(DELIMITER * 64);
  private runCount = 0;
  private lastRun = 0;
  // Open brackets, BRACKET fields each (see above).
  private brackets = new Int32Array(BRACKET * 16);
  private bracketCount = 0;
  private nextBracket = 0;
  private linkBarrier = 0;
  // Literal type arguments inside brackets may turn out to be in an inline link.
  private readonly labelTypes: Array<{ start: number; end: number }> = [];
  private ticks: BacktickRuns | null = null;
  private legacy: LegacyTokens | null = null;
  private tags: TagMemory | null = null;
  private typeArguments: Set<number> | null = null;
  private invalidHostThrough = -1;
  private codeStack: string[] = [];
  private openCount = new Map<string, number>();
  private chipDepth = 0;
  // For processEmphasis: the lowest opener worth searching for each kind of closer.
  private floors = new Int32Array(24);

  constructor(private readonly definitions: ReadonlyMap<string, string>, private readonly shown: Shown) {}

  read(s: string) {
    // A paragraph is read on its own, between line breaks: one that cannot show a broadcast changes nothing.
    if (!paragraphMayBroadcast(s)) return;
    let i = nextSpecial(s, 0, false);
    if (i === s.length) { this.shown.add(s); return; } // plain text
    this.reset(s);
    this.copy(0, i);
    while (i < s.length) {
      if (this.codeStack.length || this.chipDepth) { i = this.hiddenStep(i); continue; }
      const next = nextSpecial(s, i, this.bracketCount > 0);
      this.copy(i, next);
      if (next === s.length) break;
      i = this.special(next);
    }
    this.processEmphasis(0);
    this.emit();
  }

  private reset(s: string) {
    this.s = s;
    this.length = 0;
    this.codes = [];
    this.room(s.length);
    this.runCount = 0;
    this.lastRun = 0;
    this.addRun(0, 0, 0, 0); // the head
    this.bracketCount = this.nextBracket = this.linkBarrier = 0;
    this.labelTypes.length = 0;
    this.ticks = this.legacy = this.tags = this.typeArguments = null;
    this.invalidHostThrough = -1;
    this.codeStack = [];
    this.openCount.clear();
    this.chipDepth = 0;
  }

  /** Room for `extra` more characters. */
  private room(extra: number) {
    const need = this.length + extra + 1;
    if (need <= this.buffer.length) return;
    const size = Math.max(need, this.buffer.length * 2);
    const buffer = new Uint16Array(size);
    buffer.set(this.buffer.subarray(0, this.length));
    const gone = new Uint8Array(size);
    gone.set(this.gone.subarray(0, this.length));
    const ends = new Uint8Array(size + 1);
    ends.set(this.ends.subarray(0, this.length + 1));
    this.buffer = buffer;
    this.gone = gone;
    this.ends = ends;
  }

  /** The source from `from` to `to`, as written. */
  private copy(from: number, to: number) {
    if (to <= from) return;
    this.room(to - from);
    const { s, buffer } = this;
    let at = this.length;
    for (let k = from; k < to; k++) buffer[at++] = s.charCodeAt(k);
    this.length = at;
  }

  private write(text: string) {
    this.room(text.length);
    const buffer = this.buffer;
    let at = this.length;
    for (let k = 0; k < text.length; k++) buffer[at++] = text.charCodeAt(k);
    this.length = at;
  }

  private writeCode(code: number) {
    this.room(1);
    this.buffer[this.length++] = code;
  }

  private split() {
    this.ends[this.length] = 1;
  }

  private code(code: string) {
    if (!code) return;
    this.split();
    const from = this.length;
    this.write(edges(code));
    this.codes.push(from, this.length);
    this.split();
  }

  private special(i: number): number {
    const s = this.s;
    const c = s.charCodeAt(i);
    switch (c) {
      case 92: { // backslash
        const next = s.charCodeAt(i + 1);
        if (isAsciiPunctuation(next)) { this.writeCode(next); return i + 2; }
        if (next === 10) { this.writeCode(10); return i + 2; } // a hard line break
        this.writeCode(92);
        return i + 1;
      }
      case 72: case 104: case 87: case 119: return this.bareAddress(i);
      case 96: return this.backticks(i);
      case 38: {
        const end = markdownReference(s, i);
        if (end >= 0) { this.write(referenceText); return end; }
        this.writeCode(38);
        return i + 1;
      }
      case 60: return this.angle(i);
      case 42: case 95: case 126: return this.delimiterRun(i);
      case 91: this.pushBracket(i, 0); return i + 1;
      case 33: this.pushBracket(i, 1); return i + 2;
      default: return this.closeBracket(i);
    }
  }

  private bareAddress(i: number): number {
    const s = this.s;
    // GFM allows underscores in subdomains and paths, but not in either
    // of the final two host labels. The www prefix counts as a label.
    if (i > this.invalidHostThrough) {
      const hostStart = s[i] === 'w' || s[i] === 'W' ? i : s.indexOf('/', i) + 2;
      BARE_HOST.lastIndex = hostStart;
      const host = BARE_HOST.exec(s)?.[0] ?? '';
      const underscore = host.lastIndexOf('_');
      const dot = host.lastIndexOf('.');
      if (underscore !== -1 && (dot < 0 || underscore > host.lastIndexOf('.', dot - 1))) {
        // Repeated www prefixes before this underscore share the same invalid suffix.
        this.invalidHostThrough = hostStart + underscore;
      }
    }
    if (i <= this.invalidHostThrough) {
      this.copy(i, i + 1);
      return i + 1;
    }
    let end = i;
    let depth = 0;
    // Only internal punctuation and references belong to the link. A Markdown
    // link boundary or a following tag always ends it.
    for (let at = i; at < s.length; at++) {
      const ch = s[at]!;
      if (/[\s<]/.test(ch) || (ch === ']' && (s[at + 1] === '(' || s[at + 1] === '['))) break;
      if (ch === '&') {
        let after = at + 1;
        while (isAsciiAlpha(s.charCodeAt(after))) after++;
        if (after > at + 1 && s[after] === ';') { at = after; continue; }
      }
      if (ch === '(') depth++;
      if (ch === ')' && depth) depth--;
      else if (/[!"')*,.:;?\]_~]/.test(ch)) continue;
      end = at + 1;
    }
    this.split();
    this.copy(i, end);
    this.split();
    return end;
  }

  private backticks(i: number): number {
    const s = this.s;
    const ticks = (this.ticks ??= new BacktickRuns(s));
    const run = ticks.at(i);
    const runEnd = ticks.end(run);
    // The run's first backtick may have been escaped; the rest still opens a code span.
    const closeEnd = i === ticks.start(run) ? ticks.close(run) : ticks.closeShorter(run);
    if (closeEnd < 0) { this.copy(i, runEnd); return runEnd; }
    let start = runEnd;
    let end = closeEnd - (runEnd - i);
    // One space or line ending is dropped at each end when both are there and the span is not all of them.
    if (end - start > 1 && isSpanBlank(s.charCodeAt(start)) && isSpanBlank(s.charCodeAt(end - 1))) {
      let k = start;
      while (k < end && isSpanBlank(s.charCodeAt(k))) k++;
      if (k < end) { start++; end--; }
    }
    // Four units hold the first two code points and two the last one, so no letter is cut in half.
    if (end > start) this.code(end - start <= 6 ? s.slice(start, end) : s.slice(start, start + 4) + s.slice(end - 2, end));
    return closeEnd;
  }

  private angle(i: number): number {
    const s = this.s;
    ANGLE_HTTP.lastIndex = i;
    if (ANGLE_HTTP.test(s)) {
      this.split();
      this.copy(i + 1, ANGLE_HTTP.lastIndex - 1);
      this.split();
      return ANGLE_HTTP.lastIndex;
    }
    const token = (this.legacy ??= new LegacyTokens(s)).at(i);
    if (token) {
      this.split();
      const id = decodeMarkdown(token.id);
      this.write(isBroadcastHandle(id) ? ` @${id} ` : HIDDEN);
      this.split();
      return token.end;
    }
    const tag = this.markdownTag(i);
    if (!tag) { this.writeCode(60); return i + 1; } // not a tag: shown as written
    this.split();
    if (tag.comment) return tag.end;
    if (!tag.closing && OMITTED_TAGS.has(tag.name)) {
      const end = omittedEnd(s, tag.name, tag.end);
      return end < 0 ? s.length : end;
    }
    if (tag.name === 'br' && /^<br(?: ?\/)?>$/i.test(s.slice(i, tag.end))) { this.writeCode(10); return tag.end; }
    // NativeMentionMarkdown shows a type next to its name as literal text.
    // Its angle brackets can separate a broadcast from a neighboring word.
    if ((this.typeArguments ??= markdownTypeArguments(s)).has(i)) {
      const start = this.length;
      this.copy(i, tag.end);
      if (this.bracketCount) this.labelTypes.push({ start, end: this.length });
      return tag.end;
    }
    if (tag.name === 'pre' || tag.name === 'code') return this.codeTag(tag);
    if (tag.name === 'span' && !tag.closing) {
      const chip = chipId(tag.attributes);
      if (chip !== null) {
        this.write(isBroadcastHandle(chip) ? ` @${chip} ` : HIDDEN);
        this.chipDepth = 1;
      }
    }
    return tag.end;
  }

  /** The raw HTML at `i` if micromark reads it as a tag, comment, declaration, instruction or CDATA; otherwise null. */
  private markdownTag(i: number): Tag | null {
    const s = this.s;
    const memory = (this.tags ??= new TagMemory(s));
    const end = markdownTagEnd(s, i, memory);
    if (end < 0) return null;
    const next = s.charCodeAt(i + 1);
    if (next === 33 || next === 63) return { end, name: '', closing: false, comment: true, complete: true, attributes: '' };
    const tag = readTag(s, i, memory);
    return tag && tag.complete && tag.end === end ? tag : null;
  }

  private codeTag(tag: Tag): number {
    const { codeStack, openCount } = this;
    if (!tag.closing) {
      codeStack.push(tag.name);
      openCount.set(tag.name, (openCount.get(tag.name) ?? 0) + 1);
    } else if (openCount.get(tag.name)) {
      for (let popped = ''; popped !== tag.name;) {
        popped = codeStack.pop()!;
        openCount.set(popped, openCount.get(popped)! - 1);
      }
    }
    return tag.end;
  }

  /** Inside a raw code element or a person's chip: only tags matter. */
  private hiddenStep(i: number): number {
    const s = this.s;
    let next = s.indexOf('<', i);
    if (next < 0) next = s.length;
    if (next > i) {
      if (!this.chipDepth) this.code(decodeMarkdown(s.slice(i, next)));
      return next;
    }
    const tag = this.markdownTag(i);
    if (!tag) {
      if (!this.chipDepth) this.code('<');
      return i + 1;
    }
    if (tag.comment) return tag.end;
    if (!tag.closing && OMITTED_TAGS.has(tag.name)) {
      const end = omittedEnd(s, tag.name, tag.end);
      return end < 0 ? s.length : end;
    }
    if (this.chipDepth) {
      if (tag.name === 'span') this.chipDepth += tag.closing ? -1 : 1;
      if (!this.chipDepth) this.split();
      return tag.end;
    }
    if (tag.name === 'br' && /^<br(?: ?\/)?>$/i.test(s.slice(i, tag.end))) this.code('\n');
    if (tag.name === 'pre' || tag.name === 'code') {
      const end = this.codeTag(tag);
      if (!this.codeStack.length) this.split();
      return end;
    }
    return tag.end;
  }

  private delimiterRun(i: number): number {
    const s = this.s;
    const c = s.charCodeAt(i);
    let j = i + 1;
    while (s.charCodeAt(j) === c) j++;
    const length = j - i;
    if (c === 126 && length > 2) { this.copy(i, j); return j; } // three or more tildes are text
    const before = classify(codePointBefore(s, i));
    const after = classify(j < s.length ? s.codePointAt(j)! : -1);
    let open: boolean;
    let close: boolean;
    if (c === 126) {
      open = !after || (after === 2 && !!before);
      close = !before || (before === 2 && !!after);
    } else {
      const o = !after || (after === 2 && !!before) || isMarker(s.charCodeAt(j));
      const cl = !before || (before === 2 && !!after) || (i > 0 && isMarker(s.charCodeAt(i - 1)));
      open = c === 42 ? o : o && (!!before || !cl);
      close = c === 42 ? cl : cl && (!!after || !o);
    }
    if (open || close) this.addRun(c, length, (open ? CAN_OPEN : 0) | (close ? CAN_CLOSE : 0), this.length);
    this.copy(i, j);
    return j;
  }

  private addRun(char: number, length: number, flags: number, start: number) {
    const d = this.runCount++;
    if ((d + 1) * DELIMITER > this.runs.length) {
      const bigger = new Int32Array(this.runs.length * 2);
      bigger.set(this.runs);
      this.runs = bigger;
    }
    const runs = this.runs;
    const at = d * DELIMITER;
    runs[at] = char;
    runs[at + 1] = length;
    runs[at + 2] = flags;
    runs[at + 3] = d === 0 ? -1 : this.lastRun;
    runs[at + 4] = -1;
    runs[at + 5] = start;
    runs[at + 6] = length;
    runs[at + 7] = 0;
    if (d > 0) runs[this.lastRun * DELIMITER + 4] = d;
    this.lastRun = d;
  }

  private unlink(d: number) {
    const runs = this.runs;
    const prev = runs[d * DELIMITER + 3]!;
    const next = runs[d * DELIMITER + 4]!;
    runs[prev * DELIMITER + 4] = next;
    if (next >= 0) runs[next * DELIMITER + 3] = prev;
    if (this.lastRun === d) this.lastRun = prev;
  }

  private pushBracket(i: number, image: number) {
    const b = this.bracketCount++;
    if ((b + 1) * BRACKET > this.brackets.length) {
      const bigger = new Int32Array(this.brackets.length * 2);
      bigger.set(this.brackets);
      this.brackets = bigger;
    }
    const at = b * BRACKET;
    const brackets = this.brackets;
    brackets[at] = this.length;
    brackets[at + 1] = this.lastRun;
    brackets[at + 2] = this.runCount;
    brackets[at + 3] = i + 1 + image;
    brackets[at + 4] = image;
    brackets[at + 5] = this.nextBracket++;
    this.copy(i, i + 1 + image);
  }

  private closeBracket(i: number): number {
    const s = this.s;
    const at = (this.bracketCount - 1) * BRACKET;
    const brackets = this.brackets;
    const image = brackets[at + 4] === 1;
    // A link cannot hold a link: once one forms, the brackets before it are text.
    if (!image && brackets[at + 5]! < this.linkBarrier) {
      this.bracketCount--;
      this.writeCode(93);
      return i + 1;
    }
    let end = s.charCodeAt(i + 1) === 40 ? inlineLinkEnd(s, i + 1) : -1;
    const inlineLink = end >= 0;
    if (end < 0 && this.definitions.size) {
      const text = brackets[at + 3]!;
      const full = s.charCodeAt(i + 1) === 91 ? labelEndAt(s, i + 1) : -1;
      let label: string | null = null;
      let after = i + 1;
      if (full > i + 3) {
        label = s.slice(i + 2, full - 1);
        after = full;
      } else if (i - text <= 999 && labelEndAt(s, text - 1) === i + 1) {
        label = s.slice(text, i); // shortcut, or collapsed with "[]"
        if (full === i + 3) after = full;
      }
      if (label !== null && this.definitions.has(normalizeLabel(label))) end = after;
    }
    this.bracketCount--;
    if (end < 0) {
      this.writeCode(93);
      return i + 1;
    }
    const slot = brackets[at]!;
    const bottom = brackets[at + 1]!;
    // The web skips formatting inside inline links, but walks reference links
    // and ordinary bracketed text. Only now do we know which this is.
    if (inlineLink || image) {
      while (this.labelTypes.length && this.labelTypes.at(-1)!.start > slot) {
        const { start, end } = this.labelTypes.pop()!;
        if (!image) this.gone.fill(1, start, end);
      }
    }
    if (image) {
      // An image shows no text at all.
      this.gone.fill(0, slot, this.length);
      this.ends.fill(0, slot + 1, this.length + 1);
      this.length = slot;
      // Nor any code: the code its alt text held is dropped with it, so no range points at what is written next.
      const codes = this.codes;
      while (codes.length > 0 && codes[codes.length - 2]! >= slot) codes.length -= 2;
      this.split();
      this.runCount = brackets[at + 2]!;
    } else {
      this.processEmphasis(bottom);
      this.gone[slot] = 1;
      this.ends[slot + 1] = 1;
      this.split();
      this.linkBarrier = this.nextBracket;
    }
    this.runs[bottom * DELIMITER + 4] = -1;
    this.lastRun = bottom;
    return end;
  }

  /**
   * Match the delimiter runs after `bottom`, as micromark does: each closer
   * takes the nearest opener of its kind (the rule of three on the lengths
   * left, tildes of the same length only). Runs between a matched pair are
   * text. The lowest opener worth searching is remembered per kind, so this
   * stays linear.
   */
  private processEmphasis(bottom: number) {
    const floors = this.floors.fill(bottom);
    const runs = this.runs;
    let closer = runs[bottom * DELIMITER + 4]!;
    while (closer >= 0) {
      const at = closer * DELIMITER;
      const flags = runs[at + 2]!;
      if (!(flags & CAN_CLOSE)) { closer = runs[at + 4]!; continue; }
      const c = runs[at]!;
      const left = runs[at + 1]!;
      // One kind per character, whether the closer can also open, and its length left modulo 3 (tildes: the length).
      const key = c === 126 ? 18 + left : (c === 42 ? 0 : 6) + (flags & CAN_OPEN ? 3 : 0) + (left % 3);
      // Runs are numbered in reading order, so "below the floor" is a comparison even if the floor's run was removed.
      const floor = floors[key]!;
      let opener = runs[at + 3]!;
      let found = -1;
      while (opener > floor) {
        const o = opener * DELIMITER;
        if (runs[o] === c && runs[o + 2]! & CAN_OPEN) {
          const openerLeft = runs[o + 1]!;
          if (c === 126 ? openerLeft === left
            : !((runs[o + 2]! & CAN_CLOSE || flags & CAN_OPEN) && left % 3 !== 0 && (openerLeft + left) % 3 === 0)) {
            found = opener;
            break;
          }
        }
        opener = runs[o + 3]!;
      }
      if (found < 0) {
        floors[key] = Math.max(runs[at + 3]!, bottom);
        const next = runs[at + 4]!;
        if (!(flags & CAN_OPEN)) this.unlink(closer);
        closer = next;
        continue;
      }
      const f = found * DELIMITER;
      const use = c === 126 ? left : runs[f + 1]! > 1 && left > 1 ? 2 : 1;
      runs[f + 1] = runs[f + 1]! - use;
      runs[at + 1] = left - use;
      runs[at + 7] = runs[at + 7]! + use; // marks used as a closer come off the run's start
      runs[f + 4] = closer; // the runs between are text
      runs[at + 3] = found;
      if (!runs[f + 1]) this.unlink(found);
      if (!runs[at + 1]) {
        const next = runs[at + 4]!;
        this.unlink(closer);
        closer = next;
      }
    }
  }

  private emit() {
    const { runs, buffer, gone, ends } = this;
    // Marks that matched show nothing: a closer's come off the start of its run, an opener's off the end.
    for (let d = 1; d < this.runCount; d++) {
      const at = d * DELIMITER;
      const start = runs[at + 5]!;
      if (start >= this.length) continue;
      const asCloser = runs[at + 7]!;
      const kept = runs[at + 1]!;
      const asOpener = runs[at + 6]! - kept - asCloser;
      for (let k = start; k < start + asCloser; k++) gone[k] = 1;
      if (asCloser) ends[start + asCloser] = 1;
      for (let k = start + asCloser + kept; k < start + asCloser + kept + asOpener; k++) gone[k] = 1;
      if (asOpener) ends[start + asCloser + kept] = 1;
    }
    const breaks: number[] = [];
    // Code is never taken out, so each of its ends moves to where its slot lands.
    const codes = this.codes;
    const shownCodes: number[] = [];
    let c = 0;
    let out = 0;
    for (let p = 0; p <= this.length; p++) {
      while (c < codes.length && codes[c] === p) { shownCodes.push(out); c++; }
      if (ends[p]) {
        if (breaks[breaks.length - 1] !== out) breaks.push(out);
        ends[p] = 0;
      }
      if (p < this.length) {
        if (gone[p]) gone[p] = 0;
        else buffer[out++] = buffer[p]!;
      }
    }
    // Read as UTF-16 code units, one for one (unpaired surrogates included).
    const text = Buffer.from(buffer.buffer, buffer.byteOffset, out * 2).toString('utf16le');
    this.shown.addRuns(text, breaks, shownCodes);
  }
}

const isSpanBlank = (c: number) => c === 32 || c === 10;

/**
 * Backtick runs: a run opens a code span only if a later run of the same
 * length closes it. A run whose first backtick is escaped opens with the rest.
 */
export class BacktickRuns {
  private starts: Int32Array;
  private ends: Int32Array;
  // For each run, the next run of the same length, and of one less: where a code span it opens would close.
  private closer: Int32Array;
  private shorter: Int32Array;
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
    this.shorter = new Int32Array(count);
    for (let i = text.indexOf('`'), index = 0; i >= 0; i = text.indexOf('`', i), index++) {
      this.starts[index] = i;
      while (text.charCodeAt(i) === 96) i++;
      this.ends[index] = i;
    }
    // The latest run seen of each length, walking back: short lengths in an array, long ones in a map.
    const short = new Int32Array(64).fill(-1);
    const long = new Map<number, number>();
    const latest = (length: number) => (length < 64 ? short[length]! : long.get(length) ?? -1);
    for (let index = count - 1; index >= 0; index--) {
      const length = this.ends[index]! - this.starts[index]!;
      this.closer[index] = latest(length);
      this.shorter[index] = length > 1 ? latest(length - 1) : -1;
      if (length < 64) short[length] = index;
      else long.set(length, index);
    }
  }

  /** The run holding `at` (asked in rising order). */
  at(at: number): number {
    while (this.ends[this.cursor]! <= at) this.cursor++;
    return this.cursor;
  }

  start(run: number): number { return this.starts[run]!; }

  end(run: number): number { return this.ends[run]!; }

  /** Where a code span opened by the whole run closes; -1 if it never does. */
  close(run: number): number {
    const closer = this.closer[run]!;
    return closer >= 0 ? this.ends[closer]! : -1;
  }

  /** The same, for the run without its first backtick. */
  closeShorter(run: number): number {
    const closer = this.shorter[run]!;
    return closer >= 0 ? this.ends[closer]! : -1;
  }
}
