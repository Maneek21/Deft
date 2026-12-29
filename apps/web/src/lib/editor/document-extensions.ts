// The document editor's extensions (plan Task F12). Kept apart from
// shared-config.ts, which chat, tasks, notes and canvas import, so none of
// them loads the collaboration packages, Yjs or the document image view: only
// the document page reaches this module, through next/dynamic
// (components/documents/document-lazy.tsx).
//
// - The schema is @deft/doc-schema's list (its StarterKit already has undo
//   off, as Collaboration brings its own), with the protected-image view.
// - @-references (drives S3): the editor's NativeMention, with its chips and
//   its @ menu, in place of the schema's (same name, attributes and HTML).
//   The menu opens only while native mentions are on
//   (DEFT_NATIVE_MENTIONS_ENABLED); a chip names a document only for someone
//   who can open it (components/native-reference-chip.tsx).
// - Awareness carries the person's user id and caret colour, nothing else;
//   the server sets the id again and drops every other field
//   (apps/api/src/collab/awareness.ts). A caret's name is looked up by id
//   through the viewer's members list (the people rule), "A collaborator"
//   when it isn't there.
// - An editor uploads images (paste, drop, the toolbar and the /image
//   command) with POST /api/upload?document_id=<id> (F10), which needs edit;
//   the image goes in by file id. Nothing is offered while the editor is
//   read-only.

import { Extension, type AnyExtension, type Editor, type Extensions } from '@tiptap/core';
import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { CellSelection, TableMap, fixTables } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import Placeholder from '@tiptap/extension-placeholder';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';
import Collaboration, { isChangeOrigin } from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { yCursorPluginKey } from '@tiptap/y-tiptap';
import { documentSchemaExtensions } from '@deft/doc-schema/extensions';
import { checkTextSizes } from '@deft/doc-schema/live-text';
import { SlashMenu } from './slash-menu-extension';
import { NativeMention } from './native-mention-extension';
import { WordPaste } from './word-paste';
import { WikiLink } from './wiki-link-extension';
import { DocumentReadOnlyLinkNav, DocumentShortcuts, stripInheritedHeadingShortcuts } from './document-shortcuts';
import { DocumentImageWithView } from './blocks/document-image';
import { TaskViewWithView } from '@/components/documents/task-view-node';
import { AgentHighlights } from './agent-highlights';
import { SuggestionPreview } from './suggestion-preview';
import { DocumentEmbeds, type EmbedOffer } from './document-embeds';

/** What this person publishes in awareness. */
export type DocumentUser = { id: string; color: string };

/** The name a viewer may see for a user id (lib/collab-people.ts). */
export type NameFor = (userId: unknown) => string;

/** Uploads one image into the document: its file id and name, or null when it was refused (the editor says why). */
export type ImageUpload = (file: File) => Promise<{ id: string; name: string } | null>;

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    documentImageUpload: {
      /** Opens the file chooser and puts the chosen image at the selection. */
      pickDocumentImage: () => ReturnType;
    };
  }
}

const imageFiles = (files: FileList | null | undefined): File[] => Array.from(files ?? []).filter((file) => file.type.startsWith('image/'));

/**
 * Puts an uploaded image at `at` (a drop), else just after the selection as
 * it is when the upload ends: never over it, since the person may have
 * selected something else (another image) meanwhile.
 */
async function insertUploaded(editor: Editor, upload: ImageUpload, file: File, at: number | null): Promise<void> {
  const uploaded = await upload(file);
  if (!uploaded || editor.isDestroyed || !editor.isEditable) return;
  const node = { type: 'image', attrs: { fileId: uploaded.id, alt: uploaded.name || file.name, title: uploaded.name || file.name } };
  editor.chain().focus().insertContentAt(at ?? editor.state.selection.to, node).run();
}

