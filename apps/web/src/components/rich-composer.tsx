'use client';

import { useRef, useEffect, useLayoutEffect, useCallback, useId, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useEditor, EditorContent } from '@tiptap/react';
import { Extension, Node, mergeAttributes, type JSONContent } from '@tiptap/core';
import { newlineInCode } from '@tiptap/pm/commands';
import { addAtStart, movedEnd, takeText } from '@/lib/composer-edits';
import { draftSession, giveBack, joinTexts, keepDraft, keptDraft, leaveCameBack, olderOnItsWay, onGivenBack, takeCameBack, takePlace, whyNotSent, type Place } from '@/lib/composer-text';
import { draftWaitsForItsPerson } from '@/lib/chat-drafts';
import { hasClipboardImagePaste } from '@/lib/clipboard-images';
import Link from '@tiptap/extension-link';
import { withOwnLinkClass } from '@deft/doc-schema/own-classes';
import { createBaseExtensions } from '@/lib/editor/shared-config';
import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
import { registerChatCommands } from '@/lib/editor/chat-commands';
import { forwardMenuCommand, interceptsBare, interceptsWithArgs, offersCommand } from '@/lib/slash-command-gate';
import { CodeBlock } from '@/lib/editor/blocks/code-block';
import { linkAddress } from '@/lib/editor/link-address';
import { sentHtml } from '@/lib/editor/sent-html';
import { onTouchKeyboard } from '@/lib/editor/touch-keyboard';
import { useBottomDock, useDockPopup } from '@/lib/bottom-dock';
import { dateKeyInUserTimezone, userWallTimeToIso, wallTimePartsInUserTimezone } from '@/lib/time';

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

