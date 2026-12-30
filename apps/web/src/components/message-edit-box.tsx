'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { EditorContent, useEditor } from '@tiptap/react';
import { newlineInCode } from '@tiptap/pm/commands';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import Link from '@tiptap/extension-link';
import { StarterKitWithOwnClasses, withOwnLinkClass } from '@deft/doc-schema/own-classes';
import { NativeMention } from '@/lib/editor/native-mention-extension';
import { isComposingKey } from '@/lib/composing-key';
import { useIsMac } from '@/lib/editor/shortcut-hint';

type EditBoxKeyView = {
  state: EditorState;
  dispatch: (tr: Transaction) => void;
};

type EditBoxKeyEvent = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'keyCode' | 'preventDefault' | 'stopPropagation'>;

/** True when the current selection sits inside a code block. */
export function isSelectionInCode(state: EditorState): boolean {
  return Boolean(state.selection.$from.parent.type.spec.code);
}

/** Short context-aware shortcut hint shown beneath EditBox. */
export function editBoxHint(inCode: boolean, isMac: boolean): string {
  return inCode
    ? `Escape to cancel \u00b7 ${isMac ? 'Cmd' : 'Ctrl'}+Enter to save`
    : 'Escape to cancel \u00b7 Enter to save';
}

/** Key rules for EditBox: respect IME composition (incl. keyCode 229), keep Shift+Enter break in prose, keep newlines in code, save on Ctrl/Cmd+Enter. */
export function handleEditBoxKeyDown(
  view: EditBoxKeyView,
  event: EditBoxKeyEvent,
  actions: { onSave: () => void; onCancel: () => void },
): boolean {
  if (event.key === 'Enter') {
    if (isComposingKey({ nativeEvent: event })) return true;
    const chord = event.ctrlKey || event.metaKey;
    const inCode = isSelectionInCode(view.state);
    if (inCode) {
      if (chord && !event.shiftKey) {
        event.preventDefault();
        actions.onSave();
        return true;
      }
      if (newlineInCode(view.state, view.dispatch)) {
        event.preventDefault();
        return true;
      }
      return false;
    }
    if (!event.shiftKey) {
      event.preventDefault();
      actions.onSave();
      return true;
    }
    return false;
  }
  if (event.key === 'Escape') {
    event.stopPropagation();
    if (isComposingKey({ nativeEvent: event })) return false;
    actions.onCancel();
    return true;
  }
  return false;
}

/** A message's own editor, in its place in the room or the thread. */
export function EditBox({ content, onChange, onSave, onCancel, error, changed }: {
  content: string; onChange: (v: string) => void; onSave: () => void; onCancel: () => void; error?: string | null;
  /** The message has other words now than the edit began with. */
  changed?: boolean;
}) {
  // The editor keeps the key handler it was given, maybe from an earlier drawing: it calls what is right now.
  const actions = useRef({ onChange, onSave, onCancel });
  const box = useRef<HTMLDivElement>(null);
  actions.current = { onChange, onSave, onCancel };
  const isMac = useIsMac();
  const [inCode, setInCode] = useState(false);
  const syncInCode = useCallback((e: { state: EditorState }) => {
    const next = isSelectionInCode(e.state);
    setInCode((prev) => (prev === next ? prev : next));
  }, []);
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      // Avoid appending a phantom trailing paragraph after code-only messages so focus('end') stays inside code.
      StarterKitWithOwnClasses.configure({ heading: false, link: false, trailingNode: false }),
      withOwnLinkClass(Link.configure({ openOnClick: false })),
      // A tag stays a tag when its message is edited. Only that: the box offers no list of people.
      NativeMention.extend({ addProseMirrorPlugins: () => [] }),
    ],
    content,
    onCreate: ({ editor: e }) => syncInCode(e),
    onSelectionUpdate: ({ editor: e }) => syncInCode(e),
    onUpdate: ({ editor: e }) => {
      syncInCode(e);
      actions.current.onChange(e.getHTML());
    },
    onTransaction: ({ editor: e }) => syncInCode(e),
    editorProps: {
      attributes: { class: 'deft-editor', 'aria-label': 'Edit message', 'aria-multiline': 'true' },
      handleKeyDown(view, event) {
        return handleEditBoxKeyDown(view, event, actions.current);
      },
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.commands.focus('end');
    syncInCode(editor);
    // Once it has its height: the whole box is on the screen, above the message box, not only the line being typed.
    const frame = requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [editor, syncInCode]);

  // Escape is for the box, also from its buttons: it never closes the thread. The page's own Escape
  // listens on document, and so may React: the key is stopped here, before either has it.
  useEffect(() => {
    const element = box.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      // While a word is being composed, Escape belongs to the input method.
      if (!event.defaultPrevented && !isComposingKey({ nativeEvent: event })) actions.current.onCancel();
    };
    element?.addEventListener('keydown', onKeyDown);
    return () => element?.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div ref={box} className="mt-1">
      <div className="text-[12px] mb-1 font-semibold" style={{ color: 'var(--primary)' }}>Editing</div>
      <div className="flex gap-2 items-start">
        <div
          className="min-w-0 flex-1 rounded-[var(--radius-md)] px-3 py-2 text-[14px] leading-[21px] focus-within:outline-2 focus-within:outline-[var(--primary-container)]"
          style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--on-surface)' }}
        >
          <EditorContent editor={editor} />
        </div>
        <button type="button" onClick={() => actions.current.onSave()} aria-label="Save message" className="deft-icon-button" style={{ color: 'var(--primary)' }}><Check size={16} /></button>
        <button type="button" onClick={() => actions.current.onCancel()} aria-label="Cancel editing" className="deft-icon-button"><X size={16} /></button>
      </div>
      {changed && <div role="status" className="text-[12px] mt-1" style={{ color: 'var(--on-surface-variant)' }}>This message was changed somewhere else meanwhile. Saving replaces that.</div>}
      {error && <div role="alert" className="text-[12px] mt-1" style={{ color: 'var(--danger)' }}>{error}</div>}
      <div className="text-[12px] mt-1" style={{ color: 'var(--outline)' }}>{editBoxHint(inCode, isMac)}</div>
    </div>
  );
}