/** Image upload by paste, drop and pickDocumentImage, only while the editor is editable. */
export const DocumentImageUpload = Extension.create<{ upload: ImageUpload | null }>({
  name: 'documentImageUpload',

  addOptions() {
    return { upload: null };
  },

  addCommands() {
    return {
      pickDocumentImage: () => ({ editor }) => {
        const upload = this.options.upload;
        if (!upload || !editor.isEditable || typeof document === 'undefined') return false;
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.onchange = () => {
          const [file] = imageFiles(input.files);
          if (file) void insertUploaded(editor, upload, file, null);
        };
        input.click();
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const upload = this.options.upload;
    if (!upload) return [];
    return [new Plugin({
      key: new PluginKey('documentImageUpload'),
      props: {
        handlePaste: (view, event) => {
          if (!view.editable) return false;
          const files = imageFiles(event.clipboardData?.files);
          if (files.length === 0) return false;
          event.preventDefault();
          for (const file of files) void insertUploaded(editor, upload, file, null);
          return true;
        },
        handleDrop: (view, event) => {
          if (!view.editable) return false;
          const files = imageFiles(event.dataTransfer?.files);
          if (files.length === 0) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          for (const file of files) void insertUploaded(editor, upload, file, at);
          return true;
        },
      },
    })];
  },
});

/**
 * Opening a document changes nothing in it. Some extensions complete a document after any transaction: an empty line
 * after a last block that is no paragraph (TrailingNode), a table's missing cells (Table). After the first load, another
 * person's change or a moved cursor, that would be saved as an edit by someone who only reads. So what `extension`
 * appends to a document is kept only after a change this person made.
 */
function onlyAfterOwnChange(extension: AnyExtension, isLive = true): AnyExtension {
  const isOwn = (transactions: readonly Transaction[]) => isLive && transactions.some((tr) => tr.docChanged && !isChangeOrigin(tr));
  // Before the library's own repair, which may put a missing cell first in its row. By itself: the library goes on from it.
  const even = extension.name !== 'table' ? [] : [new Plugin({
    appendTransaction: (transactions, oldState, newState) => (isOwn(transactions) ? missingCells(newState, new Set(oldState.doc.content.content)) : null),
  })];
  return (extension as Extension).extend({
    addProseMirrorPlugins() {
      return [...even, ...(this.parent?.() ?? []).map((plugin) => {
        const append = plugin.spec.appendTransaction;
        if (!append) return plugin;
        return new Plugin({
          ...plugin.spec,
          appendTransaction(transactions, oldState, newState) {
            const own = isOwn(transactions);
            // After somebody else's change it sees none: to look for a table's missing cells takes long in an odd one.
            const added = append.call(this, transactions, own ? inPlace(oldState, newState) : newState, newState);
            return added?.docChanged && !own ? null : added;
          },
        });
      })];
    },
  });
}

/**
 * `before`, with its unchanged blocks (`kept`) where `state` has them. The table library compares by place, and takes a
 * block that moved by more than two for a changed one.
 */
function inPlace(before: EditorState, state: EditorState, kept: ReadonlySet<PmNode> = new Set(before.doc.content.content)): EditorState {
  const blocks = state.doc.content.content.map((block) => (kept.has(block) ? block : block.copy(Fragment.empty)));
  return Object.create(before, { doc: { value: state.doc.copy(Fragment.from(blocks)) } }) as EditorState;
}

/** StarterKit with its trailing line only after this person's own change (onlyAfterOwnChange). */
function quietTrailingLine(starterKit: AnyExtension): AnyExtension {
  return (starterKit as Extension).extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((child) => (child.name === 'trailingNode' ? onlyAfterOwnChange(child) : child));
    },
  });
}

/**
 * Adds the cells that tables miss: the ones around the selection, or every one in a block that is not `kept`. Where one
 * is missing, the library takes the whole first row for it. Each goes to the end of its row, so that every cell stays in
 * its column.
 */
function missingCells(state: EditorState, kept?: ReadonlySet<PmNode>): Transaction | null {
  const tr = state.tr;
  // A table chosen as a whole begins where the selection does: look inside it. Else the library goes by its moving end.
  const at = state.selection instanceof NodeSelection ? state.selection.from + 1 : state.selection.head;
  let forLibrary = false;
  state.doc.nodesBetween(kept ? 0 : at, kept ? state.doc.content.size : at, (node, start, parent) => {
    if (parent === state.doc && kept?.has(node)) return false;
    const problems = (node.type.name === 'table' && TableMap.get(node).problems) || [];
    // Cells that lie over each other are for the library to part: until then some place stays empty, however many are
    // added. So is a table without any cell, which it takes away.
    if (problems.some(({ type }) => type === 'collision' || type === 'zero_sized')) return forLibrary = true;
    const missing = new Map(problems.flatMap((problem) => (problem.type === 'missing' ? [[problem.row, problem.n]] : [])));
    if (missing.size > 0) node.forEach((row, offset, index) => {
      const cell = missing.has(index) && (row.lastChild?.type ?? state.schema.nodes.tableCell!).createAndFill();
      if (cell) tr.insert(tr.mapping.map(start + offset + row.nodeSize), new Array(missing.get(index)!).fill(cell));
    });
    return true;
  });
  if (!forLibrary || kept) return tr.docChanged ? tr : null;
  // After a change the library does its part by itself, before a use it is asked, each time after the other tables of this
  // block were filled. It may take more than one look. The selection waits for the end: a row can't be chosen halfway.
  const others = new Set(state.doc.content.content.filter((block) => block !== state.doc.childAfter(at).node));
  for (let look = 0; look < 20; look += 1) {
    const now = EditorState.create({ doc: tr.doc });
    const next = missingCells(now, others) ?? fixTables(now, inPlace(now, now, others));
    if (!next?.docChanged) break;
    for (const step of next.steps) tr.step(step);
  }
  return tr.docChanged ? tr : null;
}
export function addMissingCells(view: EditorView): boolean {
  const added = view.editable ? missingCells(view.state) : null;
  if (added) view.dispatch(added);
  return false;
}

