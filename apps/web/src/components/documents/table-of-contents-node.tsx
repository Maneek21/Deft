'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { TableOfContents } from '@deft/doc-schema/nodes/table-of-contents';

export type TocHeading = { level: 1 | 2 | 3; label: string; pos: number; node: PmNode };
type IndexedHeading = TocHeading & { persistedOpen: boolean };
type TocRow = IndexedHeading & { key: string; uniqueId: string | null };
type PendingEnter = { key: string; uniqueId: string | null; pos: number; node: PmNode };
type TocFocusState = { pos: number; node: PmNode } | null;

const TOGGLE_CONTENT = '.deft-toggle-content, [data-type="detailsContent"]';
const TOGGLE_WRAP = '.deft-toggle, [data-type="details"]';
const TOGGLE_ANY = `${TOGGLE_WRAP}, ${TOGGLE_CONTENT}`;
const TOC_SYNC_DEBOUNCE_MS = 150;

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

function headingBlockId(node: PmNode): string | null {
  const raw = node.attrs.id;
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Returns false when every step is an inline-only edit inside a non-heading textblock. */
export function transactionCouldAffectHeadings(transaction: Transaction): boolean {
  if (!transaction.docChanged || transaction.steps.length === 0) {
    return false;
  }
  for (let i = 0; i < transaction.steps.length; i += 1) {
    const step = transaction.steps[i];
    const docBefore = transaction.docs[i];
    if (!(step instanceof ReplaceStep) || !docBefore) {
      return true;
    }
    if (step.slice.openStart !== 0 || step.slice.openEnd !== 0) {
      return true;
    }
    let allInline = true;
    step.slice.content.forEach((child: PmNode) => {
      if (!child.isInline) {
        allInline = false;
      }
    });
    if (!allInline) {
      return true;
    }
    if (step.from < 0 || step.to > docBefore.content.size) {
      return true;
    }
    const $from = docBefore.resolve(step.from);
    const $to = docBefore.resolve(step.to);
    if (!$from.sameParent($to)) {
      return true;
    }
    if (!$from.parent.isTextblock) {
      return true;
    }
    if ($from.parent.type.name === 'heading') {
      return true;
    }
  }
  return false;
}

/** Returns true when any transaction in a root + appended batch could affect headings. */
export function transactionsCouldAffectHeadings(
  transaction: Transaction,
  appendedTransactions?: readonly Transaction[],
): boolean {
  if (transactionCouldAffectHeadings(transaction)) {
    return true;
  }
  if (!appendedTransactions || appendedTransactions.length === 0) {
    return false;
  }
  for (let i = 0; i < appendedTransactions.length; i += 1) {
    if (transactionCouldAffectHeadings(appendedTransactions[i]!)) {
      return true;
    }
  }
  return false;
}

function scanVisibleHeadings(editor: Editor): readonly IndexedHeading[] {
  if (editor.isDestroyed) {
    return [];
  }
  const doc = editor.state.doc;
  const view = activeView(editor);
  return scanAllHeadings(doc).filter((row) => {
    const dom = view && view.state.doc === doc ? safeNodeDom(view, row.pos) : null;
    return dom ? !isHeadingHiddenInDom(dom, view!.dom) : row.persistedOpen;
  });
}

function computeVisibleRows(editor: Editor): readonly TocRow[] {
  const visible = scanVisibleHeadings(editor);
  const idCounts = new Map<string, number>();
  for (const row of visible) {
    const blockId = headingBlockId(row.node);
    if (blockId !== null) {
      idCounts.set(blockId, (idCounts.get(blockId) ?? 0) + 1);
    }
  }
  return visible.map((row) => {
    const blockId = headingBlockId(row.node);
    const uniqueId = blockId !== null && idCounts.get(blockId) === 1 ? blockId : null;
    const key = uniqueId !== null ? `id:${uniqueId}` : `pos:${row.pos}`;
    return { ...row, key, uniqueId };
  });
}

function rowsEqual(prev: readonly TocRow[], next: readonly TocRow[]): boolean {
  if (prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.key !== b.key || a.uniqueId !== b.uniqueId || a.level !== b.level || a.label !== b.label) {
      return false;
    }
    if (a.uniqueId === null && a.node !== b.node) {
      return false;
    }
  }
  return true;
}

/** The entry of the same heading in a later list: by its id, else by its node, else the one edited in its place. */
function entryAfterwards(row: TocRow, before: readonly TocRow[], after: readonly TocRow[]): TocRow | undefined {
  const sameNode = after.filter((other) => other.node === row.node);
  return after.find((other) => row.uniqueId !== null && other.uniqueId === row.uniqueId)
    ?? (sameNode.length === 1 ? sameNode[0] : undefined)
    ?? after.find((other) => other.key === row.key && headingBlockId(other.node) === headingBlockId(row.node)
      && !before.some((old) => old.node === other.node));
}

