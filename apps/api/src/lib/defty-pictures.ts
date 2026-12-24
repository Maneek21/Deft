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

/** A longer text is not read: some take the reader a time that grows with the square of their length. */
export const MAX_READ_LENGTH = 4_000;

type Root = ReturnType<typeof fromMarkdown>;
type Node = Root | Root['children'][number];
type Picture = { start: number; end: number; address: string; alt: string; /** Inside a link. */ linked: boolean };

/** The pictures of a text as the page draws them, in order. One in the description of another is not there on its own. */
function picturesIn(text: string): Picture[] {
  // The reader leaves out a byte order mark, also where it counts.
  const shift = text.startsWith('\uFEFF') ? 1 : 0;
  const addresses = new Map<string, string>();
  const found: Array<Omit<Picture, 'address'> & { address?: string; name: string }> = [];
  const open: Array<{ node: Node; linked: boolean }> = [{ node: fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }), linked: false }];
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

/** The address as a browser on this Deft asks for it, when that is one of another site. */
function elsewhere(address: string): string | null {
  const own = [env.NEXT_PUBLIC_APP_URL, env.DEFT_PUBLIC_URL, env.NEXT_PUBLIC_API_URL].filter((url) => URL.canParse(url)).map((url) => new URL(url).origin);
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
  const said = `\\[Image\\] ${escaped(words)}${site ? ` (${site})` : ''}`;
  return picture.linked ? said : `[${said}](${destination(href)})`;
}

/** No picture at all, whatever the rest of the text is. A backslash before the sign could follow another one. */
const withoutPictures = (text: string) => text.replaceAll('![', '!\\[');

/**
 * `text` as Defty may store it on a Knowledge page: each picture from another site is a link with the words
 * "[Image] description", or the name of the site when it has none. `before` is the page's text until now: a picture
 * whose address was one there stays a picture. In a text too long to be read no picture is left, only its signs.
 */
export function picturesAsLinks(text: string, before = ''): string {
  if (!text.includes('![')) return text;
  if (text.length > MAX_READ_LENGTH) return withoutPictures(text);
  try {
    const away = (from: string) => picturesIn(from).flatMap((picture) => {
      const href = elsewhere(picture.address);
      return href ? [{ picture, href }] : [];
    });
    const pictures = away(text);
    if (pictures.length === 0) return text;
    const kept = new Set(before.includes('![') && before.length <= MAX_READ_LENGTH ? away(before).map(({ href }) => href) : []);
    let out = '';
    let done = 0;
    for (const { picture, href } of pictures) {
      if (kept.has(href)) continue;
      out += text.slice(done, picture.start);
      const link = linkFor(picture, href);
      // A sign before the link would make it a picture again.
      if (link.startsWith('[') && /(?<!\\)(?:\\\\)*!$/.test(out)) out = `${out.slice(0, -1)}\\!`;
      out += link;
      done = picture.end;
    }
    return out + text.slice(done);
  } catch {
    // The reader gives up on some texts, such as one with thousands of quotes in each other.
    return withoutPictures(text);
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