/**
 * A table that onlyAfterOwnChange left uneven gets its missing cells before this person uses it: ahead of the keys that
 * go from cell to cell, a paste, and a choice of cells, or of the table, which the library then turns into one of cells.
 * Not ahead of every key: Undo would take back only those cells.
 */
const EvenTableBeforeUse = Extension.create({
  name: 'evenTableBeforeUse',
  priority: 1200,
  addProseMirrorPlugins() {
    return [new Plugin({
      props: { handleKeyDown: (view, event) => /^(Tab|Arrow)/.test(event.key) && addMissingCells(view), handlePaste: addMissingCells },
      appendTransaction: (transactions, _oldState, state) => (this.editor.isEditable && !transactions.some(isChangeOrigin)
        && (state.selection instanceof CellSelection || (state.selection instanceof NodeSelection && state.selection.node.type.spec.tableRole))
        ? missingCells(state) : null),
    })];
  },
});

/**
 * The document schema with the editor's own views: images through the
 * protected-image view, task views through the live view (drives S4). A live editor's block ids leave remote changes alone
 * (TipTap's advice for Collaboration); a read-only copy never writes ids.
 */
function documentViewExtensions(mode: 'live' | 'read-only', onPersonTagged?: (id: string) => void, embedsAsLinks = false): Extensions {
  return documentSchemaExtensions().map((extension): AnyExtension => {
    if (mode === 'live' && extension.name === 'starterKit') return quietTrailingLine(stripInheritedHeadingShortcuts(extension));
    // Nobody changes a read-only copy.
    if (extension.name === 'table') return onlyAfterOwnChange(extension, mode === 'live');
    if (extension.name === 'image') return embedsAsLinks ? DocumentImageWithView.configure({ embedsAsLinks }) : DocumentImageWithView;
    // Drives S4: a live task view, its rows read for each viewer and never stored.
    if (extension.name === 'taskView') return TaskViewWithView;
    if (extension.name === 'nativeMention') return NativeMention.configure({ surface: 'document', onPersonTagged });
    if (extension.name === 'uniqueID') {
      return mode === 'live'
        ? extension.configure({ filterTransaction: (tr: Transaction) => !isChangeOrigin(tr) })
        : extension.configure({ updateDocument: false });
    }
    return extension;
  });
}

/**
 * Each drawn caret label's user id, kept off the page: a hidden person's id never reaches the DOM (rule C4), so the
 * fade restart below finds its labels through this map instead of an attribute.
 */
const caretLabelUser = new WeakMap<HTMLElement, unknown>();

/** Starts a caret label's fade again from the top (full opacity), as a fresh label would. */
function restartFade(label: HTMLElement): void {
  label.style.animation = 'none';
  void label.offsetWidth;
  label.style.animation = '';
}

/**
 * Shows a remote caret's label again whenever its person's caret moves (DOCS-UI final review I1). y-tiptap keys a
 * caret's widget by client id, and ProseMirror keeps that widget's node for a move inside the same block, so the
 * label's one-shot CSS fade would never run again for someone typing steadily in one paragraph. On each awareness
 * change, the labels of the people whose state changed restart their fade, after y-tiptap's redraw (it redraws on
 * the next task too).
 */
