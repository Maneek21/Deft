import { NativeMentionKindSchema, nativeMentionTokensToHtml, type NativeMentionKind } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { chatMarkdownTree, type HtmlNode } from '@/components/native-mention-markdown';
import { decorateSpaceChatHtml, isSafeChatHref } from './chat-links';
import { sanitizeHtml } from './sanitize';

/**
 * A pinned message as words and links, in the order written. The links are the ones chat draws for the same message, read
 * from chat's own sanitized output, less every scheme but http and https. A reference to something in Deft has its id only:
 * its name is asked for by whoever looks at it (components/native-reference-chip.tsx).
 */
export type PinnedLink = { kind: 'link'; href: string; label: string; /** Where it goes, when its words name another site or a file. */ site?: string; /** Written as an address, without words of its own. */ bare: boolean; newTab: boolean };
export type PinnedRef = { kind: 'ref'; refKind: Exclude<NativeMentionKind, 'person'>; id: string };
export type PinnedText = { kind: 'text'; text: string } | { kind: 'person'; id: string };
export type PinnedPart = PinnedText | PinnedLink | PinnedRef;

export const BAR_LINKS = 3;
const BAR_TEXT = 80;
const LIST_TEXT = 200;
const ADDRESS_LENGTH = 32;

const BLOCKS = new Set(['p', 'div', 'br', 'hr', 'li', 'ul', 'ol', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'td', 'th', 'table']);

/** An address without its scheme, its "www." and its end, so it starts with its site. */
/** The words a link is shown with. */
export const linkWords = (link: PinnedLink) => (link.site ? `${link.label} (${link.site})` : link.label);

export function shortAddress(href: string): string {
  let short: string;
  try {
    const url = new URL(href);
    short = url.host.replace(/^www\./, '') + (url.pathname === '/' ? '' : url.pathname) + url.search + url.hash;
  } catch { return href; }
  return short.length > ADDRESS_LENGTH ? `${short.slice(0, ADDRESS_LENGTH - 1)}…` : short;
}

const SAYS = /[\p{L}\p{N}\p{S}]/u;
const withoutScheme = (value: string) => value.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase();

const SITES = /(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}|\d{1,3}(?:\.\d{1,3}){3}/gu;
const siteOf = (address: string) => { try { return new URL(address).hostname.replace(/^www\./, ''); } catch { return null; } };

/** The site a link goes to, when its words hold a name with a dot that is not that site; its end is what counts, so that is kept. */
function otherSite(href: string, plain: string): string | undefined {
  const own = siteOf(href);
  if (!own || !(plain.match(SITES) ?? []).some((name) => siteOf(`http://${name}`) !== own)) return undefined;
  const site = new URL(href).host.replace(/^www\./, '');
  return site.length > ADDRESS_LENGTH ? `…${site.slice(1 - ADDRESS_LENGTH)}` : site;
}

function linkPart(href: string, words: string, newTab: boolean): PinnedPart {
  const label = words.replace(/\s+/g, ' ').trim();
  if (!isSafeChatHref(href) || /^mailto:/i.test(href)) return { kind: 'text', text: words };
  // Read as a browser reads an address: full-width signs are plain ones, and signs without a shape are not there.
  const plain = label.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\u3002/g, '.');
  const web = !href.startsWith('/');
  // Words that hold an address are written from the real one, so they never name another site.
  const bare = /\/\/|www\./i.test(plain) || (web && withoutScheme(label) === withoutScheme(href));
  const site = web && !bare ? otherSite(href, plain) : undefined;
  return { kind: 'link', href, label: bare ? shortAddress(href) : label, ...(site ? { site } : {}), bare, newTab };
}

function refPart(kind: unknown, id: unknown): PinnedPart | null {
  const refKind = NativeMentionKindSchema.safeParse(kind);
  const refId = ResourceOpaqueIdSchema.safeParse(id);
  if (!refKind.success || !refId.success) return null;
  return refKind.data === 'person' ? { kind: 'person', id: refId.data } : { kind: 'ref', refKind: refKind.data, id: refId.data };
}

function fromMarkdown(content: string): PinnedPart[] {
  const parts: PinnedPart[] = [];
  const textOf = (node: HtmlNode): string => node.value ?? (node.children ?? []).map(textOf).join('');
  const walk = (node: HtmlNode) => {
    if (node.type === 'text') { parts.push({ kind: 'text', text: node.value ?? '' }); return; }
    const href = node.tagName === 'a' ? node.properties?.href : undefined;
    if (typeof href === 'string') {
      const reference = /^\/deft-reference\/([^/]+)\/([^/]+)$/.exec(href);
      if (href.startsWith('/deft-display/')) parts.push({ kind: 'text', text: textOf(node) });
      else parts.push((reference && refPart(reference[1], reference[2])) ?? linkPart(href, textOf(node), !href.startsWith('/')));
      return;
    }
    const block = BLOCKS.has(node.tagName ?? '');
    if (block) parts.push({ kind: 'text', text: ' ' });
    node.children?.forEach(walk);
    if (block) parts.push({ kind: 'text', text: ' ' });
  };
  walk(chatMarkdownTree(content));
  return parts;
}

