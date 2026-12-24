// A picture from another site in a text Defty writes, as an ordinary link. A Knowledge page loads its pictures when it is
// opened, so what Defty writes there asks no other site: `![Chart](https://site/x.png)` is stored as
// `[\[Image\] Chart](https://site/x.png)`, and an `<img>` the same way. A picture of this Deft stays, one that was on the
// page before stays, and text inside code stays as written.
//
// The page draws Markdown, so Markdown is read here with the block and inline rules of lib/broadcast-text.ts.
import {
  BacktickRuns, BARE_ADDRESS_START, decodeHtml, decodeMarkdown, destinationEnd, inlineLinkEnd, isAsciiPunctuation, labelEndAt, MarkdownBlocks, markdownTagEnd, normalizeLabel, readTag,
  skipWhitespace, TagMemory,
} from './broadcast-text.js';
import { answersAsDefty } from './defty-audience.js';
import { workspaceHosts } from './document-outside-copy.js';
import { env } from './env.js';

/** Stands for an address without a site of its own: a path of this Deft. */
const HERE = 'https://deft.invalid';

type Address = { href: string; site: string };
type Edit = { start: number; end: number; text: string };
/** A picture in a stretch of text: `![alt](…)`, `![alt][…]` or `<img>`. */
type Picture = { start: number; end: number; address: string; linked: boolean; html: boolean; /** Its description, as words or as Markdown. */ alt: () => { words: string; plain: boolean } };
type Found = Picture & { /** Where it stands in the marked text; `to` is null when that is not known. */ from: number; to: number | null };

/** The address as a browser asks for it, when it is one of http or https on another site. */
function otherSite(written: string, own: ReadonlySet<string>): Address | null {
  try {
    const url = new URL(written, HERE);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin === HERE || own.has(url.host)) return null;
    return { href: url.href, site: url.hostname.replace(/^www\.(?=.)/, '') };
  } catch {
    return null;
  }
}

/** Words as Markdown that reads the same. A backslash before a backtick would not stop it from closing code. */
const escaped = (words: string) => words.replace(/[\\*_[\]<>&~|]/g, '\\$&').replace(/`/g, '&#96;');
const attribute = (words: string) => words.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Whether an odd number of backslashes stands before a place. */
function isEscaped(text: string, at: number): boolean {
  let from = at;
  while (text[from - 1] === '\\') from -= 1;
  return (at - from) % 2 === 1;
}
/** An address in Markdown: in brackets where a reader could end it elsewhere. */
function destination(href: string): string {
  const safe = href.replace(/\|/g, '%7C').replace(/\\/g, '%5C').replace(/`/g, '%60');
  return /^[\w:/.?=%#~+,;@$-]+$/.test(safe) ? safe : `<${safe.replace(/&/g, '&amp;')}>`;
}

const LITERAL_TAG = /<(\/?)(pre|code|script|style|textarea|a)(?=[\s/>])/gi;

/** A text with a mark at each place that may be a picture, so that it is found again in the blocks the reader makes of it. */
class Marked {
  readonly text: string;
  readonly open: string;
  readonly close: string;
  /** Where each mark starts in the marked text, by its number. */
  readonly starts: number[] = [];

