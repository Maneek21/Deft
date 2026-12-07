'use client';

// `[[` inline document linking & sub-page creation in the document editor.
//
// Inserts standard TipTap `Link` marks (`/d/<id>`), never `nativeMention` nodes
// (keeping `@` body mentions untouched behind DEFT_NATIVE_MENTIONS_ENABLED).

import { Extension, type Editor, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { ReactRenderer } from '@tiptap/react';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';
import tippy, { type Instance as TippyInstance } from 'tippy.js';
import type * as Y from 'yjs';
import { api } from '@/lib/api';
import { encodeAnchor, resolveAnchor } from '@/lib/comment-anchors';
import { paletteDocuments } from '@/lib/palette-documents';
import { WikiLinkPopup, type WikiLinkPopupProps, type WikiLinkPopupRef } from '@/components/editor/wiki-link-popup';
import {
  buildWikiLinkItems,
  parseRecentDocuments,
  resolveWikiLinkPopupState,
  wikiLinkContent,
  type WikiLinkItem,
} from './wiki-link';

export type WikiLinkOptions = {
  documentId: string;
  ydoc: Y.Doc | null;
  onNotice?: (text: string) => void;
  onSubpageCreated?: (createdDocumentId: string) => void;
};

const WIKI_LINK_PLUGIN_KEY = new PluginKey('docLinkSuggestion');

async function createSubpage(parentDocumentId: string, title: string): Promise<
  | { ok: true; id: string; title: string }
  | { ok: false; message: string }
> {
  try {
    const res = await api.post('/api/documents', {
      parent_document_id: parentDocumentId,
      title,
    });
    const body = await res.json().catch(() => null) as {
      document?: { id?: unknown; title?: unknown };
      error?: unknown;
    } | null;
    if (!res.ok) {
      const msg = typeof body?.error === 'string' && body.error.trim()
        ? body.error
        : 'Could not create sub-page.';
      return { ok: false, message: msg };
    }
    const id = typeof body?.document?.id === 'string' ? body.document.id : '';
    if (!id) return { ok: false, message: 'Could not create sub-page.' };
    const createdTitle = typeof body?.document?.title === 'string' && body.document.title.trim()
      ? body.document.title.trim()
      : title;
    return { ok: true, id, title: createdTitle };
  } catch {
    return { ok: false, message: 'Could not reach the server to create the sub-page.' };
  }
}

/**
 * Inserts a sub-page link after the async create finishes, preserving the
 * original `[[query` range as Yjs relative positions (lib/comment-anchors.ts)
 * so concurrent edits and Yjs block replacements never misplace the link.
 * Never falls back to overwriting an unrelated selection if the trigger was
 * deleted while the request was in flight.
 */
async function createAndInsertSubpage(
  editor: Editor,
  ydoc: Y.Doc,
  initialRange: Range,
  parentDocumentId: string,
  title: string,
  onNotice?: (text: string) => void,
  onSubpageCreated?: (id: string) => void,
  onStateChange?: (creating: boolean) => void,
): Promise<void> {
  let anchor: { from: string; to: string };
  try {
    anchor = encodeAnchor(ydoc, initialRange.from, initialRange.to, editor.state);
  } catch {
    onNotice?.('Could not locate the link position in this document.');
    return;
  }
  onStateChange?.(true);
  try {
    const outcome = await createSubpage(parentDocumentId, title);
    if (!outcome.ok) {
      onNotice?.(outcome.message);
      return;
    }
    onSubpageCreated?.(outcome.id);
    if (editor.isDestroyed || !editor.isEditable) return;
    const resolved = resolveAnchor(ydoc, anchor, editor.state);
    const sliceText = resolved
      ? editor.state.doc.textBetween(resolved.from, resolved.to, '\n')
      : '';
    if (!resolved || !sliceText.startsWith('[[') || sliceText.includes('\n')) {
      onNotice?.(`Sub-page “${outcome.title}” was created, but the [[ trigger was removed before the link could be inserted.`);
      return;
    }
    const content = wikiLinkContent(outcome.title, `/d/${encodeURIComponent(outcome.id)}`);
    const keepCursor = editor.isFocused
      && editor.state.selection.from >= resolved.from
      && editor.state.selection.to <= resolved.to;
    editor.commands.insertContentAt({ from: resolved.from, to: resolved.to }, content, {
      updateSelection: keepCursor,
    });
    if (keepCursor) {
      editor.commands.focus();
    }
  } finally {
    onStateChange?.(false);
  }
}

export const WikiLink = Extension.create<WikiLinkOptions>({
  name: 'wikiLink',

  addOptions() {
    return {
      documentId: '',
      ydoc: null,
      onNotice: undefined,
      onSubpageCreated: undefined,
    };
  },

  addProseMirrorPlugins() {
    const documentId = this.options.documentId;
    const ydoc = this.options.ydoc;
    if (!documentId || !ydoc) return [];
    let searchRequestId = 0;
    let settledRequestId = 0;
    let latestQuery = '';
    let searchError: string | undefined;
    let creating = false;
    let activeRenderer: ReactRenderer<WikiLinkPopupRef, WikiLinkPopupProps> | null = null;
    let lastProps: SuggestionProps<WikiLinkItem, WikiLinkItem> | null = null;

    const refreshPopup = (hintLoading: boolean) => {
      if (!activeRenderer || !lastProps) return;
      const canCreateSubpage = this.editor.isEditable;
      const state = resolveWikiLinkPopupState({
        suggestionLoading: lastProps.loading,
        hintLoading,
        hasPendingRequest: settledRequestId < searchRequestId,
        query: lastProps.query,
        items: lastProps.items,
        currentDocumentId: documentId,
        canCreateSubpage,
      });
      activeRenderer.updateProps({
        items: state.items,
        query: lastProps.query,
        command: lastProps.command,
        loading: state.loading,
        creating,
        canCreateSubpage,
        error: state.loading ? undefined : searchError,
      });
    };

    return [
      Suggestion<WikiLinkItem, WikiLinkItem>({
        editor: this.editor,
        pluginKey: WIKI_LINK_PLUGIN_KEY,
        char: '[[',
        allowSpaces: true,
        allowedPrefixes: null,
        allow: ({ editor, state, range }) => {
          if (!editor.isEditable || !state.selection.empty) return false;
          if (editor.isActive('code') || editor.isActive('codeBlock') || editor.isActive('link')) return false;
          const typed = state.doc.textBetween(range.from + 2, range.to, '\n');
          // Typing `]` closes the picker cleanly instead of getting stuck open.
          return !typed.includes(']') && !typed.includes('\n');
        },
        items: async ({ query }) => {
          const reqId = ++searchRequestId;
          latestQuery = query;
          searchError = undefined;
          const trimmed = query.trim();
          try {
            const res = trimmed
              ? await api.get(`/api/search?q=${encodeURIComponent(trimmed)}`)
              : await api.get('/api/documents/recent');
            if (!res.ok) throw new Error('Could not load documents');
            const data = await res.json();
            if (reqId !== searchRequestId) {
              return buildWikiLinkItems({
                docs: [],
                query: latestQuery,
                currentDocumentId: documentId,
                canCreateSubpage: this.editor.isEditable,
              });
            }
            settledRequestId = reqId;
            const docs = trimmed ? paletteDocuments(data, 8) : parseRecentDocuments(data, 8);
            return buildWikiLinkItems({
              docs,
              query,
              currentDocumentId: documentId,
              canCreateSubpage: this.editor.isEditable,
            });
          } catch {
            if (reqId === searchRequestId) {
              settledRequestId = reqId;
              searchError = 'Could not load documents.';
            }
            return buildWikiLinkItems({
              docs: [],
              query: latestQuery,
              currentDocumentId: documentId,
              canCreateSubpage: this.editor.isEditable,
            });
          }
        },
        command: ({ editor, range, props }) => {
          if (props.kind === 'doc') {
            editor.chain().focus().insertContentAt(range, wikiLinkContent(props.title, props.href)).run();
            return;
          }
          if (creating) return;
          void createAndInsertSubpage(
            editor,
            ydoc,
            range,
            documentId,
            props.title,
            this.options.onNotice,
            this.options.onSubpageCreated,
            (nextCreating) => {
              creating = nextCreating;
              refreshPopup(false);
            },
          );
        },
        render: () => {
          let popup: TippyInstance[] = [];
          let sizeObserver: ResizeObserver | null = null;

          const ensureMounted = (props: SuggestionProps<WikiLinkItem, WikiLinkItem>, hintLoading: boolean) => {
            lastProps = props;
            const canCreateSubpage = this.editor.isEditable;
            const state = resolveWikiLinkPopupState({
              suggestionLoading: props.loading,
              hintLoading,
              hasPendingRequest: settledRequestId < searchRequestId,
              query: props.query,
              items: props.items,
              currentDocumentId: documentId,
              canCreateSubpage,
            });
            if (!activeRenderer) {
              activeRenderer = new ReactRenderer<WikiLinkPopupRef, WikiLinkPopupProps>(WikiLinkPopup, {
                editor: props.editor,
                props: {
                  items: state.items,
                  query: props.query,
                  command: props.command,
                  loading: state.loading,
                  creating,
                  canCreateSubpage,
                  error: state.loading ? undefined : searchError,
                },
              });
              if (props.clientRect) {
                popup = tippy('body', {
                  getReferenceClientRect: props.clientRect as () => DOMRect,
                  appendTo: () => document.body,
                  content: activeRenderer.element,
                  interactive: true,
                  showOnCreate: true,
                  trigger: 'manual',
                  placement: 'bottom-start',
                  offset: [0, 6],
                  animation: false,
                  arrow: false,
                  popperOptions: {
                    strategy: 'fixed',
                    modifiers: [
                      { name: 'preventOverflow', options: { padding: 12 } },
                      { name: 'flip', options: { padding: 12 } },
                    ],
                  },
                });
              }
              sizeObserver = new ResizeObserver(() => {
                void popup[0]?.popperInstance?.update();
              });
              sizeObserver.observe(activeRenderer.element);
              return;
            }
            refreshPopup(hintLoading);
            if (props.clientRect) {
              popup[0]?.setProps({ getReferenceClientRect: props.clientRect as () => DOMRect });
            }
          };

          return {
            onBeforeStart: (props) => ensureMounted(props, true),
            onStart: (props) => ensureMounted(props, props.loading),
            onBeforeUpdate: (props) => ensureMounted(props, true),
            onUpdate: (props) => ensureMounted(props, props.loading),
            onKeyDown: ({ event }) => {
              if (event.key === 'Escape') {
                exitSuggestion(this.editor.view, WIKI_LINK_PLUGIN_KEY);
                return true;
              }
              return activeRenderer?.ref?.onKeyDown(event) ?? false;
            },
            onExit: () => {
              settledRequestId = searchRequestId;
              sizeObserver?.disconnect();
              sizeObserver = null;
              popup[0]?.destroy();
              popup = [];
              activeRenderer?.destroy();
              activeRenderer = null;
              lastProps = null;
            },
          };
        },
      }),
    ];
  },
});
