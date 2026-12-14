'use client';

import { useRef, useEffect, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEditor, EditorContent } from '@tiptap/react';
import { Extension, Node, mergeAttributes, type JSONContent } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { readChatDraft, writeChatDraft } from '@/lib/chat-drafts';
import Link from '@tiptap/extension-link';
import { createBaseExtensions } from '@/lib/editor/shared-config';
import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
import { registerChatCommands } from '@/lib/editor/chat-commands';
import { forwardMenuCommand, interceptsBare, interceptsWithArgs, offersCommand } from '@/lib/slash-command-gate';
import { CodeBlock } from '@/lib/editor/blocks/code-block';
import { useBottomDock, useDockPopup } from '@/lib/bottom-dock';

registerChatCommands();
registerBuiltInCommands();

// ─── Mention node ─────────────────────────────────────────────────────
// Inline atom that renders as a styled pill in the composer and serializes
// to `<@uuid|name>` text markers when the message is sent. Parsing back
// from the same `span[data-mention-uuid]` format lets drafts round-trip.
// The pill is the soft highlight with highlight text, as chat renders a
// mention, so the composer preview matches the final message.
const MentionNode = Node.create({
  name: 'mention',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      uuid: {
        default: null,
        parseHTML: (el) => (el as HTMLElement).getAttribute('data-mention-uuid'),
        renderHTML: (attrs) => ({ 'data-mention-uuid': attrs.uuid }),
      },
      name: {
        default: null,
        parseHTML: (el) => (el as HTMLElement).getAttribute('data-mention-name'),
        renderHTML: (attrs) => ({ 'data-mention-name': attrs.name }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-mention-uuid]' }];
  },
  renderHTML({ HTMLAttributes, node }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'px-1 py-0.5 rounded text-[13px] font-medium',
        style: 'background:var(--accent-subtle);color:var(--primary)',
      }),
      `@${node.attrs.name ?? ''}`,
    ];
  },
  renderText({ node }) {
    return `<@${node.attrs.uuid}|${node.attrs.name}>`;
  },
});
import {
  Bold,
  Italic,
  Strikethrough,
  Code,
  CodeSquare,
  List,
  ListOrdered,
  Quote,
  Link as LinkIcon,
  Smile,
  Paperclip,
  Send,
  X,
  Image as ImageIcon,
  FileText,
  Clock,
  Mic,
  Plus,
  CheckSquare,
  Bot,
} from 'lucide-react';
import { EmojiPicker } from './emoji-picker';
import { TaskAutocomplete } from './task-autocomplete';
import { MentionAutocomplete } from './mention-autocomplete';
import {
  mentionQueryAtCursor, mentionSelectionContent, suggestionTextBefore, taskQueryAtCursor, taskSelectionContent, type MentionSelection,
} from '@/lib/mention-suggestions';
import { nativeMentionsAvailable } from '@/lib/native-mentions';
import type { MentionReachContext } from '@/lib/mention-reach';
import { MentionReachNotes, useMentionReach } from './mention-reach-notes';
import { MobileActionSheet } from './mobile-action-sheet';

type TaskResult = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  project_prefix: string;
};

type PendingFile = { id: string; url: string; name: string; type: string; size: number };

type Props = {
  placeholder: string;
  onSend: (html: string, text: string) => Promise<void>;
  onScheduleSend?: (isoTime: string, html: string, text: string) => Promise<void>;
  pendingFiles: PendingFile[];
  onRemovePendingFile: (id: string) => void;
  onFileSelect: () => void;
  /** "Attach document" in the + menu (F13): opens the chat's document picker. */
  onAttachDocument?: () => void;
  /** Documents waiting to be posted: like pending files, they let a message send without text. */
  pendingDocumentCount?: number;
  onPaste: (e: React.ClipboardEvent) => void;
  uploading: boolean;
  uploadProgress: number;
  disabled?: boolean;
  onEditLastMessage?: () => void;
  onViewScheduled?: () => void;
  onClipRecord?: () => void;
  onSlashCommand?: (command: string, args: string) => void | Promise<void>;
  /** Act on only these slash commands (a thread composer: `note`); the rest behave as if there were no handler. */
  slashCommandsOnly?: readonly string[];
  onAskDefty?: () => void;
  spaceId?: string;
  /** Only top-level channel messages can broadcast. */
  broadcasts?: boolean;
  /** The chat, for the note under the box when someone tagged won't be told (M2). */
  mentionReach?: MentionReachContext | null;
  /** Keeps the half-written text in this tab under this key (lib/chat-drafts.ts); null keeps nothing. */
  draftKey?: string | null;
};

/** Why scheduling is off while documents are attached: scheduled messages don't carry them yet. */
export const SCHEDULE_WITH_DOCUMENTS = 'Scheduling doesn’t support attached documents yet';

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImageType(type: string) {
  return type.startsWith('image/');
}