function resolveLiveHeading(editor: Editor, row: TocRow): IndexedHeading | null {
  const visible = scanVisibleHeadings(editor);
  if (row.uniqueId !== null) {
    let match: IndexedHeading | null = null;
    for (const candidate of visible) {
      if (headingBlockId(candidate.node) === row.uniqueId) {
        if (match !== null) {
          return null;
        }
        match = candidate;
      }
    }
    return match;
  }
  const currentDoc = editor.state.doc;
  if (row.pos >= 0 && row.pos < currentDoc.content.size && currentDoc.nodeAt(row.pos) === row.node) {
    const exact = visible.find((candidate) => candidate.pos === row.pos && candidate.node === row.node);
    return exact ?? null;
  }
  let match: IndexedHeading | null = null;
  for (const candidate of visible) {
    if (candidate.node === row.node) {
      if (match !== null) {
        return null;
      }
      match = candidate;
    }
  }
  return match;
}

/** Live table-of-contents node view: reads headings from its own editor with zero document writes. */
export function TableOfContentsView({ node, editor }: NodeViewProps) {
  const [rows, setRows] = useState<readonly TocRow[]>(() => computeVisibleRows(editor));
  const [editable, setEditable] = useState(() => editor.isEditable);
  const rowsRef = useRef<readonly TocRow[]>(rows);
  const drawnRowsRef = useRef<readonly TocRow[]>(rows);
  const navRef = useRef<HTMLElement | null>(null);
  const buttonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  /** Where the keyboard focus goes with the next render, and the entry that has it now. */
  const pendingFocusRef = useRef<{ from: Element; key: string | null } | null>(null);
  const ownCleanupRef = useRef<(() => void) | null>(null);
  const pendingEnterRef = useRef<PendingEnter | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSyncTimer = useCallback(() => {
    if (syncTimerRef.current !== null) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, []);

  const refreshRowsNow = useCallback((force = false) => {
    clearSyncTimer();
    if (editor.isDestroyed) {
      return;
    }
    const next = computeVisibleRows(editor);
    if (!force && rowsEqual(rowsRef.current, next)) {
      return;
    }
    // The keyboard focus stays with its heading. When that heading disappears it goes to the nearest entry that stays:
    // the next one, else the one before it, else the list itself.
    const drawn = drawnRowsRef.current;
    const active = navRef.current?.ownerDocument.activeElement ?? null;
    const at = drawn.findIndex((row) => active !== null && buttonRefs.current.get(row.key) === active);
    pendingFocusRef.current = null;
    if (active && at >= 0) {
      let nearest: TocRow | undefined;
      for (const row of [...drawn.slice(at), ...drawn.slice(0, at).reverse()]) {
        nearest ??= entryAfterwards(row, drawn, next);
      }
      if (nearest?.key !== drawn[at]!.key) pendingFocusRef.current = { from: active, key: nearest?.key ?? null };
    }
    rowsRef.current = next;
    setRows(next);
  }, [clearSyncTimer, editor]);

  useLayoutEffect(() => {
    drawnRowsRef.current = rows;
    const target = pendingFocusRef.current;
    const nav = navRef.current;
    if (!target || !nav || rows !== rowsRef.current) {
      return;
    }
    pendingFocusRef.current = null;
    const active = nav.ownerDocument.activeElement;
    if (active && active !== nav.ownerDocument.body && active !== target.from) {
      return;
    }
    if (target.key !== null) {
      buttonRefs.current.get(target.key)?.focus({ preventScroll: true });
      return;
    }
    // Only for as long as it has the focus, so that a click on the list still selects it in the editor.
    const release = () => nav.removeAttribute('tabindex');
    nav.tabIndex = -1;
    nav.addEventListener('blur', release, { once: true });
    nav.focus({ preventScroll: true });
    if (nav.ownerDocument.activeElement !== nav) release();
  }, [rows]);

  const scheduleOwnCleanup = useCallback(() => {
    if (ownCleanupRef.current) {
      queueMicrotask(ownCleanupRef.current);
    }
  }, []);
  useEffect(() => scheduleOwnCleanup, [scheduleOwnCleanup]);

  useEffect(() => {
    let active = true;
    const syncNow = () => {
      if (!active || editor.isDestroyed) {
        return;
      }
      setEditable(editor.isEditable);
      refreshRowsNow();
    };
    const onTransaction = ({
      transaction,
      appendedTransactions,
    }: {
      transaction: Transaction;
      appendedTransactions?: readonly Transaction[];
    }) => {
      if (!active || editor.isDestroyed) {
        return;
      }
      setEditable(editor.isEditable);
      if (!transactionsCouldAffectHeadings(transaction, appendedTransactions)) {
        return;
      }
      clearSyncTimer();
      syncTimerRef.current = setTimeout(() => {
        syncTimerRef.current = null;
        if (!active || editor.isDestroyed) {
          return;
        }
        refreshRowsNow();
      }, TOC_SYNC_DEBOUNCE_MS);
    };
    editor.on('transaction', onTransaction);
    editor.on('destroy', clearSyncTimer);
    queueMicrotask(syncNow);
    return () => {
      active = false;
      clearSyncTimer();
      editor.off('transaction', onTransaction);
      editor.off('destroy', clearSyncTimer);
    };
  }, [clearSyncTimer, editor, refreshRowsNow]);

  useEffect(() => {
    const view = activeView(editor);
    if (!view || typeof MutationObserver === 'undefined') {
      return;
    }
    const observer = new MutationObserver((mutations) => {
      const toggled = mutations.some(
        (mutation) => mutation.target instanceof Element && mutation.target.matches(TOGGLE_ANY),
      );
      if (toggled) {
        refreshRowsNow();
      }
    });
    observer.observe(view.dom, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    return () => {
      observer.disconnect();
    };
  }, [editor, refreshRowsNow]);

  const onJump = useCallback((row: TocRow, keyboard: boolean) => {
    if (editor.isDestroyed) {
      return;
    }
    const liveRow = resolveLiveHeading(editor, row);
    if (!liveRow) {
      refreshRowsNow(true);
      return;
    }
    const view = activeView(editor);
    const dom = view ? safeNodeDom(view, liveRow.pos) : null;
    if (!view || !dom) {
      return;
    }
    if (isHeadingHiddenInDom(dom, view.dom)) {
      refreshRowsNow(true);
      return;
    }
    dom.scrollIntoView?.({ behavior: 'auto', block: 'center' });
    if (!keyboard) {
      return;
    }
    activeFocusCleanup.get(view)?.();
    const beforeDom = safeNodeDom(view, liveRow.pos);
    if (!beforeDom || isHeadingHiddenInDom(beforeDom, view.dom)) {
      refreshRowsNow(true);
      return;
    }
    if (beforeDom.hasAttribute('tabindex')) {
      beforeDom.focus({ preventScroll: true });
      return;
    }
    setFocusMeta(editor, view, { pos: liveRow.pos, node: liveRow.node });
    const target = safeNodeDom(view, liveRow.pos);
    if (!target || isHeadingHiddenInDom(target, view.dom)) {
      setFocusMeta(editor, view, null);
      if (target) {
        refreshRowsNow(true);
      }
      return;
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      target.removeEventListener('blur', cleanup);
      if (activeFocusCleanup.get(view) === cleanup) {
        activeFocusCleanup.delete(view);
      }
      if (ownCleanupRef.current === cleanup) {
        ownCleanupRef.current = null;
      }
      setFocusMeta(editor, view, null);
    };
    activeFocusCleanup.set(view, cleanup);
    ownCleanupRef.current = cleanup;
    target.addEventListener('blur', cleanup, { once: true });
    target.focus({ preventScroll: true });
    if (view.dom.ownerDocument.activeElement !== target) {
      cleanup();
    }
  }, [editor, refreshRowsNow]);

  const blockId = typeof node.attrs.id === 'string' && node.attrs.id ? node.attrs.id : undefined;

  return (
    <NodeViewWrapper data-id={blockId} data-table-of-contents="" contentEditable={false} className="min-w-0 max-w-full select-none">
      <nav
        ref={navRef}
        data-toc-nav=""
        aria-label="Contents"
        className="my-3.5 min-w-0 rounded-[8px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3 [font-family:var(--font-sans)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary-container)] print:bg-[var(--surface)]"
      >
        <div className="mb-1 text-[13px] font-semibold leading-5 text-[var(--on-surface)]">Contents</div>
        {rows.length === 0 ? (
          <p className="m-0! text-[13px] leading-5 text-[var(--on-surface-variant)]">{editable ? 'Add a heading to start your contents.' : 'No headings yet.'}</p>
        ) : (
          <ol className="list-none! [&&]:m-0! [&&]:p-0!">
            {rows.map((row) => (
              <li key={row.key} className="[&&]:my-0! [&&]:p-0!">
                <button
                  ref={(el) => {
                    if (el) buttonRefs.current.set(row.key, el);
                    else buttonRefs.current.delete(row.key);
                  }}
                  type="button"
                  onClick={(event) => {
                    pendingEnterRef.current = null;
                    onJump(row, event.detail === 0);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing) {
                      return;
                    }
                    event.preventDefault();
                    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
                      pendingEnterRef.current = null;
                      return;
                    }
                    if (!event.repeat) {
                      pendingEnterRef.current = {
                        key: row.key,
                        uniqueId: row.uniqueId,
                        pos: row.pos,
                        node: row.node,
                      };
                    }
                  }}
                  onKeyUp={(event) => {
                    if (event.key !== 'Enter') {
                      return;
                    }
                    const pending = pendingEnterRef.current;
                    pendingEnterRef.current = null;
                    const matchesPending = pending !== null
                      && pending.key === row.key
                      && (pending.uniqueId !== null
                        ? pending.uniqueId === row.uniqueId
                        : pending.pos === row.pos && pending.node === row.node);
                    if (
                      matchesPending &&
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
