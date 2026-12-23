/**
 * A Figma, YouTube or Loom frame inside a document, kept as an image node
 * whose `src` is a reference: `deft-embed:<site>/<id>`. Import-free, for the
 * browser and the API.
 *
 * - The document holds only what this file read out of an address: the site,
 *   the id, for Figma which kind of file it is, and for a video a start time.
 *   `alt` is the name the writer gave. The pasted address is never kept.
 * - It is an image node, and not a type of its own, because an open page
 *   deletes a block whose type it doesn't know. A page from before embeds
 *   knows images: it shows "Image not available" and leaves the block alone.
 * - Every address (the frame's, the link's) is built here from the reference.
 */

export type Embed =
  | { site: 'figma'; kind: 'design' | 'proto' | 'board'; id: string }
  | { site: 'youtube' | 'loom'; id: string; start: number | null };

const SCHEME = 'deft-embed:';
const FIGMA = /^figma\/(design|proto|board)\/([A-Za-z0-9]{22,128})$/;
const VIDEO = /^(?:(youtube)\/([A-Za-z0-9_-]{11})|(loom)\/([a-f0-9]{32}))(?:\/([1-9][0-9]{0,5}))?$/;

/** The addresses a frame may load from; the page policy (apps/web/next.config.ts) lists the same three. */
export const EMBED_FRAME_ORIGINS = ['https://embed.figma.com', 'https://www.youtube-nocookie.com', 'https://www.loom.com'] as const;

/** The longest name an embed has, whoever wrote it. */
export const EMBED_NAME_MAX = 200;

/** A name on one line: cut to the limit first (never through a character's two halves), then its spacing. */
function embedName(value: string): string {
  return value.slice(0, EMBED_NAME_MAX).replace(/[\uD800-\uDBFF]$/, '').replace(/\s+/g, ' ').trim();
}

export const SITE_NAMES = { figma: 'Figma', youtube: 'YouTube', loom: 'Loom' } as const;

function parseRef(ref: string): Embed | null {
  const figma = FIGMA.exec(ref);
  if (figma) return { site: 'figma', kind: figma[1] as 'design' | 'proto' | 'board', id: figma[2]! };
  const video = VIDEO.exec(ref);
  if (!video) return null;
  return { site: (video[1] ?? video[3]) as 'youtube' | 'loom', id: (video[2] ?? video[4])!, start: video[5] ? Number(video[5]) : null };
}

/** `figma/design/<key>`, `youtube/<id>`, `loom/<id>/<seconds>`. */
export function embedRef(embed: Embed): string {
  if (embed.site === 'figma') return `figma/${embed.kind}/${embed.id}`;
  return `${embed.site}/${embed.id}${embed.start ? `/${embed.start}` : ''}`;
}

/** What an image's `src` names, or null when it isn't a reference in its one exact form. */
export function embedFromRef(src: unknown): Embed | null {
  return typeof src === 'string' && src.startsWith(SCHEME) ? parseRef(src.slice(SCHEME.length)) : null;
}

/** True for a `src` that claims to be a reference, well formed or not, whatever spaces and control characters come first. */
export const claimsEmbed = (src: unknown): boolean =>
  typeof src === 'string' && src.replace(/^[\s\p{Cc}]+/u, '').slice(0, SCHEME.length).toLowerCase() === SCHEME;

/**
 * The attributes of an image with a reference that must be stored otherwise,
 * with the value to store (null: none): a reference that isn't in its exact
 * form, any title, where an address could be kept, and a name over the limit.
 */
export function embedAttributeFixes(attrs: Record<string, unknown>): Record<string, string | null> {
  if (!claimsEmbed(attrs.src)) return {};
  const fixes: Record<string, string | null> = {};
  if (attrs.title != null) fixes.title = null;
  if (!embedFromRef(attrs.src)) fixes.src = null;
  else if (attrs.alt != null && typeof attrs.alt !== 'string') fixes.alt = null;
  else if (typeof attrs.alt === 'string' && attrs.alt.length > EMBED_NAME_MAX) fixes.alt = embedName(attrs.alt) || null;
  return fixes;
}

/** `90`, `90s`, `1m30s` or `1h2m3s` in seconds; null for none, zero or anything else. */
function startSeconds(value: string | null): number | null {
  const match = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/.exec(value ?? '');
  if (!match) return null;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return seconds > 0 && seconds <= 999_999 ? seconds : null;
}

const FIGMA_KINDS: Readonly<Record<string, string>> = { file: 'design', design: 'design', proto: 'proto', board: 'board' };
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);

/** True for the path or query of a Figma branch: another file than the one its address starts with. */
function namesFigmaBranch(url: URL, title: string): boolean {
  let name = title;
  try {
    name = decodeURIComponent(title);
  } catch {
    // Not an encoding: the title as it is.
  }
  return name.trim().toLowerCase() === 'branch' || [...url.searchParams.keys()].some((key) => /^branch/i.test(key));
}

