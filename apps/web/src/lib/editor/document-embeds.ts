// Figma, YouTube and Loom blocks in the document editor (@deft/doc-schema's
// embeds.ts says what is kept). Documents only: nothing else mounts this.
//
// - "/embed" opens a small form (components/documents/embed-overlays.tsx).
// - An address of one of the three pasted alone on an empty line stays the
//   link it is; the editor only offers "Show as embed" next to it.

import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { embedFromAddress, embedNode, embedRef, type Embed } from '@deft/doc-schema/embeds';
import { normalizeLinkHref } from './wiki-link';

export const EMBED_SITES_ERROR = 'Paste an address of a Figma file, a YouTube video or a Loom video.';
export const EMBED_AS_LINK_NOTICE = 'Only Figma, YouTube and Loom can be shown in a doc. The address was added as a link.';

/** The paragraph an address was pasted into, by its block id. */
export type EmbedOffer = { blockId: string };

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    documentEmbeds: {
      /** Opens the form that asks for an address. */
      openEmbedForm: () => ReturnType;
    };
  }
}

/** What a paragraph holding one address, and nothing else, would show; its text is the name when it isn't the address. */
export function embedOfParagraph(node: PMNode): { embed: Embed; name: string } | null {
  if (node.type.name !== 'paragraph' || node.childCount !== 1 || !node.firstChild!.isText) return null;
  const typed = embedFromAddress(node.textContent);
  if (typed) return { embed: typed, name: '' };
  const link = node.firstChild!.marks.find((mark) => mark.type.name === 'link');
  const linked = link ? embedFromAddress(String(link.attrs.href ?? '')) : null;
  return linked && { embed: linked, name: node.textContent };
}

/** The offered paragraph as it is now, or null once it is gone, changed to something else, or can't hold a block. */
export function offeredParagraph(doc: PMNode, blockId: string): { pos: number; node: PMNode; embed: Embed; name: string } | null {
  let found: ReturnType<typeof offeredParagraph> = null;
  doc.descendants((node, pos, parent, index) => {
    if (found) return false;
    if (node.attrs.id !== blockId) return !node.isTextblock;
    const embed = embedOfParagraph(node);
    const image = doc.type.schema.nodes.image;
    if (embed && image && parent?.canReplaceWith(index, index + 1, image)) found = { pos, node, ...embed };
    return false;
  });
  return found;
}

/** Puts the cursor on the line after the block at `pos`, making one when there is none, so typing never replaces the block. */
function writeAfter(editor: Editor, pos: number): void {
  const { state } = editor;
  const block = state.doc.nodeAt(pos);
  if (!block) return;
  const end = pos + block.nodeSize;
  const tr = state.tr;
  const next = Selection.findFrom(tr.doc.resolve(end), 1, true);
  if (next) tr.setSelection(next);
  else tr.insert(end, state.schema.nodes.paragraph!.create()).setSelection(TextSelection.create(tr.doc, end + 1));
  editor.view.dispatch(tr.scrollIntoView());
  editor.commands.focus();
}

/** Shows the offered paragraph as an embed, in its place. False when it is no longer there to change. */
export function acceptEmbedOffer(editor: Editor, offer: EmbedOffer): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const found = offeredParagraph(editor.state.doc, offer.blockId);
  if (!found) return false;
  const node = editor.schema.nodes.image!.create(embedNode(found.embed, found.name).attrs);
  editor.view.dispatch(editor.state.tr.replaceWith(found.pos, found.pos + found.node.nodeSize, node));
  writeAfter(editor, found.pos);
  return true;
}

/**
 * Puts what the form asked for at the selection: the embed, or, for any other
 * web address, a plain link. `error` when it isn't an address at all.
 */
export function insertFromEmbedForm(editor: Editor, address: string, name: string): { kind: 'embed' | 'link' } | { kind: 'error' } {
  const embed = embedFromAddress(address);
  if (embed) {
    editor.chain().focus().insertContent(embedNode(embed, name)).run();
    if (editor.state.selection instanceof NodeSelection) writeAfter(editor, editor.state.selection.from);
    return { kind: 'embed' };
  }
  const link = normalizeLinkHref(address);
  if (!link.ok || !link.href || !/^https?:\/\/[^/]*\./i.test(link.href)) return { kind: 'error' };
  editor.chain().focus().insertContent({
    type: 'text', text: name.trim() || address.trim(),
    marks: [{ type: 'link', attrs: { href: link.href, target: '_blank', rel: 'noopener noreferrer nofollow' } }],
  }).run();
  return { kind: 'link' };
}

export const DocumentEmbeds = Extension.create<{ onOpen?: () => void; onOffer?: (offer: EmbedOffer) => void }>({
  name: 'documentEmbeds',

  addOptions() {
    return { onOpen: undefined, onOffer: undefined };
  },

  addCommands() {
    return {
      openEmbedForm: () => ({ editor }) => {
        if (!this.options.onOpen || !editor.isEditable) return false;
        this.options.onOpen();
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const onOffer = this.options.onOffer;
    if (!onOffer) return [];
    return [new Plugin({
      key: new PluginKey('documentEmbeds'),
      props: {
        handlePaste: (view, event) => {
          const { selection } = view.state;
          if (!view.editable || !(selection instanceof TextSelection) || !selection.empty) return false;
          if (selection.$from.parent.type.name !== 'paragraph' || selection.$from.parent.content.size > 0) return false;
          const pasted = embedFromAddress(event.clipboardData?.getData('text/plain') ?? '');
          if (!pasted) return false;
          // The paste itself is the editor's own; what it left on the line is looked at afterwards.
          setTimeout(() => {
            if (view.isDestroyed) return;
            const blockId: unknown = view.state.selection.$from.parent.attrs.id;
            if (typeof blockId !== 'string') return;
            const now = offeredParagraph(view.state.doc, blockId);
            if (now && embedRef(now.embed) === embedRef(pasted)) onOffer({ blockId });
          }, 0);
          return false;
        },
      },
    })];
  },
});