/** The shortcut the button names. The editor's own, Mod+Shift+S, goes on working. */
const StrikeShortcut = Extension.create({
  name: 'strikeShortcut',
  addKeyboardShortcuts() {
    return { 'Mod-Shift-x': () => this.editor.commands.toggleStrike() };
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
import { isComposingKey } from '@/lib/composing-key';
import { isComposerLinkShortcut, shortcutHint, useIsMac } from '@/lib/editor/shortcut-hint';
import { TaskAutocomplete } from './task-autocomplete';
import { MentionAutocomplete } from './mention-autocomplete';
import {
  mentionLookupAtCursor, mentionSelectionContent, suggestionTextBefore, taskQueryAtCursor, taskSelectionContent, type MentionSelection,
} from '@/lib/mention-suggestions';
import { nativeMentionsAvailable } from '@/lib/native-mentions';
import type { MentionReachContext } from '@/lib/mention-reach';
import { MentionReachNotes, useMentionReach } from './mention-reach-notes';
import { MobileActionSheet } from './mobile-action-sheet';
import { AppDialog, useOverlayDismiss } from './overlay-primitives';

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
  /**
   * Called when Send is pressed: takes what goes with the message out of the box then, and puts it back if this fails.
   * Posts once `turn.come()` resolves: messages sent there earlier may still be on their way. It is refused when the
   * message does not go any more.
   */
  onSend: (html: string, text: string, turn: SendTurn) => Promise<void>;
  /** The same for a message to be sent later. Nothing is ahead of it. */
  onScheduleSend?: (isoTime: string, html: string, text: string, turn: SendTurn) => Promise<void>;
  /** The person took the whole text out: what is written next is another message. */
  onEmptied?: () => void;
  pendingFiles: readonly PendingFile[];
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
  enableCustomEmoji?: boolean;
};

/**
 * `at` grows with each Send. `doc`: what stood in the box whose draft is kept under `draftKey`. `kept`: call it when the
 * message is kept for the page after this one, so that the draft leaves it out.
 */
export type SendTurn = { at: number; come: () => Promise<void>; doc: JSONContent; draftKey: string | null; kept: () => void };

/** A message taken out of the box: on its way, or waiting for the one before it. */
type Outgoing = {
  key: string | null;
  doc: JSONContent;
  /** It acts on the page, so it does not run after its box is closed. */
  command: boolean;
  /** People tagged in it who won't be told: their note comes back with the text. */
  untold: string[];
  /** A scheduled message is in no line: what is sent after it from its own box waits for `done`. */
  scheduled: boolean;
  place: Place;
  /** A command that still ran when its box closed: nothing waits for it any more. */
  alone?: boolean;
  /** Nothing holds it any more: until then it is part of the kept draft. */
  left: boolean;
  /** Kept by itself (lib/kept-sends.ts), and not in the draft. */
  kept?: boolean;
  /** Resolves once it was answered, or came back. */
  done: Promise<void>;
};

/** "/command args…" or a bare "/mute" that this box runs instead of posting it. */
function commandIn(text: string, only?: readonly string[]): { name: string; args: string } | null {
  const withArgs = text.trim().match(/^\/(\w+)\s+(.+)$/s);
  if (withArgs && interceptsWithArgs(withArgs[1]!.toLowerCase(), only)) return { name: withArgs[1]!.toLowerCase(), args: withArgs[2]!.trim() };
  const bare = text.trim().match(/^\/(\w+)$/);
  return bare && interceptsBare(bare[1]!.toLowerCase(), only) ? { name: bare[1]!.toLowerCase(), args: '' } : null;
}

/** A room left sooner than this after a message failed says why when it is opened again. */
const REASON_SEEN_MS = 300;

// Times to send at are the person's own: the time zone their messages and the scheduled list are shown in.
const wallTimeField = (at: Date) => { const { date, time } = wallTimePartsInUserTimezone(at); return `${date}T${time}`; };
/** The moment a day and time field names, or null for one that a clock change skips. */
function fromWallTimeField(value: string): Date | null {
  const [date = '', time = ''] = value.split('T');
  try { return new Date(userWallTimeToIso(date, time)); } catch { return null; }
}
function tomorrowAtNine(): Date {
  const [year, month, day] = dateKeyInUserTimezone(new Date()).split('-').map(Number);
  return new Date(userWallTimeToIso(new Date(Date.UTC(year!, month! - 1, day! + 1)).toISOString().slice(0, 10), '09:00'));
}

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
  onEmptied,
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
  enableCustomEmoji = false,
}: Props) {
  const isMac = useIsMac();
  // Kept draft: saved 400 ms after typing stops, and at once on unmount
  // (switching channel or thread), pagehide and a send that clears the box.
  // Each pending save carries the key it was typed under; composer-text refuses it
  // once the session this box was opened in has ended.
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const draftOfRef = useRef(draftSession());
  const pendingDraftRef = useRef<{ key: string; doc: JSONContent | null } | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // What this box sent that is not answered yet, in order. One is on its way at a time; the others wait.
  const lineRef = useRef<Outgoing[]>([]);
  const unsent = useCallback(() => lineRef.current.filter((message) => !message.left && !message.kept), []);
  // Where the text at the start of the box ends that came back, and is older than what is on its way.
  const olderEndRef = useRef(0);
  const flushDraft = useCallback(() => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = null;
    const pending = pendingDraftRef.current;
    pendingDraftRef.current = null;
    if (pending) keepDraft(pending.key, pending.doc, draftOfRef.current);
  }, []);
  const [focused, setFocused] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [desktopActionsOpen, setDesktopActionsOpen] = useState(false);
  const [customScheduleTime, setCustomScheduleTime] = useState('');
  const [customTimeProblem, setCustomTimeProblem] = useState('');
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
  const scheduleMenuRef = useRef<HTMLDivElement>(null);
  // Escape, or a press elsewhere, closes the open popup; the focus goes back to its button when it was inside.
  const closeDesktopActions = () => {
    if (desktopActionMenuRef.current?.contains(document.activeElement)) desktopActionBtnRef.current?.focus();
    setDesktopActionsOpen(false);
  };
  const closeSchedule = () => {
    if (scheduleMenuRef.current?.contains(document.activeElement)) scheduleBtnRef.current?.focus();
    setScheduleOpen(false);
  };
  useOverlayDismiss({ open: desktopActionsOpen, onClose: closeDesktopActions, refs: [desktopActionMenuRef, desktopActionBtnRef] });
  useOverlayDismiss({ open: scheduleOpen, onClose: closeSchedule, refs: [scheduleMenuRef, scheduleBtnRef] });
  // The schedule popup stands at the end of the page, so the focus is taken to it.
  const schedulePlaced = scheduleOpen && schedulePos !== null;
  useEffect(() => {
    if (schedulePlaced) scheduleMenuRef.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [schedulePlaced]);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [formatSheetOpen, setFormatSheetOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkProblem, setLinkProblem] = useState(false);
  const linkFieldRef = useRef<HTMLInputElement>(null);
  // The text is where the person was, whichever button opened the dialog.
  const linkReturnRef = useRef<HTMLElement | null>(null);
  const linkFieldId = useId();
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
  // The @ whose list was closed, by a pick or Escape: it stays closed for that one.
  const closedMentionRef = useRef<number | null>(null);
  const emojiBtnRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  useBottomDock(composerRef);
  // Drawn on the page, not in the message box, so it reports itself.
  useDockPopup(scheduleMenuRef);
  const onEditLastMessageRef = useRef(onEditLastMessage);
  onEditLastMessageRef.current = onEditLastMessage;
  const onEmptiedRef = useRef(onEmptied);
  onEmptiedRef.current = onEmptied;
  // True while Send takes the text out, not the person.
  const sendingTextRef = useRef(false);
  // Keep slash-command callback in a ref so the slash menu extension (baked
  // into the editor at mount) always sees the latest handler from props.
  const onSlashCommandRef = useRef(onSlashCommand);
  onSlashCommandRef.current = onSlashCommand;
  const slashOnlyRef = useRef(slashCommandsOnly);
  slashOnlyRef.current = slashCommandsOnly;
  const handledImagePastesRef = useRef(new WeakSet<Event>());
  // True while the / or @ popup has something to pick — `editorProps.handleKeyDown`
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
  const mentionSpaceRef = useRef(spaceId);
  mentionSpaceRef.current = spaceId;
  const placeholderRef = useRef(placeholder);
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...createBaseExtensions({
        surface: 'chat',
        placeholder: () => placeholderRef.current,
        disable: ['link', 'codeBlock', 'heading'],
        onChatCommand: (name, args) => forwardMenuCommand(onSlashCommandRef.current, slashOnlyRef.current, name, args, (message) => sendErrorRef.current(message)),
        chatCommandsOnly: () => slashOnlyRef.current,
        onMenuStateChange: (open) => { slashMenuOpenRef.current = open; },
        nativeMentionBroadcasts: broadcasts,
        onPersonTagged: (id) => personTaggedRef.current(id),
        mentionSpaceId: () => mentionSpaceRef.current,
      }),
      withOwnLinkClass(Link.configure({
        openOnClick: false,
        // As the link window writes it.
        defaultProtocol: 'https',
        HTMLAttributes: { class: 'deft-link' },
      })),
      MentionNode,
      CodeBlock,
      StrikeShortcut,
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
        // A mention popup can contain only setup help, with no selectable rows.
        if (event.key === 'Escape' && (showMentionsRef.current || autocompleteTakesKeysRef.current())) {
          event.stopPropagation();
          // It gives up a word of an input method: the list stays.
          if (isComposingKey({ nativeEvent: event })) return false;
          if (showMentionsRef.current) closedMentionRef.current = mentionRangeRef.current?.from ?? null;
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
            // The last message is still on its way: the one shown last is an older one.
            if (lineRef.current.length > 0) return true;
            onEditLastMessageRef.current();
            return true;
          }
        }
        // Enter sends, except where it means something else.
        if (event.key === 'Enter') {
          // It accepts a word of an input method.
          if (event.isComposing || event.keyCode === 229) return true;
          const chord = event.ctrlKey || event.metaKey;
          const { $from } = view.state.selection;
          const inCode = $from.parent.type.spec.code;
          // The editor's own Shift+Enter would leave the code block.
          if (event.shiftKey && !chord) return Boolean(inCode) && newlineInCode(view.state, view.dispatch);
          if (!event.shiftKey) {
            // The open / or @ list picks with Enter itself (Suggestion plugin).
            if (slashMenuOpenRef.current) return false;
            if (autocompleteTakesKeysRef.current()) {
              // # / @ autocomplete are React popups with document-level
              // listeners — prevent ProseMirror's default but let the
              // listener pick the highlighted option. Only while a popup is
              // open AND has an option: after Escape, or with no matches,
              // Enter sends.
              event.preventDefault();
              return true;
            }
            // The next line of code, the next point (or the end of the list on an empty one), a new line on a phone.
            // Ctrl or Cmd+Enter sends from there too.
            const inList = Array.from({ length: $from.depth }, (_, depth) => $from.node(depth + 1)).some((node) => node.type.name === 'listItem');
            if (!chord && (inCode || inList || onTouchKeyboard())) return false;
            event.preventDefault();
            handleSend();
            return true;
          }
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
    onTransaction: ({ editor, transaction }) => {
      olderEndRef.current = movedEnd(olderEndRef.current, transaction.mapping);
      if (closedMentionRef.current !== null) {
        const at = transaction.mapping.mapResult(closedMentionRef.current, 1);
        closedMentionRef.current = at.deletedAfter ? null : at.pos;
      }
      // An empty box has one empty paragraph, of size 2.
      if (transaction.docChanged && transaction.before.content.size > 2 && editor.isEmpty && !sendingTextRef.current) onEmptiedRef.current?.();
    },
    onUpdate: ({ editor }) => {
      setContentVersion((v) => v + 1);
      if (draftKeyRef.current) {
        pendingDraftRef.current = { key: draftKeyRef.current, doc: joinTexts([...unsent().map((m) => m.doc), editor.getJSON()]) };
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
      const atMatch = nativeMentionsAvailable() ? null : mentionLookupAtCursor(suggestionTextBefore(editor.state.doc, from));
      if (!atMatch || from - atMatch.length !== closedMentionRef.current) closedMentionRef.current = null;
      if (atMatch && closedMentionRef.current === null) {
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
  // Another name for the room: an empty box says it at once.
  useEffect(() => {
    if (placeholderRef.current === placeholder) return;
    placeholderRef.current = placeholder;
    if (editor) editor.view.dispatch(editor.state.tr);
  }, [placeholder, editor]);
  const mentionReachState = useMentionReach(editor, mentionReach);
  personTaggedRef.current = mentionReachState.tagged;

  useEffect(() => {
    if (!editor) return;
    // Not while sending: a box that is turned off loses the focus, and a phone closes its keyboard.
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  // Restore only the draft kept under exactly this key, then save on the way out.
  // In the layout phase, as below: a box taken off the screen lets go of its draft in the same moment.
  useLayoutEffect(() => {
    if (!editor || !draftKey) return;
    draftOfRef.current = draftSession();
    const kept = keptDraft(draftKey);
    if (editor.isEmpty) {
      if (kept) {
        editor.commands.setContent(kept, { emitUpdate: false });
        // Nothing hears of it otherwise: Send would stay grey beside the kept text.
        setContentVersion((v) => v + 1);
      }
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

  // Sending takes the text out of the box and out of the kept draft at once, so a switch back or a reload never offers
  // it to send twice, and the box is free for the next message. Refused: the text comes back before anything newer.
  const mountedRef = useRef(true);
  /** Why a message was not sent, until that was on the screen long enough to be seen. */
  const unsaidRef = useRef<{ why: string } | null>(null);
  /** Keeps what has not left yet: the messages that wait, then the box. */
  const keepUnsent = useCallback((waiting: Outgoing[] = unsent()) => {
    if (!editor || !draftKeyRef.current) return;
    pendingDraftRef.current = { key: draftKeyRef.current, doc: joinTexts([...waiting.map((m) => m.doc), editor.getJSON()]) };
    flushDraft();
  }, [editor, flushDraft, unsent]);
  const receive = useCallback((doc: JSONContent | null, why: string, at: number) => {
    if (editor && doc) {
      const end = addAtStart(editor, doc, olderEndRef.current);
      if (!olderOnItsWay(draftKeyRef.current, at)) olderEndRef.current = end;
    }
    keepUnsent();
    if (!why) return;
    const unsaid = { why };
    unsaidRef.current = unsaid;
    setTimeout(() => { if (unsaidRef.current === unsaid) unsaidRef.current = null; }, REASON_SEEN_MS);
    setSendError(why);
  }, [editor, keepUnsent]);
  /** It does not go, nor do those sent after it from this box: they were written to follow it. Their texts come back, in order. */
  const takeBack = useCallback((message: Outgoing, why = '') => {
    const { key, place } = message;
    const back = lineRef.current.splice(lineRef.current.indexOf(message), message.alone ? 1 : Infinity);
    const docs = back.map((one) => one.doc);
    if (place.over && !draftWaitsForItsPerson(key)) { /* What a session left running puts nothing in the box of the next. */ }
    else if (!mountedRef.current) giveBack(key, docs, why, place);
    else {
      receive(joinTexts(docs), why, place.at);
      for (const id of back.flatMap((one) => one.untold)) personTaggedRef.current(id);
    }
    // Only now, so that what is sent after it comes back after it.
    for (const one of back) one.place.leave();
  }, [receive]);

  const latestRef = useRef({ disabled, onSend, onScheduleSend, onSlashCommand });
  latestRef.current = { disabled, onSend, onScheduleSend, onSlashCommand };
  const send = (isoTime?: string) => {
    if (!editor) return;
    const line = lineRef.current;
    const html = sentHtml(editor.state);
    const text = editor.getText();
    const command = !isoTime && onSlashCommand ? commandIn(text, slashCommandsOnly) : null;
    const last = line.at(-1);
    // In the room's line it is behind the last one already, and need not wait for that one's answer itself.
    const inLine = Boolean(draftKey) && last?.key === draftKey && !last.scheduled;
    const place = takePlace(isoTime ? null : draftKey, inLine ? undefined : last?.done);
    sendingTextRef.current = true;
    const doc = takeText(editor);
    sendingTextRef.current = false;
    const message: Outgoing = {
      key: draftKey, command: Boolean(command), scheduled: Boolean(isoTime), place, left: place.first, done: Promise.resolve(),
      untold: mentionReachState.notes.map((note) => note.id), doc,
    };
    line.push(message);
    keepUnsent();
    setSending(true);
    setSendError('');
    unsaidRef.current = null;
    const come = async () => {
      await place.turn;
      if (message.left) return;
      if (latestRef.current.disabled) {
        takeBack(message);
        throw new Error('Failed to send message');
      }
      message.left = true;
      if (mountedRef.current) keepUnsent();
    };
    const deliver = async () => {
      const page = latestRef.current;
      const turn: SendTurn = { at: place.at, come, doc, draftKey, kept: () => { message.kept = true; keepUnsent(); } };
      if (isoTime) return page.onScheduleSend?.(isoTime, html, text, turn);
      if (!command) return page.onSend(html, text, turn);
      await come();
      return latestRef.current.onSlashCommand?.(command.name, command.args);
    };
    const finish = (failure: string | null) => {
      const index = line.indexOf(message);
      // Not there: it came back already.
      if (index >= 0 && failure === null) line.splice(index, 1);
      else if (index >= 0) takeBack(message, failure!);
      place.leave();
      setSending(line.length > 0);
      if (failure !== null || !isoTime || !mountedRef.current) return;
      setCustomScheduleTime('');
      setCustomTimeProblem('');
      setScheduleOpen(false);
      // Back to the text, unless the person has gone on to something else meanwhile.
      const at = document.activeElement;
      if (at && (scheduleMenuRef.current?.contains(at) || scheduleBtnRef.current === at)) editor.commands.focus();
    };
    message.done = deliver().then(() => finish(null), (error: unknown) => finish(
      whyNotSent(error, isoTime ? 'Failed to schedule message' : command ? 'Failed to run command' : undefined),
    ));
  };

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      // The messages that wait still go to their room. A command does not, nor what was written to follow it.
      const command = unsent().find((message) => message.command);
      if (command) takeBack(command);
      // One that runs already may never be answered: the room's next messages do not wait for it.
      for (const running of lineRef.current) {
        if (!running.command) continue;
        running.alone = true;
        running.place.leave();
      }
      mountedRef.current = false;
      if (unsent().length === 0) return;
      keepUnsent([]);
      // The page closes before they could go: kept.
      window.addEventListener('pagehide', () => {
        const [first] = unsent();
        if (first) takeBack(first);
      }, { once: true });
    };
  }, [keepUnsent, takeBack, unsent]);

  // This room's box was closed with a message on its way that then failed, and is open again.
  useLayoutEffect(() => {
    if (!editor || !draftKey) return;
    const stop = onGivenBack(draftKey, receive);
    // It failed while no box was open here: its text is in the kept draft, shown above.
    const back = takeCameBack(draftKey);
    if (back) {
      const { doc } = editor.state;
      olderEndRef.current = 0;
      for (let block = 0; block < Math.min(back.blocks, doc.childCount); block += 1) olderEndRef.current += doc.child(block).nodeSize;
      if (back.message) setSendError(back.message);
    }
    return () => {
      stop();
      let blocks = 0;
      editor.state.doc.forEach((node, from) => { if (from + node.nodeSize <= olderEndRef.current) blocks += 1; });
      leaveCameBack(draftKey, { message: unsaidRef.current?.why ?? '', blocks }, draftOfRef.current);
    };
  }, [draftKey, editor, receive]);

  const attached = pendingFiles.length + pendingDocumentCount;
  const handleSend = () => {
    if (!editor || disabled || (!editor.getText().trim() && attached === 0)) return;
    send();
  };

  const handleScheduleSend = (isoTime: string) => {
    if (!editor || !onScheduleSend || lineRef.current.length > 0 || disabled) return;
    if (pendingDocumentCount > 0) {
      setSendError(`${SCHEDULE_WITH_DOCUMENTS}.`);
      return;
    }
    if (!editor.getText().trim() && pendingFiles.length === 0) return;
    send(isoTime);
  };

  const openLinkDialogRef = useRef(() => {});
  // Ctrl/Cmd+K with text selected in the composer is Link; anywhere else it stays Search. Heard in the capture
  // phase: Search listens on the same document, was set up first, and would otherwise open before this ran.
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      // Empty when either the editor or the browser says so: the editor takes the browser's selection a moment later.
      if (!editor?.isFocused || !isComposerLinkShortcut(e, editor.state.selection.empty || Boolean(window.getSelection()?.isCollapsed))) return;
      e.preventDefault();
      openLinkDialogRef.current();
    }
    document.addEventListener('keydown', handleKey, true);
    return () => document.removeEventListener('keydown', handleKey, true);
  }, [editor]);

  const openLinkDialog = () => {
    setLinkUrl(editor?.getAttributes('link').href || '');
    setLinkProblem(false);
    setLinkDialogOpen(true);
  };
  openLinkDialogRef.current = openLinkDialog;

  const applyLink = () => {
    if (!editor) return;
    const typed = linkUrl.trim();
    const href = linkAddress(typed);
    if (typed && !href) {
      setLinkProblem(true);
      return;
    }
    const chain = editor.chain().focus();
    if (!href) chain.extendMarkRange('link').unsetLink().run();
    // Nothing to put it on: the address itself is the link.
    else if (editor.state.selection.empty && !editor.isActive('link')) {
      chain.insertContent([{ type: 'text', text: typed, marks: [{ type: 'link', attrs: { href } }] }, { type: 'text', text: ' ' }]).run();
    } else chain.extendMarkRange('link').setLink({ href }).run();
    setLinkDialogOpen(false);
    setLinkUrl('');
  };

  const handleEmoji = (emoji: string) => {
    if (!editor) {
      return;
    }
    if (/^:[a-zA-Z0-9_]+:$/.test(emoji)) {
      const {
        doc,
        selection: { from, to, $from, $to },
      } = editor.state;
      const before =
        $from.parent.isTextblock && from > $from.start()
          ? doc.textBetween(from - 1, from, '', '')
          : '';
      const after =
        $to.parent.isTextblock && to < $to.end()
          ? doc.textBetween(to, to + 1, '', '')
          : '';
      const value = `${/[a-zA-Z0-9_]/.test(before) ? ' ' : ''}${emoji}${/[a-zA-Z0-9_]/.test(after) ? ' ' : ''}`;
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          tr.insertText(value);
          return true;
        })
        .run();
    } else {
      editor.chain().focus().insertContent(emoji).run();
    }
    setEmojiOpen(false);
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
      closedMentionRef.current = range.from;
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

  if (linkDialogOpen) linkReturnRef.current = editor.view.dom;

  const hasText = editor.getText().trim().length > 0;
  const hasContent = hasText || attached > 0;
  const canSend = !disabled && hasContent;
  const runSheetAction = (action: () => void | Promise<void>) => {
    setFormatSheetOpen(false);
    void Promise.resolve().then(action).catch((error) => {
      setSendError(whyNotSent(error, 'Failed to run command'));
    });
  };
  const runDesktopAction = (action: () => void | Promise<void>) => {
    setDesktopActionsOpen(false);
    void Promise.resolve().then(action).catch((error) => {
      setSendError(whyNotSent(error, 'Failed to run command'));
    });
  };

  return (
    <div className="flex-shrink-0 relative px-3 md:px-4 pt-2" style={{ paddingBottom: 'max(14px, env(safe-area-inset-bottom))' }} ref={composerRef}>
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
        className={`overflow-visible rounded-[var(--radius-2xl)] border ${focused ? 'outline-2 outline-[var(--primary-container)]' : ''}`}
        style={{ background: 'var(--surface-container)', borderColor: 'var(--input-border)', boxShadow: 'var(--shadow-card)' }}
      >
        {/* Legacy desktop formatting strip is intentionally hidden; desktop now uses the bottom work dock rail. */}
        <div
          className="hidden"
        >
          <ToolbarBtn
            active={editor.isActive('bold')}
            onClick={() => editor.chain().focus().toggleBold().run()}
            title={shortcutHint('Bold', 'Mod+B', isMac)}
          >
            <Bold size={16} strokeWidth={1.7} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('italic')}
            onClick={() => editor.chain().focus().toggleItalic().run()}
            title={shortcutHint('Italic', 'Mod+I', isMac)}
          >
            <Italic size={16} strokeWidth={1.7} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('strike')}
            onClick={() => editor.chain().focus().toggleStrike().run()}
            title={shortcutHint('Strikethrough', 'Mod+Shift+X', isMac)}
          >
            <Strikethrough size={16} strokeWidth={1.7} />
          </ToolbarBtn>

          <div className="w-px h-4 mx-0.5" style={{ background: 'var(--outline-variant)', opacity: 0.4 }} />

          <ToolbarBtn
            active={editor.isActive('code')}
            onClick={() => editor.chain().focus().toggleCode().run()}
            title={shortcutHint('Inline code', 'Mod+E', isMac)}
          >
            <Code size={16} strokeWidth={1.7} />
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
            <List size={16} strokeWidth={1.7} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('orderedList')}
            onClick={() => editor.chain().focus().toggleOrderedList().run()}
            title="Numbered list"
          >
            <ListOrdered size={16} strokeWidth={1.7} />
          </ToolbarBtn>
          <ToolbarBtn
            active={editor.isActive('blockquote')}
            onClick={() => editor.chain().focus().toggleBlockquote().run()}
            title="Blockquote"
          >
            <Quote size={16} strokeWidth={1.7} />
          </ToolbarBtn>

          <div className="w-px h-4 mx-0.5" style={{ background: 'var(--outline-variant)', opacity: 0.4 }} />

          <ToolbarBtn
            active={editor.isActive('link')}
            onClick={openLinkDialog}
            title={shortcutHint('Link', 'Mod+K', isMac)}
          >
            <LinkIcon size={16} strokeWidth={1.7} />
          </ToolbarBtn>
        </div>

        {/* Mobile composer action sheet - work actions first, then insert + format. */}
        <MobileActionSheet
          open={formatSheetOpen}
          onClose={() => setFormatSheetOpen(false)}
          title="Compose actions"
        >
          <div className="deft-label px-1 pb-2">Work</div>
          <div className="mb-4 grid grid-cols-1">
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
          <div className="deft-label px-1 pb-2">Insert</div>
          <div className="grid grid-cols-4 gap-2 mb-3">
            <button
              type="button"
              onClick={() => { setFormatSheetOpen(false); onFileSelect(); }}
              aria-label="Attach file"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
                className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              <Smile size={18} strokeWidth={1.5} />
              <span className="text-[0.6875rem]">Emoji</span>
            </button>
            {onClipRecord && (
              <button
                type="button"
                onClick={() => { setFormatSheetOpen(false); onClipRecord(); }}
                aria-label="Record audio clip"
                className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                <Mic size={18} strokeWidth={1.5} />
                <span className="text-[0.6875rem]">Voice</span>
              </button>
            )}
          </div>

          {/* Format section */}
          <div className="deft-label px-1 pb-2">Format</div>
          <div className="grid grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => { editor.chain().focus().toggleBold().run(); setFormatSheetOpen(false); }}
              aria-label="Bold"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
              onClick={() => { setFormatSheetOpen(false); openLinkDialog(); }}
              aria-label="Link"
              className="flex flex-col items-center justify-center gap-1 min-h-[44px] p-2 rounded-[var(--radius-md)]"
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
            enableCustomEmoji={enableCustomEmoji}
            customSelectMode={enableCustomEmoji ? 'shortcode' : undefined}
            onSelect={handleEmoji}
            onClose={() => setEmojiOpen(false)}
          />
        )}

        {/* The text on top, its tools in a row under it: the same order on a phone, where formatting is in the "+" sheet. */}
        <div
          className="max-h-[150px] min-w-0 overflow-y-auto px-3.5 pb-1 pt-3 md:max-h-[220px]"
          onPasteCapture={(e) => {
            if (!hasClipboardImagePaste(e.clipboardData)) return;
            // Capture standalone image pastes (including image + HTML without plain text) before ProseMirror's native paste handler runs.
            handledImagePastesRef.current.add(e.nativeEvent);
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopPropagation();
            onPaste(e);
          }}
          onPaste={(e) => {
            if (handledImagePastesRef.current.has(e.nativeEvent)) return;
            onPaste(e);
          }}
        >
          <EditorContent editor={editor} />
        </div>

        <MentionReachNotes notes={mentionReachState.notes} className="px-3.5 pt-1" />
        {sendError && (
          <div className="px-3.5 pt-1 text-[13px]" role="alert" style={{ color: 'var(--danger)' }}>
            {sendError} Your draft and attachments are still here.
          </div>
        )}

        {/* Upload progress */}
        {uploading && (
          <div className="px-3.5 py-1">
            <div className="flex items-center gap-2">
              <div className="flex-1 h-1 rounded-full overflow-hidden" style={{ background: 'var(--surface-container-highest)' }}>
                <div className="h-full rounded-full" style={{ background: 'var(--primary-container)', width: `${uploadProgress}%`, transition: 'width 200ms' }} />
              </div>
              <span className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}>{uploadProgress}%</span>
            </div>
          </div>
        )}

        {/* Pending files */}
        {pendingFiles.length > 0 && (
          <div className="px-3 py-1.5 flex gap-2 flex-wrap">
            {pendingFiles.map((file) => (
              <div
                key={file.id}
                className="flex items-center gap-1.5 rounded-[var(--radius-md)] py-0.5 pl-2.5 pr-0.5 text-[12px]"
                style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
              >
                {isImageType(file.type) ? <ImageIcon size={14} aria-hidden /> : <FileText size={14} aria-hidden />}
                <span className="max-w-[160px] truncate" title={file.name}>{file.name}</span>
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => onRemovePendingFile(file.id)} className="deft-icon-button">
                  <X size={14} strokeWidth={1.7} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Work actions, format, insert, then schedule and Send at the end. In a narrow thread the tools wrap and Send stays. */}
        <div className="flex items-end gap-2 px-2 pb-2 pt-1">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5">
            <button
              type="button"
              onClick={() => setFormatSheetOpen(true)}
              aria-label="Open composer actions"
              aria-expanded={formatSheetOpen}
              className="deft-icon-button md:hidden"
            >
              <Plus size={18} strokeWidth={1.7} />
            </button>
            <div className="relative hidden md:block">
              <button
                ref={desktopActionBtnRef}
                type="button"
                onClick={() => setDesktopActionsOpen((open) => !open)}
                aria-label="Open compose actions"
                aria-expanded={desktopActionsOpen}
                className="deft-icon-button"
                style={desktopActionsOpen ? { color: 'var(--primary)', background: 'var(--accent-subtle)' } : undefined}
                title="Compose actions"
              >
                <Plus size={16} strokeWidth={1.7} />
              </button>
              {desktopActionsOpen && (
                <div
                  ref={desktopActionMenuRef}
                  data-dock-popup=""
                  className="deft-menu-surface absolute bottom-full left-0 z-50 mb-2 w-72 p-1.5"
                  style={{ '--motion-origin': 'bottom left' } as CSSProperties}
                >
                  <div className="deft-label px-2.5 pb-1 pt-1.5">Work actions</div>
                  <div>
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

            {/* By touch the buttons are 44px: in a narrow panel they then wrap one by one, in two rows instead of four. */}
            <div className="hidden flex-wrap items-center md:flex md:pointer-coarse:contents">
              <ToolbarBtn
                active={editor.isActive('bold')}
                onClick={() => editor.chain().focus().toggleBold().run()}
                title={shortcutHint('Bold', 'Mod+B', isMac)}
              >
                <Bold size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('italic')}
                onClick={() => editor.chain().focus().toggleItalic().run()}
                title={shortcutHint('Italic', 'Mod+I', isMac)}
              >
                <Italic size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('strike')}
                onClick={() => editor.chain().focus().toggleStrike().run()}
                title={shortcutHint('Strikethrough', 'Mod+Shift+X', isMac)}
              >
                <Strikethrough size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('code')}
                onClick={() => editor.chain().focus().toggleCode().run()}
                title={shortcutHint('Inline code', 'Mod+E', isMac)}
              >
                <Code size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('codeBlock')}
                onClick={() => editor.chain().focus().toggleCodeBlock().run()}
                title="Code block"
              >
                <CodeSquare size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('bulletList')}
                onClick={() => editor.chain().focus().toggleBulletList().run()}
                title="Bullet list"
              >
                <List size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('orderedList')}
                onClick={() => editor.chain().focus().toggleOrderedList().run()}
                title="Numbered list"
              >
                <ListOrdered size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('blockquote')}
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
                title="Blockquote"
              >
                <Quote size={16} strokeWidth={1.7} />
              </ToolbarBtn>
              <ToolbarBtn
                active={editor.isActive('link')}
                onClick={openLinkDialog}
                title={shortcutHint('Link', 'Mod+K', isMac)}
              >
                <LinkIcon size={16} strokeWidth={1.7} />
              </ToolbarBtn>
            </div>

            <div className="flex items-center md:pointer-coarse:contents">
            <button
              type="button"
              className="deft-icon-button"
              title="Attach file"
              onClick={onFileSelect}
            >
              <Paperclip size={16} strokeWidth={1.7} />
            </button>
            <div className="relative">
              <button
                ref={emojiBtnRef}
                type="button"
                className="deft-icon-button"
                aria-expanded={emojiOpen}
                title="Emoji"
                onClick={() => setEmojiOpen(!emojiOpen)}
              >
                <Smile size={16} strokeWidth={1.7} />
              </button>
            </div>
            {onClipRecord && (
              <button
                type="button"
                className="deft-icon-button"
                title="Record audio clip"
                onClick={onClipRecord}
              >
                <Mic size={16} strokeWidth={1.7} />
              </button>
            )}
          </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onScheduleSend && (hasContent || scheduleOpen) && (
              <div className="relative hidden md:block">
                <button ref={scheduleBtnRef} type="button" onClick={() => { if (!sending) setScheduleOpen(!scheduleOpen); }} aria-disabled={sending || undefined} disabled={disabled || pendingDocumentCount > 0}
                  aria-expanded={scheduleOpen} className="deft-icon-button"
                  title={pendingDocumentCount > 0 ? SCHEDULE_WITH_DOCUMENTS : 'Schedule send'}>
                  <Clock size={16} strokeWidth={1.7} />
                </button>
                {scheduleOpen && schedulePos && createPortal(
                  <>
                    <div className="fixed inset-0 z-40" onClick={closeSchedule} />
                  <div
                    ref={scheduleMenuRef}
                    role="dialog"
                    aria-label="Schedule send"
                    onKeyDown={(event) => {
                      // Tab past either end leaves the popup, back at its button.
                      if (event.key !== 'Tab') return;
                      const stops = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input');
                      if (event.target !== stops[event.shiftKey ? 0 : stops.length - 1]) return;
                      event.preventDefault();
                      closeSchedule();
                    }}
                    // On a phone sideways the day and time are larger, and need the room.
                    className="deft-menu-surface fixed z-50 w-64 overflow-y-auto py-1.5 [@media(pointer:coarse)_and_(max-height:500px)]:w-80"
                    style={{
                      top: schedulePos.top,
                      right: schedulePos.right,
                      // On a phone sideways there is less room above the box than it needs: it scrolls.
                      maxHeight: Math.max(0, schedulePos.top - 8),
                      transform: 'translateY(-100%)',
                      // Its translate comes before the grow, so the top of its own box is the edge at the button (motion 170).
                      '--motion-origin': 'top right',
                    } as CSSProperties}
                  >
                    <div className="deft-label px-4 pb-1 pt-1.5">Schedule for</div>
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
                            : tomorrowAtNine();
                          void handleScheduleSend(time.toISOString());
                        }}
                        // Not `disabled` while it is being saved: the focus would be lost.
                        aria-disabled={sending || undefined}
                        disabled={disabled}
                        type="button"
                        className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center px-3 py-1.5 text-left text-[13px]"
                      >
                        {opt.label}
                      </button>
                    ))}
                    <div className="h-px my-1" style={{ background: 'var(--ghost-border)' }} />
                    <div className="space-y-1.5 px-4 py-1.5">
                      <label htmlFor={`${linkFieldId}-time`} className="deft-label block">Custom time</label>
                      <div className="flex items-center gap-1.5">
                        <input
                          id={`${linkFieldId}-time`}
                          type="datetime-local"
                          value={customScheduleTime}
                          min={wallTimeField(new Date(Date.now() + 60000))}
                          onChange={(e) => { setCustomScheduleTime(e.target.value); setCustomTimeProblem(''); }}
                          aria-invalid={customTimeProblem ? true : undefined}
                          aria-describedby={customTimeProblem ? `${linkFieldId}-time-problem` : undefined}
                          className="deft-input min-w-0 flex-1 !px-2 !text-[12px]"
                        />
                        <button
                          aria-disabled={sending || undefined}
                          disabled={!customScheduleTime || disabled}
                          onClick={() => {
                            const time = fromWallTimeField(customScheduleTime);
                            if (!time) setCustomTimeProblem('There is no such time on that day. Choose another one.');
                            else if (time.getTime() <= Date.now()) setCustomTimeProblem('This time has passed. Choose a later one.');
                            else void handleScheduleSend(time.toISOString());
                          }}
                          type="button"
                          className="deft-btn deft-btn-secondary deft-btn-sm"
                        >
                          Send
                        </button>
                      </div>
                      {customTimeProblem && <p id={`${linkFieldId}-time-problem`} role="alert" className="text-[12px] leading-4" style={{ color: 'var(--danger)' }}>{customTimeProblem}</p>}
                    </div>
                    {onViewScheduled && (
                      <>
                        <div className="h-px my-1" style={{ background: 'var(--ghost-border)' }} />
                        <button
                          onClick={() => {
                            closeSchedule();
                            onViewScheduled();
                          }}
                          type="button"
                          className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center px-3 py-1.5 text-left text-[13px]"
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
            {/* Pressing Send leaves the focus where it is: in the box, or nowhere on a phone with its keyboard closed.
                The grey button too, as the second press of a double one lands on it: the browser reports only pointerdown there. */}
            <span className="inline-flex" onMouseDown={(event) => event.preventDefault()} onPointerDown={(event) => { if (!canSend) event.preventDefault(); }}>
            {[{ label: 'Send message', at: 'md:hidden' }, { label: 'Send message from composer toolbar', at: 'hidden md:inline-flex' }].map(({ label, at }) => (
              <button
                key={label}
                type="button"
                onClick={(event) => {
                  handleSend();
                  // Pressed with the keyboard, the button had the focus, and is grey from here on.
                  if (event.detail === 0 && document.activeElement === event.currentTarget) editor.commands.focus();
                }}
                disabled={!canSend}
                aria-label={label}
                className={`deft-btn deft-btn-primary h-8 w-8 !p-0 ${at}`}
              >
                <Send size={16} strokeWidth={1.9} aria-hidden />
              </button>
            ))}
            </span>
          </div>
        </div>
      </div>

      {/* Link dialog */}
      {linkDialogOpen && (
        <AppDialog title="Insert link" width={360} onClose={() => setLinkDialogOpen(false)} initialFocusRef={linkFieldRef} returnFocusRef={linkReturnRef}
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="deft-btn deft-btn-ghost" onClick={() => setLinkDialogOpen(false)}>Cancel</button>
              <button type="button" className="deft-btn deft-btn-primary" onClick={applyLink}>Apply</button>
            </div>
          )}>
          <label htmlFor={linkFieldId} className="deft-label mb-1.5 block">Address</label>
          <input
            id={linkFieldId}
            ref={linkFieldRef}
            value={linkUrl}
            onChange={(e) => { setLinkUrl(e.target.value); setLinkProblem(false); }}
            placeholder="https://..."
            className="deft-input"
            aria-invalid={linkProblem || undefined}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); applyLink(); } }}
          />
          {linkProblem && <p role="alert" className="mt-1.5 text-[13px]" style={{ color: 'var(--danger)' }}>This address can’t be a link.</p>}
        </AppDialog>
      )}
    </div>
  );
}

function ToolbarBtn({ active, onClick, title, children }: { active: boolean; onClick: () => void; title: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className="deft-icon-button"
      style={active ? { color: 'var(--primary)', background: 'var(--accent-subtle)' } : undefined}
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
      className="deft-menu-item flex w-full items-center gap-3 px-2 py-2 text-left"
    >
      <span aria-hidden className="flex-shrink-0">{icon}</span>
      <span className="min-w-0">
        <span className="block text-[14px] font-semibold leading-tight" style={{ color: 'var(--on-surface)' }}>{label}</span>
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
      className="deft-menu-item flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left"
    >
      <span aria-hidden className="flex-shrink-0">{icon}</span>
      <span className="min-w-0">
        <span className="block text-[13px] font-semibold leading-tight" style={{ color: 'var(--on-surface)' }}>{label}</span>
        <span className="mt-0.5 block truncate text-[12px] leading-snug" style={{ color: 'var(--on-surface-variant)' }}>
          {description}
        </span>
      </span>
    </button>
  );
}