/** The reference an address of one of the known forms gives: each has an exact number of parts, a slash at the end apart. */
function refFromUrl(url: URL): string | null {
  const parts = url.pathname.replace(/\/$/, '').split('/').slice(1);
  const [first = '', second = '', third = ''] = parts;
  const start = startSeconds(url.searchParams.get('t') || url.searchParams.get('start'));
  const at = start ? `/${start}` : '';
  if (url.hostname === 'figma.com' || url.hostname === 'www.figma.com' || url.hostname === 'embed.figma.com') {
    // The kind and the key, then the file's title or nothing.
    if ((parts.length !== 2 && parts.length !== 3) || !Object.hasOwn(FIGMA_KINDS, first) || namesFigmaBranch(url, third)) return null;
    return `figma/${FIGMA_KINDS[first]}/${second}`;
  }
  if (url.hostname === 'youtu.be') return parts.length === 1 ? `youtube/${first}${at}` : null;
  if (YOUTUBE_HOSTS.has(url.hostname)) {
    if (first === 'watch') return parts.length === 1 ? `youtube/${url.searchParams.get('v') ?? ''}${at}` : null;
    return parts.length === 2 && ['embed', 'shorts', 'live'].includes(first) ? `youtube/${second}${at}` : null;
  }
  if (url.hostname === 'loom.com' || url.hostname === 'www.loom.com') {
    return parts.length === 2 && (first === 'share' || first === 'embed') ? `loom/${second}${at}` : null;
  }
  return null;
}

/** What a typed or pasted address shows, or null when it is none of the three (then it stays a link). */
export function embedFromAddress(text: string): Embed | null {
  const address = text.trim();
  if (!address || address.length > 2_000 || /\s/.test(address)) return null;
  // Anything before an "@" in the host's place is a user name, an empty one too.
  if (/^(?:[a-z][a-z0-9+.-]*:)?[\\/]*[^\\/?#]*@/i.test(address)) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(address) ? address : `https://${address}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) return null;
  const ref = refFromUrl(url);
  return ref ? parseRef(ref) : null;
}

/** The page on the site itself, for the plain link. */
export function embedLink(embed: Embed): string {
  switch (embed.site) {
    case 'figma': return `https://www.figma.com/${embed.kind}/${embed.id}`;
    case 'youtube': return `https://www.youtube.com/watch?v=${embed.id}${embed.start ? `&t=${embed.start}s` : ''}`;
    case 'loom': return `https://www.loom.com/share/${embed.id}${embed.start ? `?t=${embed.start}` : ''}`;
  }
}

/**
 * The frame: its address and the least its site needs. Each player runs its
 * own script on its own address. Figma also opens a window, for signing in to
 * a file that isn't public.
 */
export function embedFrame(embed: Embed): { src: string; sandbox: string } {
  const sandbox = 'allow-scripts allow-same-origin';
  switch (embed.site) {
    case 'figma': return {
      src: `https://embed.figma.com/${embed.kind}/${embed.id}?embed-host=deft`,
      sandbox: `${sandbox} allow-popups allow-popups-to-escape-sandbox`,
    };
    case 'youtube': return { src: `https://www.youtube-nocookie.com/embed/${embed.id}${embed.start ? `?start=${embed.start}` : ''}`, sandbox };
    case 'loom': return { src: `https://www.loom.com/embed/${embed.id}${embed.start ? `?t=${embed.start}` : ''}`, sandbox };
  }
}

/** What it is, for a card and for a link with no name. */
export function embedLabel(embed: Embed): string {
  if (embed.site !== 'figma') return `${SITE_NAMES[embed.site]} video`;
  return embed.kind === 'proto' ? 'Figma prototype' : embed.kind === 'board' ? 'Figma board' : 'Figma file';
}

type EmbedNode = { type?: string; attrs?: Record<string, unknown> | null };

/** The embed an image node holds, with the name the writer gave ('' for none); null for any other node. */
export function embedOfNode(node: EmbedNode): { embed: Embed; name: string } | null {
  if (node.type !== 'image' || node.attrs?.fileId) return null;
  const embed = embedFromRef(node.attrs?.src);
  if (!embed) return null;
  return { embed, name: typeof node.attrs?.alt === 'string' ? embedName(node.attrs.alt) : '' };
}

/** The node an embed is stored as. */
export function embedNode(embed: Embed, name = ''): { type: 'image'; attrs: { src: string; alt: string | null } } {
  return { type: 'image', attrs: { src: `${SCHEME}${embedRef(embed)}`, alt: embedName(name) || null } };
}

/** The plain link an embed is everywhere but in an open document: its name, else what it is, and its address. */
export function embedPlainLink(node: EmbedNode): { text: string; href: string } | null {
  const found = embedOfNode(node);
  return found && { text: found.name || embedLabel(found.embed), href: embedLink(found.embed) };
}

/** The plain link as a paragraph. */
export function embedLinkParagraph(node: EmbedNode) {
  const link = embedPlainLink(node);
  return link && { type: 'paragraph', content: [{ type: 'text', text: link.text, marks: [{ type: 'link', attrs: { href: link.href } }] }] };
}
