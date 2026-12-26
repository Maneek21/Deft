'use client';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, ReactRenderer, type NodeViewProps } from '@tiptap/react';
import Suggestion, { exitSuggestion, findSuggestionMatch, type SuggestionProps, type Trigger } from '@tiptap/suggestion';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import tippy, { type Instance } from 'tippy.js';
import { NativeMentionKindSchema, nativeMentionPlaceholder, nativeMentionRef, nativeMentionToken } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { nativeMentionsAvailable, readMentionGroups, searchNativeReferences, type NativeProjection } from '@/lib/native-mentions';
import { NativeReferenceChip } from '@/components/native-reference-chip';
import { NativeMentionPopup, type NativeMentionPopupRef, type NativeMentionPopupProps } from '@/components/editor/native-mention-popup';
import { broadcastMentionOptions, exactMentionFirst, fitsMentionQuery, isWholeBroadcast, isWrittenOut, matchingMentionGroups, mentionWordsAtEnd, type MentionGroup } from '@/lib/mention-suggestions';
import { isComposingKey } from '@/lib/composing-key';
import { endOnWholeRow } from './whole-rows';
import type { EditorSurface } from './commands';

function View({ node }: NodeViewProps) {
  return <NodeViewWrapper as="span" contentEditable={false}>
    <NativeReferenceChip kind={node.attrs.kind} id={node.attrs.id} />
  </NodeViewWrapper>;
}
/** The most of one kind that a search answers with (searchNativeMentions); with as many there may be more. */
const SEARCH_LIMIT = 8;

/** An @ with one word right before the cursor, or with several: whether the list is open for those is `allow`'s to say. */
function matchWords(config: Trigger) {
  const single = findSuggestionMatch(config);
  if (single) return single;
  const { $position } = config;
  const words = $position.nodeBefore?.isText && mentionWordsAtEnd($position.nodeBefore.text ?? '', '(?:^|[ \\n])(@)');
  return words ? { range: { from: $position.pos - words.length, to: $position.pos }, query: words.query, text: '@' + words.query } : null;
}

/** An Escape that gives up a word of an input method is not for the list, which would close at it, nor for what is around the editor. */
function leavingComposedEscape(list: Plugin): Plugin {
  const onKeyDown = list.props.handleKeyDown;
  list.props.handleKeyDown = function handleKeyDown(view, event) {
    if (event.key === 'Escape' && isComposingKey({ nativeEvent: event })) {
      if (list.getState(view.state)?.active) event.stopPropagation();
      return false;
    }
    return onKeyDown?.call(list, view, event);
  };
  return list;
}

