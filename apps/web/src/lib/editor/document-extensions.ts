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
import { CodeBlock as PlainCodeBlock } from '@tiptap/extension-code-block';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { fixTables, TableMap } from '@tiptap/pm/tables';
import { Mapping } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import Placeholder from '@tiptap/extension-placeholder';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';
import Collaboration, { isChangeOrigin } from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { yCursorPluginKey } from '@tiptap/y-tiptap';
import { documentSchemaExtensions } from '@deft/doc-schema/extensions';
import { checkTextSizes } from '@deft/doc-schema/live-text';
import { withPlainLanguage } from '@deft/doc-schema/own-classes';
import { loadPart } from '@/lib/load-part';
import { SlashMenu } from './slash-menu-extension';
import { NativeMention } from './native-mention-extension';
import { WordPaste } from './word-paste';
import { WikiLink } from './wiki-link-extension';
import { DocumentReadOnlyLinkNav, DocumentShortcuts, stripInheritedHeadingShortcuts } from './document-shortcuts';
import { DocumentImageWithView } from './blocks/document-image';
import { DocumentCodeBlockView } from '@/components/documents/code-block-node';
import { TaskViewWithView } from '@/components/documents/task-view-node';
import { TableOfContentsWithView } from '@/components/documents/table-of-contents-node';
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

/** Each row with too few cells, in nested tables too: its last position, how many it lacks, and its table's position. */
function shortRows(doc: PmNode, visit: (row: PmNode, end: number, count: number, start: number) => void) {
  doc.descendants((table, start) => {
    if (table.type.name !== 'table') return;
    const map = TableMap.get(table);
    for (const gap of map.problems ?? []) if (gap.type === 'missing') {
      visit(table.child(gap.row), start + 1 + map.positionAt(gap.row, map.width, table), gap.n, start);
    }
  });
}

/** Whether this person changed the document, not somebody else. */
const hasOwnChange = (transactions: readonly Transaction[]) => transactions.some((tr) => tr.docChanged && !isChangeOrigin(tr));

/**
 * The table library completes a short row on its left at times, so words move to another column. Where it is about to
 * complete a table, rows that were short before the change get their cells at the end first. The rest is left to it.
 */
function completeShortRows(transactions: readonly Transaction[], before: EditorState, state: EditorState): Transaction | null {
  // A later pass starts after the change, when a row that was full before it can look short.
  if (transactions[0]?.getMeta('appendedTransaction') || !hasOwnChange(transactions)) return null;
  const library = fixTables(state, before);
  if (!library) return null;
  const mapping = new Mapping(transactions.flatMap((tr) => tr.mapping.maps));
  const gaps = new Map<number | Fragment, { row: PmNode; count: number }>();
  shortRows(before.doc, (row, end, count) => {
    const mapped = mapping.mapResult(end, -1);
    // A selection across rows can leave the old end attached to a different first cell, or to the cells of the next row.
    const first = mapping.mapResult(end - row.content.size);
    if (!mapped.deletedAcross && !first.deletedAcross && (row.content.size || !first.deleted)) gaps.set(state.doc.resolve(mapped.pos).end(), { row, count });
    // Deleting a row can move another row by copying its content. All rows without cells have the same content.
    if (mapped.deleted && row.content.size) gaps.set(row.content, { row, count });
  });
  if (!gaps.size) return null;
  // Filling only some gaps can make the library switch sides on another row.
  // Leave a table alone if the library already puts all its missing cells on the right.
  const prepend = new Set<number>();
  shortRows(state.doc, (row, end, _count, start) => {
    const first = end - row.content.size;
    // Any row can move, also one that was full. One without cells has no words, and its left end is also its right end.
    if (row.content.size && library.mapping.map(first, -1) !== library.mapping.map(first)) prepend.add(start);
  });
  if (!prepend.size) return null;
  const tr = state.tr;
  shortRows(state.doc, (row, end, count, start) => {
    const missing = gaps.get(end) ?? gaps.get(row.content);
    if (!missing || !prepend.has(start)) return;
    const cell = (row.lastChild?.type ?? state.schema.nodes.tableCell!).createAndFill();
    // A wider table can leave the same cells inside a row with new markup.
    const add = row.content === missing.row.content ? count : Math.min(missing.count, count);
    if (cell) tr.insert(tr.mapping.map(end), Array(add).fill(cell));
  });
  return tr.docChanged ? tr : null;
}

/**
 * Opening a document changes nothing in it. Some extensions complete a document after any transaction: an empty line
 * after a last block that is no paragraph (TrailingNode), a table's missing cells (Table). After the first load, another
 * person's change or a moved cursor, that would be saved as an edit by someone who only reads. So what `extension`
 * appends to a document is kept only after a change this person made.
 */
function onlyAfterOwnChange(extension: AnyExtension): AnyExtension {
  return (extension as Extension).extend({
    addProseMirrorPlugins() {
      const plugins = this.parent?.() ?? [];
      if (extension.name === 'table') plugins.unshift(new Plugin({ appendTransaction: completeShortRows }));
      return plugins.map((plugin) => {
        const append = plugin.spec.appendTransaction;
        if (!append) return plugin;
        return new Plugin({
          ...plugin.spec,
          appendTransaction(transactions, oldState, newState) {
            const added = append.call(this, transactions, oldState, newState);
            return added?.docChanged && !hasOwnChange(transactions) ? null : added;
          },
        });
      });
    },
  });
}

/** StarterKit with its trailing line only after this person's own change (onlyAfterOwnChange). */
function quietTrailingLine(starterKit: AnyExtension): AnyExtension {
  return (starterKit as Extension).extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((child) => (child.name === 'trailingNode' ? onlyAfterOwnChange(child) : child));
    },
  });
}

