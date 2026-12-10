import { Image } from '@tiptap/extension-image';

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
    return [{ tag: 'img[data-file-id]' }, { tag: 'img[src]:not([src^="data:"])' }];
  },
}).configure({ inline: false, allowBase64: false });
