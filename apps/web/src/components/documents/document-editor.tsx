'use client';

// The document body (plan Task F12): the live editor over the document's
// Yjs state, and the read-only copy drawn from its stored JSON when live
// editing can't be used (live editing off, busy, crowded, a paused workspace).
// Both use the same schema and views (lib/editor/document-extensions.ts);
// this module is loaded only through next/dynamic (document-lazy.tsx). The
// toolbar shows only to someone who can edit; at phone width it folds behind
// one "Format" button. Images upload into the document (F10) from the
// toolbar, by paste, by drop and with /image.
// S6: open comments are highlighted in the live text
// (lib/editor/comment-highlights.ts), a Comment button shows by selected
// text for comment access and up, and hovering a block shows who wrote it
// (document-editor-overlays.tsx).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MentionReachNotes, useMentionReach } from '@/components/mention-reach-notes';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import type { JSONContent } from '@tiptap/core';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';
import {
  Bold, CheckSquare, Code, Heading2, Heading3, Highlighter, ImagePlus, Italic, Link2, List, ListOrdered, Minus, Quote, Strikethrough,
  Table as TableIcon, Type, Underline as UnderlineIcon,
} from 'lucide-react';
import { api } from '@/lib/api';
import { collaboratorName } from '@/lib/collab-people';
import {
  createDocumentExtensions, createDocumentReadOnlyExtensions, refreshCarets, type DocumentUser, type ImageUpload,
} from '@/lib/editor/document-extensions';
import { DOCUMENT_BODY_CLASS } from '@/lib/editor/document-body-class';
import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
import { refreshAgentHighlights } from '@/lib/editor/agent-highlights';
import { setSuggestionPreview, type SuggestionPreviewModel } from '@/lib/editor/suggestion-preview';
import { commentHighlightsKey, commentHighlightsPlugin, setCommentHighlights } from '@/lib/editor/comment-highlights';
import type { CommentDraft, CommentHighlight } from '@/lib/document-comments';
import { fillReadOnlyLater } from '@/lib/document-read-only-fill';
import type { BlockAuthor } from '@/lib/document-authorship';
import { AuthorshipHover, CommentButton, TableBar } from './document-editor-overlays';
import { InlineLinkPopover, readLinkPopoverState, type InlineLinkState } from './inline-link-popover';
import { EmbedForm, EmbedOfferBar } from './embed-overlays';
import type { EmbedOffer } from '@/lib/editor/document-embeds';

registerBuiltInCommands();

function ToolButton({ label, active, onClick, children }: { label: string; active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={`deft-control flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-sm transition-colors md:h-8 md:w-8 ${active ? 'bg-[var(--bg-active)] text-[var(--primary)]' : 'text-[var(--on-surface-variant)] hover:bg-[var(--bg-hover)] hover:text-[var(--on-surface)]'}`}
    >
      {children}
    </button>
  );
}

