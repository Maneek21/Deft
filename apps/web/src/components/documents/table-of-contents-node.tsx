'use client';

import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { TableOfContents } from '@deft/doc-schema/nodes/table-of-contents';

export type TocHeading = {
  level: 1 | 2 | 3;
  label: string;
  pos: number;
  node: PmNode;
};

const headingCache = new WeakMap<PmNode, readonly TocHeading[]>();

function headingLabel(node: PmNode): string {
  const parts: string[] = [];
  node.forEach((child) => {
    if (child.isText && child.text) parts.push(child.text);
    else if (child.type.name === 'hardBreak') parts.push(' ');
  });
  const collapsed = parts.join('').replace(/\s+/g, ' ').trim();
  return collapsed || 'Untitled';
}

/** Extracts visible H1–H3 headings in document order, cached per immutable doc node. */
export function extractDocumentHeadings(doc: PmNode): readonly TocHeading[] {
  const cached = headingCache.get(doc);
  if (cached) return cached;
  const rows: TocHeading[] = [];
  doc.descendants((node, pos) => {
    // Skip closed toggles without opening them (opening persists a document change).
    if (node.type.name === 'details' && node.attrs.open !== true) return false;
    if (node.type.name === 'heading') {
      const level = node.attrs.level;
      if (level === 1 || level === 2 || level === 3) {
        rows.push({ level, label: headingLabel(node), pos, node });
      }
      return false;
    }
    return !node.isTextblock;
  });
  const result = Object.freeze(rows);
  headingCache.set(doc, result);
  return result;
}

/** Live table-of-contents node view: reads headings from its own editor with zero document writes. */
export function TableOfContentsView({ node, editor }: NodeViewProps) {
  const [docSnapshot, setDocSnapshot] = useState<PmNode>(() => editor.state.doc);
  const [editable, setEditable] = useState(() => editor.isEditable);
  const docSnapshotRef = useRef<PmNode>(docSnapshot);
  const cleanupFocusRef = useRef<(() => void) | null>(null);

  const clearTempFocus = useCallback(() => {
    cleanupFocusRef.current?.();
    cleanupFocusRef.current = null;
  }, []);

  useEffect(() => clearTempFocus, [clearTempFocus]);

  useEffect(() => {
    let active = true;
    const sync = () => {
      if (!active || editor.isDestroyed) return;
      const nextDoc = editor.state.doc;
      if (nextDoc !== docSnapshotRef.current) {
        docSnapshotRef.current = nextDoc;
        setDocSnapshot(nextDoc);
      }
      setEditable(editor.isEditable);
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    queueMicrotask(sync);
    return () => {
      active = false;
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor]);

  const onJump = useCallback((row: TocHeading, event: MouseEvent<HTMLButtonElement>) => {
    if (editor.isDestroyed) return;
    const currentDoc = editor.state.doc;
    if (currentDoc !== docSnapshot || currentDoc.nodeAt(row.pos) !== row.node) {
      docSnapshotRef.current = currentDoc;
      setDocSnapshot(currentDoc);
      return;
    }
    let view: EditorView;
    try {
      view = editor.view;
    } catch {
      return;
    }
    if (view.isDestroyed) return;
    const dom = view.nodeDOM(row.pos);
    if (!(dom instanceof HTMLElement) || !view.dom.contains(dom)) return;
    dom.scrollIntoView?.({ behavior: 'auto', block: 'center' });
    if (event.detail === 0) {
      clearTempFocus();
      if (!dom.hasAttribute('tabindex') && dom.tabIndex < 0) {
        dom.setAttribute('tabindex', '-1');
        const restore = () => {
          dom.removeEventListener('blur', restore);
          if (dom.getAttribute('tabindex') === '-1') dom.removeAttribute('tabindex');
          if (cleanupFocusRef.current === restore) cleanupFocusRef.current = null;
        };
        dom.addEventListener('blur', restore, { once: true });
        cleanupFocusRef.current = restore;
      }
      dom.focus({ preventScroll: true });
    }
  }, [clearTempFocus, docSnapshot, editor]);

  const rows = extractDocumentHeadings(docSnapshot);
  const blockId = typeof node.attrs.id === 'string' && node.attrs.id ? node.attrs.id : undefined;

  return (
    <NodeViewWrapper
      data-id={blockId}
      data-table-of-contents=""
      contentEditable={false}
      className="min-w-0 max-w-full select-none"
    >
      <nav
        data-toc-nav=""
        aria-label="Contents"
        className="my-3.5 min-w-0 rounded-[var(--radius-md)] border border-[var(--outline-variant)] bg-[var(--surface-container-low)] p-3 [font-family:var(--font-sans)] print:bg-[var(--surface)]"
      >
        <div className="mb-1 text-[13px] font-semibold leading-5 text-[var(--on-surface)]">
          Contents
        </div>
        {rows.length === 0 ? (
          <p className="m-0! text-[13px] leading-5 text-[var(--on-surface-variant)]">
            {editable ? 'Add a heading to start your contents.' : 'No headings yet.'}
          </p>
        ) : (
          <ol className="list-none! [&&]:m-0! [&&]:p-0!">
            {rows.map((row) => (
              <li key={row.pos} className="[&&]:my-0! [&&]:p-0!">
                <button
                  type="button"
                  onClick={(event) => onJump(row, event)}
                  style={{ paddingLeft: `${(row.level - 1) * 16}px` }}
                  className="group flex min-h-[32px] w-full min-w-0 cursor-pointer items-center rounded-[var(--radius-sm)] py-1.5 text-left text-[14px] leading-5 text-[var(--primary)] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary-container)] max-[720px]:min-h-[44px] pointer-coarse:min-h-[44px]"
                >
                  <span className="min-w-0 underline-offset-2 [overflow-wrap:anywhere] group-hover:underline">
                    {row.label}
                  </span>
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
  addNodeView() {
    const render = ReactNodeViewRenderer(TableOfContentsView, {
      stopEvent: ({ event }) => event.target instanceof Element
        && Boolean(event.target.closest('[data-toc-nav]'))
        && !event.type.startsWith('drag') && event.type !== 'drop',
    });
    return (props) => ((props.editor as { contentComponent?: unknown }).contentComponent ? render(props) : undefined as never);
  },
});
