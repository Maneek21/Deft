'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { TableOfContents } from '@deft/doc-schema/nodes/table-of-contents';

export type TocHeading = { level: 1 | 2 | 3; label: string; pos: number; node: PmNode };
type IndexedHeading = TocHeading & { persistedOpen: boolean };
type TocFocusState = { pos: number; node: PmNode } | null;

const TOGGLE_CONTENT = '.deft-toggle-content, [data-type="detailsContent"]';
const TOGGLE_WRAP = '.deft-toggle, [data-type="details"]';
const TOGGLE_ANY = `${TOGGLE_WRAP}, ${TOGGLE_CONTENT}`;

const allHeadingsCache = new WeakMap<PmNode, readonly IndexedHeading[]>();
const visibleHeadingsCache = new WeakMap<PmNode, readonly TocHeading[]>();
const activeFocusCleanup = new WeakMap<EditorView, () => void>();
const tocFocusPluginKey = new PluginKey<TocFocusState>('tocFocus');

function headingLabel(node: PmNode): string {
  const parts: string[] = [];
  node.forEach((child) => {
    if (child.isText && child.text) parts.push(child.text);
    else if (child.type.name === 'hardBreak') parts.push(' ');
  });
  return parts.join('').replace(/\s+/g, ' ').trim() || 'Untitled';
}

function scanAllHeadings(doc: PmNode): readonly IndexedHeading[] {
  const cached = allHeadingsCache.get(doc);
  if (cached) return cached;
  const rows: IndexedHeading[] = [];
  let closedUntil = -1;
  doc.descendants((node, pos) => {
    if (node.type.name === 'details' && node.attrs.open !== true) { closedUntil = Math.max(closedUntil, pos + node.nodeSize); return true; }
    if (node.type.name === 'heading') {
      const level = node.attrs.level;
      if (level === 1 || level === 2 || level === 3) rows.push({ level, label: headingLabel(node), pos, node, persistedOpen: pos >= closedUntil });
      return false;
    }
    return !node.isTextblock;
  });
  const result = Object.freeze(rows);
  allHeadingsCache.set(doc, result);
  return result;
}

/** Extracts visible H1–H3 headings in document order, cached per immutable doc node. */
export function extractDocumentHeadings(doc: PmNode): readonly TocHeading[] {
  const cached = visibleHeadingsCache.get(doc);
  if (cached) return cached;
  const result = Object.freeze(scanAllHeadings(doc).filter((r) => r.persistedOpen).map(({ level, label, pos, node }) => ({ level, label, pos, node })));
  visibleHeadingsCache.set(doc, result);
  return result;
}

/** Returns true when a heading sits inside a hidden or locally collapsed toggle ancestor. */
export function isHeadingHiddenInDom(dom: HTMLElement, editorRoot: HTMLElement): boolean {
  for (let el: HTMLElement | null = dom; el && el !== editorRoot; el = el.parentElement) {
    if (el.hidden || el.hasAttribute('hidden')) return true;
    if (el.matches(TOGGLE_CONTENT)) {
      const toggle = el.closest<HTMLElement>(TOGGLE_WRAP);
      if (toggle && editorRoot.contains(toggle) && !toggle.classList.contains('deft-toggle-open')) return true;
    }
  }
  return false;
}

function activeView(editor: Editor): EditorView | null {
  if (editor.isDestroyed) return null;
  try { return editor.view.isDestroyed ? null : editor.view; } catch { return null; }
}

function safeNodeDom(view: EditorView, pos: number): HTMLElement | null {
  try { const dom = view.nodeDOM(pos); return dom instanceof HTMLElement && view.dom.contains(dom) ? dom : null; }
  catch { return null; }
}