  constructor(source: string) {
    const free: string[] = [];
    for (let code = 0xe000; free.length < 2 && code < 0xf900; code += 1) if (!source.includes(String.fromCharCode(code))) free.push(String.fromCharCode(code));
    [this.open, this.close] = [free[0]!, free[1]!];
    let out = '';
    let done = 0;
    for (const match of source.matchAll(/!(?=\[)|<img(?=[\s/>])/gi)) {
      out += source.slice(done, match.index);
      done = match.index;
      if (match[0] === '!') {
        // An escaped sign is a sign.
        if (isEscaped(source, match.index)) continue;
        done += 1;
      }
      this.starts.push(out.length);
      out += this.open + (this.starts.length - 1) + this.close;
    }
    this.text = out + source.slice(done);
  }

  /** The number of the mark at a place, and where it ends. */
  at(text: string, at: number): { id: number; end: number } {
    const end = text.indexOf(this.close, at);
    return { id: Number(text.slice(at + 1, end)), end: end + 1 };
  }

  /** The text as it was, without the marks. */
  plain(text: string): string {
    return text.replace(new RegExp(`${this.open}\\d+${this.close}(\\[?)`, 'g'), (_mark, bracket: string) => (bracket ? '![' : ''));
  }
}

/** Where each character of a block's text stands in the marked text, found from its marks; null for what was changed on the way. */
function placesOf(chunk: string, marked: Marked): (at: number) => number | null {
  const lines: Array<{ from: number; to: number; source: number | null }> = [];
  for (let from = 0; ;) {
    const newline = chunk.indexOf('\n', from);
    const to = newline < 0 ? chunk.length : newline;
    lines.push({ from, to, source: null });
    if (newline < 0) break;
    from = newline + 1;
  }
  const matches = (line: { from: number; to: number }, source: number) => source >= 0 && marked.text.startsWith(chunk.slice(line.from, line.to), source);
  for (const [index, line] of lines.entries()) {
    const mark = chunk.indexOf(marked.open, line.from);
    if (mark >= 0 && mark < line.to) {
      const source = marked.starts[marked.at(chunk, mark).id]! - (mark - line.from);
      if (matches(line, source)) line.source = source;
      // A table's cell with an escaped line in it: the text up to the escape is where it was.
    } else if (index > 0 && lines[index - 1]!.source !== null) {
      const before = lines[index - 1]!;
      const start = marked.text.indexOf('\n', before.source! + before.to - before.from) + 1;
      const newline = marked.text.indexOf('\n', start);
      const source = (newline < 0 ? marked.text.length : newline) - (line.to - line.from);
      if (start > 0 && source >= start && matches(line, source)) line.source = source;
    }
  }
  return (at) => {
    let low = 0;
    for (let high = lines.length - 1; low < high;) {
      const middle = (low + high + 1) >> 1;
      if (lines[middle]!.from <= at) low = middle;
      else high = middle - 1;
    }
    const line = lines[low]!;
    return line.source === null ? null : line.source + at - line.from;
  };
}

/** The pictures in one block's text, as the page would draw them. */
function picturesIn(chunk: string, marked: Marked, definitions: ReadonlyMap<string, string>): Picture[] {
  const memory = new TagMemory(chunk);
  const ticks = new BacktickRuns(chunk);
  const pictures: Picture[] = [];
  /** What the words of a description leave out: brackets, addresses, tags and the signs around code. */
  const silent: Edit[] = [];
  const brackets: Array<{ start: number; words: number; picture: boolean; dead: boolean; silent: number }> = [];
  /** Where an address written as it is ends: a backtick in one opens no code. */
  let address = 0;
  for (let i = 0; i < chunk.length;) {
    const char = chunk[i]!;
    if (i >= address && /[hw]/i.test(char)) {
      BARE_ADDRESS_START.lastIndex = i;
      if (BARE_ADDRESS_START.test(chunk)) for (address = i; address < chunk.length && !/[\s<]/.test(chunk[address]!);) address += 1;
    }
    if (char === '\\' && isAsciiPunctuation(chunk.charCodeAt(i + 1))) {
      if (chunk[i + 1] === '`') {
        // The rest of the run may open code.
        i += 2;
        continue;
      }
      i += 2;
    } else if (char === '`' && i >= address) {
      const run = ticks.at(i);
      const whole = ticks.start(run) === i;
      const end = whole ? ticks.close(run) : ticks.closeShorter(run);
      const size = ticks.end(run) - i;
      if (end >= 0) silent.push({ start: i, end, text: marked.plain(chunk.slice(i + size, end - size)) });
      i = end < 0 ? ticks.end(run) : end;
    } else if (char === marked.open) {
      const { end } = marked.at(chunk, i);
      if (chunk[end] === '[') {
        brackets.push({ start: i, words: end + 1, picture: true, dead: false, silent: silent.length });
        i = end + 1;
      } else {
        const tag = readTag(chunk, end);
        const close = markdownTagEnd(chunk, end, memory);
        if (tag?.complete && close > 0) {
          silent.push({ start: i, end: close, text: '' });
          pictures.push({ start: i, end: close, ...imageTag(marked.plain(tag.attributes)), linked: false, html: false });
        }
        i = close > 0 ? close : end + 1;
      }
    } else if (char === '<') {
      const link = /^<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+)>/i.exec(chunk.slice(i, i + 4_100));
      const close = link ? i + link[0].length : markdownTagEnd(chunk, i, memory);
      if (close > 0) silent.push({ start: i, end: close, text: link ? link[0].slice(1, -1) : '' });
      i = close > 0 ? close : i + 1;
    } else if (char === '[') {
      brackets.push({ start: i, words: i + 1, picture: false, dead: false, silent: silent.length });
      i += 1;
    } else if (char === ']') {
      const opener = brackets.pop();
      const target = opener && !opener.dead ? targetAt(chunk, opener.words, i, definitions, marked) : null;
      if (opener && target) {
        const inside = [opener.silent, silent.length] as const;
        const to = i;
        silent.push({ start: opener.start, end: opener.words, text: '' }, { start: i, end: target.end, text: '' });
        if (opener.picture) {
          pictures.push({ start: opener.start, end: target.end, address: target.address, linked: false, html: false, alt: () => {
            const words = chunk.slice(opener.words, to);
            return /[[\]<`\\&\n|]/.test(words) ? { words: wordsOf(chunk, opener.words, to, silent.slice(...inside)), plain: true } : { words: words.trim(), plain: false };
          } });
        } else {
          for (let k = pictures.length - 1; k >= 0 && pictures[k]!.start > opener.start; k -= 1) pictures[k]!.linked = true;
          for (let k = brackets.length - 1; k >= 0 && !brackets[k]!.dead; k -= 1) if (!brackets[k]!.picture) brackets[k]!.dead = true;
        }
      }
      i = target?.end ?? i + 1;
    } else i += 1;
  }
  return pictures;
}

/** Where a link or picture goes whose words end at `at`, and where it ends. */
function targetAt(chunk: string, words: number, at: number, definitions: ReadonlyMap<string, string>, marked: Marked): { address: string; end: number } | null {
  const read = (raw: string) => decodeMarkdown(marked.plain(raw.startsWith('<') ? raw.slice(1, -1) : raw));
  const end = chunk[at + 1] === '(' ? inlineLinkEnd(chunk, at + 1) : -1;
  if (end >= 0) {
    const start = skipWhitespace(chunk, at + 2);
    const stop = destinationEnd(chunk, start, 32);
    return { address: stop < 0 ? '' : read(chunk.slice(start, stop)), end };
  }
  const full = chunk[at + 1] === '[' ? labelEndAt(chunk, at + 1) : -1;
  const own = full <= at + 3;
  if (own && labelEndAt(chunk, words - 1) !== at + 1) return null;
  const written = definitions.get(normalizeLabel(own ? chunk.slice(words, at) : chunk.slice(at + 2, full - 1)));
  return written === undefined ? null : { address: read(written), end: full > 0 ? full : at + 1 };
}

/** A description as words. */
function wordsOf(chunk: string, from: number, to: number, silent: readonly Edit[]): string {
  let words = '';
  let at = from;
  for (const edit of [...silent].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (edit.start < at) continue;
    words += decodeMarkdown(chunk.slice(at, edit.start)) + edit.text;
    at = edit.end;
  }
  return (words + decodeMarkdown(chunk.slice(at, to))).replace(/\s+/g, ' ').trim();
}

function imageTag(attributes: string): Pick<Picture, 'alt' | 'address'> {
  const values = new Map<string, string>();
  for (const [, name, double, single, bare] of attributes.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const key = name!.toLowerCase();
    if (!values.has(key)) values.set(key, decodeHtml(double ?? single ?? bare ?? '', true));
  }
  const words = (values.get('alt') ?? '').replace(/\s+/g, ' ').trim();
  return { alt: () => ({ words, plain: true }), address: values.get('src') ?? '' };
}

/** Says, for places in rising order, whether each is inside HTML's code and whether it is inside its link. */
function around(text: string): (at: number) => { code: boolean; link: boolean } {
  const depth = new Map<string, number>();
  const tags = text.matchAll(LITERAL_TAG);
  let next = tags.next();
  return (at) => {
    for (; !next.done && next.value.index < at; next = tags.next()) {
      const name = next.value[2]!.toLowerCase();
      depth.set(name, Math.max(0, (depth.get(name) ?? 0) + (next.value[1] ? -1 : 1)));
    }
    return { code: [...depth].some(([name, count]) => name !== 'a' && count > 0), link: (depth.get('a') ?? 0) > 0 };
  };
}

/** The pictures of a Markdown text that the page would load, and where each stands in the marked text (null: not known). */
function read(source: string): { marked: Marked; pictures: Found[] } {
  const marked = new Marked(source);
  const found = new Map<number, Found>();
  const seen = new Set<number>();
  const marks = new RegExp(`${marked.open}(\\d+)${marked.close}`, 'g');
  const readBlocks = (text: string) => {
    const blocks = new MarkdownBlocks(text);
    for (const chunk of blocks.chunks) {
      if (!chunk.includes(marked.open)) continue;
      for (const [, id] of chunk.matchAll(marks)) seen.add(Number(id));
      const place = placesOf(chunk, marked);
      for (const picture of picturesIn(chunk, marked, blocks.definitions)) {
        const { id } = marked.at(chunk, picture.start);
        const [from, to] = [place(picture.start), place(picture.end)];
        found.set(id, { ...picture, from: from ?? marked.starts[id]!, to });
      }
    }
  };
  if (marked.starts.length === 0) return { marked, pictures: [] };
  readBlocks(marked.text);
  // What follows a footnote's mark is text of the footnote, also where it is indented like code.
  const footnotes = marked.text.replace(/^( {0,3})\[\^[^\]\s]+\]:[ \t]*(?=(\n|$)?)/gm, (_mark, indent: string, nothing?: string) => `${indent}-   ${nothing === undefined ? '' : '#'}`);
  if (footnotes !== marked.text) readBlocks(footnotes);
  if (!/<img/i.test(source)) return { marked, pictures: inOrder(found) };
  // In a block of HTML the reader looks for no pictures: the tags are read there as HTML.
  const outsideCode = new Set([...new MarkdownBlocks(marked.text.replace(/</g, '\u2039')).chunks.join('\n').matchAll(marks)].map(([, id]) => Number(id)));
  const place = around(marked.text);
  for (const [id, start] of marked.starts.entries()) {
    const { end } = marked.at(marked.text, start);
    if (marked.text[end] !== '<') continue;
    const { code, link } = place(start);
    const tag = readTag(marked.text, end);
    if (code) found.delete(id);
    else if (tag?.complete && !seen.has(id) && outsideCode.has(id)) {
      found.set(id, { start, end: tag.end, ...imageTag(marked.plain(tag.attributes)), linked: link, html: true, from: start, to: tag.end });
    }
  }
  return { marked, pictures: inOrder(found) };
}

const inOrder = (found: ReadonlyMap<number, Found>) => [...found.values()].sort((a, b) => a.from - b.from);

function linkFor(picture: Picture, { href, site }: Address): string {
  const alt = picture.alt();
  const words = alt.words || site;
  if (picture.html) {
    const said = attribute(`[Image] ${words}`);
    return picture.linked ? said : `<a href="${attribute(href)}">${said}</a>`;
  }
  const said = `\\[Image\\] ${alt.plain || !alt.words ? escaped(words) : words}`;
  return picture.linked ? said : `[${said}](${destination(href)})`;
}

const HAS_PICTURE = /!\[|<img/i;
const unixLines = (text: string) => text.replace(/\r\n?/g, '\n');
const ownHosts = () => workspaceHosts([env.DEFT_PUBLIC_URL, env.NEXT_PUBLIC_APP_URL, env.NEXT_PUBLIC_API_URL]);

/**
 * `text` as Defty may store it on a Knowledge page: each picture from another site is a link with the words
 * "[Image] description", or the name of the site when it has none. `before` is the page's text until now: a picture
 * whose address was one there stays a picture.
 */
export function picturesAsLinks(text: string, before = ''): string {
  if (!HAS_PICTURE.test(text)) return text;
  const own = ownHosts();
  const kept = new Set(before ? read(unixLines(before)).pictures.map((picture) => otherSite(picture.address, own)?.href) : []);
  let current = unixLines(text);
  const dos = current.length < text.length && text === current.replace(/\n/g, '\r\n');
  // Taking one picture out may let the page read the rest in another way. The last time only the signs go that make them pictures.
  for (let round = 0; ; round += 1) {
    const { marked, pictures } = read(current);
    const out: string[] = [];
    let done = 0;
    for (const picture of pictures) {
      const address = otherSite(picture.address, own);
      if (!address || kept.has(address.href) || picture.from < done) continue;
      let before = marked.text.slice(done, picture.from);
      if (picture.to !== null && round < 4) {
        const link = linkFor(picture, address);
        // A sign before the link would make it a picture again.
        if (link.startsWith('[') && before.endsWith('!') && !isEscaped(before, before.length - 1)) before = `${before.slice(0, -1)}\\!`;
        out.push(before, link);
        done = picture.to;
      } else {
        const { end } = marked.at(marked.text, picture.from);
        const tag = marked.text[end] === '<';
        out.push(before, tag ? '&lt;' : '!\\');
        done = tag ? end + 1 : end;
      }
    }
    if (done === 0 || round > 8) return round === 0 ? text : dos ? current.replace(/\n/g, '\r\n') : current;
    current = marked.plain(out.join('') + marked.text.slice(done));
  }
}

/**
 * What an agent writes on a Knowledge page, as it is stored: Defty's text without pictures from other sites, a connected
 * agent's as it is. `source` is the action's: one that came in over MCP without an employee is a connected agent's too.
 */
export async function knowledgeTextBy(
  writer: { orgId: string; employeeId?: string | null; source?: string | null }, text: string, before?: string | null,
): Promise<string> {
  if (!HAS_PICTURE.test(text)) return text;
  if (!writer.employeeId && (writer.source === 'mcp' || writer.source === 'mcp_api')) return text;
  return await answersAsDefty(writer.orgId, writer.employeeId) ? picturesAsLinks(text, before ?? '') : text;
}
