// A picture from another site in a text Defty writes, as an ordinary link. A Knowledge page loads its pictures when it is
// opened, so what Defty writes there asks no other site: `![Chart](https://site/x.png)` is stored as
// `[\[Image\] Chart](https://site/x.png)`. A picture of this Deft stays, one that was on the page before stays, and the
// rest of the text stays byte for byte. The text is read with the reader of the page (remark-gfm is these extensions);
// the page shows HTML as text, so an `<img>` is no picture.
import { otherSite } from '@deft/shared/link-site';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { answersAsDefty } from './defty-audience.js';
import { env } from './env.js';

/** The reader does not get a longer text. */
export const MAX_READ_LENGTH = 100_000;
/** Empty lines. No picture and no address of one goes over them. */
const EMPTY_LINES = /((?:\r\n|\n|\r(?!\n))(?:[ \t]*(?:\r\n|\n|\r(?!\n)))+)/;
/** What starts a list or a quote, at the start of a line. */
const NESTING = /^\uFEFF?(?:[ \t]*(?:(?:[-+*]|\d{1,9}[.)])(?=\s|$)|>))+/gm;

type Root = ReturnType<typeof fromMarkdown>;
type Node = Root | Root['children'][number];
type Picture = { start: number; end: number; address: string; alt: string; /** Inside a link. */ linked: boolean };

type Extension = ReturnType<typeof gfm>;
const read = (text: string, ...more: Extension[]) => fromMarkdown(text, { extensions: [gfm(), ...more], mdastExtensions: [gfmFromMarkdown()] });
/** With this the reader finds paragraphs, code, lists and tables, and leaves the words in them alone. */
const BLOCKS: Extension = { disable: { null: ['attention', 'autolink', 'characterEscape', 'characterReference', 'codeText', 'emailAutolink', 'gfmFootnoteCall', 'gfmPotentialFootnoteCall',
  'hardBreakEscape', 'htmlText', 'labelEnd', 'labelStartImage', 'labelStartLink', 'protocolAutolink', 'strikethrough', 'wwwAutolink'] } };

const times = (text: string, sign: RegExp) => text.match(sign)?.length ?? 0;
/**
 * Whether the reader is done with a text in about a second, as with ordinary pages, also long ones. The time grows with
 * the square of the signs in one paragraph and of the lists and quotes, so a text with thousands of those is not read: see
 * `plainIn`.
 */