/** StarterKit without its trailing-line plugin, for read-only views drawn from stored JSON. */
function withoutTrailingLine(starterKit: AnyExtension): AnyExtension {
  return (starterKit as Extension).extend({
    addExtensions() { return (this.parent?.() ?? []).filter((child) => child.name !== 'trailingNode'); },
  });
}

function holdsCodeBlock(doc: PmNode, name: string): boolean {
  let found = false;
  doc.descendants((node) => { if (node.type.name === name) found = true; return !found && !node.isTextblock; });
  return found;
}

const isBadCodeLanguage = (node: PmNode, name: string) =>
  node.type.name === name && node.attrs.language != null && typeof node.attrs.language !== 'string';

/** Transient copy replacing non-string `codeBlock.attrs.language` values with `null` so Lowlight never throws; fast-paths untouched docs. */
export function sanitizeCodeLanguages(doc: PmNode, name: string): PmNode {
  let bad = false;
  doc.descendants((node) => { if (isBadCodeLanguage(node, name)) bad = true; return !bad && !node.isTextblock; });
  if (!bad) return doc;
  const rewrite = (node: PmNode): PmNode => {
    if (isBadCodeLanguage(node, name)) return node.type.create({ ...node.attrs, language: null }, node.content, node.marks);
    if (node.isLeaf || node.isTextblock) return node;
    let changed = false;
    const children: PmNode[] = [];
    node.forEach((child) => { const next = rewrite(child); if (next !== child) changed = true; children.push(next); });
    return changed ? node.copy(Fragment.fromArray(children)) : node;
  };
  return rewrite(doc);
}

const safeOf = <T extends { doc: PmNode }>(obj: T, name: string): T => {
  const doc = sanitizeCodeLanguages(obj.doc, name);
  return doc === obj.doc ? obj : Object.create(obj, { doc: { value: doc, enumerable: true, configurable: true } }) as T;
};

/** Wraps a Lowlight colouring plugin so non-string stored languages never crash highlighting or mutate the real doc. */
export function safeCodeColouring(plugin: Plugin, name: string): Plugin {
  const inner = plugin.spec.state;
  if (!inner) return plugin;
  return new Plugin({
    ...plugin.spec,
    state: {
      ...inner,
      init: (config, state) => inner.init(config, safeOf(state, name)),
      apply: (tr, value, oldState, newState) => inner.apply(safeOf(tr, name), value, safeOf(oldState, name), safeOf(newState, name)),
    },
    props: { ...plugin.spec.props, decorations(this: Plugin, state: EditorState) { return this.getState(state); } },
  });
}

const DocumentCodeBlock = withPlainLanguage(PlainCodeBlock.extend({
  addProseMirrorPlugins() {
    const { editor, name, options } = this;
    let asked = false;
    const colourWhenNeeded = (doc: PmNode) => {
      if (asked || !holdsCodeBlock(doc, name)) return;
      asked = true;
      loadPart(() => import('./blocks/code-colouring')).then(
        ({ codeColouring }) => { if (!editor.isDestroyed) editor.registerPlugin(safeCodeColouring(codeColouring(name, options.defaultLanguage), name)); },
        () => {},
      );
    };
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: new PluginKey('codeColouringWhenNeeded'),
        view: (view) => {
          colourWhenNeeded(view.state.doc);
          return { update: ({ state }, before) => { if (state.doc !== before.doc) colourWhenNeeded(state.doc); } };
        },
      }),
    ];
  },
})).extend({
  addProseMirrorPlugins() { return this.parent?.() ?? []; },
  addNodeView() {
    const render = ReactNodeViewRenderer(DocumentCodeBlockView, {
      stopEvent: ({ event }) => event.target instanceof Element
        && Boolean(event.target.closest('[data-code-block-controls]'))
        && !event.type.startsWith('drag') && event.type !== 'drop',
    });
    return (props) => ((props.editor as { contentComponent?: unknown }).contentComponent ? render(props) : undefined as never);
  },
});

/** StarterKit with Docs' lazy-coloured code block view in place of its plain codeBlock child. */
function withDocumentCodeBlock(starterKit: AnyExtension): AnyExtension {
  return (starterKit as Extension).extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((child) => (child.name === 'codeBlock' ? DocumentCodeBlock.configure({
        HTMLAttributes: child.options.HTMLAttributes,
        defaultLanguage: child.options.defaultLanguage,
        languageClassPrefix: child.options.languageClassPrefix,
      }) : child));
    },
  });
}

/**
 * The document schema with the editor's own views: images through the
 * protected-image view, task views through the live view (drives S4). A live editor's block ids leave remote changes alone
 * (TipTap's advice for Collaboration); a read-only copy never writes ids.
 */
function documentViewExtensions(mode: 'live' | 'read-only', onPersonTagged?: (id: string) => void, embedsAsLinks = false): Extensions {
  return documentSchemaExtensions().map((extension): AnyExtension => {
    if (extension.name === 'starterKit') {
      const kit = withDocumentCodeBlock(extension);
      return mode === 'live' ? quietTrailingLine(stripInheritedHeadingShortcuts(kit)) : withoutTrailingLine(kit);
    }
    if (mode === 'live' && extension.name === 'table') return onlyAfterOwnChange(extension);
    if (extension.name === 'image') return embedsAsLinks ? DocumentImageWithView.configure({ embedsAsLinks }) : DocumentImageWithView;
    // Drives S4: a live task view, its rows read for each viewer and never stored.
    if (extension.name === 'taskView') return TaskViewWithView;
    if (extension.name === 'tableOfContents') return TableOfContentsWithView;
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
