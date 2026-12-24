import { mergeAttributes } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { embedFromRef, embedNode, embedOfNode, embedPlainLink, embedRef } from '../embeds';

/**
 * Notes saved before `data-file-id` point at the file with a relative
 * `/api/files/<id>` source. An absolute or protocol-relative URL belongs to
 * another site even when its path looks the same, so it never names a Deft file.
 */
function fileIdFromLegacyPath(value: string | null): string | null {
  const match = value?.match(/^\/api\/files\/([^/?#]+)(?:[?#]|$)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

const stringAttribute = (name: string) => ({
  default: null,
  parseHTML: (el: HTMLElement) => el.getAttribute(name),
  renderHTML: (attrs: Record<string, unknown>) => attrs[name] ? { [name]: attrs[name] } : {},
});

const fileIdOf = (el: HTMLElement): string | null =>
  el.getAttribute('data-file-id') || fileIdFromLegacyPath(el.getAttribute('src'));

/**
 * A block image. `fileId` names a Deft file, which is fetched with the
 * viewer's own access; `src` is only for images from elsewhere, so an image
 * with a `fileId` neither reads nor writes one (withoutFileImageSources in
 * convert.ts is the same rule for JSON and Yjs). Reads the notes editor's
 * `img[data-file-id]` as well as plain `img[src]`.
 *
 * An embed (../embeds.ts) is an image whose `src` is a `deft-embed:`
 * reference. Its HTML and its copied text are a plain link; the editor reads
 * the reference back from the paragraph around that link, under the same
 * check, so a paste keeps it. HTML the API reads never makes one (html.ts).
 */
export const DocumentImage = Image.extend({
  addAttributes() {
    return {
      src: {
        default: null,
        parseHTML: (el: HTMLElement) => fileIdOf(el) ? null : el.getAttribute('src'),
        renderHTML: (attrs: Record<string, unknown>) => !attrs.fileId && attrs.src ? { src: attrs.src } : {},
      },
      alt: stringAttribute('alt'),
      title: stringAttribute('title'),
      fileId: {
        default: null,
        parseHTML: fileIdOf,
        renderHTML: attrs => attrs.fileId ? { 'data-file-id': attrs.fileId } : {},
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'img[data-file-id]' },
      { tag: 'img[src]:not([src^="data:"])' },
      {
        tag: 'p[data-deft-embed]',
        // Before the paragraph's own rule.
        priority: 60,
        getAttrs: (el: HTMLElement) => {
          const embed = embedFromRef(`deft-embed:${el.getAttribute('data-deft-embed')}`);
          return embed ? { ...embedNode(embed, el.getAttribute('data-name') ?? '').attrs, title: null, fileId: null } : false;
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const link = embedPlainLink({ type: node.type.name, attrs: node.attrs });
    if (!link) return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes)];
    const { embed, name } = embedOfNode({ type: node.type.name, attrs: node.attrs })!;
    const { src: _src, alt: _alt, title: _title, ...rest } = HTMLAttributes;
    return ['p', mergeAttributes(rest, { 'data-deft-embed': embedRef(embed), ...(name ? { 'data-name': name } : {}) }),
      ['a', { href: link.href, target: '_blank', rel: 'noopener noreferrer nofollow' }, link.text]];
  },

  renderText({ node }) {
    const link = embedPlainLink({ type: node.type.name, attrs: node.attrs });
    return link ? `${link.text}: ${link.href}` : '';
  },
}).configure({ inline: false, allowBase64: false });