function setFocusMeta(editor: Editor, view: EditorView, value: TocFocusState) {
  if (editor.isDestroyed || view.isDestroyed) return;
  const saved = !editor.isEditable
    ? [...view.dom.querySelectorAll<HTMLElement>(TOGGLE_WRAP)].map((el) => ({ el, open: el.classList.contains('deft-toggle-open') }))
    : null;
  view.dispatch(view.state.tr.setMeta(tocFocusPluginKey, value).setMeta('addToHistory', false));
  if (!saved || editor.isEditable || view.isDestroyed) return;
  for (const { el, open } of saved) {
    if (el.isConnected && el.classList.contains('deft-toggle-open') !== open) el.querySelector<HTMLButtonElement>(':scope > button')?.click();
  }
}

/** Live table-of-contents node view: reads headings from its own editor with zero document writes. */
export function TableOfContentsView({ node, editor }: NodeViewProps) {
  const [docSnapshot, setDocSnapshot] = useState<PmNode>(() => editor.state.doc);
  const [editable, setEditable] = useState(() => editor.isEditable);
  const [, setToggleRev] = useState(0);
  const docSnapshotRef = useRef<PmNode>(docSnapshot);
  const ownCleanupRef = useRef<(() => void) | null>(null);
  const pendingEnterRef = useRef<{ pos: number; node: PmNode } | null>(null);

  const scheduleOwnCleanup = useCallback(() => { if (ownCleanupRef.current) queueMicrotask(ownCleanupRef.current); }, []);
  useEffect(() => scheduleOwnCleanup, [scheduleOwnCleanup]);

  useEffect(() => {
    let active = true;
    const sync = () => {
      if (!active || editor.isDestroyed) return;
      const nextDoc = editor.state.doc;
      if (nextDoc !== docSnapshotRef.current) { docSnapshotRef.current = nextDoc; setDocSnapshot(nextDoc); }
      setEditable(editor.isEditable);
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    queueMicrotask(sync);
    return () => { active = false; editor.off('transaction', sync); editor.off('update', sync); };
  }, [editor]);

  useEffect(() => {
    const view = activeView(editor);
    if (!view || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver((mutations) => {
      if (mutations.some((m) => m.target instanceof Element && m.target.matches(TOGGLE_ANY))) setToggleRev((rev) => rev + 1);
    });
    observer.observe(view.dom, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    return () => observer.disconnect();
  }, [editor]);

  const onJump = useCallback((row: TocHeading, keyboard: boolean) => {
    if (editor.isDestroyed) return;
    const currentDoc = editor.state.doc;
    if (currentDoc !== docSnapshot || currentDoc.nodeAt(row.pos) !== row.node) {
      docSnapshotRef.current = currentDoc; setDocSnapshot(currentDoc); return;
    }
    const view = activeView(editor);
    const dom = view ? safeNodeDom(view, row.pos) : null;
    if (!view || !dom) return;
    if (isHeadingHiddenInDom(dom, view.dom)) { setToggleRev((rev) => rev + 1); return; }
    dom.scrollIntoView?.({ behavior: 'auto', block: 'center' });
    if (!keyboard) return;
    activeFocusCleanup.get(view)?.();
    const beforeDom = safeNodeDom(view, row.pos);
    if (!beforeDom || isHeadingHiddenInDom(beforeDom, view.dom)) { setToggleRev((r) => r + 1); return; }
    if (beforeDom.hasAttribute('tabindex')) { beforeDom.focus({ preventScroll: true }); return; }
    setFocusMeta(editor, view, { pos: row.pos, node: row.node });
    const target = safeNodeDom(view, row.pos);
    if (!target || isHeadingHiddenInDom(target, view.dom)) { setFocusMeta(editor, view, null); if (target) setToggleRev((r) => r + 1); return; }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      target.removeEventListener('blur', cleanup);
      if (activeFocusCleanup.get(view) === cleanup) activeFocusCleanup.delete(view);
      if (ownCleanupRef.current === cleanup) ownCleanupRef.current = null;
      setFocusMeta(editor, view, null);
    };
    activeFocusCleanup.set(view, cleanup);
    ownCleanupRef.current = cleanup;
    target.addEventListener('blur', cleanup, { once: true });
    target.focus({ preventScroll: true });
    if (view.dom.ownerDocument.activeElement !== target) cleanup();
  }, [docSnapshot, editor]);

  const view = activeView(editor);
  const rows = scanAllHeadings(docSnapshot).filter((row) => {
    const dom = view && editor.state.doc === docSnapshot ? safeNodeDom(view, row.pos) : null;
    return dom ? !isHeadingHiddenInDom(dom, view!.dom) : row.persistedOpen;
  });
  const blockId = typeof node.attrs.id === 'string' && node.attrs.id ? node.attrs.id : undefined;

  return (
    <NodeViewWrapper data-id={blockId} data-table-of-contents="" contentEditable={false} className="min-w-0 max-w-full select-none">
      <nav data-toc-nav="" aria-label="Contents" className="my-3.5 min-w-0 rounded-[8px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3 [font-family:var(--font-sans)] print:bg-[var(--surface)]">
        <div className="mb-1 text-[13px] font-semibold leading-5 text-[var(--on-surface)]">Contents</div>
        {rows.length === 0 ? (
          <p className="m-0! text-[13px] leading-5 text-[var(--on-surface-variant)]">{editable ? 'Add a heading to start your contents.' : 'No headings yet.'}</p>
        ) : (
          <ol className="list-none! [&&]:m-0! [&&]:p-0!">
            {rows.map((row) => (
              <li key={row.pos} className="[&&]:my-0! [&&]:p-0!">
                <button
                  type="button"
                  onClick={(event) => {
                    pendingEnterRef.current = null;
                    onJump(row, event.detail === 0);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
                      pendingEnterRef.current = null;
                      return;
                    }
                    if (!event.repeat) {
                      pendingEnterRef.current = { pos: row.pos, node: row.node };
                    }
                  }}
                  onKeyUp={(event) => {
                    if (event.key !== 'Enter') return;
                    const pending = pendingEnterRef.current;
                    pendingEnterRef.current = null;
                    if (
                      pending &&
                      pending.pos === row.pos &&
                      pending.node === row.node &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      onJump(row, true);
                    }
                  }}
                  onBlur={() => {
                    pendingEnterRef.current = null;
                  }}
                  style={{ paddingLeft: `${(row.level - 1) * 16}px` }}
                  className="group flex min-h-[32px] w-full min-w-0 cursor-pointer items-center rounded-[var(--radius-sm)] py-1.5 text-left text-[14px] leading-5 text-[var(--primary)] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary-container)] max-[720px]:min-h-[44px] pointer-coarse:min-h-[44px]"
                >
                  <span className="min-w-0 underline-offset-2 [overflow-wrap:anywhere] group-hover:underline">{row.label}</span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </nav>
    </NodeViewWrapper>
  );
}

/** TableOfContents with the live view above; preserves name, attributes, block ID and HTML serialization. */
export const TableOfContentsWithView = TableOfContents.extend({
  addProseMirrorPlugins() {
    return [new Plugin<TocFocusState>({
      key: tocFocusPluginKey,
      state: {
        init: () => null,
        apply(tr, value) {
          const meta = tr.getMeta(tocFocusPluginKey) as TocFocusState | undefined;
          if (meta !== undefined) return meta;
          if (!value || !tr.docChanged) return value;
          const mapped = tr.mapping.mapResult(value.pos);
          return mapped.deleted || tr.doc.nodeAt(mapped.pos) !== value.node ? null : { pos: mapped.pos, node: value.node };
        },
      },
      props: {
        decorations(state) {
          const focus = tocFocusPluginKey.getState(state);
          if (!focus || state.doc.nodeAt(focus.pos) !== focus.node) return null;
          return DecorationSet.create(state.doc, [Decoration.node(focus.pos, focus.pos + focus.node.nodeSize, { tabindex: '-1' })]);
        },
      },
    })];
  },
  addNodeView() {
    const render = ReactNodeViewRenderer(TableOfContentsView, {
      stopEvent: ({ event }) => event.target instanceof Element && Boolean(event.target.closest('[data-toc-nav] button')) && !event.type.startsWith('drag') && event.type !== 'drop',
    });
    return (props) => ((props.editor as { contentComponent?: unknown }).contentComponent ? render(props) : undefined as never);
  },
});
