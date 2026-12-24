import { getExtensionField } from '@tiptap/core';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import type { Plugin } from '@tiptap/pm/state';
import { createLowlight, common } from 'lowlight';

// The colours of code blocks: lowlight's `common` bundle, ~35 languages. Large, so code-block.ts imports it on demand.
const lowlight = createLowlight(common);

/** TipTap's own colouring plugin, for the code blocks called `name`. It is the last one its extension adds. */
export function codeColouring(name: string, defaultLanguage: string | null | undefined): Plugin {
  const plugins = getExtensionField<() => Plugin[]>(CodeBlockLowlight, 'addProseMirrorPlugins', {
    name, options: { lowlight, defaultLanguage }, storage: {},
  })();
  return plugins.at(-1)!;
}