const CaretLabelRefresh = Extension.create<{ provider: HocuspocusProvider | null }>({
  name: 'caretLabelRefresh',
  addOptions() {
    return { provider: null };
  },
  addProseMirrorPlugins() {
    const awareness = this.options.provider?.awareness ?? null;
    if (!awareness) return [];
    return [new Plugin({
      key: new PluginKey('caretLabelRefresh'),
      view(view) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const moved = new Set<unknown>();
        const onChange = ({ added, updated }: { added: number[]; updated: number[] }) => {
          const states = awareness.getStates();
          for (const clientId of [...added, ...updated]) {
            if (clientId === awareness.clientID) continue;
            const user = (states.get(clientId) as { user?: { id?: unknown } } | undefined)?.user;
            if (user?.id !== undefined) moved.add(user.id);
          }
          if (moved.size === 0 || timer !== null) return;
          timer = setTimeout(() => {
            timer = null;
            if (view.isDestroyed) return;
            for (const label of view.dom.querySelectorAll<HTMLElement>('.deft-caret-label')) {
              if (moved.has(caretLabelUser.get(label))) restartFade(label);
            }
            moved.clear();
          }, 0);
        };
        awareness.on('change', onChange);
        return {
          destroy() {
            awareness.off('change', onChange);
            if (timer !== null) clearTimeout(timer);
          },
        };
      },
    })];
  },
});

/**
 * A caret drawn with inline styles in the person's colour; its label has the class `deft-caret-label` (the fade in
 * globals.css). The name is looked up by id and set as text.
 */
function caretRenderer(nameFor: NameFor) {
  return (user: Record<string, unknown>): HTMLElement => {
    const color = typeof user.color === 'string' ? user.color : 'transparent';
    const caret = document.createElement('span');
    caret.setAttribute('data-document-caret', '');
    caret.style.cssText = `position:relative;margin:0 -1px;border-left:2px solid ${color};word-break:normal;pointer-events:none;`;
    const label = document.createElement('span');
    // Fades three seconds after the caret's last move (globals.css); each move restarts the fade (CaretLabelRefresh), so it shows again.
    label.className = 'deft-caret-label';
    label.style.cssText = `position:absolute;top:-1.35em;left:-1px;padding:0 4px;border-radius:3px 3px 3px 0;background:${color};color:#fff;font-size:11px;font-weight:600;line-height:1.35;white-space:nowrap;user-select:none;`;
    label.textContent = nameFor(user.id);
    caretLabelUser.set(label, user.id);
    caret.append(label);
    return caret;
  };
}

/** Redraws other people's carets, after the names the viewer may see have loaded or changed. */
export function refreshCarets(editor: Editor | null): void {
  if (!editor || editor.isDestroyed) return;
  try {
    editor.view.dispatch(editor.state.tr.setMeta(yCursorPluginKey, { awarenessUpdated: true }));
  } catch {
    // Not mounted yet: its first render draws the carets with the names as they are then.
  }
}

/** Adds an empty paragraph after a last block that is no paragraph, with the cursor in it. */
function writeBelow(view: EditorView): void {
  const { tr, schema, doc } = view.state;
  const end = doc.content.size;
  tr.insert(end, schema.nodes.paragraph!.create());
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, end + 1)).scrollIntoView());
}

const endsWithParagraph = (state: EditorState): boolean => state.doc.lastChild?.type.name === 'paragraph';

/**
 * True when the selection is the selected last block, or an empty cursor in the document's last text; in a table that is
 * the last text of any cell that reaches its last row.
 */
function atLastBlock({ selection, doc }: EditorState): boolean {
  if (selection instanceof NodeSelection) return selection.to === doc.content.size;
  const { $head } = selection;
  if (!selection.empty || !$head.parent.isTextblock) return false;
  for (let depth = $head.depth - 1; depth >= 0; depth -= 1) {
    const around = $head.node(depth);
    if (around.type.name === 'tableRow') continue;
    const rows = around.type.name === 'table' ? Number($head.node(depth + 2).attrs.rowspan ?? 1) : 1;
    if ($head.index(depth) + rows < around.childCount) return false;
  }
  return true;
}

/** A click below a last block that is no paragraph, or the down arrow in it, starts a line there (onlyAfterOwnChange). */
const WriteBelowLastBlock = Extension.create({
  name: 'writeBelowLastBlock',
  // Before the table's own arrow keys. No menu is open here: typing its sign is a change, so the line is there already.
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      ArrowDown: ({ editor: { state, view, isEditable } }) => {
        if (!isEditable || endsWithParagraph(state) || !atLastBlock(state)) return false;
        if (!(state.selection instanceof NodeSelection) && !view.endOfTextblock('down')) return false;
        writeBelow(view);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('writeBelowLastBlock'),
      props: {
        handleDOMEvents: {
          mousedown: (view, event) => {
            if (!view.editable || event.button !== 0 || event.shiftKey || event.target !== view.dom || endsWithParagraph(view.state)) return false;
            const { doc } = view.state;
            const last = view.nodeDOM(doc.content.size - (doc.lastChild?.nodeSize ?? 0));
            if (!(last instanceof HTMLElement) || event.clientY <= last.getBoundingClientRect().bottom) return false;
            event.preventDefault();
            writeBelow(view);
            view.focus();
            return true;
          },
        },
      },
    })];
  },
});

