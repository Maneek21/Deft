/**
 * Registers built-in block-insertion slash commands on the singleton registry.
 *
 * Surfaces this is imported into will receive all the commands; per-surface
 * gating is done via each command's `surfaces` array. This module has a
 * side effect (registration) and should only be imported once — see the
 * surface mounts.
 */
import {
  AppWindow,
  CheckSquare,
  ChevronRight,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Lightbulb,
  List,
  ListChecks,
  ListOrdered,
  ListTree,
  Minus,
  Quote,
  Table as TableIcon,
} from 'lucide-react';
import type { Editor, JSONContent, Range } from '@tiptap/core';
import { Selection, TextSelection } from '@tiptap/pm/state';
import { DEFAULT_TASK_VIEW_CONFIG } from '@deft/shared/task-view-config';
import { slashRegistry, type SlashCommand } from './commands';

const COMMON_SURFACES: SlashCommand['surfaces'] = ['chat', 'note', 'task', 'task-comment', 'canvas', 'document'];
// Chat tends to be short-form; we omit headings/toggle/callout there.
const DOC_SURFACES: SlashCommand['surfaces'] = ['note', 'task', 'canvas', 'document'];

/**
 * Deletes the slash range, inserts an atom block, and places the caret in the
 * text line immediately below (inserting an empty paragraph if none follows),
 * all within one ProseMirror transaction so one undo removes it cleanly.
 */
function insertAtomBlockWithCursorBelow(
  editor: Editor,
  range: Range,
  content: JSONContent,
): void {
  if (!editor.isEditable) {
    return;
  }
  editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContentAt(range.from, content)
    .command(({ state, tr, dispatch }) => {
      if (!dispatch) {
        return true;
      }
      const { $to } = tr.selection;
      if (!$to.parent.isTextblock) {
        const after = $to.nodeAfter;
        if (after?.isTextblock) {
          tr.setSelection(TextSelection.create(tr.doc, $to.pos + 1));
        } else {
          const nextType = state.schema.nodes.paragraph ?? $to.parent.type.contentMatch.defaultType;
          const nextNode = nextType?.createAndFill();
          if (nextNode && $to.parent.canReplaceWith($to.index(), $to.index(), nextNode.type)) {
            tr.insert($to.pos, nextNode);
            tr.setSelection(
              nextNode.isTextblock
                ? TextSelection.create(tr.doc, $to.pos + 1)
                : Selection.near(tr.doc.resolve($to.pos + 1), 1),
            );
          } else {
            tr.setSelection(Selection.near(tr.doc.resolve($to.pos), 1));
          }
        }
      }
      tr.scrollIntoView();
      return true;
    })
    .run();
}