function fromHtml(content: string): PinnedPart[] {
  const native = content.includes('data-deft-ref-kind') || content.includes('[[deft:');
  const inert = document.implementation.createHTMLDocument('');
  inert.body.innerHTML = sanitizeHtml(native ? nativeMentionTokensToHtml(content) : decorateSpaceChatHtml(content, false));
  let parts: PinnedPart[] = [];
  // The words of a link are a link. A reference among them stands by itself: its stored text is not read, and it is named by its own answer.
  const anchorParts = (anchor: HTMLElement, href: string): PinnedPart[] => {
    const newTab = anchor.getAttribute('target') === '_blank';
    if (!anchor.querySelector('span[data-deft-ref-kind]')) return [linkPart(href, anchor.textContent ?? '', newTab)];
    const outside = parts;
    parts = [];
    anchor.childNodes.forEach(walk);
    const inside = tidy(parts).flatMap((part): PinnedPart[] => (part.kind === 'text' && SAYS.test(part.text)
      ? [{ kind: 'text', text: ' ' }, linkPart(href, part.text, newTab), { kind: 'text', text: ' ' }] : [part]));
    parts = outside;
    // Without words of its own it is named by its address.
    return inside.some((part) => part.kind === 'link') ? inside : [...inside, { kind: 'text', text: ' ' }, linkPart(href, '', newTab)];
  };
  const walk = (node: Node) => {
    if (node.nodeType === 3) { parts.push({ kind: 'text', text: node.nodeValue ?? '' }); return; }
    if (node.nodeType !== 1) return;
    const element = node as HTMLElement;
    const reference = element.localName === 'span' && element.hasAttribute('data-deft-ref-kind') && !element.closest('pre, code, blockquote')
      ? refPart(element.dataset.deftRefKind, element.dataset.deftRefId) : null;
    if (reference) { parts.push(reference); return; }
    const href = element.localName === 'a' ? element.getAttribute('href') : null;
    if (href !== null) { parts.push(...anchorParts(element, href)); return; }
    const block = BLOCKS.has(element.localName);
    if (block) parts.push({ kind: 'text', text: ' ' });
    element.childNodes.forEach(walk);
    if (block) parts.push({ kind: 'text', text: ' ' });
  };
  inert.body.childNodes.forEach(walk);
  return parts;
}

/** Joins texts that touch and leaves one space where there were several; none at either end. */
function tidy(parts: readonly PinnedPart[]): PinnedPart[] {
  const kept: PinnedPart[] = [];
  for (const part of parts) {
    const before = kept.at(-1);
    if (part.kind === 'text' && before?.kind === 'text') kept[kept.length - 1] = { kind: 'text', text: before.text + part.text };
    else kept.push(part);
  }
  return kept.map((part, index): PinnedPart => {
    if (part.kind !== 'text') return part;
    let text = part.text.replace(/\s+/g, ' ');
    if (index === 0) text = text.trimStart();
    if (index === kept.length - 1) text = text.trimEnd();
    return { kind: 'text', text };
  }).filter((part) => part.kind !== 'text' || part.text !== '');
}

export function pinnedParts(content: string): PinnedPart[] {
  const text = content.replace(/\[\[file:[^\]]+\]\]/g, '').trim();
  if (!text) return [];
  // The same test as chat's renderContent: what the composer sends is HTML, the rest is Markdown.
  const parts = tidy(text.startsWith('<') && /<\/?[a-z][\s>]/i.test(text) ? fromHtml(text) : fromMarkdown(text));
  // A link around a picture has no words: it is named by its address.
  return parts.map((part) => (part.kind === 'link' && !part.label ? { ...part, label: part.href.startsWith('/') ? part.href : shortAddress(part.href), bare: true } : part));
}

/** The parts up to `limit` characters of text, then "…". Links after the cut are kept when `keepLinks`. */
function cut(parts: readonly PinnedPart[], limit: number, keepLinks: boolean): PinnedPart[] {
  const kept: PinnedPart[] = [];
  let left = limit;
  let full = false;
  for (const part of parts) {
    if (part.kind === 'link' || part.kind === 'ref') {
      if (!full) kept.push(part);
      else if (keepLinks) kept.push({ kind: 'text', text: ' ' }, part);
    } else if (!full) {
      const letters = part.kind === 'text' ? Array.from(part.text) : [];
      full = letters.length > left;
      kept.push(full ? { kind: 'text', text: `${letters.slice(0, left).join('').trimEnd()}…` } : part);
      left -= letters.length;
    }
  }
  return tidy(kept);
}

/** For the bar's one line: the words, the first links to stand after them, and how many more there are. */
export function barContent(parts: readonly PinnedPart[]): { text: PinnedText[]; links: Array<PinnedLink | PinnedRef>; more: number } {
  const links = parts.filter((part) => part.kind === 'link' || part.kind === 'ref');
  const says = (part: PinnedPart) => part.kind === 'person' || (part.kind === 'text' && SAYS.test(part.text));
  const first = parts.findIndex((part) => part.kind === 'link' || part.kind === 'ref');
  // Links that end the message, all of them shown, follow its words as they are: "Read" and then the link.
  const ends = first >= 0 && links.length <= BAR_LINKS && !parts.slice(first).some(says);
  const said = ends ? parts.slice(0, first) : parts;
  const words: PinnedPart[] = [];
  if (said.some(says)) {
    said.forEach((part, index) => {
      if (part.kind === 'text' || part.kind === 'person') words.push(part);
      else if (part.kind === 'link' && !part.bare) words.push({ kind: 'text', text: linkWords(part) });
      // An address stands with the links: its place in a sentence is marked, its place at the end is not.
      else if (said.slice(index + 1).some((next) => says(next) || (next.kind === 'link' && !next.bare))) words.push({ kind: 'text', text: '…' });
    });
  }
  return { text: cut(tidy(words), BAR_TEXT, false) as PinnedText[], links: links.slice(0, BAR_LINKS), more: Math.max(0, links.length - BAR_LINKS) };
}

/** For the list: the message with its links where they were written; a long text is cut, its links are not. */
export function listContent(parts: readonly PinnedPart[]): PinnedPart[] {
  return cut(parts, LIST_TEXT, true);
}
