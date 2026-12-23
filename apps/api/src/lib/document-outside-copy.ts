// The copy of a document made for people outside the workspace
// (lib/document-outside-links.ts keeps it with a link). Pure: it reads no
// database, and the same document gives the same copy.
//
// The copy is built from nothing: each block, mark and attribute it can hold
// is named here, and anything else is left out. It holds no block id, person
// id or file id. Someone mentioned is their name as plain text. What points
// into the workspace is replaced by a `leftOut` node, which says nothing about
// what was there: mentions of tasks, documents and Knowledge pages, live task
// views, links to the workspace with the words they are on (usually a title),
// and its addresses written as words. Images are numbered; one that can't be
// shown outside, and one from another site (which would tell that site who
// reads the page), is left out. A Figma, YouTube or Loom block is the plain
// link it is everywhere but in an open document. A link with an address a browser should not
// open keeps its words only.
//
// The page that shows it is apps/web/src/components/documents/outside-document.tsx.
import { embedLinkParagraph, type jsonToText } from '@deft/doc-schema';

type JSONContent = Parameters<typeof jsonToText>[0];

export type OutsideMark = { type: string; href?: string };
export type OutsideNode = { type: string; attrs?: Record<string, string | number | boolean>; text?: string; marks?: OutsideMark[]; content?: OutsideNode[] };

/** What a copy can leave out, in the order the preview lists it. */
export const LEFT_OUT_KINDS = ['task', 'document', 'file', 'task_view', 'message', 'knowledge', 'link', 'image', 'outside_image', 'address', 'other'] as const;
export type LeftOutKind = (typeof LEFT_OUT_KINDS)[number];

/** Where the copy's plain strings (its title) name something left out; the page shows the same words for a `leftOut` node. */
export const LEFT_OUT_TEXT = 'Not part of this copy';
/** Blocks nested deeper than this are left out. */
export const MAX_COPY_DEPTH = 60;

export type OutsideCopyInput = {
  title: string;
  content: JSONContent;
  /** workspaceHosts of the workspace's own addresses. */
  hosts: ReadonlySet<string>;
  /** The names of the people mentioned, by id. */
  people: ReadonlyMap<string, string>;
  /** The images that can be shown outside, by file id. */
  images: ReadonlyMap<string, { width: number; height: number; filename: string }>;
};
export type OutsideCopy = {
  title: string;
  content: OutsideNode;
  /** The files of the copy's images: `image` 0 is the first. */
  imageFileIds: string[];
  leftOut: Array<{ kind: LeftOutKind; count: number }>;
};

/** The hosts of the workspace's own addresses (those that are addresses). */
export function workspaceHosts(addresses: ReadonlyArray<string | null | undefined>): Set<string> {
  const hosts = new Set<string>();
  for (const address of addresses) {
    try {
      const url = new URL(address ?? '');
      if (url.protocol === 'https:' || url.protocol === 'http:') hosts.add(url.host);
    } catch { /* not an address */ }
  }
  return hosts;
}

/** The people a document mentions, each once. */
export function personIdsIn(json: JSONContent): string[] {
  const ids = new Set<string>();
  const stack: JSONContent[] = [json];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'nativeMention' && node.attrs?.kind === 'person' && typeof node.attrs.id === 'string') ids.add(node.attrs.id);
    if (Array.isArray(node.content)) stack.push(...node.content);
  }
  return [...ids];
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where the app's own addresses start, for words and for links, by what they
 * lead to. The more exact ones are first. The test goes through the web app's
 * pages, so a new page is added here.
 */
const APP_ADDRESSES: ReadonlyArray<[LeftOutKind, readonly string[]]> = [
  ['document', ['d', 'api/documents']],
  ['file', ['f', 'drive', 'api/files', 'api/drive-files']],
  ['task', ['tasks', 'api/tasks']],
  ['message', ['chat', 'dms']],
  ['knowledge', ['knowledge']],
  ['link', [
    'd-shared', 'projects', 'app-attachments', 'app-resources', 'approvals', 'apps', 'calendar', 'confirm-email', 'dashboard', 'email', 'stop-emails', 'forgot-password', 'inbox',
    'invite', 'library', 'license', 'login', 'modules', 'notes', 'oauth', 'private-app-resources', 'reminders', 'reset-password', 'settings', 'setup', 'setup-ai', 'signup',
    'skills', 'two-step-setup', 'welcome', 'api',
  ]],
];
const APP_KINDS = APP_ADDRESSES.map(([kind, starts]) => [kind, new RegExp(String.raw`^\/(?:${starts.join('|')})(?:\/|$)`, 'i')] as const);