const commands: SlashCommand[] = [
  {
    id: 'heading-1',
    group: 'block',
    label: 'Heading 1',
    description: 'Top-level section heading',
    keywords: ['h1', 'title'],
    surfaces: DOC_SURFACES,
    icon: Heading1,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 1 }).run();
    },
  },
  {
    id: 'heading-2',
    group: 'block',
    label: 'Heading 2',
    description: 'Medium heading',
    keywords: ['h2', 'subtitle'],
    surfaces: DOC_SURFACES,
    icon: Heading2,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 2 }).run();
    },
  },
  {
    id: 'heading-3',
    group: 'block',
    label: 'Heading 3',
    description: 'Small heading',
    keywords: ['h3'],
    surfaces: DOC_SURFACES,
    icon: Heading3,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 3 }).run();
    },
  },
  {
    id: 'bullet-list',
    group: 'block',
    label: 'Bullet list',
    description: 'Unordered list',
    keywords: ['ul', 'bullets'],
    surfaces: COMMON_SURFACES,
    icon: List,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).toggleBulletList().run();
    },
  },
  {
    id: 'numbered-list',
    group: 'block',
    label: 'Numbered list',
    description: 'Ordered list',
    keywords: ['ol', 'ordered'],
    surfaces: COMMON_SURFACES,
    icon: ListOrdered,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).toggleOrderedList().run();
    },
  },
  {
    id: 'task-list',
    group: 'block',
    label: 'Task list',
    description: 'Checkboxes',
    keywords: ['todo', 'checkbox'],
    // Only a document's editor has tick boxes.
    surfaces: ['document'],
    icon: CheckSquare,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).toggleTaskList().run();
    },
  },
  {
    id: 'quote',
    group: 'block',
    label: 'Quote',
    description: 'Quoted text',
    keywords: ['blockquote', 'cite'],
    surfaces: COMMON_SURFACES,
    icon: Quote,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).toggleBlockquote().run();
    },
  },
  {
    id: 'divider',
    group: 'block',
    label: 'Divider',
    description: 'Horizontal rule',
    keywords: ['hr', 'separator'],
    surfaces: DOC_SURFACES,
    icon: Minus,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).setHorizontalRule().run();
    },
  },
  {
    id: 'code-block',
    group: 'block',
    label: 'Code block',
    description: 'Code with syntax highlighting',
    keywords: ['code', 'snippet'],
    surfaces: COMMON_SURFACES,
    icon: Code,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).setCodeBlock().run();
    },
  },
  {
    id: 'callout',
    group: 'block',
    label: 'Callout',
    description: 'Highlighted block with emoji',
    keywords: ['note', 'info', 'warning'],
    surfaces: DOC_SURFACES,
    icon: Lightbulb,
    run: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: 'callout',
          attrs: { emoji: '💡' },
          content: [{ type: 'paragraph' }],
        })
        .run();
    },
  },
  {
    // Documents only: the editor uploads it with ?document_id= (lib/editor/document-extensions.ts).
    id: 'image',
    group: 'insert',
    label: 'Image',
    description: 'Upload an image',
    keywords: ['picture', 'photo', 'upload'],
    surfaces: ['document'],
    icon: ImageIcon,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run();
      (editor.commands as unknown as { pickDocumentImage?: () => boolean }).pickDocumentImage?.();
    },
  },
  {
    // Documents only (drives S4): a live view of tasks. The node stores only its settings, starting with the
    // viewer's open tasks by priority; each viewer's rows are read live (components/documents/task-view-node.tsx).
    id: 'tasks',
    group: 'insert',
    label: 'Tasks',
    description: 'A live list of tasks',
    keywords: ['task view', 'task list', 'todo', 'my tasks'],
    surfaces: ['document'],
    icon: ListChecks,
    run: ({ editor, range }) => {
      insertAtomBlockWithCursorBelow(editor, range, {
        type: 'taskView',
        attrs: { config: structuredClone(DEFAULT_TASK_VIEW_CONFIG) },
      });
    },
  },
  {
    id: 'table',
    group: 'insert',
    label: 'Table',
    description: 'Insert a 3x3 table',
    keywords: ['grid', 'rows', 'columns'],
    surfaces: ['document'],
    icon: TableIcon,
    run: ({ editor, range }) => {
      if (!editor.isEditable) return;
      (editor.chain() as any).focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    },
  },
  {
    id: 'toc',
    group: 'insert',
    label: 'Table of contents',
    description: 'Jump to a heading',
    keywords: ['toc', 'contents', 'outline'],
    surfaces: ['document'],
    icon: ListTree,
    run: ({ editor, range }) => {
      insertAtomBlockWithCursorBelow(editor, range, { type: 'tableOfContents' });
    },
  },
  {
    id: 'toggle',
    group: 'block',
    label: 'Toggle',
    description: 'Collapsible section',
    keywords: ['details', 'collapsible'],
    surfaces: DOC_SURFACES,
    icon: ChevronRight,
    run: ({ editor, range }) => {
      (editor.chain() as any).focus().deleteRange(range).setDetails().run();
    },
  },
  {
    // Documents only: the form is the document editor's (lib/editor/document-embeds.ts).
    id: 'embed',
    group: 'insert',
    label: 'Embed',
    description: 'Figma, YouTube or Loom',
    keywords: ['figma', 'youtube', 'loom', 'video', 'prototype', 'iframe'],
    surfaces: ['document'],
    icon: AppWindow,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run();
      (editor.commands as unknown as { openEmbedForm?: () => boolean }).openEmbedForm?.();
    },
  },
];

let registered = false;
export function registerBuiltInCommands() {
  if (registered) return;
  for (const cmd of commands) slashRegistry.register(cmd);
  registered = true;
}