function DocumentToolbar({ editor, onOpenLink }: { editor: Editor; onOpenLink: () => void }) {
  const [open, setOpen] = useState(false);
  const active = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'), italic: e.isActive('italic'), underline: e.isActive('underline'), strike: e.isActive('strike'),
      code: e.isActive('code'), highlight: e.isActive('highlight'), link: e.isActive('link'),
      h2: e.isActive('heading', { level: 2 }), h3: e.isActive('heading', { level: 3 }),
      bullet: e.isActive('bulletList'), ordered: e.isActive('orderedList'), task: e.isActive('taskList'), quote: e.isActive('blockquote'),
    }),
  });
  const chain = () => editor.chain().focus();
  const divider = <span aria-hidden className="mx-1 hidden h-4 w-px bg-[var(--outline-variant)] md:block" />;
  // Polish3 P13: on a phone the sticky bar runs edge to edge across the document's scroll area (out over the page's
  // 20 px side padding), square, with only a bottom border, flush under the header on the page's own colour, opaque, so no text
  // shows above, beside or in the corners of it. From md up it is a rounded card, 8 px wider than the
  // text on each side, so that its sixteen tools stay on one line.
  return (
    <div
      data-testid="document-toolbar"
      role="toolbar"
      aria-label="Formatting"
      className="sticky top-0 z-10 -mx-5 mb-4 flex min-w-0 flex-wrap items-center gap-0.5 border-b border-[var(--ghost-border)] bg-[var(--surface)] px-5 py-1 md:-mx-2 md:rounded-md md:border md:bg-[var(--surface-container)] md:p-1"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="deft-control -ml-2 flex h-9 items-center gap-1.5 rounded-sm px-2 text-[13px] text-[var(--on-surface-variant)] md:hidden"
      >
        <Type size={15} aria-hidden="true" /> Format
      </button>
      <div className={`${open ? 'flex' : 'hidden'} w-full min-w-0 flex-wrap items-center gap-0.5 md:flex md:w-auto`}>
        <ToolButton label="Bold" active={active.bold} onClick={() => chain().toggleBold().run()}><Bold size={15} /></ToolButton>
        <ToolButton label="Italic" active={active.italic} onClick={() => chain().toggleItalic().run()}><Italic size={15} /></ToolButton>
        <ToolButton label="Underline" active={active.underline} onClick={() => chain().toggleUnderline().run()}><UnderlineIcon size={15} /></ToolButton>
        <ToolButton label="Strikethrough" active={active.strike} onClick={() => chain().toggleStrike().run()}><Strikethrough size={15} /></ToolButton>
        <ToolButton label="Code" active={active.code} onClick={() => chain().toggleCode().run()}><Code size={15} /></ToolButton>
        <ToolButton label="Highlight" active={active.highlight} onClick={() => chain().toggleHighlight().run()}><Highlighter size={15} /></ToolButton>
        <ToolButton label="Link" active={active.link} onClick={onOpenLink}><Link2 size={15} /></ToolButton>
        {divider}
        <ToolButton label="Heading" active={active.h2} onClick={() => chain().toggleHeading({ level: 2 }).run()}><Heading2 size={15} /></ToolButton>
        <ToolButton label="Subheading" active={active.h3} onClick={() => chain().toggleHeading({ level: 3 }).run()}><Heading3 size={15} /></ToolButton>
        <ToolButton label="Bullet list" active={active.bullet} onClick={() => chain().toggleBulletList().run()}><List size={15} /></ToolButton>
        <ToolButton label="Numbered list" active={active.ordered} onClick={() => chain().toggleOrderedList().run()}><ListOrdered size={15} /></ToolButton>
        <ToolButton label="Checkbox list" active={active.task} onClick={() => chain().toggleTaskList().run()}><CheckSquare size={15} /></ToolButton>
        <ToolButton label="Quote" active={active.quote} onClick={() => chain().toggleBlockquote().run()}><Quote size={15} /></ToolButton>
        {divider}
        <ToolButton label="Divider" active={false} onClick={() => chain().setHorizontalRule().run()}><Minus size={15} /></ToolButton>
        <ToolButton label="Table" active={false} onClick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}><TableIcon size={15} /></ToolButton>
        <ToolButton label="Image" active={false} onClick={() => { editor.commands.pickDocumentImage(); }}><ImagePlus size={15} /></ToolButton>
      </div>
    </div>
  );
}

/** What a refused upload says: the server's message, else a plain one. */
async function uploadRefusal(res: Response): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  if (res.status === 403) return 'You need edit access to add images to this document.';
  return typeof body?.error === 'string' && body.error.trim() ? body.error : `The image could not be uploaded (${res.status}).`;
}

/**
 * The live editor. `editable` follows the caller's role, the server's scope
 * for this connection and the connection's state; the toolbar and every
 * upload path work only while it is editable. Carets and agent-edit
 * highlights (M9) name people through `names` (the viewer's members list),
 * else "A collaborator".
 */
