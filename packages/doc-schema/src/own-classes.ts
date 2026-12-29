import { mergeAttributes, type AnyExtension, type Attributes, type Extension, type Mark, type Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

const LINK_CLASS = 'deft-link';

/** A link's own class when it has it, whatever else stands next to it. */
const linkClass = (value: unknown) => typeof value === 'string' && value.split(/\s+/).includes(LINK_CLASS) ? LINK_CLASS : null;

/**
 * A link and a code block are drawn with the classes the app writes and with
 * nothing else from their content. TipTap keeps a link's `class` as part of the
 * text and draws a code block's language as it is written. The attributes stay
 * in the schema, so stored documents don't change.
 */
export function withOwnLinkClass<T extends AnyExtension>(link: T): T {
  return (link as unknown as Mark).extend({
    addAttributes() {
      const attributes: Attributes = this.parent?.() ?? {};
      return {
        ...attributes,
        class: {
          ...attributes.class,
          parseHTML: element => linkClass(element.getAttribute('class')),
          renderHTML: ({ class: value }) => linkClass(value) ? { class: LINK_CLASS } : {},
        },
      };
    },
  }) as unknown as T;
}

export function withPlainLanguage<T extends AnyExtension>(codeBlock: T): T {
  return (codeBlock as unknown as Node).extend({
    // `extend` copies the block's own version, which would add its parent's plugins a second time.
    addProseMirrorPlugins() {
      return this.parent?.() ?? [];
    },
    renderHTML({ node, HTMLAttributes }) {
      // One word, as reading the drawn block back always gave: the rest would be classes of their own.
      const language = typeof node.attrs.language === 'string' ? node.attrs.language.trim().split(/\s+/)[0] : '';
      return ['pre', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
        ['code', language ? { class: `${this.options.languageClassPrefix}${language}` } : {}, 0]];
    },
  }) as unknown as T;
}

/** StarterKit with the two rules above; set it up with `configure`, as usual. */
export const StarterKitWithOwnClasses = (StarterKit as Extension).extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((child: AnyExtension) =>
      child.name === 'link' ? withOwnLinkClass(child) : child.name === 'codeBlock' ? withPlainLanguage(child) : child);
  },
}) as typeof StarterKit;