function isRead(text: string): boolean {
  if (text.length > MAX_READ_LENGTH || times(text, /\n|\r(?!\n)/g) > 3_000 || times(text, /\|/g) > 20_000) return false;
  let lists = 0;
  for (const [line] of text.matchAll(NESTING)) {
    const deep = times(line, /[-+*>]|\d+[.)]/g);
    lists += deep;
    if (deep > 19 || lists > 1_500) return false;
  }
  let work = 0;
  const open: Node[] = [read(text, BLOCKS)];
  while (open.length > 0) {
    const node = open.pop()!;
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      work += times(text.slice(node.position!.start.offset, node.position!.end.offset! + 1), /[[\]*_~`<!&\\@]|www\.|:\/\//gi) ** 2;
    } else if ('children' in node) open.push(...node.children);
  }
  return work <= 1_000 ** 2;
}

/** The pictures of a text as the page draws them, in order. One in the description of another is not there on its own. */
function picturesIn(text: string): Picture[] {
  // The reader leaves out a byte order mark, also where it counts.
  const shift = text.startsWith('\uFEFF') ? 1 : 0;
  const addresses = new Map<string, string>();
  const found: Array<Omit<Picture, 'address'> & { address?: string; name: string }> = [];
  const open: Array<{ node: Node; linked: boolean }> = [{ node: read(text), linked: false }];
  while (open.length > 0) {
    const { node, linked } = open.pop()!;
    if (node.type === 'definition') {
      const name = node.identifier.toUpperCase();
      if (!addresses.has(name)) addresses.set(name, node.url);
    } else if (node.type === 'image' || node.type === 'imageReference') {
      found.push({ start: node.position!.start.offset! + shift, end: node.position!.end.offset! + shift, alt: node.alt ?? '', linked,
        ...(node.type === 'image' ? { address: node.url, name: '' } : { name: node.identifier.toUpperCase() }) });
    } else if ('children' in node) {
      const inLink = linked || node.type === 'link' || node.type === 'linkReference';
      for (let i = node.children.length - 1; i >= 0; i -= 1) open.push({ node: node.children[i]!, linked: inLink });
    }
  }
  return found.map(({ name, address = addresses.get(name) ?? '', ...picture }) => ({ ...picture, address })).sort((a, b) => a.start - b.start);
}

/** The plain way to write a picture: no sign in it can end it sooner or later. */
const PLAIN = /!\[([^[\]\\`<>\r\n]*)\]\(((?:[^\s()\\`<>&]|&(?![#\w]+;))+)(?:[ \t]+"[^"\\`<>\r\n]*")?\)/g;
/** The pictures written the plain way, in a time that grows with the length. Each is that picture, or text of code. */
function plainIn(text: string): Picture[] {
  return Array.from(text.matchAll(PLAIN), ({ 0: all, 1: alt, 2: address, index }) => (
    { start: index, end: index + all.length, address: address!, alt: alt!, linked: false }));
}

const ownOrigins = () => [env.NEXT_PUBLIC_APP_URL, env.DEFT_PUBLIC_URL, env.NEXT_PUBLIC_API_URL].filter((url) => URL.canParse(url)).map((url) => new URL(url).origin);

/** The address as a browser on this Deft asks for it, when that is one of another site. */
function elsewhere(address: string, own: string[]): string | null {
  for (const page of own) {
    if (!URL.canParse(address, page)) continue;
    const { protocol, origin, href } = new URL(address, page);
    if ((protocol === 'https:' || protocol === 'http:') && !own.includes(origin)) return href;
  }
  return null;
}

/** Words as Markdown that reads the same. A backslash before a backtick would not stop it from closing code. */
const escaped = (words: string) => words.replace(/[\\*_[\]<>&~|]/g, '\\$&').replace(/`/g, '&#96;');
/** An address in Markdown: in brackets where a reader could end it elsewhere. */
function destination(href: string): string {
  const safe = href.replace(/\|/g, '%7C').replace(/\\/g, '%5C').replace(/`/g, '%60');
  return /^[\w:/.?=%#~+,;@$-]+$/.test(safe) ? safe : `<${safe.replace(/&/g, '&amp;')}>`;
}
function linkFor(picture: Picture, href: string): string {
  const words = picture.alt.replace(/\s+/g, ' ').trim() || new URL(href).hostname.replace(/^www\.(?=.)/, '');
  const site = otherSite(href, words);
  // The name of a site may hold signs too, and a long one is cut: then a bracket of it stands alone.
  const said = `\\[Image\\] ${escaped(words)}${site ? ` (${escaped(site)})` : ''}`;
  return picture.linked ? said : `[${said}](${destination(href)})`;
}

/** No picture at all, whatever the rest of the text is. A backslash before the sign could follow another one. */
const withoutPictures = (text: string) => text.replaceAll('![', '!\\[');

/** Without the spaces and ends of lines at its end. Any other white space is text to the reader. */
function ended(part: string): string {
  let end = part.length;
  while (end > 0 && ' \t\r\n'.includes(part[end - 1]!)) end -= 1;
  return part.slice(0, end);
}

/**
 * How far `text` is the page as it was, up to an empty line. What stands there reads as it did, so its pictures were on
 * the page. Not when the rest gives an address to a name: that could be the name of a picture before it.
 */
function unchanged(text: string, before: string): number {
  const parts = text.split(EMPTY_LINES), old = before.split(EMPTY_LINES);
  let same = 0;
  while (same < parts.length && same < old.length && ended(parts[same]!) === ended(old[same]!)) same += 1;
  return [...parts.slice(same), ...old.slice(same)].some((part) => part.includes(']:')) ? 0 : parts.slice(0, same).join('').length;
}

/**
 * `text` as Defty may store it on a Knowledge page: each picture from another site is a link with the words
 * "[Image] description", or the name of the site when it has none. `before` is the page's text until now: a picture
 * that was on it stays a picture. In a text that is not read that is done for the pictures written the plain way, also
 * in code, and of every other one only the signs are left, both after the part that is as it was.
 */
export function picturesAsLinks(text: string, before = ''): string {
  if (!text.includes('![')) return text;
  const same = unchanged(text, before);
  if (!text.includes('![', same)) return text;
  const out = [text.slice(0, same)];
  let done = same;
  try {
    const whole = isRead(text), rest = whole ? (piece: string) => piece : withoutPictures;
    const own = ownOrigins(), asked = new Map<string, string | null>();
    const goesTo = (address: string): string | null => {
      if (!asked.has(address)) asked.set(address, elsewhere(address, own));
      return asked.get(address) ?? null;
    };
    const found = (whole ? picturesIn(text) : plainIn(text)).filter(({ start }) => start >= same);
    // Only what the reader found on the page before was a picture there: an address may also have stood in code.
    const kept = new Set(found.some(({ address }) => goesTo(address)) && isRead(before) ? picturesIn(before).map(({ address }) => goesTo(address)) : []);
    for (const picture of found) {
      const href = goesTo(picture.address);
      const drawn = href === null || kept.has(href) ? text.slice(picture.start, picture.end) : linkFor(picture, href);
      const piece = rest(text.slice(done, picture.start));
      // A sign before the link would make it a picture again.
      out.push(drawn.startsWith('[') && /(?<!\\)(?:\\\\)*!$/.test(piece) ? `${piece.slice(0, -1)}\\!` : piece, drawn);
      done = picture.end;
    }
    return out.join('') + rest(text.slice(done));
  } catch {
    // The reader gives up on some texts, such as one with thousands of quotes in each other.
    return text.slice(0, same) + withoutPictures(text.slice(same));
  }
}

/**
 * What an agent writes on a Knowledge page, as it is stored: Defty's text without pictures from other sites, a connected
 * agent's as it is. `source` is the action's: one that came in over MCP without an employee is a connected agent's too.
 */
export async function knowledgeTextBy(
  writer: { orgId: string; employeeId?: string | null; source?: string | null }, text: string, before?: string | null,
): Promise<string> {
  if (!text.includes('![')) return text;
  if (!writer.employeeId && (writer.source === 'mcp' || writer.source === 'mcp_api')) return text;
  return await answersAsDefty(writer.orgId, writer.employeeId) ? picturesAsLinks(text, before ?? '') : text;
}