export function DocumentEditor({
  documentId, provider, ydoc, user, names, editable, onNotice, suggestionPreview, reviewing = false, onAgentEdit, onEditor,
  comments, activeComment = null, onOpenComment, onComment, authors, authorsReadAt, onAuthorsStale,
  onNavigateDocument, onSubpageCreated,
}: {
  documentId: string;
  provider: HocuspocusProvider;
  ydoc: Y.Doc;
  user: DocumentUser;
  /** People the viewer may see, by id. */
  names: ReadonlyMap<string, string>;
  editable: boolean;
  /** Says something to the person (an upload refused). */
  onNotice: (text: string) => void;
  /** A suggested edit under review, drawn in place (DOCS-UI U5): decorations only, never a change to the document. */
  suggestionPreview?: SuggestionPreviewModel | null;
  /** A review of suggested edits is open: the table bar steps aside. */
  reviewing?: boolean;
  /** Called after an agent's edit changes the document's highlight list: the page reads its "Edited" line again. */
  onAgentEdit?: () => void;
  /** The editor once it exists (a test seam; harmless in production). */
  onEditor?: (editor: Editor) => void;
  /** Open comment threads to highlight (S6), and the one open in the panel. */
  comments?: readonly CommentHighlight[];
  activeComment?: string | null;
  /** Highlighted text was clicked: open its thread. */
  onOpenComment?: (commentId: string) => void;
  /** Comment access and up: a Comment button by selected text starts a thread. */
  onComment?: (draft: CommentDraft) => void;
  /** Who wrote each block, for the hover (S6): only for edit and up, never a guest. */
  authors?: Readonly<Record<string, BlockAuthor>> | null;
  /** When `authors` were asked for (epoch ms), so a block changed after that reads them again (VID-Q2). */
  authorsReadAt?: number;
  /** Reads the authors again: a hovered block changed since they were asked for (VID-Q2). */
  onAuthorsStale?: () => void;
  /** Navigates in-app when an internal `/d/<id>` link is clicked. */
  onNavigateDocument?: (href: string) => void;
  /** Called when `[[` creates a new sub-page so the page can refresh drive trees. */
  onSubpageCreated?: (createdDocumentId: string) => void;
}) {
  const namesRef = useRef(names);
  const noticeRef = useRef(onNotice);
  const agentEditRef = useRef(onAgentEdit);
  const onEditorRef = useRef(onEditor);
  const openCommentRef = useRef(onOpenComment);
  const navigateRef = useRef(onNavigateDocument);
  const subpageCreatedRef = useRef(onSubpageCreated);
  const editorRef = useRef<Editor | null>(null);
  const [linkPopover, setLinkPopover] = useState<InlineLinkState | null>(null);
  const [embedForm, setEmbedForm] = useState(false);
  const [embedOffer, setEmbedOffer] = useState<EmbedOffer | null>(null);
  const openEmbedForm = useCallback(() => setEmbedForm(true), []);
  const closeEmbedForm = useCallback(() => setEmbedForm(false), []);
  const closeEmbedOffer = useCallback(() => setEmbedOffer(null), []);
  useEffect(() => {
    namesRef.current = names;
    noticeRef.current = onNotice;
    agentEditRef.current = onAgentEdit;
    onEditorRef.current = onEditor;
    openCommentRef.current = onOpenComment;
    navigateRef.current = onNavigateDocument;
    subpageCreatedRef.current = onSubpageCreated;
  });
  const nameFor = useCallback((id: unknown) => collaboratorName(namesRef.current, id), []);
  const agentEdited = useCallback(() => agentEditRef.current?.(), []);
  const reportNotice = useCallback((text: string) => noticeRef.current(text), []);
  const navigateDocument = useCallback((href: string) => navigateRef.current?.(href), []);
  const subpageCreated = useCallback((id: string) => subpageCreatedRef.current?.(id), []);
  const openLinkEditor = useCallback(() => {
    const current = editorRef.current;
    if (!current) return;
    const next = readLinkPopoverState(current, ydoc);
    if (next) setLinkPopover(next);
  }, [ydoc]);
  const upload = useCallback<ImageUpload>(async (file) => {
    try {
      const res = await api.upload(`/api/upload?document_id=${encodeURIComponent(documentId)}`, file);
      if (!res.ok) {
        noticeRef.current(await uploadRefusal(res));
        return null;
      }
      const body = await res.json() as { id?: unknown; name?: unknown };
      if (typeof body.id !== 'string') return null;
      return { id: body.id, name: typeof body.name === 'string' ? body.name : file.name };
    } catch {
      noticeRef.current('The image could not be uploaded. Check your connection and try again.');
      return null;
    }
  }, [documentId]);
  // M2: the @ list tells the note who it inserted (set once the editor exists, below).
  const personTaggedRef = useRef<(id: string) => void>(() => {});
  const personTagged = useCallback((id: string) => personTaggedRef.current(id), []);
  const extensions = useMemo(
    () => createDocumentExtensions({
      ydoc,
      provider,
      user,
      nameFor,
      upload,
      documentId,
      onNotice: reportNotice,
      onSubpageCreated: subpageCreated,
      onOpenLinkEditor: openLinkEditor,
      onNavigateDocument: navigateDocument,
      onAgentEdit: agentEdited,
      onPersonTagged: personTagged,
      onOpenEmbedForm: openEmbedForm,
      onEmbedOffer: setEmbedOffer,
    }),
    [ydoc, provider, user, nameFor, upload, documentId, reportNotice, subpageCreated, openLinkEditor, navigateDocument, agentEdited, personTagged, openEmbedForm],
  );
  const editor = useEditor({
    immediatelyRender: false,
    editable,
    extensions,
    // The room below the last block takes a click that starts a new line there (lib/editor/document-extensions.ts).
    editorProps: { attributes: { class: `${DOCUMENT_BODY_CLASS} pb-11 print:pb-0`, 'aria-label': 'Document body' } },
  }, [extensions]);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  const mentionReachState = useMentionReach(editor, editable ? { kind: 'document', id: documentId } : null);
  personTaggedRef.current = mentionReachState.tagged;
  useEffect(() => {
    if (editor && editor.isEditable !== editable) {
      editor.setEditable(editable, false);
      // The blocks with buttons of their own hear of it here: setEditable tells them nothing. The text has not changed, so no 'update'.
      editor.emit('transaction', { editor, transaction: editor.state.tr, appendedTransactions: [] });
    }
    if (!editable) {
      setLinkPopover(null);
      setEmbedForm(false);
      setEmbedOffer(null);
    }
  }, [editor, editable]);
  // Carets and agent-edit highlight labels (M9) drawn before the names arrived (or after they
  // changed) are drawn again, and once more just after mounting, when the Yjs binding has rendered
  // the document.
  useEffect(() => {
    refreshCarets(editor);
    refreshAgentHighlights(editor);
    const again = setTimeout(() => { refreshCarets(editor); refreshAgentHighlights(editor); }, 100);
    return () => clearTimeout(again);
  }, [editor, names]);
  useEffect(() => {
    if (editor) onEditorRef.current?.(editor);
  }, [editor]);
  // A blank document takes the first words at once: the cursor is on the page, unless the person already writes elsewhere.
  // Not on a touch screen, where the keyboard would open over the page by itself.
  const opened = useRef(false);
  useEffect(() => {
    if (!editor || !editable || opened.current) return;
    // After the Yjs binding has drawn the document.
    const ready = setTimeout(() => {
      opened.current = true;
      const elsewhere = document.activeElement?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]');
      if (!editor.isDestroyed && editor.isEmpty && !elsewhere && !window.matchMedia('(pointer: coarse)').matches) editor.commands.focus('start');
    }, 0);
    return () => clearTimeout(ready);
  }, [editor, editable]);
  // The suggestion under review, drawn in place (a meta transaction: no document change, not in the undo history).
  useEffect(() => {
    setSuggestionPreview(editor, suggestionPreview ?? null);
  }, [editor, suggestionPreview]);
  useEffect(() => () => setSuggestionPreview(editor, null), [editor]);
  // Comment highlights (S6): the plugin is added once the editor exists, then given the open threads.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.registerPlugin(commentHighlightsPlugin(ydoc, (id) => openCommentRef.current?.(id)));
    return () => { if (!editor.isDestroyed) editor.unregisterPlugin(commentHighlightsKey); };
  }, [editor, ydoc]);
  useEffect(() => {
    setCommentHighlights(editor, comments ?? [], activeComment);
  }, [editor, comments, activeComment]);
  // The thread chosen in the panel scrolls its text into view.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !activeComment) return;
    const found = editor.view.dom.querySelector(`[data-comment-id="${CSS.escape(activeComment)}"]`);
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    found?.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  }, [editor, activeComment]);
  return (
    <div className="min-w-0">
      {editor && editable && <DocumentToolbar editor={editor} onOpenLink={openLinkEditor} />}
      {editor && editable && !reviewing && <TableBar editor={editor} />}
      <EditorContent editor={editor} />
      {editor && editable && embedOffer && <EmbedOfferBar editor={editor} offer={embedOffer} onClose={closeEmbedOffer} />}
      {editor && editable && embedForm && <EmbedForm editor={editor} onClose={closeEmbedForm} onNotice={reportNotice} />}
      {editable && (
        <MentionReachNotes notes={mentionReachState.notes} className="sticky bottom-2 z-10 mt-2 w-fit max-w-full rounded-md border border-[var(--ghost-border)] bg-[var(--surface-container)] px-3 py-1.5 shadow-[var(--shadow-pop)]" />
      )}
      {editor && editable && linkPopover && (
        <InlineLinkPopover
          editor={editor}
          ydoc={ydoc}
          state={linkPopover}
          onClose={() => setLinkPopover(null)}
          onNotice={reportNotice}
        />
      )}
      {editor && onComment && <CommentButton editor={editor} ydoc={ydoc} onComment={onComment} />}
      {editor && authors && <AuthorshipHover editor={editor} authors={authors} readAt={authorsReadAt} names={names} onStale={onAuthorsStale} />}
    </div>
  );
}

