/**
 * Code block with syntax highlighting via lowlight.
 *
 * Drop-in replacement for StarterKit's codeBlock. Callers should disable the
 * default in StarterKit (codeBlock: false) and add this instead. The colours
 * (code-colouring.ts) are fetched when an editor first holds a code block; until
 * then, and if they cannot be fetched, the code shows plain at the same size.
 */
import { CodeBlock as PlainCodeBlock } from '@tiptap/extension-code-block';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { withPlainLanguage } from '@deft/doc-schema/own-classes';
import { loadPart } from '@/lib/load-part';

function holds(doc: ProseMirrorNode, name: string): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === name) found = true;
    return !found && !node.isTextblock;
  });
  return found;
}

export const CodeBlock = withPlainLanguage(PlainCodeBlock.extend({
  addProseMirrorPlugins() {
    const { editor, name, options } = this;
    let asked = false;
    const colourWhenNeeded = (doc: ProseMirrorNode) => {
      if (asked || !holds(doc, name)) return;
      asked = true;
      loadPart(() => import('./code-colouring')).then(
        ({ codeColouring }) => { if (!editor.isDestroyed) editor.registerPlugin(codeColouring(name, options.defaultLanguage)); },
        () => {},
      );
    };
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: new PluginKey('codeColouringWhenNeeded'),
        view: (view) => {
          colourWhenNeeded(view.state.doc);
          return { update: ({ state }, before) => { if (state.doc !== before.doc) colourWhenNeeded(state.doc); } };
        },
      }),
    ];
  },
}).configure({
  HTMLAttributes: { class: 'deft-code-block' },
  defaultLanguage: 'plaintext',
}));
