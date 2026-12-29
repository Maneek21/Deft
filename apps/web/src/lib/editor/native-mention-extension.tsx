'use client';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, ReactRenderer, type NodeViewProps } from '@tiptap/react';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';
import { PluginKey } from '@tiptap/pm/state';
import tippy, { type Instance } from 'tippy.js';
import { NativeMentionKindSchema, ResourceOpaqueIdSchema, nativeMentionPlaceholder, nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { nativeMentionsAvailable, searchNativeReferences, type NativeProjection } from '@/lib/native-mentions';
import { NativeReferenceChip, UnavailableReference } from '@/components/native-reference-chip';
import { NativeMentionPopup, type NativeMentionPopupRef, type NativeMentionPopupProps } from '@/components/editor/native-mention-popup';
import { broadcastMentionOptions } from '@/lib/mention-suggestions';
import { endOnWholeRow } from './whole-rows';
import type { EditorSurface } from './commands';

/** Whether the values name anything: ones that another program wrote may not. */
const namesSomething = ({ kind, id }: Record<string, unknown>) =>
  NativeMentionKindSchema.safeParse(kind).success && ResourceOpaqueIdSchema.safeParse(id).success;

function View({ node }: NodeViewProps) {
  return <NodeViewWrapper as="span" contentEditable={false}>
    {namesSomething(node.attrs) ? <NativeReferenceChip kind={node.attrs.kind} id={node.attrs.id} /> : <UnavailableReference />}
  </NodeViewWrapper>;
}
/**
 * `broadcasts: false` (a direct message or group DM, M2): the chat list offers no @here or @all.
 * `onPersonTagged`: told each person the list inserts, for the note on who won't be told (M2).
 * `spaceId`: the room being written in, so that the list marks an agent that is not in it.
 */
export const NativeMention = Node.create<{
  onMenuStateChange?: (open: boolean) => void; surface?: EditorSurface; broadcasts?: boolean; onPersonTagged?: (id: string) => void;
  spaceId?: () => string | null | undefined;
}>({
  name: 'nativeMention', group: 'inline', inline: true, atom: true, selectable: false,
  addOptions: () => ({}),
  addAttributes: () => ({
    kind: { default: 'person', parseHTML: el => el.getAttribute('data-deft-ref-kind'), rendered: false },
    id: { default: '', parseHTML: el => el.getAttribute('data-deft-ref-id'), rendered: false },
  }),
  parseHTML() {
    return [{ tag: 'span[data-deft-ref-kind][data-deft-ref-id]', getAttrs: el => {
      // Declining the span lets the clipboard parser keep its visible text.
      if (this.options.surface === 'document' && !nativeMentionsAvailable()) return false;
      return NativeMentionKindSchema.safeParse(el.getAttribute('data-deft-ref-kind')).success
        && ResourceOpaqueIdSchema.safeParse(el.getAttribute('data-deft-ref-id')).success ? null : false;
    } }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-deft-ref-kind': node.attrs.kind,
      'data-deft-ref-id': node.attrs.id }), namesSomething(node.attrs) ? nativeMentionPlaceholder(node.attrs.kind) : ''];
  },
  renderText: ({ node }) => (namesSomething(node.attrs) ? nativeMentionToken(nativeMentionRef(node.attrs.kind, node.attrs.id)) : ''),
  addNodeView: () => ReactNodeViewRenderer(View),
  addProseMirrorPlugins() {
    nativeMentionsAvailable(); // Warm the session-scoped capability before the first @ keystroke.
    const onMenuStateChange = this.options.onMenuStateChange;
    const pluginKey = new PluginKey('nativeMentionSuggestion');
    let searchError: string | undefined;
    return [Suggestion<NativeProjection, NativeProjection>({
      editor: this.editor, pluginKey, char: '@',
      allowedPrefixes: [' ', '\n'], allowSpaces: false,
      allow: ({ state }) => nativeMentionsAvailable() && this.editor.isEditable
        && !this.editor.isActive('code') && !this.editor.isActive('codeBlock')
        && !this.editor.isActive('blockquote') && state.selection.empty,
      items: async ({ query, signal }) => {
        searchError = undefined;
        try {
          const items = await searchNativeReferences(query, this.options.spaceId?.());
          if (this.options.surface === 'chat') {
            for (const broadcast of broadcastMentionOptions(query, { directMessage: this.options.broadcasts === false })) {
              items.push({ ref: nativeMentionRef('person', broadcast), state: 'available', label: '@' + broadcast, group: 'Channel', broadcast });
            }
          }
          return items;
        } catch (error) {
          if (!signal.aborted) searchError = error instanceof Error ? error.message : 'Could not load references';
          return [];
        }
      },
      command: ({ editor, range, props }) => {
        if (props.broadcast) { editor.chain().focus().insertContentAt(range, '@' + props.broadcast + ' ').run(); return; }
        editor.chain().focus().insertContentAt(range, [
          { type: 'nativeMention', attrs: { kind: props.ref.resource_type, id: props.ref.resource_id } }, { type: 'text', text: ' ' },
        ]).run();
        if (props.ref.resource_type === 'person') this.options.onPersonTagged?.(props.ref.resource_id);
      },
      render: () => {
        let renderer: ReactRenderer<NativeMentionPopupRef, NativeMentionPopupProps> | null = null;
        let popup: Instance[] = [];
        let sizeObserver: ResizeObserver | null = null;
        let rowObserver: MutationObserver | null = null;
        const popupProps = ({ items, command, query, loading }: SuggestionProps<NativeProjection, NativeProjection>): NativeMentionPopupProps => ({
          items, command, loading, error: loading ? undefined : searchError,
          query: this.options.surface === 'chat' ? query : undefined, onTakesKeys: onMenuStateChange,
        });
        return {
          onBeforeStart: () => onMenuStateChange?.(true),
          onStart: props => {
            renderer = new ReactRenderer(NativeMentionPopup, { editor: props.editor, props: popupProps(props) });
            if (props.clientRect) popup = tippy('body', { getReferenceClientRect: props.clientRect as () => DOMRect,
              appendTo: () => document.body, content: renderer.element, interactive: true,
              showOnCreate: true, trigger: 'manual', placement: 'top-start', animation: false, arrow: false,
              popperOptions: { strategy: 'fixed', modifiers: [
                { name: 'preventOverflow', options: { padding: 12 } },
                { name: 'flip', options: { padding: 12 } },
              ] } });
            // React commits search results after Popper's initial measurement.
            sizeObserver = new ResizeObserver(() => { void popup[0]?.popperInstance?.update(); });
            sizeObserver.observe(renderer.element);
            const element = renderer.element;
            rowObserver = new MutationObserver(() => endOnWholeRow(element));
            rowObserver.observe(element, { childList: true, subtree: true, characterData: true });
            endOnWholeRow(element);
          },
          onUpdate: props => {
            renderer?.updateProps(popupProps(props));
            if (props.clientRect) popup[0]?.setProps({ getReferenceClientRect: props.clientRect as () => DOMRect });
          },
          onKeyDown: ({ event }) => {
            if (event.key === 'Escape') { event.stopPropagation(); exitSuggestion(this.editor.view, pluginKey); return true; }
            return renderer?.ref?.onKeyDown(event) ?? event.key === 'Enter';
          },
          onExit: () => { onMenuStateChange?.(false); sizeObserver?.disconnect(); rowObserver?.disconnect(); popup[0]?.destroy(); renderer?.destroy(); },
        };
      },
    })];
  },
});