/** The list in its order: people, agents, groups, then the rest, and what is called exactly as typed first. */
function inOrder(found: NativeProjection[], groups: MentionGroup[], query: string): NativeProjection[] {
  const section = (...names: Array<NativeProjection['group']>) => found.filter(item => names.includes(item.group));
  const known = ['People', 'Agents', 'Tasks', 'Wikis', 'Documents'] as const;
  const listed = groups.map((group): NativeProjection => ({
    ref: nativeMentionRef('person', group.id), state: 'available', group: 'Groups', handle: group.handle, label: '@' + group.handle, description: group.name,
  }));
  const sections = [section('People'), section('Agents'), listed, section('Tasks'), section('Wikis'), section('Documents')];
  return [...exactMentionFirst(sections, query, item => (item.handle ? [item.handle, item.description ?? ''] : [item.label ?? '', item.agent_handle ?? ''])).flat(),
    ...found.filter(item => !known.some(name => name === item.group))];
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
      'data-deft-ref-id': node.attrs.id }), nativeMentionPlaceholder(node.attrs.kind)];
  },
  renderText: ({ node }) => nativeMentionToken(nativeMentionRef(node.attrs.kind, node.attrs.id)),
  addNodeView: () => ReactNodeViewRenderer(View),
  addProseMirrorPlugins() {
    nativeMentionsAvailable(); // Warm the session-scoped capability before the first @ keystroke.
    const onMenuStateChange = this.options.onMenuStateChange;
    const pluginKey = new PluginKey('nativeMentionSuggestion');
    let searchError: string | undefined;
    // While words follow one @: what the list was last asked for, the shortest words nothing fitted (nothing fits more of
    // them either), the names it showed, and the groups, read once.
    let asked: string | null = null, nothingFits: string | null = null, groupsRead: Promise<MentionGroup[] | null> | null = null;
    const names = new Set<string>();
    // Everything found for some words, when that is all there is: whether more words fit is then known without asking.
    let found: { words: string; labels: string[] } | null = null;
    // The lookups are numbered. One counts only until a later one was answered, or until all is forgotten.
    let lastAsked = 0, lastAnswered = 0;
    const forget = () => { asked = null; nothingFits = null; groupsRead = null; found = null; names.clear(); lastAnswered = lastAsked; };
    // Where the @ stands that all of this is about; null when it is gone.
    let place: number | null = null;
    // The @ whose list Escape closed, and its words: it stays closed until that @ is gone or another is written.
    let closed: { at: number | null; words: string } | null = null;
    const goesOn = (query: string) => {
      const words = query.toLowerCase();
      return asked !== null && (words.startsWith(asked) || asked.startsWith(words))
        && !(nothingFits !== null && words.startsWith(nothingFits)) && !isWrittenOut(words, names)
        && !(found && words.startsWith(found.words) && !found.labels.some(label => fitsMentionQuery(label, words)));
    };
    /** @here and @all, where the chat offers them for these words. */
    const channelLines = (words: string) => (this.options.surface === 'chat' ? broadcastMentionOptions(words, { directMessage: this.options.broadcasts === false }) : [])
      .map((broadcast): NativeProjection => ({ ref: nativeMentionRef('person', broadcast), state: 'available', label: '@' + broadcast, group: 'Channel', broadcast }));
    /** What fits, or null when the answer no longer counts. */
    const lookUp = async (query: string): Promise<NativeProjection[] | null> => {
      const turn = ++lastAsked;
      for (const { broadcast } of channelLines('')) names.add(broadcast!);
      const reading = this.options.surface === 'chat' ? (groupsRead ??= readMentionGroups()) : null;
      const [answer, groups] = await Promise.all([searchNativeReferences(query, this.options.spaceId?.()), reading]);
      if (turn <= lastAnswered) return null;
      lastAnswered = turn;
      if (reading && !groups && groupsRead === reading) groupsRead = null;
      const fitting = /\s/.test(query) ? answer.filter(item => fitsMentionQuery(item.label ?? '', query)) : answer;
      const items = inOrder(fitting, matchingMentionGroups(groups ?? [], query), query);
      const lines = channelLines(query);
      // Without the groups, nothing found does not mean that nothing fits.
      if (reading && !groups && items.length === 0 && lines.length === 0) throw new Error('Could not load references. Try typing again.');
      const whole = (!reading || groups !== null) && answer.every(item => answer.filter(other => other.group === item.group).length < SEARCH_LIMIT);
      if (whole && asked !== null) found = { words: query.toLowerCase(), labels: items.flatMap(item => [item.label ?? '', item.handle ?? '', item.description ?? '']) };
      for (const item of items) if (['People', 'Agents', 'Groups'].includes(item.group ?? '')) {
        for (const name of [item.handle ?? item.label, item.agent_handle]) if (name) names.add(name.toLowerCase());
      }
      return isWholeBroadcast(query) ? [...lines, ...items] : [...items, ...lines];
    };
    return [new Plugin({
      state: {
        init: () => null,
        apply: transaction => {
          if (closed && transaction.docChanged) {
            const at = closed.at === null ? null : transaction.mapping.mapResult(closed.at, 1);
            closed = at && { ...closed, at: at.deletedAfter ? null : at.pos };
          }
          if (place !== null && transaction.docChanged) {
            const at = transaction.mapping.mapResult(place, 1);
            place = at.deletedAfter ? null : at.pos;
          }
          return null;
        },
      },
    }), leavingComposedEscape(Suggestion<NativeProjection, NativeProjection>({
      editor: this.editor, pluginKey, char: '@',
      allowedPrefixes: [' ', '\n'], allowSpaces: false,
      findSuggestionMatch: config => {
        const match = matchWords(config);
        // Another @ starts afresh. The same words where the text was only put in again are the same @.
        if (!match || (match.range.from !== place && !(place === null && match.query.toLowerCase() === asked))) forget();
        place = match?.range.from ?? null;
        if (!match || !closed) return match;
        const words = match.query.toLowerCase();
        closed = place === closed.at || (closed.at === null && words === closed.words) ? { at: place, words } : null;
        return closed ? null : match;
      },
      allow: ({ state, range }) => nativeMentionsAvailable() && this.editor.isEditable
        && !this.editor.isActive('code') && !this.editor.isActive('codeBlock')
        && !this.editor.isActive('blockquote') && state.selection.empty
        && (words => !/\s/.test(words) || goesOn(words))(state.doc.textBetween(range.from + 1, range.to)),
      items: async ({ query, signal }) => {
        searchError = undefined;
        const words = asked = query.toLowerCase();
        let items: NativeProjection[] | null;
        try {
          items = await lookUp(query);
        } catch (error) {
          // It says so, and the next letter looks again: only an answer can say that nothing fits.
          if (!signal.aborted) searchError = error instanceof Error ? error.message : 'Could not load references';
          return channelLines(query);
        }
        if (!items) return channelLines(query);
        // After a space the list ends with the last thing that fits, also when more was typed meanwhile: Enter is the editor's again.
        if (/\s/.test(words) && items.length === 0 && asked?.startsWith(words)) {
          if (nothingFits === null || !words.startsWith(nothingFits)) nothingFits = words;
          if (!this.editor.isDestroyed) this.editor.view.dispatch(this.editor.state.tr);
        }
        return items;
      },
      command: ({ editor, range, props }) => {
        const written = props.broadcast ?? props.handle;
        if (written) {
          editor.chain().focus().insertContentAt(range, '@' + written + ' ').run();
          nothingFits = written + ' ';
          return;
        }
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
          items, command, words: query, loading, error: loading ? undefined : searchError,
          query: this.options.surface === 'chat' ? query : undefined, onTakesKeys: onMenuStateChange,
          // An error after a space, in the middle of a sentence perhaps: Enter is the editor's.
          letsKeysGo: !loading && !!searchError && /\s/.test(query),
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
            if (event.key === 'Escape') {
              event.stopPropagation();
              if (place !== null) closed = { at: place, words: pluginKey.getState(this.editor.state)?.query?.toLowerCase() ?? '' };
              forget();
              exitSuggestion(this.editor.view, pluginKey);
              return true;
            }
            return renderer?.ref?.onKeyDown(event) ?? event.key === 'Enter';
          },
          onExit: () => { onMenuStateChange?.(false); sizeObserver?.disconnect(); rowObserver?.disconnect(); popup[0]?.destroy(); renderer?.destroy(); },
        };
      },
    }))];
  },
});
