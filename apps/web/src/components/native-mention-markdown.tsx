'use client';
import {
  Component,
  createContext,
  createElement,
  useContext,
  useMemo,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { NativeMentionKindSchema } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { markdownTypeArguments } from '@deft/shared/rich-text';
import { isSafeChatHref } from '@/lib/chat-links';
import { isOwnPicture, pictureLink, pictureWords } from '@/lib/own-pictures';
import { NativeReferenceChip } from './native-reference-chip';
import type { CustomEmojiItem } from '@/hooks/use-custom-emoji';
import {
  hasCustomShortcodeCandidate,
  isUsableCustomEmojiContext,
  MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
  renderCustomEmojiChildren,
  splitCustomEmojiText,
  type ChatCustomEmojiContext,
} from './chat-emoji-text';
// Built from the shared kind list, so a kind added there (as `document` was) is read here too.
// Each kind is matched literally, whatever characters it has.
const NATIVE_KINDS = NativeMentionKindSchema.options.map((kind) => kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const NATIVE_TOKEN = new RegExp(String.raw`@?\[\[deft:(${NATIVE_KINDS}):([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\]\]`, 'g');
const NATIVE_REFERENCE_HREF = new RegExp(`^/deft-reference/(${NATIVE_KINDS})/([^/]+)$`);
type MdNode = { type: string; value?: string; url?: string; children?: MdNode[]; position?: { start: { offset?: number; line?: number }; end: { offset?: number; line?: number } } };
function nativeReferences() {
  return (tree: MdNode, file: { value?: unknown }) => {
    const walk = (node: MdNode) => {
      if (['code', 'inlineCode', 'blockquote', 'link', 'html'].includes(node.type) || !node.children) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== 'text' || !child.value) { walk(child); return [child]; }
        // Markdown escapes/entities can change literal text during parsing.
        // Do not reinterpret that changed text as a newly typed identity.
        const start = child.position?.start.offset, end = child.position?.end.offset;
        if (typeof file.value === 'string' && start !== undefined && end !== undefined
          && file.value.slice(start, end) !== child.value) return [child];
        const result: MdNode[] = [];
        let offset = 0;
        for (const match of child.value.matchAll(NATIVE_TOKEN)) {
          if (!ResourceOpaqueIdSchema.safeParse(match[2]).success) continue;
          result.push({ type: 'text', value: child.value.slice(offset, match.index) },
            { type: 'link', url: '/deft-reference/' + match[1] + '/' + match[2],
              children: [{ type: 'text', value: '@Reference' }] });
          offset = match.index! + match[0].length;
        }
        result.push({ type: 'text', value: child.value.slice(offset) });
        return result;
      });
    };
    walk(tree);
  };
}
// Only exact line-break HTML is interpreted; all other HTML remains inert.
function messageFormatting(options: { chat: boolean; linkifyTasks: boolean; broadcasts: boolean }) {
  return (tree: MdNode, file: { value?: unknown }) => {
    const source = typeof file.value === 'string' ? file.value : '';
    let typeArguments: Set<number> | undefined;
    const walk = (node: MdNode) => {
      if (['code', 'inlineCode', 'link'].includes(node.type) || !node.children) return;
      node.children = node.children.flatMap(child => {
        if (child.type === 'html' && /^<br(?: ?\/)?>$/i.test(child.value ?? '')) return [{ type: 'break' }];
        if (child.type === 'html' && child.value && (typeArguments ??= markdownTypeArguments(source)).has(child.position?.start.offset ?? -1)) {
          return [{ type: 'text', value: child.value }];
        }
        if (options.chat && child.type === 'text' && child.value) {
          const parts: MdNode[] = []; let offset = 0;
          for (const match of child.value.matchAll(/<@[^|>]+\|([^>]+)>|@(here|all|channel)\b|\b([A-Z][A-Z0-9]{1,5}-\d+)\b/g)) {
            if ((match[2] && !options.broadcasts) || (match[3] && !options.linkifyTasks)) continue;
            parts.push({ type: 'text', value: child.value.slice(offset, match.index) });
            const label = match[1] ? '@' + match[1] : match[2] ? '@' + match[2] : match[3]!;
            const url = match[3] ? '/tasks?task=' + match[3]
              : '/deft-display/' + (match[1] ? 'mention/' : 'broadcast/') + encodeURIComponent(label);
            parts.push({ type: 'link', url, children: [{ type: 'text', value: label }] });
            offset = match.index! + match[0].length;
          }
          parts.push({ type: 'text', value: child.value.slice(offset) });
          return parts.flatMap(part => part.type !== 'text' ? [part] : (part.value ?? '').split('\n').flatMap((line, index) =>
            index ? [{ type: 'break' }, { type: 'text', value: line }] : [{ type: 'text', value: line }]));
        }
        walk(child); return [child];
      });
    }; walk(tree);
  };
}
const breaks = (count: number): MdNode[] => Array.from({ length: count }, () => ({ type: 'break' }));
/** What a person typed keeps its empty lines: Markdown makes one paragraph's end of any number of them. */
function typedEmptyLines() {
  return (tree: MdNode) => {
    const kept: MdNode[] = [];
    for (const node of tree.children ?? []) {
      const before = kept.at(-1);
      const empty = (node.position?.start.line ?? 0) - (before?.position?.end.line ?? Infinity) - 1;
      if (before && empty > 0) {
        if (before.type === 'paragraph' && node.type === 'paragraph') {
          kept[kept.length - 1] = { ...before, children: [...before.children ?? [], ...breaks(empty + 1), ...node.children ?? []],
            position: { start: before.position!.start, end: node.position!.end } };
          continue;
        }
        if (before.type === 'paragraph') before.children = [...before.children ?? [], ...breaks(empty + 1)];
        else if (node.type === 'paragraph') node.children = [...breaks(empty), ...node.children ?? []];
      }
      kept.push(node);
    }
    tree.children = kept;
  };
}
export type HtmlNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HtmlNode[] };
/** The formatter writes a line break after every `<br>`. A chat message keeps line breaks, so that drew a second one. */
function oneLinePerBreak() {
  return (tree: HtmlNode) => {
    const walk = (node: HtmlNode) => {
      node.children = node.children?.filter((child, index, all) => !(child.type === 'text' && child.value === '\n' && all[index - 1]?.tagName === 'br'));
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}
/**
 * A picture from another site becomes a link to it, so that site is asked only when the link is pressed. Inside a link,
 * or when its address cannot be a link, it becomes its description.
 */
function ownPictures({ resolveHref }: { resolveHref?: (href: string) => string | null }) {
  return (tree: HtmlNode) => {
    const walk = (node: HtmlNode, linked: boolean) => {
      const inLink = linked || node.tagName === 'a';
      node.children = node.children?.map((child) => {
        if (child.tagName !== 'img') return child;
        const { src, alt } = (child.properties ?? {}) as { src?: string; alt?: string };
        if (isOwnPicture(src)) return child;
        const link = inLink ? null : pictureLink(src, alt, resolveHref);
        return link ? { type: 'element', tagName: 'a', properties: { href: link.href, target: '_blank' }, children: [{ type: 'text', value: link.words }] }
          : { type: 'text', value: pictureWords(alt) };
      });
      node.children?.forEach((child) => walk(child, inLink));
    };
    walk(tree, false);
  };
}
// If formatting one message fails, that message is shown as plain text, exactly as written (React text, never
// HTML), and the messages around it keep rendering. Keyed to the text, so an edited message is formatted again.
class PlainTextIfFormattingFails extends Component<{ content: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed
      ? <div data-message-format="plain" className="whitespace-pre-wrap break-words">{this.props.content}</div>
      : this.props.children;
  }
}
type ProseProps = HTMLAttributes<HTMLElement> & {
  children?: ReactNode;
  node?: unknown;
};

type MarkdownEmojiState = {
  context: ChatCustomEmojiContext;
  allowances: WeakMap<object, number>;
};

const MarkdownCustomEmoji = createContext<MarkdownEmojiState | null>(null);
const PROSE_TAGS = [
  'p',
  'li',
  'td',
  'th',
  'strong',
  'em',
  'del',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
] as const;
const PROSE_TAG_SET = new Set<string>(PROSE_TAGS);
const SKIP_HAST_TAGS = new Set(['a', 'code', 'pre', 'blockquote']);

function collectMarkdownEmojiAllowances({
  byName,
  allowances,
}: {
  byName: ReadonlyMap<string, CustomEmojiItem>;
  allowances: WeakMap<object, number>;
}) {
  return (tree: HtmlNode) => {
    let remaining = MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE;
    const walk = (node: HtmlNode, owner: object | null) => {
      if (remaining <= 0) {
        return;
      }
      if (node.type === 'text') {
        if (!owner || !node.value || !hasCustomShortcodeCandidate(node.value)) {
          return;
        }
        let used = 0;
        for (const part of splitCustomEmojiText(node.value, byName, remaining)) {
          if (part.type === 'emoji') {
            used += 1;
          }
        }
        if (used > 0) {
          allowances.set(owner, (allowances.get(owner) ?? 0) + used);
          remaining -= used;
        }
        return;
      }
      if (node.type === 'element') {
        const tag = node.tagName ?? '';
        const href = typeof node.properties?.href === 'string' ? node.properties.href : '';
        if (
          SKIP_HAST_TAGS.has(tag) ||
          href.startsWith('/deft-display/') ||
          href.startsWith('/deft-reference/') ||
          node.properties?.dataDeftRefKind != null ||
          node.properties?.dataDeftDisplay != null
        ) {
          return;
        }
        const nextOwner = PROSE_TAG_SET.has(tag) ? node : owner;
        node.children?.forEach((child) => walk(child, nextOwner));
        return;
      }
      node.children?.forEach((child) => walk(child, owner));
    };
    walk(tree, null);
  };
}

const PROSE_COMPONENTS = Object.fromEntries(
  PROSE_TAGS.map((tag) => [
    tag,
    function MarkdownProse({ children, node, ...rest }: ProseProps) {
      const state = useContext(MarkdownCustomEmoji);
      const allowance =
        state && node && typeof node === 'object' ? (state.allowances.get(node) ?? 0) : 0;
      const rendered =
        state && allowance > 0
          ? renderCustomEmojiChildren(children, state.context, allowance)
          : children;
      return createElement(tag, rest, ...(Array.isArray(rendered) ? rendered : [rendered]));
    },
  ]),
) as Partial<Components>;

function MarkdownBlockquote({ children, node: _node, ...rest }: ProseProps) {
  return (
    <MarkdownCustomEmoji.Provider value={null}>
      {createElement('blockquote', rest, children)}
    </MarkdownCustomEmoji.Provider>
  );
}

export function NativeMentionMarkdown({
  content,
  chat = false,
  linkifyTasks = false,
  broadcasts = true,
  asTyped = false,
  ownPicturesOnly = false,
  resolveHref,
  resolvePicture = resolveHref,
  customEmoji,
}: {
  content: string;
  chat?: boolean;
  linkifyTasks?: boolean;
  broadcasts?: boolean;
  /** A person's own text, not an agent's answer. */
  asTyped?: boolean;
  /** A picture from another site is shown as a link to it, and that site is not asked before the link is pressed. */
  ownPicturesOnly?: boolean;
  resolveHref?: (href: string) => string | null;
  /** The same, for a link that stands for a picture only. */
  resolvePicture?: (href: string) => string | null;
  customEmoji?: ChatCustomEmojiContext | null;
}) {
  const emojiContext = isUsableCustomEmojiContext(customEmoji) ? customEmoji : null;
  const emojiState: MarkdownEmojiState | null = emojiContext
    ? { context: emojiContext, allowances: new WeakMap<object, number>() }
    : null;
  // The same components while their inputs stay: a new `a` each render would be a new kind of element, so every link
  // and chip would be drawn again on any re-render of the list (a hover), losing what was placed after it.
  const components = useMemo<Components>(() => ({
      ...PROSE_COMPONENTS,
      blockquote: MarkdownBlockquote,
      table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
      // A link has a `target` of its own only when it stands for a picture: the sanitizer leaves none in the text.
      a: ({ href, target: ownTarget, children }) => {
      if (chat && href?.startsWith('/deft-display/')) {
        return (
          <MarkdownCustomEmoji.Provider value={null}>
            <span
              className="rounded px-1 font-medium"
              style={{ background: 'var(--accent-muted)', color: 'var(--primary)' }}
            >
              {children}
            </span>
          </MarkdownCustomEmoji.Provider>
        );
      }
      const match = href?.match(NATIVE_REFERENCE_HREF);
      const kind = NativeMentionKindSchema.safeParse(match?.[1]);
      const id = ResourceOpaqueIdSchema.safeParse(match?.[2]);
      if (kind.success && id.success) {
        return (
          <MarkdownCustomEmoji.Provider value={null}>
            <span data-deft-ref-kind={kind.data} data-deft-ref-id={id.data}>
              <NativeReferenceChip kind={kind.data} id={id.data} />
            </span>
          </MarkdownCustomEmoji.Provider>
        );
      }
      const target = href && (resolveHref ? resolveHref(href) : href);
      const safe = target && (isSafeChatHref(target) || (!chat && !resolveHref && /^#[^\\\u0000-\u0020]*$/.test(target)));
      const newTab = (chat || ownTarget === '_blank') && !target?.startsWith('/');
      return (
        <MarkdownCustomEmoji.Provider value={null}>
          {safe ? (
            <a
              href={target}
              target={newTab ? '_blank' : undefined}
              rel={newTab ? 'noopener noreferrer' : undefined}
            >
              {children}
            </a>
          ) : (
            <>{children}</>
          )}
        </MarkdownCustomEmoji.Provider>
      );
    } }), [chat, resolveHref]);
  return (
    <PlainTextIfFormattingFails key={content} content={content}>
      <MarkdownCustomEmoji.Provider value={emojiState}>
        <ReactMarkdown
          remarkPlugins={[
            remarkGfm,
            nativeReferences,
            [messageFormatting, { chat, linkifyTasks, broadcasts }],
            ...(asTyped ? [typedEmptyLines] : []),
          ]}
          rehypePlugins={[
            ...(chat ? [oneLinePerBreak] : []),
            [rehypeSanitize, defaultSchema],
            ...(ownPicturesOnly
              ? [
                  [ownPictures, { resolveHref: resolvePicture }] as [
                    typeof ownPictures,
                    Parameters<typeof ownPictures>[0],
                  ],
                ]
              : []),
            ...(emojiState
              ? [
                  [
                    collectMarkdownEmojiAllowances,
                    {
                      byName: emojiState.context.byName,
                      allowances: emojiState.allowances,
                    },
                  ] as [
                    typeof collectMarkdownEmojiAllowances,
                    Parameters<typeof collectMarkdownEmojiAllowances>[0],
                  ],
                ]
              : []),
          ]}
          components={components}
        >
          {content}
        </ReactMarkdown>
      </MarkdownCustomEmoji.Provider>
    </PlainTextIfFormattingFails>
  );
}
/** A chat message as the sanitized tree it is drawn from, for a place that shows its words and links in its own way (a pin). */
export function chatMarkdownTree(content: string): HtmlNode {
  let read: HtmlNode = { type: 'root', children: [{ type: 'text', value: content }] };
  // A plain function without hooks: the tree is taken after the sanitizer, and what it draws is not used.
  try {
    ReactMarkdown({ children: content, remarkPlugins: [remarkGfm, nativeReferences, [messageFormatting, { chat: true, linkifyTasks: true, broadcasts: false }]],
      rehypePlugins: [[rehypeSanitize, defaultSchema], () => (tree: HtmlNode) => { read = tree; }] });
  } catch { /* As in chat: shown as written. */ }
  return read;
}
/**
 * A Markdown text with its pictures, and the links around them, written in HTML, for a place that formats the rest in its
 * own way (the standup on Home). Code stays as written, and so does a picture whose reference is not in the text.
 */
export function picturesInHtml(content: string): string {
  if (!content.includes('![')) return content;
  let tree: MdNode = { type: 'root' };
  try {
    ReactMarkdown({ children: content, remarkPlugins: [remarkGfm, () => (read: MdNode) => { tree = read; }] });
  } catch { return content; }
  type Node = MdNode & { alt?: string | null; identifier?: string };
  const addresses = new Map<string, string>();
  const edits: Array<{ start: number; end: number; html: string }> = [];
  // Nothing in it is read as Markdown again.
  const attribute = (value: string) => value.replace(/[&<>"'*_`~#\n]/g, (char) => `&#${char.charCodeAt(0)};`);
  const image = (node: Node): string | null => {
    const src = node.type === 'image' ? node.url : node.type === 'imageReference' ? addresses.get(node.identifier ?? '') : undefined;
    return src === undefined ? null : `<img src="${attribute(src)}" alt="${attribute(node.alt ?? '')}">`;
  };
  const replace = (node: Node, html: string) => {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) edits.push({ start, end, html });
  };
  const some = (node: Node, test: (node: Node) => boolean): boolean => test(node) || (node.children ?? []).some((child) => some(child, test));
  const inside = (node: Node): string => image(node) ?? (node.value === undefined ? (node.children ?? []).map(inside).join('') : attribute(node.value));
  const walk = (node: Node, visit: (node: Node) => boolean) => { if (visit(node)) node.children?.forEach((child) => walk(child, visit)); };
  walk(tree, (node: Node) => {
    if (node.type === 'definition' && node.identifier && !addresses.has(node.identifier)) addresses.set(node.identifier, node.url ?? '');
    return true;
  });
  const used = new Set<string>(), linked = new Set<string>();
  walk(tree, (node: Node) => {
    const html = image(node);
    if (html !== null) {
      if (node.type === 'imageReference') used.add(node.identifier!);
      replace(node, html);
      return false;
    }
    const href = node.type === 'link' ? node.url : node.type === 'linkReference' ? addresses.get(node.identifier ?? '') : undefined;
    if (href !== undefined && some(node, (child) => image(child) !== null)) {
      if (node.type === 'linkReference') used.add(node.identifier!);
      walk(node, (child: Node) => { if (child.type === 'imageReference') used.add(child.identifier!); return true; });
      replace(node, `<a href="${attribute(href)}">${(node.children ?? []).map(inside).join('')}</a>`);
      return false;
    }
    if (node.type === 'linkReference') linked.add(node.identifier!);
    return true;
  });
  // The line that says where such a picture is has been read.
  walk(tree, (node: Node) => { if (node.type === 'definition' && used.has(node.identifier!) && !linked.has(node.identifier!)) replace(node, ''); return true; });
  let out = '', at = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    out += content.slice(at, edit.start) + edit.html;
    at = edit.end;
  }
  return (out + content.slice(at)).trimEnd();
}
