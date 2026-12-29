import { mergeAttributes, type AnyExtension, type Extension, type Mark, type Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

/**
 * A link and a code block are drawn with the classes the app gives them and
 * with nothing from their content. TipTap keeps a link's `class` as part of the
 * text and draws a code block's language as it is written. The attributes stay
 * in the schema, so stored documents don't change.
 */
export function withOwnLinkClass<T extends AnyExtension>(link: T): T {
  return (link as unknown as Mark).extend({
    addAttributes() {
      const attributes = this.parent?.() ?? {};
      return { ...attributes, class: { ...attributes.class, parseHTML: () => null, renderHTML: () => ({}) } };
    },
  }) as unknown as T;
}

const LANGUAGE = /^[\w+#.-]{1,40}$/;

export function withPlainLanguage<T extends AnyExtension>(codeBlock: T): T {
  return (codeBlock as unknown as Node).extend({
    renderHTML({ node, HTMLAttributes }) {
      const { language } = node.attrs;
      const plain = typeof language === 'string' && LANGUAGE.test(language);
      return ['pre', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
        ['code', plain ? { class: `${this.options.languageClassPrefix}${language}` } : {}, 0]];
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