/** An id, or the secret part of a link outside. */
const ID = String.raw`(?:[0-9a-f]{8}-[0-9a-f-]{27}|[\w-]{43})`;
const WORD = String.raw`[^\s<>"']`;
const NOT_IN_A_PATH = String.raw`(?<![\w.\/-])`;
const starts = (which: (start: string) => boolean) => APP_ADDRESSES.flatMap(([, all]) => all).filter(which).join('|');
/** A path of the app with an id in it. The start of a longer one is enough: no id comes so late. */
const PATH_WITH_ID = String.raw`${NOT_IN_A_PATH}\/(?:${starts(() => true)})(?=[\/?#])${WORD}{0,300}?${ID}${WORD}*`;
/** A page of the app with anything after ? or #, such as /tasks?task=ABC-1. Other sites' APIs are written that way too, so not those. */
const PAGE_WITH_MORE = String.raw`${NOT_IN_A_PATH}\/(?:${starts((start) => !start.startsWith('api'))})(?:\/[^\s<>"'?#]{0,300})?[?#]${WORD}+`;

/** Matches the workspace's addresses, mention tokens and paths of the app: `written` as words, or `carried` by an address outside, whose own paths can look like the app's. */
function workspaceWords(hosts: ReadonlySet<string>): { written: RegExp; carried: RegExp } {
  const carried = [String.raw`\[\[deft:[^\]\n]{0,300}\]\]`, PATH_WITH_ID];
  if (hosts.size > 0) {
    const host = [...hosts].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
    // Not part of a longer host name, nor what follows the @ of an email address.
    carried.push(String.raw`(?:https?:\/\/(?:[^\s\/@]*@)?|(?<![\w.@-]))(?:${host})(?![\w-]|\.\w)(?::\d+)?(?:[\/?#]${WORD}*)?`);
  }
  return { written: new RegExp([...carried, PAGE_WITH_MORE].join('|'), 'gi'), carried: new RegExp(carried.join('|'), 'gi') };
}

/** The base relative addresses are read against: what stays on it is in the workspace. */
const INSIDE = 'https://workspace.invalid';

const hexDigit = (byte: number | undefined): number => {
  const digit = Number.parseInt(String.fromCharCode(byte ?? 0), 16);
  return Number.isNaN(digit) ? -1 : digit;
};

/**
 * `value` with percent-encoding taken off until none is left, however often it
 * was put on. A % that encodes nothing stays and stops nothing. One pass: what
 * a decoded byte completes is decoded at once.
 */
function decoded(value: string): string {
  const out: number[] = [];
  for (const byte of Buffer.from(value)) {
    out.push(byte);
    for (;;) {
      if (out.at(-3) !== 0x25) break;
      const [high, low] = [hexDigit(out.at(-2)), hexDigit(out.at(-1))];
      if (high < 0 || low < 0) break;
      out.splice(-3, 3, high * 16 + low);
    }
  }
  return Buffer.from(out).toString();
}

const insideKind = (url: URL): LeftOutKind => APP_KINDS.find(([, starts]) => starts.test(url.pathname))?.[0] ?? 'link';

type Address = { to: 'inside'; kind: LeftOutKind } | { to: 'outside'; href: string } | { to: 'here' } | { to: 'nowhere' };

/** Where a link goes: into the workspace, to an address outside, to a place in the document itself, or nowhere a browser should open. */
function addressOf(href: unknown, hosts: ReadonlySet<string>, own: { written: RegExp; carried: RegExp }): Address {
  if (typeof href !== 'string' || href.trim() === '') return { to: 'nowhere' };
  if (href.trim().startsWith('#')) return { to: 'here' };
  let url: URL;
  try { url = new URL(href, `${INSIDE}/`); } catch { return { to: 'nowhere' }; }
  if (url.protocol === 'deft:') return { to: 'inside', kind: 'link' };
  const mail = url.protocol === 'mailto:' || url.protocol === 'tel:';
  if (!mail && url.protocol !== 'https:' && url.protocol !== 'http:') return { to: 'nowhere' };
  const host = url.host.replace(/\.(?=:|$)/, '');
  if (host !== '' && (host === new URL(INSIDE).host || hosts.has(host))) return { to: 'inside', kind: insideKind(url) };
  // An address outside that carries one of the workspace's own (a redirect, the text of an email).
  if (decoded(url.href).search(mail ? own.written : own.carried) >= 0) return { to: 'inside', kind: 'link' };
  if (mail) return { to: 'outside', href: url.href };
  // No name before the host: it makes one address look like another.
  url.username = '';
  url.password = '';
  return { to: 'outside', href: url.href };
}

const TEXTBLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'detailsSummary']);
/** The blocks that hold blocks and carry nothing of their own. */
const PLAIN_BLOCKS = new Set(['bulletList', 'listItem', 'taskList', 'blockquote', 'detailsContent', 'table', 'tableRow']);
const PLAIN_MARKS = new Set(['bold', 'italic', 'strike', 'underline', 'code', 'highlight']);
const FILE_NAME = /\.(?:png|jpe?g|gif|webp|avif|heic|heif|bmp|tiff?|svg)$/i;

const whole = (value: unknown, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;

/** `node` with those of `attrs` that say something. */
function withAttrs(node: OutsideNode, attrs: Record<string, string | number | boolean | null>): OutsideNode {
  const kept = Object.entries(attrs).filter((entry): entry is [string, string | number | boolean] => entry[1] !== null && entry[1] !== false);
  return kept.length > 0 ? { type: node.type, attrs: Object.fromEntries(kept), ...(node.content ? { content: node.content } : {}) } : node;
}

export function outsideCopy(input: OutsideCopyInput): OutsideCopy {
  const { hosts } = input;
  const counts = new Map<LeftOutKind, number>();
  const count = (kind: LeftOutKind) => counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const leftOut = (kind: LeftOutKind): OutsideNode => { count(kind); return { type: 'leftOut' }; };
  const own = workspaceWords(hosts);
  const imageFileIds: string[] = [];

  /** Runs of text, with the workspace's addresses in them left out wherever marks begin and end. */
  const scrubbed = (run: OutsideNode[]): OutsideNode[] => {
    const text = run.map((piece) => piece.text ?? '').join('');
    const ranges = [...text.matchAll(own.written)].map((match) => {
      const address = addressOf(/^\[\[/.test(match[0]) ? 'deft:' : /^(?:https?:|\/)/i.test(match[0]) ? match[0] : `https://${match[0]}`, hosts, own);
      return { from: match.index, to: match.index + match[0].length, kind: address.to === 'inside' ? address.kind : 'link' as const };
    });
    if (ranges.length === 0) return run;
    const out: OutsideNode[] = [];
    let at = 0;
    let next = 0;
    for (const piece of run) {
      const end = at + piece.text!.length;
      let cursor = at;
      while (next < ranges.length && ranges[next]!.from < end) {
        const range = ranges[next]!;
        if (range.from >= at) {
          if (range.from > cursor) out.push({ ...piece, text: text.slice(cursor, range.from) });
          out.push(leftOut(range.kind));
        }
        cursor = Math.min(end, range.to);
        if (range.to > end) break;
        next += 1;
      }
      if (cursor < end) out.push({ ...piece, text: text.slice(cursor, end) });
      at = end;
    }
    return out;
  };

  const inline = (nodes: JSONContent[]): OutsideNode[] => {
    const out: OutsideNode[] = [];
    let run: OutsideNode[] = [];
    const flush = () => { out.push(...scrubbed(run)); run = []; };
    // One link is often several pieces (a bold word in it): it is left out, or counted, once.
    let last: string | null = null;
    for (const node of nodes) {
      if (node.type === 'text') {
        if (typeof node.text !== 'string' || node.text === '') continue;
        const link = node.marks?.find((mark) => mark.type === 'link');
        const address = link ? addressOf(link.attrs?.href, hosts, own) : null;
        const key = link ? JSON.stringify(link.attrs?.href ?? null) : null;
        const again = key !== null && key === last;
        last = key;
        if (address?.to === 'inside') {
          if (again) continue;
          flush();
          out.push(leftOut(address.kind));
          continue;
        }
        if (address?.to === 'nowhere' && !again) count('address');
        const marks: OutsideMark[] = (node.marks ?? []).filter((mark) => PLAIN_MARKS.has(mark.type)).map((mark) => ({ type: mark.type }));
        if (address?.to === 'outside') marks.push({ type: 'link', href: address.href });
        run.push({ type: 'text', text: node.text, ...(marks.length > 0 ? { marks } : {}) });
        continue;
      }
      last = null;
      if (node.type === 'nativeMention' && node.attrs?.kind === 'person') {
        run.push({ type: 'text', text: input.people.get(String(node.attrs.id))?.trim() || 'someone' });
        continue;
      }
      flush();
      if (node.type === 'hardBreak') out.push({ type: 'hardBreak' });
      else if (node.type === 'nativeMention') {
        const kind: unknown = node.attrs?.kind;
        out.push(leftOut(kind === 'task' || kind === 'document' ? kind : kind === 'wiki_page' ? 'knowledge' : 'other'));
      } else out.push(leftOut('other'));
    }
    flush();
    return out;
  };

  const image = (node: JSONContent): OutsideNode => {
    const fileId: unknown = node.attrs?.fileId;
    if (typeof fileId !== 'string' || fileId === '') return leftOut('outside_image');
    const file = input.images.get(fileId);
    if (!file) return leftOut('image');
    let position = imageFileIds.indexOf(fileId);
    if (position < 0) position = imageFileIds.push(fileId) - 1;
    // An upload's description starts as its file name, which is not for outside.
    const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
    const said = alt !== '' && alt !== file.filename && !FILE_NAME.test(alt) && alt.search(own.written) < 0;
    return withAttrs({ type: 'image' }, { image: position, width: file.width, height: file.height, alt: said ? alt : null });
  };

  const block = (node: JSONContent, depth: number): OutsideNode => {
    const type = node.type ?? '';
    if (type === 'horizontalRule' || type === 'tableOfContents') return { type };
    if (type === 'image') {
      const embed = embedLinkParagraph(node);
      return embed ? { type: 'paragraph', content: inline(embed.content) } : image(node);
    }
    if (type === 'taskView') return leftOut('task_view');
    if (depth > MAX_COPY_DEPTH) return leftOut('other');
    const children = Array.isArray(node.content) ? node.content : [];
    if (TEXTBLOCKS.has(type)) {
      const made: OutsideNode = { type, content: inline(children) };
      if (type === 'heading') return withAttrs(made, { level: whole(node.attrs?.level, 1, 3) ?? 3 });
      if (type !== 'codeBlock') return made;
      const language: unknown = node.attrs?.language;
      return withAttrs(made, { language: typeof language === 'string' && /^[A-Za-z0-9+#.-]{1,40}$/.test(language) ? language : null });
    }
    const holds = (): OutsideNode => ({ type, content: children.map((child) => block(child, depth + 1)) });
    if (PLAIN_BLOCKS.has(type)) return holds();
    switch (type) {
      case 'orderedList': return withAttrs(holds(), { start: whole(node.attrs?.start, 0, 1_000_000) });
      case 'taskItem': return withAttrs(holds(), { checked: node.attrs?.checked === true });
      case 'details': return withAttrs(holds(), { open: node.attrs?.open === true });
      case 'callout': {
        const emoji: unknown = node.attrs?.emoji;
        return withAttrs(holds(), { emoji: typeof emoji === 'string' && emoji.length <= 16 && !/[\p{L}<>]/u.test(emoji) && emoji.trim() ? emoji : '💡' });
      }
      case 'tableHeader':
      case 'tableCell': {
        const align: unknown = node.attrs?.align;
        return withAttrs(holds(), {
          colspan: whole(node.attrs?.colspan, 2, 100), rowspan: whole(node.attrs?.rowspan, 2, 1000),
          align: align === 'left' || align === 'center' || align === 'right' ? align : null,
        });
      }
      default: return leftOut('other');
    }
  };

  const content: OutsideNode = { type: 'doc', content: (Array.isArray(input.content.content) ? input.content.content : []).map((node) => block(node, 1)) };
  // Last, so what the title left out is counted with the rest.
  const title = scrubbed([{ type: 'text', text: input.title }]).map((piece) => piece.text ?? LEFT_OUT_TEXT).join('').trim() || 'Untitled';
  return {
    title, content, imageFileIds,
    leftOut: LEFT_OUT_KINDS.flatMap((kind) => (counts.has(kind) ? [{ kind, count: counts.get(kind)! }] : [])),
  };
}