/**
 * The live document editor: the document schema, the Yjs document as the
 * content (Collaboration, the fragment the API stores), other people's carets
 * from the provider's awareness (CollaborationCaret, publishing `user` as id
 * and colour only), a placeholder, the slash menu for the 'document' surface,
 * image upload, agent-edit highlights (agent-highlights.ts, M9: read from
 * the document's `deft_meta`, named through `nameFor`, decorations only), and
 * the suggestion preview (suggestion-preview.ts, DOCS-UI U5: decorations only,
 * set with setSuggestionPreview).
 */
export function createDocumentExtensions(i: {
  ydoc: Y.Doc; provider: HocuspocusProvider; user: DocumentUser; nameFor: NameFor; upload: ImageUpload | null;
  /** Current document id for `[[` sub-page creation and self-link exclusion. */
  documentId?: string;
  /** Says something to the person (e.g. a sub-page creation refusal). */
  onNotice?: (text: string) => void;
  /** Called after `[[` creates a new sub-page so callers can refresh caches. */
  onSubpageCreated?: (createdDocumentId: string) => void;
  /** Opens the Cmd/Ctrl+K inline link popover for the current selection. */
  onOpenLinkEditor?: () => void;
  /** Navigates in-app when an internal `/d/<id>` link is clicked. */
  onNavigateDocument?: (href: string) => void;
  /** The highlights' clock (a test seam); Date.now by default. */
  now?: () => number;
  /** Called after an agent's edit changes the highlight list (AgentHighlights' onChange). */
  onAgentEdit?: () => void;
  /** Told each person the @ list inserts, for the note on who can't open the document (M2). */
  onPersonTagged?: (id: string) => void;
  /** Opens the form "/embed" asks for an address with. */
  onOpenEmbedForm?: () => void;
  /** An address of Figma, YouTube or Loom was pasted alone on an empty line. */
  onEmbedOffer?: (offer: EmbedOffer) => void;
}): Extensions {
  // Throws where the document is too large to be read, before the editor reads it (DocumentText says so).
  checkTextSizes(i.ydoc.getXmlFragment('default'));
  return [
    ...documentViewExtensions('live', i.onPersonTagged),
    EvenTableBeforeUse,
    WordPaste,
    Placeholder.configure({ placeholder: 'Type / for commands, [[ to link a document…' }),
    // The fragment the API stores and reads (@deft/doc-schema's DOCUMENT_FRAGMENT).
    Collaboration.configure({ document: i.ydoc, field: 'default' }),
    CollaborationCaret.configure({ provider: i.provider, user: { id: i.user.id, color: i.user.color }, render: caretRenderer(i.nameFor) }),
    CaretLabelRefresh.configure({ provider: i.provider }),
    SlashMenu.configure({ surface: 'document' }),
    ...(i.documentId ? [WikiLink.configure({
      documentId: i.documentId,
      ydoc: i.ydoc,
      onNotice: i.onNotice,
      onSubpageCreated: i.onSubpageCreated,
    })] : []),
    DocumentShortcuts.configure({
      onOpenLinkEditor: i.onOpenLinkEditor,
      onNavigateDocument: i.onNavigateDocument,
    }),
    DocumentImageUpload.configure({ upload: i.upload }),
    AgentHighlights.configure({ ydoc: i.ydoc, nameFor: i.nameFor, now: i.now ?? (() => Date.now()), onChange: i.onAgentEdit }),
    SuggestionPreview,
    DocumentEmbeds.configure({ onOpen: i.onOpenEmbedForm, onOffer: i.onEmbedOffer }),
    WriteBelowLastBlock,
  ];
}

/** A document shown from its stored JSON (content_json): the same schema and views, nothing that edits. */
export function createDocumentReadOnlyExtensions(i: { onNavigateDocument?: (href: string) => void; embedsAsLinks?: boolean } = {}): Extensions {
  return [
    ...documentViewExtensions('read-only', undefined, i.embedsAsLinks),
    ...(i.onNavigateDocument ? [DocumentReadOnlyLinkNav.configure({ onNavigateDocument: i.onNavigateDocument })] : []),
  ];
}