export function RichComposer({
  placeholder,
  onSend,
  onScheduleSend,
  pendingFiles,
  onRemovePendingFile,
  onFileSelect,
  onAttachDocument,
  pendingDocumentCount = 0,
  onPaste,
  uploading,
  uploadProgress,
  disabled,
  onEditLastMessage,
  onViewScheduled,
  onClipRecord,
  onSlashCommand,
  slashCommandsOnly,
  onAskDefty,
  spaceId,
  broadcasts = true,
  mentionReach = null,
  draftKey = null,
}: Props) {
  // Kept draft: saved 400 ms after typing stops, and at once on unmount
  // (switching channel or thread), pagehide and a send that clears the box.
  // Each pending save carries the key it was typed under; chat-drafts refuses it
  // once that person is signed out or someone else's session is confirmed.
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const pendingDraftRef = useRef<{ key: string; doc: JSONContent | null } | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendInFlightRef = useRef(false);
  const flushDraft = useCallback(() => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = null;
    const pending = pendingDraftRef.current;
    pendingDraftRef.current = null;
    if (pending) writeChatDraft(pending.key, pending.doc);
  }, []);
  const [focused, setFocused] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [desktopActionsOpen, setDesktopActionsOpen] = useState(false);
  const [customScheduleTime, setCustomScheduleTime] = useState('');
  const scheduleBtnRef = useRef<HTMLButtonElement>(null);
  const desktopActionBtnRef = useRef<HTMLButtonElement>(null);
  const desktopActionMenuRef = useRef<HTMLDivElement>(null);
  const [schedulePos, setSchedulePos] = useState<{ top: number; right: number } | null>(null);
  useEffect(() => {
    if (!scheduleOpen) return;
    const update = () => {
      const r = scheduleBtnRef.current?.getBoundingClientRect();
      if (!r) return;
      // Place popup above the schedule button, right-aligned to it.
      setSchedulePos({ top: r.top - 8, right: window.innerWidth - r.right });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [scheduleOpen]);
  useEffect(() => {
    if (!desktopActionsOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof globalThis.Node)) return;
      if (desktopActionBtnRef.current?.contains(target) || desktopActionMenuRef.current?.contains(target)) return;
      setDesktopActionsOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [desktopActionsOpen]);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [formatSheetOpen, setFormatSheetOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [taskQuery, setTaskQuery] = useState('');
  const [showTaskAutocomplete, setShowTaskAutocomplete] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [showMentions, setShowMentions] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const sendErrorRef = useRef<(message: string) => void>(() => {});
  sendErrorRef.current = setSendError;
  const [, setContentVersion] = useState(0);
  // Anchor (start of @) + end (current cursor) at the moment the mention
  // autocomplete opened. Captured in onUpdate so handleMentionSelect can
  // delete the correct range even if the editor has lost focus (clicking
  // the dropdown blurs the editor, which resets selection.from to 0).
  const mentionRangeRef = useRef<{ from: number; to: number } | null>(null);
  const emojiBtnRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  useBottomDock(composerRef);
  // Drawn on the page, not in the message box, so it reports itself.
  const scheduleMenuRef = useRef<HTMLDivElement>(null);
  useDockPopup(scheduleMenuRef);
  const onEditLastMessageRef = useRef(onEditLastMessage);
  onEditLastMessageRef.current = onEditLastMessage;
  // Keep slash-command callback in a ref so the slash menu extension (baked
  // into the editor at mount) always sees the latest handler from props.
  const onSlashCommandRef = useRef(onSlashCommand);
  onSlashCommandRef.current = onSlashCommand;
  const slashOnlyRef = useRef(slashCommandsOnly);
  slashOnlyRef.current = slashCommandsOnly;
  // True while the BlockSlashMenu popup is open — `editorProps.handleKeyDown`
  // checks this to let Enter fall through to the Suggestion plugin so the
  // user's selected command actually fires.
  const slashMenuOpenRef = useRef(false);
  // Whether an @ / # popup is open and has at least one option to pick. The
  // editor's key handler is created once, so it reads this through a ref.
  const mentionOptionCountRef = useRef(0);
  const taskOptionCountRef = useRef(0);
  const showMentionsRef = useRef(false);
  const showTaskAutocompleteRef = useRef(false);
  const autocompleteTakesKeysRef = useRef(() => (
    (showMentionsRef.current && mentionOptionCountRef.current > 0)
    || (showTaskAutocompleteRef.current && taskOptionCountRef.current > 0)
  ));
  const setMentionsOpen = useCallback((open: boolean) => {
    showMentionsRef.current = open;
    setShowMentions(open);
  }, []);
  const setTaskAutocompleteOpen = useCallback((open: boolean) => {
    showTaskAutocompleteRef.current = open;
    setShowTaskAutocomplete(open);
  }, []);
  const reportMentionOptionCount = useCallback((count: number) => { mentionOptionCountRef.current = count; }, []);
  const reportTaskResultCount = useCallback((count: number) => { taskOptionCountRef.current = count; }, []);

  // The @ list tells the note who it inserted; set once the editor exists (below).
  const personTaggedRef = useRef<(id: string) => void>(() => {});
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...createBaseExtensions({
        surface: 'chat',
        placeholder: placeholder ?? 'Message #channel… Type / for commands.',
        disable: ['link', 'codeBlock', 'heading'],
        onChatCommand: (name, args) => forwardMenuCommand(onSlashCommandRef.current, slashOnlyRef.current, name, args, (message) => sendErrorRef.current(message)),
        onMenuStateChange: (open) => { slashMenuOpenRef.current = open; },
        nativeMentionBroadcasts: broadcasts,
        onPersonTagged: (id) => personTaggedRef.current(id),
      }),
      Link.configure({
        openOnClick: false,
        HTMLAttributes: { class: 'deft-link' },
      }),
      MentionNode,
      CodeBlock,
      // While a send is in flight nothing changes the box (emoji, mentions,
      // format toggles), so what is cleared or kept is exactly what was sent.
      Extension.create({
        name: 'chatSendLock',
        addProseMirrorPlugins: () => [new Plugin({ filterTransaction: (tr) => !(tr.docChanged && sendInFlightRef.current) })],
      }),
    ],
    editorProps: {
      attributes: {
        // Polish3 P14: deft-composer-editor keeps the placeholder on one line (globals.css).
        class: 'deft-editor deft-composer-editor',
        'aria-label': placeholder || 'Message',
        'aria-multiline': 'true',
      },
      handleKeyDown(view, event) {
        // Escape with a popup showing closes only the popup: it does not
        // reach outer surfaces, such as the thread panel, that close on
        // Escape. The slash menu closes itself (Suggestion plugin).
        if (event.key === 'Escape' && slashMenuOpenRef.current) {
          event.stopPropagation();
          return false;
        }
        if (event.key === 'Escape' && autocompleteTakesKeysRef.current()) {
          event.stopPropagation();
          setMentionsOpen(false);
          setTaskAutocompleteOpen(false);
          return true;
        }
        // Tab picks from an @ / # popup with options (its document listener
        // selects); reserve it like Enter so editor keymaps such as list
        // indentation do not also run. With no popup, Tab is unchanged.
        if (event.key === 'Tab' && autocompleteTakesKeysRef.current()) {
          event.preventDefault();
          return true;
        }
        // Arrow up when editor is empty → edit last message
        if (event.key === 'ArrowUp' && !event.shiftKey) {
          const text = view.state.doc.textContent;
          if (!text.trim() && onEditLastMessageRef.current) {
            event.preventDefault();
            onEditLastMessageRef.current();
            return true;
          }
        }
        // Don't send on Enter when autocomplete is open
        if (event.key === 'Enter' && !event.shiftKey) {
          // Slash menu (Suggestion plugin) handles Enter itself — don't
          // swallow it, or the selected command never fires.
          if (slashMenuOpenRef.current) {
            return false;
          }
          if (autocompleteTakesKeysRef.current()) {
            // # / @ autocomplete are React popups with document-level
            // listeners — prevent ProseMirror's default but let the
            // listener pick the highlighted option. Only while a popup is
            // open AND has an option: after Escape, or with no matches,
            // Enter sends.
            event.preventDefault();
            return true;
          }
          event.preventDefault();
          handleSend();
          return true;
        }
        // Don't handle arrow keys when autocomplete is open
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.shiftKey) {
          if (slashMenuOpenRef.current) return false;
          const { from } = view.state.selection;
          const textBefore = suggestionTextBefore(view.state.doc, from, Math.max(0, from - 20));
          if (textBefore.match(/#(\w*)$/) || textBefore.match(/@(\w*)$/)) {
            return false;
          }
        }
        return false;
      },
    },
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
    onUpdate: ({ editor }) => {
      setContentVersion((v) => v + 1);
      // In flight: nothing is saved (locking the box for the send fires an update too).
      if (draftKeyRef.current && !sendInFlightRef.current) {
        pendingDraftRef.current = { key: draftKeyRef.current, doc: editor.isEmpty ? null : editor.getJSON() };
        if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
        draftTimerRef.current = setTimeout(flushDraft, 400);
      }
      const { from } = editor.state.selection;
      // A line break ends a query, so Shift+Enter closes an open popup.
      const textBefore = suggestionTextBefore(editor.state.doc, from, Math.max(0, from - 20));

      // Task autocomplete (#)
      const hashMatch = taskQueryAtCursor(textBefore);
      if (hashMatch) {
        setTaskAutocompleteOpen(true);
        setTaskQuery(hashMatch.query);
      } else {
        setTaskAutocompleteOpen(false);
        setTaskQuery('');
      }

      // Mention autocomplete (@) — match one or more leading @ so typos
      // like "@@name" collapse to a single mention. Capture the range
      // of text that should be replaced when a suggestion is accepted,
      // so handleMentionSelect works even after the editor loses focus
      // on click.
      const atMatch = nativeMentionsAvailable() ? null : mentionQueryAtCursor(suggestionTextBefore(editor.state.doc, from));
      if (atMatch) {
        setMentionsOpen(true);
        setMentionQuery(atMatch.query);
        mentionRangeRef.current = {
          from: from - atMatch.length,
          to: from,
        };
      } else {
        setMentionsOpen(false);
        setMentionQuery('');
        mentionRangeRef.current = null;
      }

      // (Slash command discovery is handled by the unified BlockSlashMenu now.)
    },
  });
  const mentionReachState = useMentionReach(editor, mentionReach);
  personTaggedRef.current = mentionReachState.tagged;

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!disabled && !sending);
  }, [disabled, editor, sending]);

  // Restore only the draft kept under exactly this key, then save on the way out.
  useEffect(() => {
    if (!editor || !draftKey) return;
    const kept = readChatDraft(draftKey);
    if (editor.isEmpty) {
      if (kept) editor.commands.setContent(kept, { emitUpdate: false });
      // The empty update the editor fires at mount must not erase a kept draft
      // later, including one a failed send puts back while this box is open.
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
      pendingDraftRef.current = null;
    }
    window.addEventListener('pagehide', flushDraft);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      flushDraft();
    };
  }, [draftKey, editor, flushDraft]);

  // A send takes the kept draft out of storage while it is in flight, so a
  // switch back or a reload never offers it to send twice. Accepted: the box is
  // cleared. Failed: the text is kept again, unless newer text is kept by then.
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const takeDraftForSend = useCallback((sent: { key: string | null }) => {
    sendInFlightRef.current = true;
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    pendingDraftRef.current = null;
    writeChatDraft(sent.key, null);
  }, []);
  const settleSend = useCallback((html: string, sent: { key: string | null; doc: JSONContent }, accepted: boolean) => {
    sendInFlightRef.current = false;
    if (!editor) return;
    const here = mountedRef.current && !editor.isDestroyed;
    if (accepted && here && editor.getHTML() === html) {
      editor.commands.clearContent();
      flushDraft();
    } else if (!accepted && here && sent.key) {
      pendingDraftRef.current = { key: sent.key, doc: editor.isEmpty ? null : editor.getJSON() };
      flushDraft();
    } else if (!accepted && !readChatDraft(sent.key)) writeChatDraft(sent.key, sent.doc);
  }, [editor, flushDraft]);

  const handleSend = useCallback(async () => {
    if (!editor || sending || disabled) return;
    const html = editor.getHTML();
    const text = editor.getText();
    if (!text.trim() && pendingFiles.length === 0 && pendingDocumentCount === 0) return;
    const sent = { key: draftKeyRef.current, doc: editor.getJSON() };

    // Intercept slash commands with args: "/command args..."
    const cmdMatch = text.trim().match(/^\/(\w+)\s+(.+)$/s);
    if (cmdMatch && onSlashCommand) {
      const cmdName = cmdMatch[1]!.toLowerCase();
      const args = cmdMatch[2]!.trim();
      const known = interceptsWithArgs(cmdName, slashCommandsOnly);
      if (known) {
        setSending(true);
        setSendError('');
        takeDraftForSend(sent);
        try {
          await onSlashCommand(cmdName, args);
          settleSend(html, sent, true);
        } catch (error) {
          settleSend(html, sent, false);
          setSendError(error instanceof Error ? error.message : 'Failed to run command');
        } finally {
          setSending(false);
        }
        return;
      }
    }

    // Also catch no-arg slash commands typed manually: "/mute", "/dnd"
    const bareCmd = text.trim().match(/^\/(\w+)$/);
    if (bareCmd && onSlashCommand) {
      const cmdName = bareCmd[1]!.toLowerCase();
      const noArg = interceptsBare(cmdName, slashCommandsOnly);
      if (noArg) {
        setSending(true);
        setSendError('');
        takeDraftForSend(sent);
        try {
          await onSlashCommand(cmdName, '');
          settleSend(html, sent, true);
        } catch (error) {
          settleSend(html, sent, false);
          setSendError(error instanceof Error ? error.message : 'Failed to run command');
        } finally {
          setSending(false);
        }
        return;
      }
    }

    setSending(true);
    setSendError('');
    takeDraftForSend(sent);
    try {
      await onSend(html, text);
      settleSend(html, sent, true);
    } catch (error) {
      settleSend(html, sent, false);
      setSendError(error instanceof Error ? error.message : 'Failed to send message');
    } finally {
      setSending(false);
    }
  }, [disabled, editor, onSend, onSlashCommand, slashCommandsOnly, pendingDocumentCount, pendingFiles.length, sending, settleSend, takeDraftForSend]);

  const handleScheduleSend = useCallback(async (isoTime: string) => {
    if (!editor || !onScheduleSend || sending || disabled) return;
    if (pendingDocumentCount > 0) {
      setSendError(`${SCHEDULE_WITH_DOCUMENTS}.`);
      return;
    }
    const html = editor.getHTML();
    const text = editor.getText();
    if (!text.trim() && pendingFiles.length === 0) return;
    const sent = { key: draftKeyRef.current, doc: editor.getJSON() };

    setSending(true);
    setSendError('');
    takeDraftForSend(sent);
    try {
      await onScheduleSend(isoTime, html, text);
      settleSend(html, sent, true);
      setCustomScheduleTime('');
      setScheduleOpen(false);
    } catch (error) {
      settleSend(html, sent, false);
      setSendError(error instanceof Error ? error.message : 'Failed to schedule message');
    } finally {
      setSending(false);
    }
  }, [disabled, editor, onScheduleSend, pendingDocumentCount, pendingFiles.length, sending, settleSend, takeDraftForSend]);

  // Cmd+K for link
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k' && editor?.isFocused) {
        e.preventDefault();
        const existing = editor.getAttributes('link').href;
        setLinkUrl(existing || '');
        setLinkDialogOpen(true);
      }
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [editor]);

  const applyLink = () => {
    if (!editor) return;
    if (linkUrl) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: linkUrl }).run();
    } else {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
    }
    setLinkDialogOpen(false);
    setLinkUrl('');
  };

  const handleEmoji = (emoji: string) => {
    editor?.chain().focus().insertContent(emoji).run();
  };

  const handleMentionSelect = (selected: MentionSelection) => {
    if (!editor) return;
    // Use the range we captured in onUpdate — don't re-read selection
    // here because clicking the dropdown blurs the editor, which resets
    // editor.state.selection.from to 0 and would wipe out the wrong range.
    const range = mentionRangeRef.current;
    if (range) {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent(mentionSelectionContent(selected))
        .run();
      if (selected.type === 'person') mentionReachState.tagged(selected.id);
    }
    mentionRangeRef.current = null;
    setMentionsOpen(false);
  };

  const handleTaskSelect = (task: TaskResult) => {
    if (!editor) return;
    const { from } = editor.state.selection;
    const hashMatch = taskQueryAtCursor(suggestionTextBefore(editor.state.doc, from, Math.max(0, from - 20)));
    if (hashMatch) {
      const deleteFrom = from - hashMatch.length;
      editor.chain().focus()
        .deleteRange({ from: deleteFrom, to: from })
        .insertContent(taskSelectionContent(task))
        .run();
    }
    setTaskAutocompleteOpen(false);
  };

  if (!editor) return null;

  const hasContent = editor.getText().trim().length > 0 || pendingFiles.length > 0 || pendingDocumentCount > 0;
  const runSheetAction = (action: () => void | Promise<void>) => {
    setFormatSheetOpen(false);
    void Promise.resolve().then(action).catch((error) => {
      setSendError(error instanceof Error ? error.message : 'Failed to run command');
    });
  };
  const runDesktopAction = (action: () => void | Promise<void>) => {
    setDesktopActionsOpen(false);
    void Promise.resolve().then(action).catch((error) => {
      setSendError(error instanceof Error ? error.message : 'Failed to run command');
    });
  };

  return (
    <div className="px-3 md:px-6 py-2 md:py-3 flex-shrink-0 relative" style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }} ref={composerRef}>
      {showMentions && (
        <MentionAutocomplete
          query={mentionQuery}
          onSelect={handleMentionSelect}
          onClose={() => setMentionsOpen(false)}
          onOptionCountChange={reportMentionOptionCount}
          noBroadcast={!broadcasts}
        />
      )}
      {showTaskAutocomplete && (
        <TaskAutocomplete
          query={taskQuery}
          onSelect={handleTaskSelect}
          onClose={() => setTaskAutocompleteOpen(false)}
          onResultCountChange={reportTaskResultCount}
          anchorRef={composerRef}
        />
      )}
      <div
        className={[
          'bg-transparent md:bg-[var(--surface-container-low)] rounded-none md:rounded-[28px] overflow-visible transition-[border-color,box-shadow,background] duration-150 md:border md:p-1.5',
          focused
            ? 'md:shadow-[0_0_0_2px_var(--accent-subtle)]'
            : 'md:shadow-[0_10px_30px_rgba(0,0,0,0.08)]',
        ].join(' ')}
        style={{ borderColor: focused ? 'var(--primary-container)' : 'var(--outline-variant)' }}
      >
        {/* Legacy desktop formatting strip is intentionally hidden; desktop now uses the bottom work dock rail. */}
        <div
          className="hidden"
        >
          <ToolbarBtn
            active={editor.isActive('bold')}
            onClick={() => editor.chain().focus().toggleBold().run()}
            title="Bold (Cmd+B)"
          >
            <Bold size={14} strokeWidth={1.5} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('italic')}
            onClick={() => editor.chain().focus().toggleItalic().run()}
            title="Italic (Cmd+I)"
          >
            <Italic size={14} strokeWidth={1.5} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('strike')}
            onClick={() => editor.chain().focus().toggleStrike().run()}
            title="Strikethrough (Cmd+Shift+X)"
          >
            <Strikethrough size={14} strokeWidth={1.5} />
          </ToolbarBtn>

          <div className="w-px h-4 mx-0.5" style={{ background: 'var(--outline-variant)', opacity: 0.4 }} />

          <ToolbarBtn
            active={editor.isActive('code')}
            onClick={() => editor.chain().focus().toggleCode().run()}
            title="Inline code (Cmd+E)"
          >
            <Code size={14} strokeWidth={1.5} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('codeBlock')}
            onClick={() => editor.chain().focus().toggleCodeBlock().run()}
            title="Code block"
          >
            <CodeSquare size={14} strokeWidth={1.5} />
          </ToolbarBtn>

          <div className="w-px h-4 mx-0.5" style={{ background: 'var(--outline-variant)', opacity: 0.4 }} />

          <ToolbarBtn
            active={editor.isActive('bulletList')}
            onClick={() => editor.chain().focus().toggleBulletList().run()}
            title="Bullet list"
          >
            <List size={14} strokeWidth={1.5} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('orderedList')}
            onClick={() => editor.chain().focus().toggleOrderedList().run()}
            title="Numbered list"
          >
            <ListOrdered size={14} strokeWidth={1.5} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('blockquote')}
            onClick={() => editor.chain().focus().toggleBlockquote().run()}
            title="Blockquote"
          >
            <Quote size={14} strokeWidth={1.5} />
          </ToolbarBtn>

          <div className="w-px h-4 mx-0.5" style={{ background: 'var(--outline-variant)', opacity: 0.4 }} />

          <ToolbarBtn
            active={editor.isActive('link')}
            onClick={() => {
              const existing = editor.getAttributes('link').href;
              setLinkUrl(existing || '');
              setLinkDialogOpen(true);
            }}
            title="Link (Cmd+K)"
          >
            <LinkIcon size={14} strokeWidth={1.5} />
          </ToolbarBtn>
        </div>

        {/* Mobile composer action sheet - work actions first, then insert + format. */}
        <MobileActionSheet
          open={formatSheetOpen}
          onClose={() => setFormatSheetOpen(false)}
          title="Compose actions"
        >
          <div className="px-1 pb-2 text-[0.6875rem] font-semibold uppercase tracking-wider" style={{ color: 'var(--outline)' }}>Work</div>
          <div className="grid grid-cols-1 gap-2 mb-4">
            {onAskDefty && (
              <SheetActionButton
                icon={<Bot size={18} strokeWidth={1.6} />}
                label="Ask Defty"
                description="Pull an agent into the current work context"
                onClick={() => runSheetAction(onAskDefty)}
              />
            )}
            {onSlashCommand && (
              <>
                {offersCommand('task', slashCommandsOnly) && (
                  <SheetActionButton
                    icon={<CheckSquare size={18} strokeWidth={1.6} />}
                    label="Create task draft"
                    description="Turn the current discussion into assigned work"
                    onClick={() => runSheetAction(() => onSlashCommand('task', 'New task'))}
                  />
                )}
                {offersCommand('note', slashCommandsOnly) && (
                  <SheetActionButton
                    icon={<FileText size={18} strokeWidth={1.6} />}
                    label="New document"
                    description="Start a document from this conversation"
                    onClick={() => runSheetAction(() => onSlashCommand('note', 'Chat note'))}
                  />
                )}
              </>
            )}
          </div>

          {/* Insert section */}
          <div className="px-1 pb-2 text-[0.6875rem] font-semibold uppercase tracking-wider" style={{ color: 'var(--outline)' }}>Insert</div>
          <div className="grid grid-cols-4 gap-2 mb-3">
            <button
              type="button"
              onClick={() => { setFormatSheetOpen(false); onFileSelect(); }}
              aria-label="Attach file"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              <Paperclip size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Attach</span>
            </button>
            {onAttachDocument && (
              <button
                type="button"
                onClick={() => { setFormatSheetOpen(false); onAttachDocument(); }}
                aria-label="Attach document"
                className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                <FileText size={18} strokeWidth={1.5} />
                <span className="text-[0.6875rem]">Document</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => { setFormatSheetOpen(false); setEmojiOpen(true); }}
              aria-label="Insert emoji"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              <Smile size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Emoji</span>
            </button>
            {onClipRecord && (
              <button
                type="button"
                onClick={() => { setFormatSheetOpen(false); onClipRecord(); }}
                aria-label="Record voice memo"
                className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                <Mic size={18} strokeWidth={1.5} />
                <span className="text-[0.6875rem]">Voice</span>
              </button>
            )}
          </div>

          {/* Format section */}
          <div className="px-1 pb-2 text-[0.6875rem] font-semibold uppercase tracking-wider" style={{ color: 'var(--outline)' }}>Format</div>
          <div className="grid grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleBold().run(); setFormatSheetOpen(false); }}
              aria-label="Bold"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('bold') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('bold') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <Bold size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Bold</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleItalic().run(); setFormatSheetOpen(false); }}
              aria-label="Italic"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('italic') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('italic') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <Italic size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Italic</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleStrike().run(); setFormatSheetOpen(false); }}
              aria-label="Strikethrough"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('strike') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('strike') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <Strikethrough size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Strike</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleCode().run(); setFormatSheetOpen(false); }}
              aria-label="Inline code"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('code') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('code') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <Code size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Code</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleCodeBlock().run(); setFormatSheetOpen(false); }}
              aria-label="Code block"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('codeBlock') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('codeBlock') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <CodeSquare size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Block</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleBulletList().run(); setFormatSheetOpen(false); }}
              aria-label="Bullet list"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('bulletList') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('bulletList') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <List size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Bullets</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleOrderedList().run(); setFormatSheetOpen(false); }}
              aria-label="Numbered list"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('orderedList') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('orderedList') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <ListOrdered size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Numbered</span>
            </button>
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleBlockquote().run(); setFormatSheetOpen(false); }}
              aria-label="Blockquote"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('blockquote') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('blockquote') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <Quote size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Quote</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const existing = editor.getAttributes('link').href;
                setLinkUrl(existing || '');
                setFormatSheetOpen(false);
                setLinkDialogOpen(true);
              }}
              aria-label="Link"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-md"
              style={{
                color: editor.isActive('link') ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: editor.isActive('link') ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              <LinkIcon size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Link</span>
            </button>
          </div>
        </MobileActionSheet>

        {emojiOpen && (
          <EmojiPicker
            anchorRef={emojiBtnRef}
            onSelect={handleEmoji}
            onClose={() => setEmojiOpen(false)}
          />
        )}

        {/* Editor row - mobile uses a compact work dock with [+] and [send] flanking the editor.
            Desktop renders only the editor (the +/send below are md:hidden) and uses the
            bottom toolbar for those actions instead. */}
        <div
          className={[
            'flex items-center gap-1.5 rounded-[28px] border p-1.5 bg-[var(--surface-container-low)] transition-[border-color,box-shadow,background] md:block md:rounded-none md:border-0 md:bg-transparent md:p-0 md:shadow-none',
            focused
              ? 'border-[var(--primary-container)] shadow-[0_0_0_2px_var(--accent-subtle)]'
              : 'border-[var(--outline-variant)] shadow-[0_10px_30px_rgba(0,0,0,0.08)]',
          ].join(' ')}
        >
          {/* Mobile-only "+" - opens unified compose sheet (work + insert + format) */}
          <button
            type="button"
            onClick={() => setFormatSheetOpen(true)}
            aria-label="Open composer actions"
            className="deft-control md:hidden flex items-center justify-center w-9 h-9 flex-shrink-0 rounded-full transition-colors active:scale-95 self-center"
            style={{
              color: 'var(--on-surface-variant)',
              background: 'var(--surface-container-high)',
              border: '1px solid var(--outline-variant)',
            }}
          >
            <Plus size={18} strokeWidth={1.8} />
          </button>

          <div
            className={[
              'flex-1 min-w-0 px-2.5 md:px-3 py-2 md:py-2.5 min-h-[38px] md:min-h-[50px] max-h-[150px] md:max-h-[220px] overflow-y-auto rounded-[20px] md:rounded-[20px] border-0 bg-transparent transition-[background]',
              focused ? 'bg-[var(--surface-container)] md:bg-transparent' : '',
            ].join(' ')}
            onPaste={onPaste as unknown as React.ClipboardEventHandler<HTMLDivElement>}
          >
            <EditorContent editor={editor} />
          </div>

          {/* Mobile-only inline send - desktop uses the send button in the bottom toolbar instead */}
          <button
            type="button"
            onClick={hasContent ? handleSend : onClipRecord}
            disabled={sending || disabled || (!hasContent && !onClipRecord)}
            aria-label={hasContent ? 'Send message' : 'Record voice memo'}
            className="deft-control md:hidden flex items-center justify-center w-9 h-9 flex-shrink-0 rounded-full text-white disabled:opacity-40 transition-transform active:scale-95 self-center"
            style={{
              background: hasContent ? 'var(--accent-fill)' : 'var(--surface-container-high)',
              color: hasContent ? 'white' : 'var(--on-surface-variant)',
              border: hasContent ? '1px solid transparent' : '1px solid var(--outline-variant)',
            }}
          >
            {hasContent ? <Send size={17} strokeWidth={2.2} /> : <Mic size={17} strokeWidth={1.8} />}
          </button>
        </div>

        <MentionReachNotes notes={mentionReachState.notes} className="px-4 pt-1" />
        {sendError && (
          <div className="px-4 pt-1 text-[11px]" role="alert" style={{ color: 'var(--error, #ef4444)' }}>
            {sendError} Your draft and attachments are still here.
          </div>
        )}

        {/* Upload progress */}
        {uploading && (
          <div className="px-4 py-1">
            <div className="flex items-center gap-2">
              <div className="flex-1 h-1 rounded-full overflow-hidden" style={{ background: 'var(--surface)' }}>
                <div className="h-full rounded-full" style={{ background: 'var(--accent)', width: `${uploadProgress}%`, transition: 'width 200ms' }} />
              </div>
              <span className="text-[10px]" style={{ color: 'var(--muted)' }}>{uploadProgress}%</span>
            </div>
          </div>
        )}

        {/* Pending files */}
        {pendingFiles.length > 0 && (
          <div className="px-3 py-1.5 flex gap-2 flex-wrap">
            {pendingFiles.map((file) => (
              <div
                key={file.id}
                className="flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px]"
                style={{ background: 'var(--surface-container)' }}
              >
                {isImageType(file.type) ? <ImageIcon size={12} style={{ color: 'var(--muted)' }} /> : <FileText size={12} style={{ color: 'var(--muted)' }} />}
                <span className="max-w-[100px] truncate" style={{ color: 'var(--foreground-secondary)' }}>{file.name}</span>
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => onRemovePendingFile(file.id)} className="p-0.5" style={{ color: 'var(--muted)' }}>
                  <X size={10} strokeWidth={1.5} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Bottom toolbar: work actions, format, insert, schedule, send - desktop only.
            Mobile consolidates these into the "+" sheet + inline send. */}
        <div className="hidden md:flex flex-wrap items-center justify-between gap-3 px-2.5 pb-1.5 pt-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <div className="relative">
              <button
                ref={desktopActionBtnRef}
                type="button"
                onClick={() => setDesktopActionsOpen((open) => !open)}
                aria-label="Open compose actions"
                className="flex h-8 w-8 items-center justify-center rounded-full transition-colors"
                style={{
                  color: desktopActionsOpen ? 'var(--primary)' : 'var(--on-surface-variant)',
                  background: desktopActionsOpen ? 'var(--accent-subtle)' : 'var(--surface-container-high)',
                  border: '1px solid var(--outline-variant)',
                }}
                title="Compose actions"
              >
                <Plus size={15} strokeWidth={1.8} />
              </button>
              {desktopActionsOpen && (
                <div
                  ref={desktopActionMenuRef}
                  data-dock-popup=""
                  className="absolute bottom-full left-0 z-50 mb-2 w-72 rounded-2xl p-2"
                  style={{
                    background: 'var(--surface-container-high)',
                    border: '1px solid var(--outline-variant)',
                    boxShadow: 'var(--glass-shadow)',
                  }}
                >
                  <div
                    className="px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-wide"
                    style={{ color: 'var(--outline)', fontFamily: 'var(--font-heading)' }}
                  >
                    Work actions
                  </div>
                  <div className="space-y-1">
                    {onAskDefty && (
                      <DesktopActionButton
                        icon={<Bot size={16} strokeWidth={1.6} />}
                        label="Ask Defty"
                        description="Pull an agent into this context"
                        onClick={() => runDesktopAction(onAskDefty)}
                      />
                    )}
                    {onSlashCommand && (
                      <>
                        {offersCommand('task', slashCommandsOnly) && (
                          <DesktopActionButton
                            icon={<CheckSquare size={16} strokeWidth={1.6} />}
                            label="Create task draft"
                            description="Turn this discussion into work"
                            onClick={() => runDesktopAction(() => onSlashCommand('task', 'New task'))}
                          />
                        )}
                        {offersCommand('note', slashCommandsOnly) && (
                          <DesktopActionButton
                            icon={<FileText size={16} strokeWidth={1.6} />}
                            label="New document"
                            description="Start a document from this chat"
                            onClick={() => runDesktopAction(() => onSlashCommand('note', 'Chat note'))}
                          />
                        )}
                      </>
                    )}
                    <DesktopActionButton
                      icon={<Paperclip size={16} strokeWidth={1.6} />}
                      label="Attach file"
                      description="Add an image, document, or context file"
                      onClick={() => runDesktopAction(onFileSelect)}
                    />
                    {onAttachDocument && (
                      <DesktopActionButton
                        icon={<FileText size={16} strokeWidth={1.6} />}
                        label="Attach document"
                        description="Post a document from one of your drives"
                        onClick={() => runDesktopAction(onAttachDocument)}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="h-5 w-px" style={{ background: 'var(--outline-variant)', opacity: 0.55 }} />

            <div className="flex flex-wrap items-center gap-0.5">
              <ToolbarBtn
                active={editor.isActive('bold')}
                onClick={() => editor.chain().focus().toggleBold().run()}
                title="Bold (Cmd+B)"
              >
                <Bold size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('italic')}
                onClick={() => editor.chain().focus().toggleItalic().run()}
                title="Italic (Cmd+I)"
              >
                <Italic size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('strike')}
                onClick={() => editor.chain().focus().toggleStrike().run()}
                title="Strikethrough (Cmd+Shift+X)"
              >
                <Strikethrough size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('code')}
                onClick={() => editor.chain().focus().toggleCode().run()}
                title="Inline code (Cmd+E)"
              >
                <Code size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('bulletList')}
                onClick={() => editor.chain().focus().toggleBulletList().run()}
                title="Bullet list"
              >
                <List size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('orderedList')}
                onClick={() => editor.chain().focus().toggleOrderedList().run()}
                title="Numbered list"
              >
                <ListOrdered size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('blockquote')}
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
                title="Blockquote"
              >
                <Quote size={14} strokeWidth={1.5} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('link')}
                onClick={() => {
                  const existing = editor.getAttributes('link').href;
                  setLinkUrl(existing || '');
                  setLinkDialogOpen(true);
                }}
                title="Link (Cmd+K)"
              >
                <LinkIcon size={14} strokeWidth={1.5} />
              </ToolbarBtn>
            </div>

            <div className="h-5 w-px" style={{ background: 'var(--outline-variant)', opacity: 0.55 }} />

            <div className="flex items-center gap-0.5">
            <button
              className="p-1.5 rounded-md"
              style={{ color: 'var(--muted)' }}
              title="Attach file"
              onClick={onFileSelect}
            >
              <Paperclip size={15} strokeWidth={1.5} />
            </button>
            <div className="relative">
              <button
                ref={emojiBtnRef}
                className="p-1.5 rounded-md"
                style={{ color: 'var(--muted)' }}
                title="Emoji"
                onClick={() => setEmojiOpen(!emojiOpen)}
              >
                <Smile size={15} strokeWidth={1.5} />
              </button>
            </div>
            {onClipRecord && (
              <button
                className="p-1.5 rounded-md"
                style={{ color: 'var(--muted)' }}
                title="Record audio clip"
                onClick={onClipRecord}
              >
                <Mic size={15} strokeWidth={1.5} />
              </button>
            )}
          </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {onScheduleSend && hasContent && (
              <div className="relative">
                <button ref={scheduleBtnRef} onClick={() => setScheduleOpen(!scheduleOpen)} disabled={sending || disabled || pendingDocumentCount > 0}
                  className="flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-50" style={{ color: 'var(--outline)', background: 'var(--surface-container-high)' }}
                  title={pendingDocumentCount > 0 ? SCHEDULE_WITH_DOCUMENTS : 'Schedule send'}>
                  <Clock size={14} strokeWidth={1.5} />
                </button>
                {scheduleOpen && schedulePos && createPortal(
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setScheduleOpen(false)} />
                  <div
                    ref={scheduleMenuRef}
                    className="fixed w-60 py-2 rounded-lg z-50"
                    style={{
                      top: schedulePos.top,
                      right: schedulePos.right,
                      transform: 'translateY(-100%)',
                      background: 'var(--surface-container-high)',
                      border: '1px solid var(--outline-variant)',
                      boxShadow: 'var(--glass-shadow)',
                    }}
                  >
                    <div
                      className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide"
                      style={{ color: 'var(--outline)', fontFamily: 'var(--font-heading)' }}
                    >
                      Schedule for
                    </div>
                    {[
                      { label: 'In 30 minutes', mins: 30 },
                      { label: 'In 1 hour', mins: 60 },
                      { label: 'In 3 hours', mins: 180 },
                      { label: 'Tomorrow 9:00 AM', mins: null as number | null },
                    ].map((opt) => (
                      <button
                        key={opt.label}
                        onClick={() => {
                          const time = opt.mins
                            ? new Date(Date.now() + opt.mins * 60000)
                            : (() => {
                                const d = new Date();
                                d.setDate(d.getDate() + 1);
                                d.setHours(9, 0, 0, 0);
                                return d;
                              })();
                          void handleScheduleSend(time.toISOString());
                        }}
                        disabled={sending || disabled}
                        className="w-full text-left px-3 py-1.5 text-[12px]"
                        style={{ color: 'var(--on-surface)' }}
                        onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <div className="h-px my-1" style={{ background: 'var(--outline-variant)' }} />
                    <div className="px-3 py-1.5 space-y-1.5">
                      <label
                        className="block text-[10px] font-semibold uppercase tracking-wide"
                        style={{ color: 'var(--outline)', fontFamily: 'var(--font-heading)' }}
                      >
                        Custom time
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="datetime-local"
                          value={customScheduleTime}
                          min={new Date(Date.now() + 60000).toISOString().slice(0, 16)}
                          onChange={(e) => setCustomScheduleTime(e.target.value)}
                          className="flex-1 text-[11px] px-2 py-1 rounded-md outline-none"
                          style={{
                            background: 'var(--surface-container-low)',
                            color: 'var(--on-surface)',
                            border: '1px solid var(--outline-variant)',
                          }}
                        />
                        <button
                          disabled={!customScheduleTime || sending || disabled}
                          onClick={() => {
                            const time = new Date(customScheduleTime);
                            if (isNaN(time.getTime()) || time.getTime() <= Date.now()) return;
                            void handleScheduleSend(time.toISOString());
                          }}
                          className="text-[11px] font-medium px-2 py-1 rounded-md disabled:opacity-40"
                          style={{ background: 'var(--accent-fill)', color: 'var(--on-primary-container)' }}
                        >
                          Send
                        </button>
                      </div>
                    </div>
                    {onViewScheduled && (
                      <>
                        <div className="h-px my-1" style={{ background: 'var(--outline-variant)' }} />
                        <button
                          onClick={() => {
                            onViewScheduled();
                            setScheduleOpen(false);
                          }}
                          className="w-full text-left px-3 py-1.5 text-[12px]"
                          style={{ color: 'var(--primary)' }}
                          onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
                          onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                        >
                          View scheduled messages
                        </button>
                      </>
                    )}
                  </div>
                  </>,
                  document.body,
                )}
              </div>
            )}
            <button
              type="button"
              onClick={handleSend}
              disabled={!hasContent || sending || disabled}
              aria-label="Send message from composer toolbar"
              className="flex h-9 min-w-12 items-center justify-center rounded-full text-white disabled:opacity-40 hover:brightness-90 transition"
              style={{ background: 'var(--accent-fill)' }}
            >
              <Send size={16} strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>

      {/* Link dialog */}
      {linkDialogOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/30" onClick={() => setLinkDialogOpen(false)}>
          <div
            className="w-[360px] p-4 rounded-xl"
            style={{ background: 'var(--surface-container-highest)', boxShadow: 'var(--glass-shadow)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-[13px] font-medium mb-2" style={{ color: 'var(--text-primary)' }}>Insert link</p>
            <input
              autoFocus
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              placeholder="https://..."
              className="w-full px-3 py-2 rounded-lg text-[13px] outline-none"
              style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface)' }}
              onKeyDown={(e) => { if (e.key === 'Enter') applyLink(); if (e.key === 'Escape') setLinkDialogOpen(false); }}
            />
            <div className="flex justify-end gap-2 mt-3">
              <button className="px-3 py-1.5 rounded-lg text-[12px]" style={{ color: 'var(--muted)' }} onClick={() => setLinkDialogOpen(false)}>Cancel</button>
              <button className="px-3 py-1.5 rounded-lg text-[12px] text-white" style={{ background: 'var(--accent-fill)' }} onClick={applyLink}>Apply</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ToolbarBtn({ active, onClick, title, children }: { active: boolean; onClick: () => void; title: string; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className="p-1 rounded-md"
      style={{
        color: active ? 'var(--primary)' : 'var(--outline)',
        background: active ? 'var(--accent-subtle)' : 'transparent',
        transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
      }}
    >
      {children}
    </button>
  );
}

function SheetActionButton({
  icon,
  label,
  description,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-center gap-3 min-h-[52px] px-3 py-2 rounded-xl text-left transition-colors"
      style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface)' }}
    >
      <span
        className="flex items-center justify-center w-9 h-9 rounded-full flex-shrink-0"
        style={{ background: 'var(--accent-subtle)', color: 'var(--primary)' }}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-[0.875rem] font-semibold leading-tight">{label}</span>
        <span className="block text-[0.75rem] leading-snug mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
          {description}
        </span>
      </span>
    </button>
  );
}

function DesktopActionButton({
  icon,
  label,
  description,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-container)]"
      style={{ color: 'var(--on-surface)' }}
    >
      <span
        className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full"
        style={{ background: 'var(--accent-subtle)', color: 'var(--primary)' }}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-[0.8125rem] font-semibold leading-tight">{label}</span>
        <span className="mt-0.5 block truncate text-[0.72rem] leading-snug" style={{ color: 'var(--on-surface-variant)' }}>
          {description}
        </span>
      </span>
    </button>
  );
}