/** The document as stored (content_json), read-only, with no toolbar. */
export function DocumentReadOnly({ content, onNavigateDocument, embedsAsLinks = false }: {
  content: JSONContent | null | undefined;
  onNavigateDocument?: (href: string) => void;
  /** An earlier version: a Figma, YouTube or Loom block is a plain link. */
  embedsAsLinks?: boolean;
}) {
  const navigateRef = useRef(onNavigateDocument);
  useEffect(() => { navigateRef.current = onNavigateDocument; });
  const navigateDocument = useCallback((href: string) => navigateRef.current?.(href), []);
  const extensions = useMemo(() => createDocumentReadOnlyExtensions({ onNavigateDocument: navigateDocument, embedsAsLinks }), [navigateDocument, embedsAsLinks]);
  const editor = useEditor({
    immediatelyRender: false,
    editable: false,
    extensions,
    editorProps: { attributes: { class: DOCUMENT_BODY_CLASS, 'aria-label': 'Document body', 'aria-readonly': 'true' } },
  }, [extensions]);
  useEffect(() => {
    if (!editor || !content) return;
    // One microtask later, not inside React's commit; cancelled if the page unmounts or the document changes first.
    return fillReadOnlyLater(editor, content);
  }, [editor, content]);
  return <div className="min-w-0"><EditorContent editor={editor} /></div>;
}
