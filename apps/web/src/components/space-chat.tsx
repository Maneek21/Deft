'use client';
import { NativeMentionMarkdown } from './native-mention-markdown';
import { isComposingKey } from '@/lib/composing-key';
import { isThreadlessChannelMessageDestination, navigateMessageLink } from './message-link-navigation';
import { DeftyWorkingIndicator, useDeftyWorking, visibleDeftyWork } from './defty-working-indicator';
import { resolveAgentCitationLink } from '@/lib/agent-citations';
import { splitChatMarkdownBlocks, escapeChatCode } from '@/lib/chat-markdown-blocks';
import { NativeMentionContent } from '@/components/native-mention-content';
import { SentBySchedule } from '@/components/sent-by-schedule';
import { AnchoredOverlay } from '@/components/overlay-primitives';

import { decorateSpaceChatHtml, formatChatInline, isSafeChatHref } from '@/lib/chat-links';
import { supportsChatBroadcasts } from '@/lib/mention-suggestions';

import React, { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { api, hasReadAhead } from '@/lib/api';
import { agentAccessNotice, onAddAgentToRoom, sayAgentsNotInRoom } from '@/lib/agent-access';
import { tryChatWrite } from '@/lib/chat-write';
import { createNoteInChat, deftyOpenProblem, openDeftyDmOutcome } from '@/lib/quick-actions';
import { sanitizeHtml } from '@/lib/sanitize';
import { forwardedMarkdown, isForwardedAnswer } from '@/lib/forwarded-answer';
import { ForwardedAnswer } from './forwarded-answer';
import { getSocket } from '@/lib/socket';
import { useMessageKnowledge } from '@/hooks/use-message-knowledge';
import { KnowledgeBadge, KnowledgeDotLine, MessageEndDot } from './knowledge-dot';
import { knowledgeActionsLabel, knowledgeHref, knowledgeOpenLabel, type KnowledgeMark } from '@/lib/knowledge-dot';
import { knowledgeSaveLabel, knowledgeSaveRequest, knowledgeSavedNotice, savingToKnowledge } from '@/lib/save-to-knowledge';
import { onMemberJoined } from '@/lib/public-spaces';
import { ChatMessageEventScope, createChatMessageNewHandler } from '@/lib/chat-message-event-scope';
import { openingJoinHandled, spaceJoined, subscribeToSpace, watchCatchUp, type CatchUpResult } from '@/lib/space-socket';
import { announceShown, newestShown, setRoomListShown } from '@/lib/chat-read-while-open';
import { applyMessageEvent, replayMessageEvents, type MessageEvent } from '@/lib/chat-message-events';
import { useAuth } from '@/lib/auth-context';
import { chatDraftKey } from '@/lib/chat-drafts';
import { clipboardImageFiles, hasClipboardImagePaste } from '@/lib/clipboard-images';
import { useChatContext } from '@/lib/chat-context';
import { HUDDLES_ENABLED } from '@/lib/feature-flags';
import { setCurrentSpaceMuted } from '@/lib/editor/chat-commands';
import {
  Pencil,
  Trash2,
  X,
  Smile,
  MessageSquare,
  Quote,
  Pin,
  MoreHorizontal,
  Copy,
  Image as ImageIcon,
  BookOpen,
  FileText,
  CheckSquare,
  Clock,
  Bookmark,
  Headphones,
  ChevronDown,
  ChevronRight,
  MailOpen,
  Forward,
  ScrollText,
} from 'lucide-react';
import { dateKeyInUserTimezone, formatDateTime, formatMessageTime, getUserTimezone, formatDayLabel, isSameDay, formatTimeWithSenderZone } from '@/lib/time';
import { SpaceChatHeader } from './space-chat-header';
import { NoticeSlot } from './notification-toasts';
import { NotificationLevels } from '@/lib/notification-levels';
import { EmojiPicker } from './emoji-picker';
import { displayEmoji } from '@/lib/emoji-data';
import { parseCustomEmojiToken, useCustomEmoji, type CustomEmojiItem } from '@/hooks/use-custom-emoji';
import { QUICK_REACTION_EMOJIS, useQuickReactionsEnabled } from '@/hooks/use-message-reaction';
import { CustomEmojiReaction } from './custom-emoji';
import {
  buildCustomEmojiByName,
  hasCustomShortcodeCandidate,
  isEligibleCustomEmojiMessage,
  isNonForwardedMessageMetadata,
  useDocumentCustomEmojiCopy,
  type ChatCustomEmojiContext,
} from './chat-emoji-text';
import { FileDropZone, useFileUpload, UploadProgress } from './file-upload';
import { BlockedFiles } from './blocked-files';
import { Lightbox } from './lightbox';
import { EmptyState } from './empty-state';
import { RichComposer, SCHEDULE_WITH_DOCUMENTS, type SendTurn } from './rich-composer';
import { SpaceMembersPanel } from './space-members-panel';
import { PinnedBar } from './pinned-messages';
import { MenuKeys, moveInToolbar, useTimesInView } from './message-tools';
import { SidePanelPlace, type PanelLies } from './side-panel-place';
import { usePins, type PinnedMessage } from '@/hooks/use-pins';
import { ScheduledPanel } from './scheduled-panel';
import { KnowledgePanel } from './knowledge-panel';
import { MobileActionSheet } from './mobile-action-sheet';
import { ClipCard } from './clip-card';
import { ProtectedDownload, ProtectedImage } from './protected-file';
import { AgentMessageBlocks, type AgentBlock, type AgentCitation } from './agent-message-blocks';
import { AgentActionCard } from './agent-action-card';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { roomActions, roomReceiptsKey, useRoomPendingApprovals, useRoomReceipts } from '@/hooks/use-room-receipts';
import { markRoomApprovalsStale, watchRoomApprovalsCatchUp } from '@/lib/room-approvals-read';
import { mutate as swrMutate } from 'swr';
import { ClipRecorder } from './clip-recorder';
import { UserProfileCard } from './user-profile-card';
import { PersonAvatar } from './person-avatar';
import { personName } from '@/lib/person-name';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { useAgentStates, useAgentUserIds } from '@/hooks/use-agent-states';
import { isAgentEmployeeAction, isDrawnChatMessage, placeActions, placementKey } from '@/lib/approval-place';
import { noteIn, useSteadyReading } from '@/hooks/use-steady-reading';
import { useHeldPlacement } from '@/hooks/use-held-placement';
import { useCommitPlacedUnder, useReservedReplies } from '@/hooks/use-reserved-replies';
import { messageSender, type SenderKind } from '@/lib/message-sender';
import { createReminderFromArgs } from '@/lib/reminder-command';
import { REMINDER_CHOICES, type ReminderChoice } from '@/lib/message-reminders';
import ConfirmDialog from './confirm-dialog';
import { useToast, withdrawToast } from './toast';
import { PART_MISSING } from '@/lib/load-part';
import { ForwardDialog } from './forward-dialog';
import { useKeepAtEnd } from '@/hooks/use-keep-at-end';
import { inlineApprovalDisplayContent } from '@/lib/agent-approval-copy';
import {
  ConversationReads,
  applyHistoryRead,
  cursorAfterMergingRead,
  historyRefused,
  HistoryReadError,
  mergeMessagesById,
  serverNextCursor,
  oldestHistoryCursor,
  readHistoryBackTo,
  readHistoryPage,
} from '@/lib/chat-history-merge';
import { forgetRoomHistory, visitRoomHistory } from '@/lib/room-history-cache';
import { savedForSends, withPendingSends } from '@/lib/pending-sends';
import { deleteMessage, messageDeleted, messagesRead, postMessage, SavedThenDeletedError, type BoxQuote } from '@/lib/room-outbox';
import { useRoomOutbox } from '@/hooks/use-room-outbox';
import { ChatLoadError } from './chat-load-error';
import { MessageDocuments, messageAuthor, messageLinkPreviews, useDocumentCardsRefresh } from './documents/document-card';
import { shownLinkPreviews, type LinkPreview } from '@/lib/saved-link-previews';
import { MESSAGE_TEXT } from './message-text';
import { EditBox } from './message-edit-box';
import { useMessageEdit } from '@/hooks/use-message-edit';
import { useTypingNames, useTypingSignal } from '@/hooks/use-typing';
import { messageTaskDraft, useMessageActions } from '@/hooks/use-message-actions';
import { JumpToLatestPill } from './jump-to-latest-pill';
import { CALL_ROOM } from '@/lib/bottom-dock';
import { DocumentPicker, PendingDocuments } from './documents/document-picker';
import { SpaceDocsTab, TaskFormOnItsWay, TaskFromChat } from './chat-parts';
import {
  approvalContinuationGate,
  approvalContinuationIdempotencyKey,
  approvalContinuationMessageBody,
} from '@/lib/approval-continuation';
import { stripHtml } from '@/lib/strip-html';
import { isTrustedSystemMessage, localDeliveryTime, quoteText, serializeQuotedMessage } from '@/lib/message-presentation';
import { leftAloneNote } from '@/lib/chat-place';
import { QuotedWords } from './quoted-words';
import { noteEmployeeIds, oneToOneDmAgent, settledAgentNotes, type NoteRoom, type NoteRoomMember } from '@/lib/settled-agent-note';
import { useArrivalMotion } from '@/lib/motion';

type Reaction = {
  emoji: string;
  count: number;
  users: string[];
};

type FileAttachment = {
  id: string;
  url: string;
  name: string;
  type: string;
  size: number;
  /** A picture's size, once known (ProtectedImage keeps its place). */
  width?: number;
  height?: number;
};

async function apiErrorMessage(res: Response, fallback: string) {
  const body = await res.json().catch(() => null);
  if (body && typeof body.error === 'string' && body.error.trim()) return body.error;
  if (body && typeof body.message === 'string' && body.message.trim()) return body.message;
  return fallback;
}

type Message = {
  space_id?: string;
  id: string;
  /** Set on a thread reply; the list here holds top-level messages. */
  parent_id?: string | null;
  content: string;
  user_id: string;
  user_name: string;
  user_avatar: string | null;
  user_kind?: SenderKind;
  is_deleted: boolean;
  is_pinned?: boolean;
  edited_at: string | null;
  created_at: string;
  reactions: Reaction[];
  user_timezone?: string | null;
  reply_count: number;
  latest_reply_at: string | null;
  has_unread_thread_replies?: boolean;
  file_ids: string[];
  files?: FileAttachment[];
  metadata?: Record<string, unknown> | null;
};

/** A new message as the live list holds it, whether it came from a socket `message:new` or a post's answer. */
function normalizeLiveMessage(msg: Message): Message {
  return { ...msg, reactions: msg.reactions ?? [], reply_count: msg.reply_count ?? 0, latest_reply_at: msg.latest_reply_at ?? null, file_ids: msg.file_ids ?? [] };
}

// formatTime, formatDayLabel, isSameDay imported from @/lib/time

function renderSimpleMarkdown(text: string): string {
  if (!text) return '';

  const htmlParts: string[] = [];
  for (const block of splitChatMarkdownBlocks(text)) {
    if (block.kind === 'code') {
      htmlParts.push(`<pre style="background:var(--surface-container-low);border-radius:6px;padding:12px 16px;font-family:var(--font-mono);font-size:0.75rem;line-height:1.5;margin:8px 0;overflow-x:auto"><code>${escapeChatCode(block.text)}</code></pre>`);
      continue;
    }
    const trimmed = block.text.trim();
    if (!trimmed) continue;

    // Check if entire paragraph is a list
    const lines = trimmed.split('\n');
    const allListItems = lines.every(l => /^[-*] /.test(l.trim()) || /^\d+\. /.test(l.trim()));
    if (allListItems && lines.length > 0) {
      const isOrdered = /^\d+\. /.test(lines[0]!.trim());
      const tag = isOrdered ? 'ol' : 'ul';
      const items = lines.map(l => {
        const content = l.trim().replace(/^[-*] |^\d+\. /, '');
        return `<li>${inlineFormat(content)}</li>`;
      }).join('');
      htmlParts.push(`<${tag} style="list-style:${isOrdered ? 'decimal' : 'disc'};padding-left:20px;margin:4px 0">${items}</${tag}>`);
      continue;
    }

    // Check for heading
    const h2Match = trimmed.match(/^## (.+)$/);
    if (h2Match) {
      htmlParts.push(`<h2 style="font-size:14px;font-weight:600;margin:12px 0 6px">${inlineFormat(h2Match[1]!)}</h2>`);
      continue;
    }
    const h3Match = trimmed.match(/^### (.+)$/);
    if (h3Match) {
      htmlParts.push(`<h3 style="font-size:14px;font-weight:600;margin:10px 0 4px">${inlineFormat(h3Match[1]!)}</h3>`);
      continue;
    }

    // Check for blockquote
    if (trimmed.startsWith('> ')) {
      const quoteContent = lines.map(l => l.replace(/^> ?/, '')).join('<br/>');
      // A soft panel (.deft-quote in globals.css), never a bar on one edge.
      htmlParts.push(`<blockquote class="deft-quote">${inlineFormat(quoteContent)}</blockquote>`);
      continue;
    }

    // Regular paragraph — handle single newlines as <br/>
    const paraHtml = lines.map(l => inlineFormat(l)).join('<br/>');
    htmlParts.push(`<p style="margin:0 0 8px 0">${paraHtml}</p>`);
  }

  let result = htmlParts.join('');

  return result;
}

const inlineFormat = formatChatInline;

function shouldGroup(prev: Message, curr: Message) {
  if (prev.user_id !== curr.user_id) return false;
  if (prev.is_deleted || curr.is_deleted) return false;
  return new Date(curr.created_at).getTime() - new Date(prev.created_at).getTime() < 5 * 60 * 1000;
}

function isImageType(type: string) {
  return type.startsWith('image/');
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Render inline formatting (bold, italic, strikethrough, inline code) */
function renderFormattedText(text: string, keyPrefix: string): React.ReactNode[] {
  // Process code blocks first (```...```)
  const codeBlockParts = text.split(/(```[\s\S]*?```)/g);
  const result: React.ReactNode[] = [];

  codeBlockParts.forEach((segment, si) => {
    if (segment.startsWith('```') && segment.endsWith('```')) {
      const code = segment.slice(3, -3).replace(/^\n/, '');
      result.push(
        <pre
          key={`${keyPrefix}-cb-${si}`}
          className="my-1.5 px-3 py-2 rounded-lg text-[13px] overflow-x-auto"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)', fontFamily: 'monospace' }}
        >
          <code style={{ color: 'var(--foreground)' }}>{code}</code>
        </pre>
      );
      return;
    }

    // Process line by line for blockquotes
    const lines = segment.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.startsWith('> ')) {
        // Collect consecutive blockquote lines
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i].startsWith('> ')) {
          quoteLines.push(lines[i].slice(2));
          i++;
        }
        result.push(
          <div
            key={`${keyPrefix}-bq-${i}`}
            className="deft-quote text-[14px]"
          >
            {quoteLines.map((ql, qi) => (
              <span key={qi}>{renderInlineFormatting(ql, `${keyPrefix}-bql-${qi}`)}{qi < quoteLines.length - 1 ? <br /> : null}</span>
            ))}
          </div>
        );
      } else {
        result.push(...renderInlineFormatting(line, `${keyPrefix}-l-${i}`));
        if (i < lines.length - 1) {
          result.push(<br key={`${keyPrefix}-br-${i}`} />);
        }
        i++;
      }
    }
  });

  return result;
}

/** Render inline formatting: bold, italic, strikethrough, inline code */
function renderInlineFormatting(text: string, keyPrefix: string): React.ReactNode[] {
  // Pre-pass: split on markdown links [text](url) first, before any other formatting
  const linkPattern = /(\[[^\]]+\]\([^)]+\))/g;
  const linkSegments = text.split(linkPattern);
  if (linkSegments.length > 1) {
    // There are markdown links — process each segment
    const result: React.ReactNode[] = [];
    linkSegments.forEach((seg, si) => {
      const linkMatch = seg.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        const label = linkMatch[1]!;
        const href = linkMatch[2]!;
        // Sanitize: only allow http, https, mailto
        const safe = isSafeChatHref(href);
        if (safe) {
          result.push(
            <a
              key={`${keyPrefix}-lnk-${si}`}
              href={href}
              target={href.startsWith('/') ? undefined : '_blank'}
              rel="noopener noreferrer"
              className="underline"
              style={{ color: 'var(--accent)' }}
            >
              {label}
            </a>
          );
        } else {
          result.push(<span key={`${keyPrefix}-lnk-${si}`}>{seg}</span>);
        }
      } else if (seg) {
        // Recurse on plain segments so bold/italic/code still work
        result.push(...renderInlineFormatting(seg, `${keyPrefix}-ls-${si}`));
      }
    });
    return result;
  }

  // Split by inline code first (backticks)
  const codeParts = text.split(/(`[^`]+`)/g);
  const result: React.ReactNode[] = [];

  codeParts.forEach((part, ci) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 1) {
      result.push(
        <code
          key={`${keyPrefix}-ic-${ci}`}
          className="px-1 py-0.5 rounded text-[13px]"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)', fontFamily: 'monospace', color: 'var(--foreground)' }}
        >
          {part.slice(1, -1)}
        </code>
      );
      return;
    }

    // Process bold, italic, strikethrough via regex
    // Pattern: **bold**, *italic*, ~~strike~~
    const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~)/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(part)) !== null) {
      // Text before the match
      if (match.index > lastIndex) {
        result.push(<span key={`${keyPrefix}-t-${ci}-${lastIndex}`}>{part.slice(lastIndex, match.index)}</span>);
      }
      const m = match[0];
      if (m.startsWith('**') && m.endsWith('**')) {
        result.push(<strong key={`${keyPrefix}-b-${ci}-${match.index}`}>{m.slice(2, -2)}</strong>);
      } else if (m.startsWith('~~') && m.endsWith('~~')) {
        result.push(<del key={`${keyPrefix}-s-${ci}-${match.index}`}>{m.slice(2, -2)}</del>);
      } else if (m.startsWith('*') && m.endsWith('*')) {
        result.push(<em key={`${keyPrefix}-i-${ci}-${match.index}`}>{m.slice(1, -1)}</em>);
      }
      lastIndex = match.index + m.length;
    }
    // Remaining text
    if (lastIndex < part.length) {
      result.push(<span key={`${keyPrefix}-t-${ci}-${lastIndex}`}>{part.slice(lastIndex)}</span>);
    }
  });

  return result;
}

const FILE_API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const OPEN_COMMAND_PALETTE_EVENT = 'deft:open-command-palette';

/** Parse [[file:...]] markers from content and separate them */
function parseFileMarkers(content: string): { text: string; files: FileAttachment[] } {
  const filePattern = /\[\[file:([^:]+):([^:]+):([^:]+):([^:]+):([^\]]+)\]\]/g;
  const files: FileAttachment[] = [];
  let match: RegExpExecArray | null;
  while ((match = filePattern.exec(content)) !== null) {
    // Ensure URL is absolute so images load from the API server
    let url = match[5]!;
    if (url.startsWith('/')) url = FILE_API_BASE + url;
    files.push({
      id: match[1]!,
      name: match[2]!,
      type: match[3]!,
      size: parseInt(match[4]!, 10),
      url,
    });
  }
  const text = content.replace(filePattern, '').trim();
  return { text, files };
}

/** Render message content — handles both HTML (from TipTap) and plain text */
function renderContent(
  content: string,
  broadcasts: boolean,
  asTyped: boolean,
  ownPicturesOnly = false,
  answer?: Record<string, unknown>,
  customEmoji?: ChatCustomEmojiContext | null,
) {
  // First separate file markers
  const { text } = parseFileMarkers(content);
  if (!text) return null;

  // Detect if content is HTML (from TipTap editor)
  const isHtml = text.startsWith('<') && /<\/?(?:[a-z]|pre)[\s>]/i.test(text);
  const forwarded = isHtml && ownPicturesOnly ? forwardedMarkdown(text) : null;
  if (forwarded) {
    return <ForwardedAnswer quotes={forwarded.quotes} label={renderContent(forwarded.label, false, false, true)}>
      {renderContent(forwarded.answer, broadcasts, false, true)}
    </ForwardedAnswer>;
  }
  const emojiCtx =
    customEmoji &&
    isNonForwardedMessageMetadata(answer) &&
    !(isHtml && forwardedMarkdown(text))
      ? customEmoji
      : null;
  if (
    isHtml &&
    (text.includes('data-deft-ref-kind') ||
      text.includes('[[deft:') ||
      (emojiCtx && hasCustomShortcodeCandidate(text)))
  ) {
    return (
      <NativeMentionContent
        key="nmc"
        className="message-content"
        html={decorateSpaceChatHtml(
          isHtml ? text : renderSimpleMarkdown(text),
          broadcasts,
        )}
        mode={ownPicturesOnly ? 'own-pictures' : undefined}
        customEmoji={emojiCtx}
      />
    );
  }

  if (isHtml) {
    const processed = decorateSpaceChatHtml(text, broadcasts);
    return (
      <span
        key="html"
        className="message-content"
        dangerouslySetInnerHTML={{
          __html: sanitizeHtml(
            processed,
            undefined,
            ownPicturesOnly ? 'own-pictures' : undefined,
          ),
        }}
      />
    );
  }

  return (
    <div className="message-content">
      <NativeMentionMarkdown
        content={text}
        chat
        linkifyTasks
        broadcasts={broadcasts}
        asTyped={asTyped}
        ownPicturesOnly={ownPicturesOnly}
        customEmoji={emojiCtx}
        resolvePicture={
          answer?.is_agent_reply === true
            ? (href) =>
                resolveAgentCitationLink(
                  href,
                  answer.citations as AgentCitation[] | undefined,
                  Boolean(answer.web_search),
                )
            : undefined
        }
      />
    </div>
  );
}

/** Extract embedded files from message content markers */
function getEmbeddedFiles(content: string): FileAttachment[] {
  return parseFileMarkers(content).files;
}

const messageHasAttachments = (msg: Message) => Boolean(msg.file_ids?.length || msg.files?.length || getEmbeddedFiles(msg.content).length);

/** Detect clip marker in message content: [[clip:clipId:status]] */
function parseClipMarker(content: string): { clipId: string; status: string } | null {
  const match = content.match(/\[\[clip:([^:]+):([^\]]+)\]\]/);
  return match ? { clipId: match[1]!, status: match[2]! } : null;
}

const fileCount = (msg: Message | undefined) => (msg ? new Set([...(msg.file_ids ?? []), ...(msg.files ?? []).map((file) => file.id), ...getEmbeddedFiles(msg.content).map((file) => file.id)]).size : 0);

function ApprovalContinuationControl({
  show,
  disabled,
  onContinue,
}: {
  show: boolean;
  disabled: boolean;
  onContinue: () => void;
}) {
  if (!show) return null;
  return (
    <button
      type="button"
      className="deft-btn deft-btn-secondary deft-btn-sm mt-2"
      disabled={disabled}
      aria-busy={disabled}
      onClick={onContinue}
    >
      {disabled ? 'Defty is continuing…' : 'Continue with Defty'}
    </button>
  );
}

/** A refused read says the room is not this person's to read (any more), also when they have gone on to another. */
function forgetIfRefused(spaceId: string, status: number) {
  if (historyRefused(status)) forgetRoomHistory(spaceId);
}

/** How many pages of earlier messages are read to find a pinned message or one a link names. */
const GO_TO_MAX_PAGES = 20;
const NO_NOTE_IDS: readonly string[] = [];
const NO_MEMBERS: RowMembers = [];
const NO_MESSAGES: readonly Message[] = [];

export function SpaceChat({
  spaceId,
  spaceName,
  spaceType,
  spaceTopic,
  spaceDescription,
  highlightMessageId,
  highlightIsReply = false,
  highlightVisit = 0,
  threadLies = 'beside',
  onNoteRoom,
  threadNoteEmployeeIds = NO_NOTE_IDS,
}: {
  spaceId: string;
  spaceName: string;
  spaceType: string;
  spaceTopic?: string | null;
  spaceDescription?: string | null;
  highlightMessageId?: string;
  /** It is in the thread beside the channel, so the channel opens at its end. */
  highlightIsReply?: boolean;
  /** Another number goes to that message again. */
  highlightVisit?: number;
  /** How the thread's panel stands with this conversation. */
  threadLies?: PanelLies;
  /**
   * Told this conversation's verified one-to-one agent and its notes' agent ids, for the thread panel
   * (lib/settled-agent-note.ts); told null when this conversation goes away.
   */
  onNoteRoom?: (room: NoteRoom | null) => void;
  /** The agent ids the open thread's notes name, so notes naming two agents across the two lists settle none. */
  threadNoteEmployeeIds?: readonly string[];
}) {
  const { user, org, sessionCacheScope } = useAuth();
  useDocumentCustomEmojiCopy();
  const router = useRouter();
  const deftyWork = useDeftyWorking(spaceId, sessionCacheScope);
  const { setThreadMessage, markSpaceRead, presence, spaces, notificationLevels, refreshSpaces, orgMembers, startHuddle, joinHuddleBySpace, huddleSpaceId, huddleBusy, activeHuddles, openDmWith } = useChatContext();
  const [messages, setMessages] = useState<Message[]>([]);
  const [historyStatus, setHistoryStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  // The room `messages` belong to: right after a switch they are still those of the room before.
  const [messagesSpaceId, setMessagesSpaceId] = useState<string | null>(null);
  const [catchUps, setCatchUps] = useState(0);
  // The person's messages on their way to this room, and what is in its message box beside the text (lib/room-outbox.ts).
  const outbox = useRoomOutbox<Message>(sessionCacheScope, spaceId);
  const { sends: sendsHere, files: pendingFiles, documents: pendingDocuments } = outbox.read();
  const quotedMessage = outbox.read().quotes[0] ?? null;
  const setQuotedMessage = (quote: BoxQuote | null) => outbox.change(({ quotes }) => ({ quotes: [...(quote ? [quote] : []), ...quotes.slice(1)] }));
  const deftyUserId = org?.defty_user_id ?? null;
  const drawnMessages = useMemo(() => withPendingSends(messages, sendsHere).filter((m) => isDrawnChatMessage(m as { metadata?: unknown })), [messages, sendsHere]);
  const hasCustomReaction = useMemo(
    () => drawnMessages.some((m) => m.reactions?.some((r) => parseCustomEmojiToken(r.emoji) !== null)),
    [drawnMessages],
  );
  const hasCustomShortcode = useMemo(
    () =>
      drawnMessages.some(
        (m) =>
          isEligibleCustomEmojiMessage(m, messageSender(m, deftyUserId)) &&
          hasCustomShortcodeCandidate(m.content),
      ),
    [drawnMessages, deftyUserId],
  );
  const {
    byId: customEmojiById,
    items: customEmojiItems,
    canUse: canUseCustomEmoji,
    sessionCacheScope: customEmojiScope,
    role: customEmojiRole,
  } = useCustomEmoji({ enabled: hasCustomReaction || hasCustomShortcode });
  const customEmojiContext = useMemo<ChatCustomEmojiContext | null>(
    () =>
      canUseCustomEmoji && customEmojiScope && customEmojiItems.length > 0
        ? {
            byName: buildCustomEmojiByName(customEmojiItems),
            sessionScope: customEmojiScope,
            role: customEmojiRole,
          }
        : null,
    [canUseCustomEmoji, customEmojiScope, customEmojiItems, customEmojiRole],
  );
  // A saved message goes on in the row it was sent in: the id it was sent under, by the saved message's.
  const rowKeys = useRef(new Map<string, string>());
  const shownRowIds = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    shownRowIds.current = new Set(drawnMessages.map((message) => message.id));
    for (const [savedId, send] of savedForSends(messages, sendsHere)) {
      if (send.shown.has(savedId) || rowKeys.current.get(savedId) === send.message.id) continue;
      for (const [id, sentAs] of rowKeys.current) if (sentAs === send.message.id) rowKeys.current.delete(id);
      rowKeys.current.set(savedId, send.message.id);
    }
  }, [drawnMessages, messages, sendsHere]);
  // Defty has no such state; a connected agent in the list may be paused or stopped.
  const connectedAgentShown = messages.some((message) => {
    const sender = messageSender(message, deftyUserId);
    return sender.isAgent && !sender.isDefty;
  });
  const agentStates = useAgentStates(connectedAgentShown);
  const messageEventScopeRef = useRef(new ChatMessageEventScope());
  useLayoutEffect(() => messageEventScopeRef.current.commit(spaceId, sessionCacheScope), [spaceId, sessionCacheScope]);
  const typing = useTypingSignal(spaceId);
  // presence is provided by ChatContext — no local state needed
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // The message the keyboard is in: its tools show as they do under the pointer.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);
  const [emojiPickerMsgId, setEmojiPickerMsgId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [forwardMsgId, setForwardMsgId] = useState<string | null>(null);
  const activeSpaceIdRef = useRef(spaceId);
  activeSpaceIdRef.current = spaceId;
  const [linkPreviews, setLinkPreviews] = useState<Map<string, LinkPreview[]>>(new Map());
  const [renamingSpace, setRenamingSpace] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [showMembers, setShowMembers] = useState(false);
  /** The agent the members panel opens to add, after a message it could not see. */
  const [agentToAdd, setAgentToAdd] = useState<string | null>(null);
  useEffect(() => onAddAgentToRoom(spaceId, (userId) => { setAgentToAdd(userId); setShowMembers(true); }), [spaceId]);
  const [showKnowledge, setShowKnowledge] = useState(false);
  const [knowledgeLies, setKnowledgeLies] = useState<PanelLies>('beside');
  const [mobileActionMsg, setMobileActionMsg] = useState<Message | null>(null);
  const [reminderMenuId, setReminderMenuId] = useState<string | null>(null);
  // The phone sheet's Remind me, open to its times.
  const [mobileRemind, setMobileRemind] = useState(false);
  useEffect(() => { if (!mobileActionMsg) setMobileRemind(false); }, [mobileActionMsg]);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const listContentRef = useRef<HTMLDivElement>(null);
  // Approvals, pictures and previews arrive after the messages: the list stays at its end until the person scrolls.
  // `newBelow`: a message came while the person read further up.
  const [newBelow, setNewBelow] = useState(false);
  const listEnd = useKeepAtEnd(scrollContainerRef, listContentRef, (away) => {
    setShowJumpToLatest(away > 200);
    if (away <= 2) setNewBelow(false);
  });
  /** Keeps a message where it stands on the screen while what is around it loads (lib/keep-at-end.ts). */
  const holdMessage = useCallback((messageId: string, edge: 'top' | 'bottom') => listEnd.hold(() => {
    const list = scrollContainerRef.current;
    const row = list?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    return list && row ? row.getBoundingClientRect()[edge] - list.getBoundingClientRect().top : null;
  }), [listEnd]);
  const previousSpaceIdRef = useRef(spaceId);
  const taskRequest = useRef(0);
  const [createTaskMsg, setCreateTaskMsg] = useState<{ title: string; description: string; messageId: string } | null>(null);
  const [taskFormAwaited, setTaskFormAwaited] = useState(false);
  // Another page: a form still on its way opens nowhere, and the composer keeps what was typed for it.
  useEffect(() => () => { ++taskRequest.current; }, []);
  const [recapSummary, setRecapSummary] = useState<string | null>(null);
  const [recapLoading, setRecapLoading] = useState(false);
  const [showScheduled, setShowScheduled] = useState(false);
  // The chat a voice message is being recorded in. Opening another chat closes
  // the recorder, which sends nothing: a clip is never posted to a chat it was
  // not recorded in.
  const [clipRecordingSpace, setClipRecordingSpace] = useState<string | null>(null);
  if (clipRecordingSpace !== null && clipRecordingSpace !== spaceId) setClipRecordingSpace(null);
  const clipRecording = clipRecordingSpace !== null;
  const setClipRecording = (on: boolean) => setClipRecordingSpace(on ? spaceId : null);
  const { uploadFile, uploadFiles, uploading, progress, error: uploadError, setError: setUploadError } = useFileUpload();
  // The count belongs to the space it was read for; none is shown until then.
  const [memberCount, setMemberCount] = useState<{ spaceId: string; count: number } | null>(null);
  // Who is in the space, as the header's read last answered: a one-to-one agent DM's agent is read from it (170, piece 31).
  const [roomMembers, setRoomMembers] = useState<{ spaceId: string; list: NoteRoomMember[] } | null>(null);
  const { pins, reloadPins, dropPin } = usePins(spaceId);
  const [pinsOpen, setPinsOpen] = useState(false);
  const pinsButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (pins.length === 0) setPinsOpen(false); }, [pins.length]);
  const [profileCard, setProfileCard] = useState<{ userId: string; rect: { top: number; left: number; bottom: number } } | null>(null);
  const levels = React.useMemo(() => notificationLevels ?? new NotificationLevels(), [notificationLevels]);
  const currentSpace = spaces.find(space => space.id === spaceId);
  const readLevel = () => levels.shown(spaceId, currentSpace);
  const notifyLevel = React.useSyncExternalStore(levels.subscribe, readLevel, readLevel);
  const isMuted = notifyLevel === 'nothing';
  // Mirror mute state to the slash-menu's chat-mute-toggle command so its
  // label + dispatched action match what the user actually expects.
  useEffect(() => { setCurrentSpaceMuted(isMuted); }, [isMuted]);
  // Said in passing, in the app's notice column, clear of the message box.
  const toast = useToast();
  const say = useCallback((message: string) => toast({ message }), [toast]);
  /** `once`: the name by which the message goes away when the same thing worked later. */
  const sayFailed = useCallback((message: string, once?: string) => toast({ message, tone: 'error', once }), [toast]);
  /** How a try ended: a message that it did not work goes once the same worked. */
  const ended = useCallback((worked: boolean, once: string, message: string) => { if (worked) withdrawToast(once); else sayFailed(message, once); }, [sayFailed]);
  const { editingId, changedMeanwhile, startEdit, closeEdit, endEditOf, editContent, setEditContent, editError, saveEdit } = useMessageEdit(sayFailed, setDeleteConfirmId, spaceId);
  const { savedMessageIds, toggleBookmark, setMessageReminder, copyMessageLink } = useMessageActions(spaceId);
  const [capturingDiscussion, setCapturingDiscussion] = useState(false);
  const [continuingApprovalId, setContinuingApprovalId] = useState<string | null>(null);
  const continuingApprovalIdRef = useRef<string | null>(null);
  const [continuedApprovalIds, setContinuedApprovalIds] = useState<Set<string>>(new Set());
  // Documents in chat (F13): the header's Chat and Docs tabs, the documents
  // waiting to be posted, and the poster's prompts (message id -> documents).
  const [activeTab, setActiveTab] = useState<'chat' | 'docs'>('chat');
  // The live reader in the layout reads only a room whose messages are on
  // screen; set before paint so nothing arrives in between.
  useLayoutEffect(() => {
    setRoomListShown(window, spaceId, activeTab === 'chat');
    return () => setRoomListShown(window, spaceId, false);
  }, [spaceId, activeTab]);
  const [documentPickerOpen, setDocumentPickerOpen] = useState(false);
  const [postingPrompts, setPostingPrompts] = useState<Record<string, string[]>>({});
  useDocumentCardsRefresh(sessionCacheScope);

  // P4-4 — pending agent_actions keyed by message_id for this space, re-read
  // when the viewer's approval Inbox events arrive (hooks/use-room-pending-approvals-refresh.ts).
  const { decide, retainedFor: retainedFailures } = useRetainedApprovalFailures();
  // Q06: one read per room for a while, never inside a Retry-After, and a 429 read again once it may be (hooks/use-room-receipts.ts).
  const { key: pendingBySpaceKey, data: pendingByMessage, error: pendingActionsError, isLoading: pendingActionsLoading } = useRoomPendingApprovals(spaceId);
  // What waits under a message, then the receipts of what is finished.
  const ofThisRoom = messagesSpaceId === spaceId;
  const { receiptsKey, receiptsFor } = useRoomReceipts(spaceId, ofThisRoom ? messages : NO_MESSAGES, ofThisRoom && historyStatus !== 'loading' ? 1 + catchUps : 0);
  const actionsUnder = (msgId: string) => roomActions(pendingByMessage?.[msgId], receiptsFor(msgId), retainedFailures(msgId));
  // Which user each agent is, from the same read, so its approval card can sit under its own message (170, piece 32).
  // Read as soon as the room has an agent's action, so the first live answer does not show the card above it first.
  const roomHasAgentActions = Object.values(pendingByMessage ?? {}).some((list) => list.some(isAgentEmployeeAction))
    || messages.some((message) => actionsUnder(message.id).some(isAgentEmployeeAction));
  const agentUserIds = useAgentUserIds(connectedAgentShown || roomHasAgentActions);
  const refreshApprovals = () => {
    // Fresh lists: a read already out (a poll) may be from before the decision (lib/room-approvals-read.ts).
    if (receiptsKey) { markRoomApprovalsStale(receiptsKey); swrMutate(receiptsKey); }
    if (pendingBySpaceKey) { markRoomApprovalsStale(pendingBySpaceKey); swrMutate(pendingBySpaceKey); }
    // An approved Knowledge card shows its dot at once (170).
    refreshKnowledgeDots();
  };
  // Each card, receipt and kept failure under the proposing agent's own message once it has one, else under the
  // request it was asked in (lib/approval-place.ts). A decision still names the request.
  // Only rows drawn and not deleted: a held card never stays under a row that is gone.
  const shownMessageIds = useMemo(() => new Set(messages
    .filter((message) => !message.is_deleted && isDrawnChatMessage(message as { metadata?: unknown }))
    .map((message) => message.id)), [messages]);
  // Every action the lists hold now; a card that has gone keeps only the message it was drawn under (round 4).
  const listedActionIds = useMemo(() => new Set(messages.flatMap((message) => actionsUnder(message.id).map((action) => action.id))),
    // actionsUnder reads these three.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, pendingByMessage, receiptsFor, retainedFailures]);
  const { reserved: reservedMessageIds, commit: commitPlacedUnder } = useReservedReplies(listedActionIds, shownMessageIds);
  const placedNext = useMemo(
    () => placeActions({ messages, actionsFor: actionsUnder, agentUserIds, reserved: reservedMessageIds }),
    // actionsUnder reads these three.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, agentUserIds, pendingByMessage, receiptsFor, retainedFailures, reservedMessageIds],
  );
  // A card the person is using stays where it is until they put it down (hooks/use-held-placement.ts).
  const { placed: placedActions, reportInUse } = useHeldPlacement(placedNext, scrollContainerRef, shownMessageIds);
  useCommitPlacedUnder(commitPlacedUnder, placedActions, listedActionIds, shownMessageIds);
  // A card that moves to the agent's message leaves what the person is reading where it was.
  useSteadyReading(scrollContainerRef, listEnd, placementKey(placedActions), '[data-message-id]', 'data-message-id');
  const pendingActionsLoaded = pendingByMessage !== undefined
    && !pendingActionsLoading
    && !pendingActionsError;

  // A "Sent to…"/"Queued for…" note in a one-to-one agent DM settles once the agent has answered (lib/settled-agent-note.ts).
  const noteAgent = useMemo(() => oneToOneDmAgent({
    spaceType,
    members: roomMembers?.spaceId === spaceId ? roomMembers.list : [],
    viewerId: user?.id ?? null,
    deftyUserId,
  }), [spaceType, roomMembers, spaceId, user?.id, deftyUserId]);
  const threadNoteKey = threadNoteEmployeeIds.join(',');
  const settledNotes = useMemo(
    () => settledAgentNotes({ messages, agent: noteAgent, deftyUserId, actionsFor: actionsUnder, otherNoteEmployeeIds: threadNoteEmployeeIds }),
    // actionsUnder reads these three; threadNoteKey stands for threadNoteEmployeeIds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, noteAgent, deftyUserId, pendingByMessage, receiptsFor, retainedFailures, threadNoteKey],
  );
  // The thread panel settles the notes inside a thread with the same agent, and none if the room's notes name two agents.
  const roomNoteEmployeeIds = useMemo(() => noteEmployeeIds(messages, deftyUserId), [messages, deftyUserId]);
  const roomNoteKey = roomNoteEmployeeIds.join(',');
  const onNoteRoomRef = useRef(onNoteRoom);
  useEffect(() => { onNoteRoomRef.current = onNoteRoom; }, [onNoteRoom]);
  useEffect(() => {
    onNoteRoomRef.current?.({ spaceId, agent: noteAgent, noteEmployeeIds: roomNoteEmployeeIds });
    // A conversation that goes, or changes space, leaves nothing behind for a remount's first frame.
    return () => onNoteRoomRef.current?.(null);
    // roomNoteKey stands for roomNoteEmployeeIds, which is a new array on every message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, noteAgent, roomNoteKey]);

  const displayContentForMessage = useCallback(
    (msg: Message) => inlineApprovalDisplayContent(msg, msg.content, pendingByMessage),
    [pendingByMessage],
  );

  // The green dot (170): which of the messages shown were captured as Knowledge, read as the thread panel reads them.
  const knowledgeMessageIds = React.useMemo(() => messages.filter((m) => !m.is_deleted).map((m) => m.id), [messages]);
  const { marks: knowledgeMarks, refresh: refreshKnowledgeDots, sent: noteOwnMessage } = useMessageKnowledge(spaceId, knowledgeMessageIds);

  const openTaskFromMessage = async (msg: Message) => {
    const request = ++taskRequest.current;
    const draft = await messageTaskDraft(msg.content, { isDm: spaceType === 'dm' || spaceType === 'group_dm', spaceName });
    // The person may have gone to another chat while the names were read.
    if (request !== taskRequest.current || previousSpaceIdRef.current !== spaceId) return;
    setCreateTaskMsg({ ...draft, messageId: msg.id });
  };

  const markUnread = async (messageId: string) => {
    const { done, said, paused } = await tryChatWrite(() => api.post(`/api/spaces/${spaceId}/mark-unread`, { message_id: messageId }));
    if (done) {
      if (activeSpaceIdRef.current === spaceId) setUnread({ from: messageId });
      say('Marked unread');
    }
    ended(done, `mark-unread:${spaceId}`, paused && said ? said : 'Failed to mark unread');
  };

  const togglePinForMessage = async (msg: Message) => {
    const pin = !msg.is_pinned;
    const { done, said, paused, archived } = pin
      ? await tryChatWrite(() => api.post(`/api/spaces/${spaceId}/pins`, { message_id: msg.id }), [409])
      : await tryChatWrite(() => api.delete(`/api/spaces/${spaceId}/pins/${msg.id}`));
    if (done) {
      setMessages(prev => prev.map(m => m.id === msg.id ? { ...m, is_pinned: pin } : m));
      void reloadPins();
    }
    ended(done, `message-pin:${msg.id}`, (paused || archived) && said ? said : pin ? "Couldn't pin the message. Try again." : "Couldn't unpin the message. Try again.");
  };

  // The times of "Remind me" are closed again when the menu opens the next time.
  useEffect(() => { if (!moreMenuId) setReminderMenuId(null); }, [moreMenuId]);
  useTimesInView(reminderMenuId, '[data-reminder-first]');

  const saveMessageToKnowledge = async (msg: Message) => {
    if (savingToKnowledge.has(msg.id)) return;
    savingToKnowledge.add(msg.id);
    const { done, said, paused } = await tryChatWrite(() => api.post(`/api/spaces/${spaceId}/knowledge`, knowledgeSaveRequest(msg)));
    savingToKnowledge.delete(msg.id);
    if (done) {
      refreshKnowledgeDots();
      say(knowledgeSavedNotice(messageHasAttachments(msg)));
    }
    ended(done, `message-knowledge:${msg.id}`, paused && said ? said : 'Failed to save knowledge');
  };

  const captureRecentDiscussion = async () => {
    if (capturingDiscussion) return;
    setCapturingDiscussion(true);
    try {
      const { done, said, paused } = await tryChatWrite(() => api.post(`/api/spaces/${spaceId}/knowledge/capture-discussion`, {
        lookback_minutes: 120,
      }));
      if (done) say('Discussion capture queued');
      ended(done, `discussion-capture:${spaceId}`, paused && said ? said : 'Failed to queue discussion capture');
    } finally {
      setCapturingDiscussion(false);
    }
  };

  const continueAfterApproval = async (confirmationId: string) => {
    if (continuingApprovalIdRef.current) return;

    const gate = approvalContinuationGate({
      spaceType,
      confirmationId,
      messages,
      pendingByMessage: pendingByMessage ?? {},
      pendingActionsLoaded,
      pendingActionsUnavailable: Boolean(pendingActionsError),
      busy: false,
      alreadyContinued: continuedApprovalIds.has(confirmationId),
    });
    if (!gate.show || gate.disabled) return;

    const requestSpaceId = spaceId;
    continuingApprovalIdRef.current = confirmationId;
    setContinuingApprovalId(confirmationId);
    try {
      // Continue through the normal chat path: posting a message in this
      // agent conversation wakes its agent (Defty via the queued agent-reply
      // worker, which proposes writes for approval and never auto-executes
      // them in chat). The reply arrives over the socket like any other.
      // The idempotency key is derived from this space + confirmation (not
      // random, not storage-backed), so every retry after a lost response
      // replays the same key and cannot start a second agent turn.
      const body = approvalContinuationMessageBody();
      const intentKey = await approvalContinuationIdempotencyKey(requestSpaceId, confirmationId);
      const response = await api.post(`/api/messages/${encodeURIComponent(requestSpaceId)}`, body, {
        headers: { 'Idempotency-Key': intentKey },
      });
      if (!response.ok) {
        throw new Error(await apiErrorMessage(response, `Continue failed (${response.status})`));
      }
      const createdMessage = await response.json() as Message;
      setContinuedApprovalIds((current) => new Set(current).add(confirmationId));
      if (activeSpaceIdRef.current === requestSpaceId) {
        setMessages((prev) => (
          prev.some((message) => message.id === createdMessage.id)
            ? prev
            : [...prev, {
                ...createdMessage,
                reactions: createdMessage.reactions ?? [],
                reply_count: createdMessage.reply_count ?? 0,
                latest_reply_at: createdMessage.latest_reply_at ?? null,
                file_ids: createdMessage.file_ids ?? [],
              }]
        ));
        setTimeout(scrollToBottom, 50);
      }
    } catch {
      // Refresh approval state before allowing another continue.
      if (pendingBySpaceKey) await swrMutate(pendingBySpaceKey).catch(() => undefined);
      if (activeSpaceIdRef.current === requestSpaceId) {
        sayFailed('Defty could not continue. Try again.');
      }
    } finally {
      if (continuingApprovalIdRef.current === confirmationId) {
        continuingApprovalIdRef.current = null;
      }
      setContinuingApprovalId((current) => current === confirmationId ? null : current);
    }
  };

  // Space-scoped surfaces should not visually follow the user into another channel or DM.
  useEffect(() => {
    if (previousSpaceIdRef.current === spaceId) return;
    previousSpaceIdRef.current = spaceId;
    ++taskRequest.current;

    setRenamingSpace(false);
    setThreadMessage(null);
    setRecapSummary(null);
    setRecapLoading(false);
    setShowKnowledge(false);
    setPinsOpen(false);
    setShowMembers(false);
    setShowScheduled(false);
    setCreateTaskMsg(null);
    setMoreMenuId(null);
    setMobileActionMsg(null);
    setEmojiPickerMsgId(null);
    setReminderMenuId(null);
    setActiveTab('chat');
    setDocumentPickerOpen(false);
    setPostingPrompts({});
    setNewBelow(false);
  }, [spaceId, setThreadMessage]);

  // Number header and panel reads together at the start. A late answer
  // cannot replace a newer count, and a failed read leaves a good one intact.
  const memberReads = useRef({ started: 0, shown: 0 });
  const beginMemberCountRead = useCallback(() => {
    const reads = memberReads.current;
    const mine = ++reads.started;
    return (count: number) => {
      if (activeSpaceIdRef.current !== spaceId || mine <= reads.shown) return;
      reads.shown = mine;
      setMemberCount({ spaceId, count });
    };
  }, [spaceId]);

  const rereadMemberCount = useRef<() => void>(() => {});
  // The member list a one-to-one agent DM is told by. The header's reads and the Members panel's take their place
  // in one sequence when they start: only the newest started read of this visit decides, an older answer never
  // replaces it, its failure drops the list, and a new visit starts with none, so a note stays as written until a
  // fresh list arrives (170, piece 31). The count keeps its own rule above.
  const memberListReads = useRef(0);
  const beginMemberListRead = useCallback(() => {
    const mine = ++memberListReads.current;
    return (list: unknown[] | null) => {
      if (activeSpaceIdRef.current !== spaceId || mine !== memberListReads.current) return;
      setRoomMembers(list ? { spaceId, list: list as NoteRoomMember[] } : null);
    };
  }, [spaceId]);
  useEffect(() => {
    let cancelled = false;
    memberListReads.current += 1;
    setRoomMembers(null);
    const read = () => {
      const showCount = beginMemberCountRead();
      const showList = beginMemberListRead();
      void api.get(`/api/spaces/${spaceId}/members`).then(async (res) => {
        if (!res.ok) {
          if (!cancelled) showList(null);
          return;
        }
        const data = await res.json();
        if (cancelled) return;
        showCount(Array.isArray(data) ? data.length : 0);
        showList(Array.isArray(data) ? data : null);
      }).catch(() => { if (!cancelled) showList(null); });
    };
    read();
    rereadMemberCount.current = read;
    const token = localStorage.getItem('deft-access-token');
    const stopJoined = token ? onMemberJoined(getSocket(token), (event) => event.space_id === spaceId, read) : () => {};
    return () => {
      cancelled = true;
      stopJoined();
      if (rereadMemberCount.current === read) rereadMemberCount.current = () => {};
    };
  }, [spaceId, beginMemberCountRead, beginMemberListRead]);

  const scrollToBottom = useCallback(() => {
    listEnd.toEnd();
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [listEnd]);

  // Where "New messages" stands on this visit: after what had been read when the room opened (a time or a message), or
  // at the message the person marked unread.
  const [unread, setUnread] = useState<{ after?: number; afterId?: string | null; from?: string } | null>(null);
  // The newest message in the visit's first history answer. What comes after it is not counted.
  const [unreadUntil, setUnreadUntil] = useState<number | null>(null);
  const beganWith = useCallback((read: Message[]) => {
    const newest = Date.parse(newestShown(read)?.createdAt ?? '') || 0;
    setUnreadUntil((first) => first ?? newest);
  }, []);
  // Each opening has its own number: the same room may be opened again before the first answer.
  const unreadVisit = useRef<{ spaceId: string | null; number: number }>({ spaceId: null, number: 0 });

  // Mark space as read when it becomes active. The first answer of a visit says how far it was read before.
  useEffect(() => {
    const opening = unreadVisit.current.spaceId !== spaceId;
    if (opening) {
      unreadVisit.current = { spaceId, number: unreadVisit.current.number + 1 };
      setUnread(null);
      setUnreadUntil(null);
    }
    const { number } = unreadVisit.current;
    const listed = spaces.find((space) => space.id === spaceId)?.last_read_message_id;
    const reading = markSpaceRead(spaceId);
    if (!opening) return;
    if (!reading) { setUnread({ afterId: listed }); return; }
    void reading.then((before) => {
      if (before && unreadVisit.current.number === number) setUnread((marked) => marked ?? { after: Date.parse(before) });
    });
    // `spaces` is only read when the room opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, markSpaceRead]);

  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const [historyRetrying, setHistoryRetrying] = useState(false);
  const historyStatusRef = useRef(historyStatus);
  useEffect(() => { historyStatusRef.current = historyStatus; }, [historyStatus]);
  // Orders this conversation's history reads and remembers live socket
  // changes, so a slow or superseded read never undoes newer state.
  const historyReadsRef = useRef(new ConversationReads<MessageEvent<Message>>());
  // This visit's kept messages (lib/room-history-cache.ts): shown at once, and until a read says what the room holds
  // now they count for nothing else. `ids` are the ones still waiting for that read.
  const keptRef = useRef<{ ids: ReadonlySet<string> }>({ ids: new Set() });
  /** What is shown without the kept messages, which the read being applied replaces. Call once per applied read. */
  const takeKept = useCallback(() => {
    const { ids } = keptRef.current;
    keptRef.current.ids = new Set();
    return (shown: Message[]) => (ids.size > 0 ? shown.filter((message) => !ids.has(message.id)) : shown);
  }, []);
  /** The server refused to show this room: nothing kept of it stays on screen (nor for later: forgetIfRefused). */
  const dropKept = useCallback(() => { setMessages(takeKept()); }, [takeKept]);
  const messagesRef = useRef<Message[]>([]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  // A message that arrives live rises into the list once (motion 170): from the socket or a post's answer, once the
  // history is shown; never history, older pages, retries or a catch-up after a reconnect.
  const markArrival = useArrivalMotion(spaceId, listContentRef);
  const noteArrival = useCallback((id: string) => {
    if (historyStatusRef.current === 'ready' && !messagesRef.current.some((message) => message.id === id)) markArrival(id);
  }, [markArrival]);
  // Set when a catch-up stopped at its page bound and replaced the view:
  // older history exists but is not shown.
  const [hasEarlierHistory, setHasEarlierHistory] = useState(false);
  const unreadFrom = useMemo(() => {
    if (!unread || unread.from) return unread?.from ?? null;
    const { after, afterId } = unread;
    if (unreadUntil === null) return null;
    const first = after === undefined
      ? drawnMessages.findIndex((_, index) => index > 0 && !!afterId && drawnMessages[index - 1]!.id === afterId)
      : drawnMessages.findIndex((message) => Date.parse(message.created_at) > after);
    // At the top of what is shown, more unread messages may come before it.
    if (first < 0 || (first === 0 && hasEarlierHistory)) return null;
    // Their own words are not new to the person, except the message they marked unread: it was read to the millisecond before.
    const from = drawnMessages.slice(first).find((message) => message.user_id !== user?.id || Date.parse(message.created_at) - 1 === after);
    return from && Date.parse(from.created_at) <= unreadUntil ? from.id : null;
  }, [unread, unreadUntil, drawnMessages, hasEarlierHistory, user?.id]);
  // The server's next_cursor for the page before the oldest page read, kept
  // apart from the shown list (whose millisecond timestamps can tie).
  const earlierCursorRef = useRef<string | null>(null);
  // Whether a history read has set earlierCursorRef for this space yet.
  const earlierKnownRef = useRef(false);
  // Set while a Load earlier read is in flight (state lags a fast double click).
  const loadingEarlierRef = useRef(false);
  const setEarlierCursor = useCallback((cursor: string | null) => {
    earlierCursorRef.current = cursor;
    earlierKnownRef.current = true;
    setHasEarlierHistory(cursor !== null);
  }, []);
  // A catch-up read after a reconnect failed: shown messages stay, and the
  // catch-up stays pending until a read succeeds.
  const [catchUpError, setCatchUpError] = useState(false);
  const [catchUpRetrying, setCatchUpRetrying] = useState(false);
  const catchUpRetryRef = useRef<(() => Promise<CatchUpResult>) | null>(null);
  const retryCatchUp = useCallback(() => {
    const retry = catchUpRetryRef.current;
    if (!retry) return;
    setCatchUpRetrying(true);
    void retry().finally(() => setCatchUpRetrying(false));
  }, []);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // True while a load, retry or catch-up read is in flight. The reads object is
  // a ref, so the Load earlier button follows this state instead.
  const [replacingBusy, setReplacingBusy] = useState(false);
  const replacingCountRef = useRef(0);
  const trackReplacingRead = useCallback((reads: ConversationReads<MessageEvent<Message>>) => {
    replacingCountRef.current += 1;
    setReplacingBusy(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (reads !== historyReadsRef.current) return;
      replacingCountRef.current = Math.max(0, replacingCountRef.current - 1);
      if (replacingCountRef.current === 0) setReplacingBusy(false);
    };
  }, []);
  const loadEarlierHistory = useCallback(async () => {
    const visit = messageEventScopeRef.current.capture(spaceId, sessionCacheScope);
    const reads = historyReadsRef.current;
    // Not while a load, retry or catch-up is in flight: that read may replace
    // the window this page would be cut from.
    if (reads.replacingReadInFlight || loadingEarlierRef.current) return;
    // A side read: it does not supersede the others, but applies only while
    // still latest, and live events during it are replayed onto its rows.
    const ticket = reads.begin({ supersede: false });
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    try {
      const before = earlierCursorRef.current ?? oldestHistoryCursor(messagesRef.current) ?? undefined;
      const page = await readHistoryPage<Message>((path: string) => api.get(path), `/api/messages/${spaceId}`, before);
      const events = reads.settle(ticket);
      // A catch-up or retry that started meanwhile may have replaced the
      // view; this older page would then sit beside it as a stray segment.
      if (!visit.isCurrent() || reads !== historyReadsRef.current || !reads.isLatest(ticket)) return;
      // What the person reads stays where it is while these come in above it. Its end is held: its top may lose the day.
      const reading = listEnd.staying ? null : noteIn(scrollContainerRef.current, '[data-message-id]', 'data-message-id');
      if (reading) holdMessage(reading.id, 'bottom');
      messagesRead(page.messages);
      setMessages((prev) => replayMessageEvents(mergeMessagesById(prev, page.messages, { earlier: true }), events));
      setEarlierCursor(page.nextCursor);
      withdrawToast(`earlier:${spaceId}`);
    } catch (error) {
      if (error instanceof HistoryReadError) forgetIfRefused(spaceId, error.status);
      if (visit.isCurrent() && reads.isLatest(ticket)) sayFailed('Could not load earlier messages. Try again.', `earlier:${spaceId}`);
    } finally {
      reads.settle(ticket);
      // A read from a space the view has since left does not touch the new
      // space's loading state (the switch already reset it).
      if (reads === historyReadsRef.current) {
        loadingEarlierRef.current = false;
        setLoadingEarlier(false);
      }
    }
  }, [spaceId, sessionCacheScope, setEarlierCursor, sayFailed, listEnd, holdMessage]);

  // A pinned message, or one a link names, is often older than what is shown: earlier pages are read until it is there.
  const goingTo = useRef<string | null>(null);
  const goToPinned = async (pin: PinnedMessage) => {
    if (pin.parent_id) {
      router.push(`/chat?${new URLSearchParams({ space: spaceId, message: pin.message_id, thread: pin.parent_id })}`);
      return;
    }
    await goToMessage(pin.message_id, 'That message is further back. Select it again to keep looking.');
  };
  /** `toTop`: when it is further back than was read, the list goes to its top, where more can be loaded. */
  const goToMessage = async (messageId: string, further: string, toTop = false) => {
    if (goingTo.current === messageId) return;
    goingTo.current = messageId;
    const visit = messageEventScopeRef.current.capture(spaceId, sessionCacheScope);
    const current = () => visit.isCurrent() && goingTo.current === messageId;
    // What was read is drawn before the message is looked for.
    const drawn = () => new Promise((done) => setTimeout(done, 50));
    try {
      for (let page = 0; ;) {
        const row = document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
        if (row) {
          row.scrollIntoView({ block: 'center' });
          holdMessage(messageId, 'top');
          setHighlightedId(messageId);
          setTimeout(() => setHighlightedId((id) => (id === messageId ? null : id)), 3000);
          return;
        }
        // Another read is on its way, and may bring it.
        if (historyReadsRef.current.replacingReadInFlight || loadingEarlierRef.current) {
          await drawn();
          if (!current()) return;
          continue;
        }
        const cursor = earlierCursorRef.current;
        if (!cursor || page === GO_TO_MAX_PAGES) {
          sayFailed(cursor ? further : "Couldn't find that message. Try again.");
          if (cursor && toTop) {
            listEnd.pressed();
            if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
          }
          return;
        }
        page += 1;
        await loadEarlierHistory();
        await drawn();
        // Nothing was read: it failed, which has been said.
        if (!current() || earlierCursorRef.current === cursor) return;
      }
    } finally {
      visit.dispose();
      if (goingTo.current === messageId) goingTo.current = null;
    }
  };
  const goToMessageRef = useRef(goToMessage);
  goToMessageRef.current = goToMessage;

  const goToMessageId = highlightIsReply ? undefined : highlightMessageId;
  useEffect(() => {
    const visit = messageEventScopeRef.current.capture(spaceId, sessionCacheScope);
    // A room opened a moment ago shows what it last showed while it is read. A link to one message waits for the read.
    const history = visitRoomHistory<Message>(sessionCacheScope, spaceId);
    const kept = goToMessageId ? [] : history.kept;
    keptRef.current = { ids: new Set(kept.map((message) => message.id)) };
    if (kept.length > 0) listEnd.open(true);
    let answered = false;
    setMessages(kept);
    setMessagesSpaceId(spaceId);
    setHistoryStatus('loading');
    setHasEarlierHistory(false);
    earlierCursorRef.current = null;
    earlierKnownRef.current = false;
    loadingEarlierRef.current = false;
    setLoadingEarlier(false);
    setCatchUpError(false);
    historyReadsRef.current.dispose();
    const reads = new ConversationReads<MessageEvent<Message>>(positionInitialHistory);
    historyReadsRef.current = reads;
    replacingCountRef.current = 0;
    setReplacingBusy(false);
    if (!visit.isCurrent()) return () => visit.dispose();
    let cancelled = false;
    // The ticket stays in scope so every outcome of this read, including a
    // rejection, is ignored once a catch-up or retry has superseded it.
    let ticket = reads.begin();
    const releaseLoad = trackReplacingRead(reads);
    async function load() {
      // Once the join is handled the catch-up below reads the history, and
      // that one read misses nothing: it takes this one's place. This one
      // reads when the join is slow, the socket is down, or no join is due, and
      // at once when its answer was asked for with the sign-in check.
      const path = `/api/messages/${spaceId}`;
      const token = localStorage.getItem('deft-access-token');
      if (token && !hasReadAhead(path)) await openingJoinHandled(getSocket(token), spaceId);
      if (cancelled || !visit.isCurrent() || !reads.isLatest(ticket)) return;
      const waited = ticket;
      ticket = reads.begin();
      reads.settle(waited);
      const res = await api.get(path);
      forgetIfRefused(spaceId, res.status);
      if (cancelled || !visit.isCurrent() || !reads.isLatest(ticket)) return;
      if (!res.ok) {
        if (historyRefused(res.status)) dropKept();
        setHistoryStatus('error');
        return;
      }
      const data = await res.json();
      const events = reads.settle(ticket);
      if (cancelled || !visit.isCurrent() || !reads.isLatest(ticket)) return;
      const loaded: Message[] = data.messages || data || [];
      messagesRead(loaded);
      const withoutKept = takeKept();
      // Fetched rows are authoritative; live events received during the read
      // are replayed on top.
      setMessages(previous => visit.isCurrent()
        ? replayMessageEvents(mergeMessagesById(withoutKept(previous), loaded), events)
        : previous);
      beganWith(loaded);
      setEarlierCursor(serverNextCursor(data));
      setHistoryStatus('ready');
      reads.finishInitialLoad(ticket);
    }
    function positionInitialHistory() {
      answered = true;
      // Kept messages opened at their end already; a person who has scrolled since stays there.
      if (kept.length === 0) listEnd.open(true);
      if (goToMessageId) {
        // Once the messages are drawn. Until it is found the room stands at its end.
        setTimeout(() => {
          if (!cancelled && visit.isCurrent()) void goToMessageRef.current(goToMessageId, 'That message is further back. Select “Load earlier messages” to keep looking.', true);
        }, 50);
      } else {
        setTimeout(() => {
          if (!cancelled && visit.isCurrent() && listEnd.staying) scrollToBottom();
        }, 100);
      }
    }
    void load().catch(() => {
      if (!cancelled && visit.isCurrent() && reads.isLatest(ticket)) setHistoryStatus('error');
    }).finally(() => { reads.settle(ticket); releaseLoad(); });
    return () => {
      cancelled = true;
      visit.dispose();
      goingTo.current = null;
      // Only what a read has answered for is worth showing next time.
      if (answered) history.keep(messagesRef.current);
    };
  }, [spaceId, sessionCacheScope, scrollToBottom, listEnd, goToMessageId, highlightVisit, trackReplacingRead, setEarlierCursor, beganWith, takeKept, dropKept]);

  // Retry a failed history read without resetting the conversation: shown
  // messages (for example ones the socket delivered) and the draft stay, and
  // a successful read is merged in.
  const retryHistory = useCallback(async () => {
    const visit = messageEventScopeRef.current.capture(spaceId, sessionCacheScope);
    const reads = historyReadsRef.current;
    const ticket = reads.begin();
    const releaseRetry = trackReplacingRead(reads);
    setHistoryRetrying(true);
    try {
      const res = await api.get(`/api/messages/${spaceId}`);
      forgetIfRefused(spaceId, res.status);
      if (!visit.isCurrent() || !reads.isLatest(ticket)) return;
      if (!res.ok) {
        if (historyRefused(res.status)) dropKept();
        setHistoryStatus('error');
        return;
      }
      const data = await res.json();
      const events = reads.settle(ticket);
      if (!visit.isCurrent() || !reads.isLatest(ticket)) return;
      const loaded: Message[] = data.messages || data || [];
      messagesRead(loaded);
      const withoutKept = takeKept();
      setMessages((prev) => replayMessageEvents(mergeMessagesById(withoutKept(prev), loaded), events));
      beganWith(loaded);
      setCatchUps((count) => count + 1);
      setEarlierCursor(serverNextCursor(data));
      setHistoryStatus('ready');
      reads.finishInitialLoad(ticket);
    } catch {
      if (visit.isCurrent() && reads.isLatest(ticket)) setHistoryStatus('error');
    } finally {
      reads.settle(ticket);
      releaseRetry();
      setHistoryRetrying(false);
    }
  }, [spaceId, sessionCacheScope, trackReplacingRead, setEarlierCursor, beganWith, takeKept, dropKept]);

  useEffect(() => {
    if (!sessionCacheScope) return;
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const unsubscribeFromSpace = subscribeToSpace(socket, spaceId, user?.id);

    const visit = messageEventScopeRef.current.capture(spaceId, sessionCacheScope);
    const onNew = createChatMessageNewHandler<Message>({
      visit,
      update: setMessages,
      normalize: normalizeLiveMessage,
      openThread: (parent) => {
        // The whole message, as a press on it passes: who wrote it and an agent's answer show even if the thread cannot load.
        // Its space lets the layout close this thread if the room is lost (W2-LIFE-003).
        setThreadMessage({ ...parent, space_id: spaceId });
      },
      viewer: user?.id,
      atEnd: listEnd.atEnd,
      scroll: scrollToBottom,
      missed: (message) => { if (message.user_id !== user?.id && isDrawnChatMessage(message) && !messagesRef.current.some((shown) => shown.id === message.id)) setNewBelow(true); },
      schedule: (callback, delay) => setTimeout(callback, delay),
    });
    // Every live change goes through the same pure reducer that replays it
    // onto a history read that was in flight when it arrived.
    const live = (event: MessageEvent<Message>) => {
      historyReadsRef.current.record(event);
      setMessages((prev) => applyMessageEvent(prev, event));
    };
    const onNewAndNote = (msg: Message & { parent_id?: string | null }) => {
      // The live path keeps its own handler (thread opening, scroll); a
      // top-level message for this space is also buffered for replay.
      if (!msg.parent_id && visit.accepts(msg.space_id)) {
        historyReadsRef.current.record({ type: 'new', message: normalizeLiveMessage(msg) });
        // The person's own message on its way is on screen already.
        const sending = msg.user_id === user?.id && outbox.read().sends.length > 0;
        if (visit.isCurrent() && !sending) noteArrival(msg.id);
      }
      if (msg.parent_id && visit.accepts(msg.space_id) && msg.user_id !== user?.id && isUnreadReply(msg)) live({ type: 'thread_unread', parent_id: msg.parent_id, unread: true });
      onNew(msg);
    };
    const onThreadUpdated = (data: { parent_id: string; reply_count: number; latest_reply_at: string | null; removed_reply_at?: string }) => {
      live({ type: 'thread_updated', parent_id: data.parent_id, reply_count: data.reply_count, latest_reply_at: data.latest_reply_at, removed_reply_at: data.removed_reply_at });
    };
    const onEdited = (msg: { id: string; content: string; edited_at: string | null; metadata?: unknown }) => {
      live({ type: 'edited', id: msg.id, content: msg.content, edited_at: msg.edited_at, metadata: msg.metadata });
    };
    const onDeleted = (data: { id: string }) => {
      deletedLive.current.add(data.id);
      messageDeleted(data.id);
      live({ type: 'deleted', id: data.id });
    };
    // Read in this window or another; it says whether a later reply is still unread.
    const onThreadRead = (data: { parent_id: string; space_id: string; unread: boolean }) => {
      if (data.space_id === spaceId) live({ type: 'thread_unread', parent_id: data.parent_id, unread: data.unread });
    };
    // presence is handled globally in the app layout

    const onReactionAdded = (data: { message_id: string; emoji: string; user_id: string }) => {
      live({ type: 'reaction_added', message_id: data.message_id, emoji: data.emoji, user_id: data.user_id });
    };

    const onReactionRemoved = (data: { message_id: string; emoji: string; user_id: string }) => {
      live({ type: 'reaction_removed', message_id: data.message_id, emoji: data.emoji, user_id: data.user_id });
    };

    socket.on('message:new', onNewAndNote);
    socket.on('message:edited', onEdited);
    socket.on('message:deleted', onDeleted);
    socket.on('thread:read', onThreadRead);
    // presence:update handled by layout
    socket.on('reaction:added', onReactionAdded);
    socket.on('reaction:removed', onReactionRemoved);
    socket.on('thread:updated', onThreadUpdated);

    const onLinkPreviews = (data: { message_id: string; previews: LinkPreview[] }) => {
      setLinkPreviews((prev) => {
        const next = new Map(prev);
        next.set(data.message_id, data.previews);
        return next;
      });
    };
    socket.on('message:link_previews', onLinkPreviews);

    const onMessagePinned = (data: { message_id: string }) => {
      live({ type: 'pinned', message_id: data.message_id });
    };
    const onMessageUnpinned = (data: { message_id: string }) => {
      live({ type: 'unpinned', message_id: data.message_id });
    };
    socket.on('message:pinned', onMessagePinned);
    socket.on('message:unpinned', onMessageUnpinned);

    // Messages sent while the socket was down never arrive as events. After a
    // reconnect, read the history again and merge it by id: nothing already
    // shown moves or doubles, and the composer and scroll are left alone.
    // How each catch-up marks the room's approval lists: a re-add, a Retry or no connection reads them afresh.
    const approvalsCatchUp = watchRoomApprovalsCatchUp(socket, spaceId, user?.id);
    const catchUp = async (): Promise<CatchUpResult> => {
      const reads = historyReadsRef.current;
      const ticket = reads.begin();
      const releaseCatchUp = trackReplacingRead(reads);
      void reloadPins();
      // Fresh lists: a read from before the approval events flowed on this connection, from before a re-add, or
      // any read for a Retry or while disconnected never answers these; on a plain switch on a ready
      // connection this join's own read does, so a switch reads each list once (lib/room-approvals-read.ts).
      const approvalKeys = [`/api/agent/actions/pending-by-space?space_id=${spaceId}`, roomReceiptsKey(spaceId)].filter((key): key is string => Boolean(key));
      approvalsCatchUp.mark(approvalKeys);
      for (const key of approvalKeys) void swrMutate(key).catch(() => undefined);
      try {
        // Page back until the read reaches the oldest shown message (bounded by
        // CATCH_UP_MAX_PAGES), so a long outage leaves no hole and older shown
        // messages get their current content, deletion and thread counts.
        const shownBefore = messagesRef.current.filter((message) => !keptRef.current.ids.has(message.id));
        const read = await readHistoryBackTo<Message>((path: string) => api.get(path), `/api/messages/${spaceId}`, shownBefore);
        const events = reads.settle(ticket);
        if (!visit.isCurrent() || !reads.isLatest(ticket)) return 'superseded';
        messagesRead(read.messages);
        const withoutKept = takeKept();
        setMessages((prev) => visit.isCurrent()
          ? replayMessageEvents(applyHistoryRead(withoutKept(prev), read), events)
          : prev);
        beganWith(read.messages);
        setCatchUps((count) => count + 1);
        // Messages sent while the socket was down: the live reader learns how far the screen now goes.
        const newest = newestShown(read.messages);
        if (newest) announceShown(window, { kind: 'room', key: spaceId, messageId: newest.id, createdAt: newest.createdAt });
        // A replaced view starts at the catch-up's oldest page; a merged one
        // keeps the cursor of the oldest range it still shows.
        setEarlierCursor(read.coversShown
          ? cursorAfterMergingRead(earlierKnownRef.current, earlierCursorRef.current, shownBefore, read)
          : read.nextCursor);
        setHistoryStatus('ready');
        setCatchUpError(false);
        reads.finishInitialLoad(ticket);
        return 'ok';
      } catch (error) {
        reads.settle(ticket);
        if (error instanceof HistoryReadError) forgetIfRefused(spaceId, error.status);
        if (!visit.isCurrent() || !reads.isLatest(ticket)) return 'superseded';
        if (error instanceof HistoryReadError && historyRefused(error.status)) dropKept();
        // This read superseded any initial read still loading. If nothing
        // loaded yet, show the full load error (its Retry reads history);
        // otherwise keep what is shown and offer the catch-up Retry.
        if (historyStatusRef.current === 'loading') setHistoryStatus('error');
        else setCatchUpError(true);
        return 'failed';
      } finally {
        releaseCatchUp();
      }
    };
    // The socket may have been down before this space opened, so the watcher
    // starts from its real connection state and remembers drops across
    // effect re-runs.
    const catchUpWatch = watchCatchUp(socket, `space:${spaceId}`, catchUp, () => spaceJoined(spaceId));
    // The Retry reads the approval lists afresh too, whatever read is out.
    const retryCatchUp = () => {
      approvalsCatchUp.force();
      return catchUpWatch.retry();
    };
    catchUpRetryRef.current = retryCatchUp;

    return () => {
      catchUpWatch.dispose();
      approvalsCatchUp.dispose();
      if (catchUpRetryRef.current === retryCatchUp) catchUpRetryRef.current = null;
      visit.dispose();
      unsubscribeFromSpace();
      socket.off('message:new', onNewAndNote);
      socket.off('message:edited', onEdited);
      socket.off('message:deleted', onDeleted);
      socket.off('thread:read', onThreadRead);
      // presence:update handled by layout
      socket.off('reaction:added', onReactionAdded);
      socket.off('reaction:removed', onReactionRemoved);
      socket.off('thread:updated', onThreadUpdated);
      socket.off('message:link_previews', onLinkPreviews);
      socket.off('message:pinned', onMessagePinned);
      socket.off('message:unpinned', onMessageUnpinned);
    };
  }, [spaceId, sessionCacheScope, user?.id, listEnd, scrollToBottom, trackReplacingRead, setEarlierCursor, noteArrival, beganWith, takeKept, dropKept, outbox]);

  const serializeMentions = (html: string) => html.replace(
    /<span[^>]*data-mention-uuid="([^"]+)"[^>]*data-mention-name="([^"]+)"[^>]*>[^<]*<\/span>/g,
    '<@$1|$2>'
  ).replace(
    /<span[^>]*data-mention-name="([^"]+)"[^>]*data-mention-uuid="([^"]+)"[^>]*>[^<]*<\/span>/g,
    '<@$2|$1>'
  );

  const handleScheduleSend = async (scheduledFor: string, html: string, text: string, turn: SendTurn) => {
    // Scheduled messages don't carry documents yet (the composer also turns scheduling off while any are attached).
    if (pendingDocuments.length > 0) throw new Error(SCHEDULE_WITH_DOCUMENTS);
    const requestSpaceId = spaceId;
    const { files } = outbox.read();
    let content = serializeMentions(html);
    // Embed file references as markers in the content
    if (files.length > 0) {
      const fileLines = files.map(
        // A name is free text; these would end the marker.
        (f) => `[[file:${f.id}:${f.name.replace(/[:[\]<>]/g, '_')}:${f.type}:${f.size}:${f.url}]]`
      );
      content = content + '\n' + fileLines.join('\n');
    }
    const path = '/api/scheduled-messages';
    const post = { space_id: requestSpaceId, content: content || '(attached files)', scheduled_for: scheduledFor };
    const id = `sending:${turn.at}`;
    // They leave the box with the text, and come back with it. Another time does not make it another message.
    const before = outbox.schedule(id, JSON.stringify(['scheduled', post.content]), { quote: null, files, documents: [] }, turn.at, { ...turn, path, post });
    const { key, kept } = outbox.leave(id, []);
    let scheduled: { scheduled_for?: string };
    try {
      const response = await postMessage(path, post, key, kept);
      if (!response.ok) {
        throw new Error(await apiErrorMessage(response, 'Failed to schedule message'));
      }
      scheduled = await response.json() as { scheduled_for?: string };
    } catch (error) {
      const deleted = error instanceof SavedThenDeletedError;
      if (deleted && !before) return outbox.accept(id, null);
      outbox.fail(id, deleted ? null : key);
      throw error;
    }
    outbox.accept(id, null);
    // Scheduled already the first time, it goes at the time chosen then.
    const at = scheduled.scheduled_for ?? scheduledFor;
    const already = before && Date.parse(at) !== Date.parse(scheduledFor);
    toast({
      message: already ? `This message is already scheduled for ${formatDateTime(at)}` : `Your message will be sent ${formatDateTime(at)}.`,
      action: { label: 'See scheduled', run: async () => { setShowScheduled(true); } },
    });
  };

  // A sent row that ends goes on as the saved message, with the keyboard and the pointer where they are.
  const goOnAs = (sentAs: string, savedId: string | undefined) => {
    const move = (current: string | null) => (current === sentAs ? savedId ?? null : current);
    setFocusedId(move);
    setHoveredId(move);
  };
  const rowSavedAs = (sentAs: string) => [...rowKeys.current].find(([, id]) => id === sentAs)?.[0];

  // The server accepted a message of this room, wherever the person was meanwhile.
  useEffect(() => outbox.listen(() => {}, (created, documentIds) => {
    if (documentIds.length > 0) setPostingPrompts((current) => ({ ...current, [created.id]: documentIds }));
    noteOwnMessage(created.id);
    setMessages((prev) => (prev.some((message) => message.id === created.id) ? prev : [...prev, normalizeLiveMessage(created)]));
  }), [outbox, noteOwnMessage]);

  // From the box of the room as it was drawn last, when Send is pressed. It can be posted after another room took the
  // screen: then what is on screen, its rows and its scrolling are not this message's.
  const handleRichSend = async (html: string, text: string, turn: SendTurn) => {
    if (!user) throw new Error('Failed to send message');
    const requestSpaceId = spaceId;
    const onScreen = () => activeSpaceIdRef.current === requestSpaceId;
    const shown = () => (onScreen() ? messagesRef.current.filter((message) => !message.space_id || message.space_id === requestSpaceId) : []);
    const { quotes: [quote = null], files, documents } = outbox.read();
    // Send pressed twice before the box was drawn again: the first press took everything.
    if (!text.trim() && files.length === 0 && documents.length === 0) return;
    // Prepend quoted message if present
    const content = (quote ? serializeQuotedMessage(quote) : '') + serializeMentions(html);
    const body = {
      content: content || '(attached files)',
      file_ids: files.map((file) => file.id),
      ...(documents.length > 0 ? { document_ids: documents.map((doc) => doc.id) } : {}),
    };
    const sentAs = `sending:${turn.at}`;
    const row = normalizeLiveMessage({
      id: sentAs, space_id: spaceId, parent_id: null, content: body.content,
      user_id: user.id, user_name: user.name, user_avatar: user.avatar_url ?? null, user_kind: 'human',
      is_deleted: false, edited_at: null, created_at: new Date().toISOString(), reactions: [], reply_count: 0, latest_reply_at: null,
      file_ids: body.file_ids, files: [...files],
      metadata: documents.length > 0 ? { documents: documents.map((doc) => ({ id: doc.id })) } : null,
    });
    noteArrival(sentAs);
    const path = `/api/messages/${requestSpaceId}`;
    const before = outbox.begin(row, JSON.stringify(body), { quote, files, documents }, shown(), turn.at, { ...turn, path, post: body });
    let postedUnder = before;
    setTimeout(() => { if (onScreen()) scrollToBottom(); }, 50);
    let createdMessage: Message;
    try {
      // One post per room at a time, in the order they were sent.
      await turn.come();
      const { key, kept } = outbox.leave(sentAs, shown());
      postedUnder = key;
      const response = await postMessage(path, body, key, kept);
      if (!response.ok) {
        throw new Error(await apiErrorMessage(response, 'Failed to send message'));
      }
      createdMessage = await response.json() as Message;
    } catch (error) {
      // Not sent: the row goes, and the room's box has the words and attachments again.
      const deleted = error instanceof SavedThenDeletedError;
      if (deleted && !before) return outbox.accept(sentAs, null);
      outbox.fail(sentAs, deleted ? null : postedUnder, rowSavedAs(sentAs));
      goOnAs(sentAs, rowSavedAs(sentAs));
      throw error;
    }
    if (onScreen() && !rowSavedAs(sentAs) && !shownRowIds.current.has(createdMessage.id)) rowKeys.current.set(createdMessage.id, sentAs);
    outbox.accept(sentAs, createdMessage);
    goOnAs(sentAs, rowSavedAs(sentAs) ?? createdMessage.id);
    const accessLine = agentAccessNotice(createdMessage);
    if (accessLine) sayFailed(accessLine);
    void sayAgentsNotInRoom(createdMessage, requestSpaceId, toast, { text, html, members: orgMembers });
  };

  const handleEditLastMessage = useCallback(() => {
    // The last message is still on its way, also from an earlier box of this room: the one shown last is an older one.
    if (outbox.read().sends.length > 0) return;
    // Find last message sent by current user
    const myMessages = messages.filter(m => m.user_id === user?.id && !m.is_deleted);
    const lastMsg = myMessages[myMessages.length - 1];
    if (lastMsg) {
      startEdit(lastMsg.id, lastMsg.content);
      // Scroll the message into view so the edit box is visible
      setTimeout(() => {
        const el = document.querySelector(`[data-message-id="${lastMsg.id}"]`);
        if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }, 50);
    }
  }, [messages, outbox, startEdit, user?.id]);

  const handleEdit = async (id: string) => {
    const edited = messagesRef.current.find((message) => message.id === id);
    if (await saveEdit(id, !!edited && messageHasAttachments(edited))) setMoreMenuId(null);
  };

  // Messages the server has said are deleted. A delete whose answer was lost on
  // the way can still have worked, and then the message is not brought back.
  const deletedLive = useRef(new Set<string>());
  const handleDelete = async (id: string) => {
    setMessages((prev) => prev.map((message) => (
      message.id === id ? { ...message, is_deleted: true } : message
    )));
    setMoreMenuId(null);
    // 404: the message is already gone.
    const { done } = await deleteMessage(id);
    if (done || deletedLive.current.has(id)) { withdrawToast(`message-delete:${id}`); dropPin(id); endEditOf(id); return; }
    setMessages((prev) => prev.map((message) => (
      message.id === id ? { ...message, is_deleted: false } : message
    )));
    sayFailed("Couldn't delete the message. Try again.", `message-delete:${id}`);
  };

  const showQuickReactions = useQuickReactionsEnabled(listContentRef);
  const pendingReactionsRef = useRef(new Set<string>());
  const [pendingReactions, setPendingReactions] = useState<ReadonlySet<string>>(() => new Set());
  const toggleReaction = async (msgId: string, emoji: string) => {
    setEmojiPickerMsgId(null);
    const msg = messages.find((m) => m.id === msgId);
    const key = `${msgId}:${emoji}`;
    if (!msg || pendingReactionsRef.current.has(key)) return;
    const removing = Boolean(user && msg.reactions?.some((r) => r.emoji === emoji && r.users.includes(user.id)));
    pendingReactionsRef.current.add(key);
    setPendingReactions(new Set(pendingReactionsRef.current));
    try {
      const { done, said, paused } = removing
        ? await tryChatWrite(() => api.delete(`/api/messages/${msgId}/reactions/${encodeURIComponent(emoji)}`), [404])
        : await tryChatWrite(() => api.post(`/api/messages/${msgId}/reactions`, { emoji }), [409]);
      ended(done, `message-reaction:${key}`, paused && said ? said : removing ? "Couldn't remove your reaction. Try again." : "Couldn't add your reaction. Try again.");
    } finally {
      pendingReactionsRef.current.delete(key);
      setPendingReactions(new Set(pendingReactionsRef.current));
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const results = await uploadFiles(files);
    if (results.length > 0) outbox.change(({ files: attached }) => ({ files: [...attached, ...results] }));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFileUploadComplete = async (result: { id: string; url: string; name: string; type: string; size: number }) => {
    outbox.change(({ files }) => ({ files: [...files, result] }));
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    // Every pasted image in one batch, so a refusal for one is still shown when another succeeds.
    if (!hasClipboardImagePaste(e.clipboardData)) return;
    e.preventDefault();
    const files = clipboardImageFiles(e.clipboardData);
    if (files.length === 0) return;
    const results = await uploadFiles(files);
    if (results.length > 0) outbox.change(({ files: attached }) => ({ files: [...attached, ...results] }));
  };

  const typingText = useTypingNames(spaceId, user?.id);
  const isDm = spaceType === 'dm' || spaceType === 'group_dm';
  const aloneNote = leftAloneNote(spaces.find((space) => space.id === spaceId), user);
  const broadcasts = supportsChatBroadcasts(spaceType);
  const canRename = !isDm && spaces.some(s => s.id === spaceId && s.can_rename);
  const displayName = isDm
    ? (() => {
        const others = spaceName.split(',').map((n) => n.trim()).filter((n) => n !== user?.name);
        return others.length ? others.join(', ') : spaceName;
      })()
    : spaceName;
  // The panel, the thread's or Knowledge, that lies over this conversation.
  const lies = threadLies === 'beside' ? knowledgeLies : threadLies;
  // Knowledge may be open behind a thread that lies over the room. Its button then says "Open" and puts it in the thread's place.
  const knowledgeSeen = showKnowledge && threadLies === 'beside';
  const toggleKnowledge = () => {
    if (threadLies !== 'beside') {
      router.replace(`/chat?space=${spaceId}`);
      setThreadMessage(null);
    }
    setShowKnowledge(!knowledgeSeen);
  };
  // In a sentence: "#" is for a channel only.
  const here = isDm ? displayName : `#${spaceName}`;

  // What the rows do, always as of the latest draw, through functions that never change: a row need not be drawn again
  // for them (MessageRow).
  const rowActions = useSteadyActions<RowActions>({
    setHoveredId, setFocusedId, setMoreMenuId, setReminderMenuId, setEmojiPickerMsgId, setMobileActionMsg,
    startEdit, closeEdit, setEditContent, setDeleteConfirmId, setForwardMsgId, setQuotedMessage, setProfileCard,
    setLightboxSrc, setPostingPrompts, setThreadMessage, handleEdit, toggleReaction,
    togglePinForMessage, toggleBookmark, openTaskFromMessage, copyMessageLink, markUnread, saveMessageToKnowledge,
    captureRecentDiscussion, setMessageReminder, continueAfterApproval, decide, refreshApprovals, reportInUse,
  });
  // The words for a day and a time change at midnight, and with the person's time zone.
  const today = `${dateKeyInUserTimezone(new Date())} ${getUserTimezone()}`;
  const rowKey = (id: string) => {
    const sentAs = rowKeys.current.get(id);
    return sentAs && !sendsHere.some((send) => send.message.id === sentAs) ? sentAs : id;
  };

  return (
    <FileDropZone onUploadComplete={handleFileUploadComplete} uploadFiles={uploadFiles}>
      <div className="relative flex h-full" onClick={(event) => navigateMessageLink(event, href => {
        // Channel-message links own the URL; drop any open thread first so the
        // destination is not left behind the mobile thread overlay.
        if (isThreadlessChannelMessageDestination(href, window.location.origin)) setThreadMessage(null);
        router.push(href);
      })}>
      {/* The room stands beside a panel that lies over it; behind one that covers it nothing can be reached. */}
      <div className={`flex flex-col h-full flex-1 min-w-0 ${lies === 'over' ? 'md:pr-[400px]' : ''}`} inert={lies === 'covers'} onInput={typing.onInput}>
        {/* Header; notification cards stand under it (components/notification-toasts.tsx). */}
        <div
          data-room-header=""
          className="@container px-3 md:px-5 flex-shrink-0 border-b"
          style={{ borderColor: 'var(--ghost-border)' }}
        >
          <SpaceChatHeader
            isDm={isDm}
            name={displayName}
            onStartRename={canRename ? () => { setRenamingSpace(true); setRenameValue(displayName); } : undefined}
            renameInput={canRename && renamingSpace ? (
              <input
                autoFocus
                aria-label="Channel name"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={async (e) => {
                  if (isComposingKey(e)) return;
                  if (e.key === 'Enter' && renameValue.trim()) {
                    e.preventDefault();
                    const res = await api.patch(`/api/spaces/${spaceId}`, { name: renameValue.trim() }).catch(() => null);
                    if (res?.ok) {
                      withdrawToast(`channel-rename:${spaceId}`);
                      if (activeSpaceIdRef.current === spaceId) setRenamingSpace(false);
                      refreshSpaces();
                    } else if (activeSpaceIdRef.current === spaceId) {
                      sayFailed("Couldn't rename this channel. Try again.", `channel-rename:${spaceId}`);
                    }
                  }
                  if (e.key === 'Escape') { setRenamingSpace(false); setRenameValue(displayName); }
                }}
                onBlur={() => { setRenamingSpace(false); setRenameValue(displayName); }}
                className="deft-place-title min-w-[80px] max-w-full rounded-[var(--radius-sm)] border bg-transparent px-1"
                style={{ color: 'var(--on-surface)', borderColor: 'var(--input-border)' }}
              />
            ) : undefined}
            topic={spaceTopic}
            spaceDescription={spaceDescription}
            activeTab={activeTab}
            onTab={(tab) => {
              // Docs hides the composer. Unmount the recorder so it discards the clip.
              if (tab === 'docs') setClipRecording(false);
              setActiveTab(tab);
            }}
            pinCount={pins.length}
            pinsOpen={pinsOpen && activeTab === 'chat'}
            onTogglePins={() => {
              // The list hangs under the pinned message, which only Chat shows.
              setPinsOpen(!(pinsOpen && activeTab === 'chat'));
              setActiveTab('chat');
            }}
            pinsRef={pinsButtonRef}
            memberCount={memberCount?.spaceId === spaceId ? memberCount.count : null}
            onMembers={() => { setAgentToAdd(null); setShowMembers(true); }}
            notifyLevel={notifyLevel}
            onNotifyLevel={(level) => {
              void levels.save(spaceId, currentSpace, { level }, refreshSpaces)
                .then((response) => response.ok, () => false)
                .then((worked) => ended(worked, `channel-alerts:${spaceId}`, `Couldn't change alerts for ${displayName}. Try again.`));
            }}
            huddle={HUDDLES_ENABLED ? (() => {
              const inThisHuddle = huddleSpaceId === spaceId;
              const huddleHere = activeHuddles.get(spaceId);
              const othersInHuddle = !inThisHuddle && huddleHere && huddleHere.participants.length > 0;

              if (inThisHuddle) {
                return (
                  <button type="button" disabled aria-label={`You are in the huddle in ${displayName}`}
                    className="deft-pill"
                    style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)', borderColor: 'currentColor' }} title="You're in this huddle">
                    <Headphones size={14} strokeWidth={1.5} />
                    <span className="hidden md:inline">In Huddle</span>
                  </button>
                );
              }
              if (othersInHuddle) {
                return (
                  <button type="button" onClick={() => joinHuddleBySpace?.(spaceId)}
                    disabled={huddleBusy}
                    aria-label={`Join huddle in ${displayName} with ${huddleHere!.participants.length} participants`}
                    aria-busy={huddleBusy}
                    className="deft-pill disabled:cursor-wait disabled:opacity-60"
                    style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}
                    title={`${huddleHere!.participants.length} in huddle — click to join`}>
                    <Headphones size={14} strokeWidth={1.5} />
                    <span className="hidden md:inline">{huddleBusy ? 'Connecting…' : `Join (${huddleHere!.participants.length})`}</span>
                  </button>
                );
              }
              return (
                <button type="button" onClick={() => startHuddle?.(spaceId)}
                  disabled={huddleBusy}
                  aria-label={`Start a huddle in ${displayName}`}
                  aria-busy={huddleBusy}
                  className="deft-pill disabled:cursor-wait disabled:opacity-60"
                  style={{ color: 'var(--on-surface-variant)' }}
                  title="Start a huddle">
                  <Headphones size={14} strokeWidth={1.5} />
                  <span className="hidden md:inline">{huddleBusy ? 'Connecting…' : 'Huddle'}</span>
                </button>
              );
            })() : null}
            recapLoading={recapLoading}
            onCatchUp={async () => {
              setRecapLoading(true);
              try {
                const res = await api.post(`/api/spaces/${spaceId}/recap`);
                const data = await res.json();
                if (res.ok) setRecapSummary(data.summary);
                else setRecapSummary(`Failed to generate summary: ${data.error || 'Unknown error'}`);
              } catch { setRecapSummary('Failed to connect to the server.'); }
              setRecapLoading(false);
            }}
            showKnowledge={knowledgeSeen}
            onToggleKnowledge={toggleKnowledge}
          />
        </div>
        {/* Notification cards take their room here, under the header, at every width (components/notification-toasts.tsx). */}
        <NoticeSlot listRef={scrollContainerRef} />
        {showMembers && (
          <SpaceMembersPanel
            key={agentToAdd ?? ''}
            agentToAdd={agentToAdd}
            spaceId={spaceId}
            spaceName={spaceName}
            spaceType={spaceType}
            onClose={() => setShowMembers(false)}
            beginMemberCountRead={beginMemberCountRead}
            beginMemberListRead={beginMemberListRead}
            onMembersChanged={() => rereadMemberCount.current()}
          />
        )}
        {/* Pinned messages bar — persistent at top of chat */}
        {activeTab === 'chat' && (
          <PinnedBar
            spaceId={spaceId}
            pins={pins}
            onUnpinned={(messageId) => {
              dropPin(messageId);
              setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, is_pinned: false } : m)));
            }}
            onGoTo={(pin) => { void goToPinned(pin); }}
            expanded={pinsOpen}
            onExpandedChange={setPinsOpen}
            toggleRef={pinsButtonRef}
          />
        )}

        {activeTab === 'docs' && <SpaceDocsTab sessionScope={sessionCacheScope} spaceId={spaceId} spaceName={spaceName} isDm={isDm} isPublic={spaceType === 'public'} />}

        {/* Messages (kept mounted, and hidden, while the Docs tab shows) */}
        <div
          className={`flex-1 overflow-y-auto px-3 md:px-4 py-0.5 relative ${activeTab === 'docs' ? 'hidden' : ''}`}
          ref={scrollContainerRef}
        >
          <div ref={listContentRef}>
          {recapSummary && (
            <div className="deft-soft-card sticky top-2 z-10 mx-1 mb-4 mt-2 p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="deft-section-title">Catch up</span>
                <button type="button" onClick={() => setRecapSummary(null)} aria-label="Dismiss catch up summary" className="deft-icon-button -my-1 -mr-2">
                  <X size={16} strokeWidth={1.7} />
                </button>
              </div>
              <div className="message-content max-w-[75ch] text-[14px] leading-[21px]" style={{ color: 'var(--on-surface)' }}><NativeMentionMarkdown content={recapSummary} chat linkifyTasks broadcasts={false} ownPicturesOnly /></div>
            </div>
          )}
          {historyStatus === 'error' && (
            <ChatLoadError message="Could not load messages." onRetry={() => { void retryHistory(); }} retrying={historyRetrying} />
          )}
          {catchUpError && (
            <ChatLoadError message="Could not load new messages." onRetry={retryCatchUp} retrying={catchUpRetrying} />
          )}
          {hasEarlierHistory && (
            <div className="flex justify-center py-2">
              <button
                type="button"
                onClick={() => { void loadEarlierHistory(); }}
                disabled={loadingEarlier || replacingBusy}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                {loadingEarlier ? 'Loading earlier messages…' : 'Load earlier messages'}
              </button>
            </div>
          )}
          {pendingActionsError && (
            <ChatLoadError
              message="Could not load approvals."
              onRetry={() => { if (pendingBySpaceKey) void swrMutate(pendingBySpaceKey).catch(() => undefined); }}
            />
          )}
          {historyStatus === 'ready' && messages.length === 0 && sendsHere.length === 0 && (
            <EmptyState
              icon={<MessageSquare size={20} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />}
              title={`This is the start of ${isDm ? displayName : '#' + spaceName}`}
              description="Send a message to kick things off."
            />
          )}
          {drawnMessages.map((msg, i, visibleMessages) => {
            const prev = i > 0 ? visibleMessages[i - 1] : null;
            const grouped = prev ? shouldGroup(prev, msg) : false;
            const showDaySeparator = !prev || !isSameDay(prev.created_at, msg.created_at);
            // Under the pointer, or where the keyboard is.
            // The row's actions stay while its menu or emoji picker is open: the picker draws on the page, so the pointer
            // leaves the row to reach it, and the toolbar it hangs from must not unmount under it.
            const isHovered = hoveredId === msg.id || focusedId === msg.id || moreMenuId === msg.id || emojiPickerMsgId === msg.id;
            // On its way to the server: nothing can be done with it yet.
            const isSending = sendsHere.some((send) => send.message.id === msg.id);
            const hasActions = !msg.is_deleted && !isSending && editingId !== msg.id;
            const sender = messageSender(msg, deftyUserId);
            // A deleted message keeps no dot.
            const knowledgeMark = msg.is_deleted ? undefined : knowledgeMarks[msg.id];

            // Detect system messages (task status changes, BYOA mention notices, etc.)
            const msgMeta = ((msg as any).metadata ?? {}) as Record<string, unknown>;
            const isSystemMessage = isTrustedSystemMessage(msgMeta);
            const settledNote = isSystemMessage ? settledNotes.get(msg.id) : undefined;
            const continuationGate = approvalContinuationGate({
              spaceType,
              confirmationId: msg.id,
              messages,
              pendingByMessage: pendingByMessage ?? {},
              pendingActionsLoaded,
              pendingActionsUnavailable: Boolean(pendingActionsError),
              busy: continuingApprovalId !== null,
              alreadyContinued: continuedApprovalIds.has(msg.id),
            });

            // The "New messages" line stands above the first message not read before
            const showUnreadDivider = historyStatus === 'ready' && msg.id === unreadFrom;

            return (
              <MessageRow
                key={rowKey(msg.id)}
                act={rowActions}
                msg={msg}
                sender={sender}
                words={displayContentForMessage(msg)}
                today={today}
                first={i === 0}
                grouped={grouped}
                showDaySeparator={showDaySeparator}
                showUnreadDivider={showUnreadDivider}
                isSystemMessage={isSystemMessage}
                settledNote={settledNote}
                isSending={isSending}
                hasActions={hasActions}
                hovered={hoveredId === msg.id}
                isHovered={isHovered}
                highlighted={highlightedId === msg.id}
                menuOpen={moreMenuId === msg.id}
                remindOpen={reminderMenuId === msg.id}
                pickerOpen={emojiPickerMsgId === msg.id}
                reactionPickerOpen={emojiPickerMsgId === `reactions-${msg.id}`}
                capturingDiscussion={moreMenuId === msg.id && capturingDiscussion}
                saved={savedMessageIds.has(msg.id)}
                editing={editingId === msg.id}
                editContent={editingId === msg.id ? editContent : ''}
                editError={editingId === msg.id ? editError : null}
                editChanged={editingId === msg.id && changedMeanwhile(msg.content)}
                continueShown={continuationGate.show}
                continueDisabled={continuationGate.disabled}
                knowledgeMark={knowledgeMark}
                presenceState={presence.get(msg.user_id)}
                agentState={agentStates.get(msg.user_id)}
                previews={linkPreviews.get(msg.id)}
                prompts={postingPrompts[msg.id]}
                placed={placedActions.get(msg.id)}
                orgMembers={orgMembers.length > 0 ? orgMembers : NO_MEMBERS}
                customEmojiById={customEmojiById}
                customEmojiContext={customEmojiContext}
                userId={user?.id}
                userRole={user?.role}
                sessionScope={sessionCacheScope}
                spaceId={spaceId}
                spaceName={spaceName}
                isDm={isDm}
                broadcasts={broadcasts}
                moreButtonRef={moreButtonRef}
                scrollContainerRef={scrollContainerRef}
                showQuickReactions={showQuickReactions}
                pendingReactions={pendingReactions}
              />
            );
          })}
          <div ref={messagesEndRef} className={CALL_ROOM} />
          <span role="status" className="sr-only">{sendsHere.length > 0 ? 'Sending' : ''}</span>
          {(showJumpToLatest || newBelow) && <JumpToLatestPill onClick={scrollToBottom} news={newBelow} />}
          </div>
        </div>

        {visibleDeftyWork(deftyWork, spaceId, null, messages.filter(message => !message.is_deleted).map(message => message.id)).length > 0 && <DeftyWorkingIndicator />}

        {/* Typing indicator */}
        {typingText.length > 0 && (
          <div className="truncate px-6 py-1 text-[12px] flex-shrink-0" style={{ color: 'var(--outline)' }}>
            <span style={{ color: 'var(--on-surface-variant)' }}>{typingText.join(', ')}</span>
            {' '}{typingText.length === 1 ? 'is' : 'are'} typing...
          </div>
        )}

        {/* Upload progress */}
        <UploadProgress
          progress={progress}
          uploading={uploading}
          error={uploadError}
          onDismissError={() => setUploadError(null)}
        />
        <BlockedFiles files={pendingFiles} />

        {/* Hidden file input */}
        <input ref={fileInputRef} type="file" className="hidden" multiple onChange={handleFileSelect} />

        <div className={activeTab === 'docs' ? 'hidden' : 'contents'}>
        {/* Clip recorder — replaces composer entirely while recording.
            Matches WhatsApp/iMessage pattern (recorder takes over the input area
            instead of stacking above the composer). The whole space-chat composer
            is hidden via the {!clipRecording && ...} wrapper below. */}
        {clipRecording && (
          <div className="px-3 md:px-4 py-2 md:py-3">
            <ClipRecorder
              spaceId={spaceId}
              contextType="space"
              contextId={spaceId}
              onComplete={() => setClipRecording(false)}
              onCancel={() => setClipRecording(false)}
            />
          </div>
        )}

        {/* Quote preview */}
        {quotedMessage && (
          <div className="mx-4 mb-1.5 flex items-center gap-2 rounded-[var(--radius-md)] py-1 pl-3 pr-1 text-[13px]"
            style={{ background: 'var(--surface-container-high)' }}>
            <div className="min-w-0 flex-1 truncate">
              <span className="font-semibold" style={{ color: 'var(--on-surface)' }}>{quotedMessage.userName}</span>
              <span className="ml-2" style={{ color: 'var(--on-surface-variant)' }}><QuotedWords content={quotedMessage.content} /></span>
            </div>
            <button type="button" onClick={() => setQuotedMessage(null)} aria-label="Remove quote" className="deft-icon-button flex-shrink-0">
              <X size={16} strokeWidth={1.7} />
            </button>
          </div>
        )}

        <PendingDocuments documents={pendingDocuments} onRemove={(id) => outbox.change(({ documents }) => ({ documents: documents.filter((doc) => doc.id !== id) }))} />

        {/* Rich text composer — hidden while recording so the recorder
            owns the input area (single focused interaction). */}
        {!clipRecording && aloneNote && (
          <p className="mx-4 mb-1.5 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{aloneNote}</p>
        )}
        {!clipRecording && (
        <RichComposer
          key={spaceId}
          enableCustomEmoji
          draftKey={chatDraftKey(sessionCacheScope && org && user ? { orgId: org.id, userId: user.id } : null, spaceId)}
          placeholder={`Message ${isDm ? displayName : '#' + spaceName}`}
          onSend={(...message) => { typing.stop(); return handleRichSend(...message); }}
          onScheduleSend={(...message) => { typing.stop(); return handleScheduleSend(...message); }}
          onEmptied={outbox.emptied}
          onEditLastMessage={handleEditLastMessage}
          pendingFiles={pendingFiles}
          onRemovePendingFile={(id) => outbox.change(({ files }) => ({ files: files.filter((file) => file.id !== id) }))}
          onFileSelect={() => fileInputRef.current?.click()}
          onAttachDocument={() => setDocumentPickerOpen(true)}
          pendingDocumentCount={pendingDocuments.length}
          onPaste={handlePaste}
          uploading={uploading}
          uploadProgress={progress}
          onViewScheduled={() => setShowScheduled(true)}
          onClipRecord={() => setClipRecording(true)}
          onAskDefty={() => {
            // By Defty's id, as on Home: a guest's member list carries no email (Q15).
            void openDeftyDmOutcome(api, openDmWith, deftyUserId).then((outcome) => {
              const problem = deftyOpenProblem(outcome, user?.role === 'guest');
              if (problem) sayFailed(problem);
            });
          }}
          spaceId={spaceId}
          broadcasts={broadcasts}
          mentionReach={{ kind: 'space', id: spaceId, label: isDm ? null : spaceName }}
          onSlashCommand={async (command, args) => {
            typing.stop();
            switch (command) {
              case 'task': {
                const request = ++taskRequest.current;
                // The composer has the typed title again if this fails, so the form has to be there first.
                setTaskFormAwaited(true);
                try {
                  await TaskFromChat.load();
                } catch {
                  throw new Error(PART_MISSING);
                } finally {
                  setTaskFormAwaited(false);
                }
                // Meanwhile another form was asked for, or the person went to another chat or page.
                if (request !== taskRequest.current) throw new Error('The task form did not open. Try again.');
                setCreateTaskMsg({ title: args || 'New task', description: '', messageId: '' });
                break;
              }

              case 'remind':
                // Not understood, or refused: it throws, and the box keeps the text and says why.
                say(await createReminderFromArgs(api, args));
                break;

              case 'status': {
                // Parse: "/status 🍕 Lunch break" → emoji="🍕", text="Lunch break"
                const emojiMatch = args.match(/^(\p{Emoji_Presentation}|\p{Emoji}\uFE0F?)\s*(.*)/u);
                const emoji = emojiMatch?.[1] || '💬';
                const text = emojiMatch?.[2]?.trim() || args || 'Busy';
                const response = await api.patch('/api/users/status', { emoji, text, expires_at: null });
                if (!response.ok) throw new Error(await apiErrorMessage(response, 'Failed to update status'));
                withdrawToast('own-status');
                say(`Status set: ${emoji} ${text}`);
                break;
              }

              case 'dnd': {
                const isDndNow = user?.status_text === 'Do Not Disturb';
                if (isDndNow) {
                  const response = await api.delete('/api/users/status');
                  if (!response.ok) throw new Error(await apiErrorMessage(response, 'Failed to disable Do Not Disturb'));
                  say('Do Not Disturb disabled');
                } else {
                  const response = await api.patch('/api/users/dnd', { enabled: true });
                  if (!response.ok) throw new Error(await apiErrorMessage(response, 'Failed to enable Do Not Disturb'));
                  say('Do Not Disturb enabled');
                }
                withdrawToast('own-status');
                break;
              }

              case 'mute': {
                const response = await levels.save(spaceId, currentSpace, { muted: true }, refreshSpaces);
                if (!response.ok) throw new Error(await apiErrorMessage(response, `Failed to mute ${here}`));
                say(`${here} muted`);
                break;
              }

              case 'unmute': {
                const response = await levels.save(spaceId, currentSpace, { muted: false }, refreshSpaces);
                if (!response.ok) throw new Error(await apiErrorMessage(response, `Failed to unmute ${here}`));
                say(`${here} unmuted`);
                break;
              }

              case 'search':
                document.dispatchEvent(new CustomEvent(OPEN_COMMAND_PALETTE_EVENT));
                break;

              case 'note': {
                // A document in My drive, its card posted here (CONN-A4): nothing navigates, the card opens it, and
                // the poster gets the posting prompt under it. A failed post leaves the document in My drive.
                const requestSpaceId = spaceId;
                const title = args.trim();
                const outcome = await createNoteInChat<Message>({ api }, { spaceId: requestSpaceId }, title || undefined);
                if (!outcome.ok) {
                  sayFailed(outcome.message);
                  break;
                }
                if (activeSpaceIdRef.current === requestSpaceId) {
                  // The card shows from the post's answer, added as a socket `message:new` adds it (once per id, and
                  // kept by a history read in flight), so it appears even while the socket is down.
                  const posted = normalizeLiveMessage(outcome.message);
                  historyReadsRef.current.record({ type: 'new', message: posted });
                  noteArrival(posted.id);
                  setMessages((prev) => (prev.some((message) => message.id === posted.id) ? prev : [...prev, posted]));
                  setPostingPrompts((current) => ({ ...current, [outcome.messageId]: [outcome.documentId] }));
                  setTimeout(scrollToBottom, 50);
                }
                say(`Document "${title || 'Untitled'}" posted`);
                break;
              }
            }
          }}
        />
        )}
        </div>

        {documentPickerOpen && (
          <DocumentPicker
            sessionScope={sessionCacheScope}
            alreadyPicked={pendingDocuments}
            onPick={(picked) => outbox.change(({ documents }) => ({ documents: [...documents, ...picked.filter((doc) => !documents.some((item) => item.id === doc.id))] }))}
            onClose={() => setDocumentPickerOpen(false)}
          />
        )}

        {/* Scheduled messages panel */}
        {showScheduled && <ScheduledPanel onClose={() => setShowScheduled(false)} />}

        {/* Create task from message */}
        {taskFormAwaited && !createTaskMsg && TaskFormOnItsWay}
        {createTaskMsg && <TaskFromChat key={createTaskMsg.messageId} spaceId={spaceId} {...createTaskMsg} onReopen={() => { if (previousSpaceIdRef.current === spaceId) setCreateTaskMsg(createTaskMsg); }} onClose={() => { ++taskRequest.current; setCreateTaskMsg(null); }} />}

        {/* Lightbox */}
        {lightboxSrc && (
          <Lightbox src={lightboxSrc} alt="Image preview" onClose={() => setLightboxSrc(null)} />
        )}
      </div>
      {showKnowledge && (
        <SidePanelPlace onLies={setKnowledgeLies} behind={threadLies !== 'beside'}>
          <KnowledgePanel spaceId={spaceId} onClose={() => setShowKnowledge(false)} />
        </SidePanelPlace>
      )}
      <MobileActionSheet
        open={!!mobileActionMsg}
        onClose={() => setMobileActionMsg(null)}
        title={mobileActionMsg ? `${personName(mobileActionMsg.user_name)}'s message` : 'Message actions'}
      >
        {mobileActionMsg && (
          <div className="space-y-1">
            {(() => {
              const mark = mobileActionMsg.is_deleted ? undefined : knowledgeMarks[mobileActionMsg.id];
              return mark && (
                <MobileMessageAction
                  icon={<span className="flex h-4.5 w-4.5 items-center justify-center"><span className="block h-2 w-2 rounded-full" style={{ background: 'var(--success)' }} /></span>}
                  label={knowledgeOpenLabel(mark)}
                  href={knowledgeHref(mark.slug)}
                  onClick={() => setMobileActionMsg(null)}
                />
              );
            })()}
            <MobileMessageAction
              icon={<MessageSquare size={18} strokeWidth={1.7} />}
              label="Reply in thread"
              onClick={() => {
                setThreadMessage(mobileActionMsg);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<Smile size={18} strokeWidth={1.7} />}
              label="React"
              onClick={() => {
                setEmojiPickerMsgId(`reactions-${mobileActionMsg.id}`);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<CheckSquare size={18} strokeWidth={1.7} />}
              label="Create task"
              onClick={() => {
                void openTaskFromMessage(mobileActionMsg);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<Bookmark size={18} strokeWidth={1.7} fill={savedMessageIds.has(mobileActionMsg.id) ? 'currentColor' : 'none'} />}
              label={savedMessageIds.has(mobileActionMsg.id) ? 'Remove from saved' : 'Save for later'}
              onClick={() => {
                void toggleBookmark(mobileActionMsg.id);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<BookOpen size={18} strokeWidth={1.7} />}
              label={knowledgeSaveLabel(messageHasAttachments(mobileActionMsg))}
              onClick={() => {
                void saveMessageToKnowledge(mobileActionMsg);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<ScrollText size={18} strokeWidth={1.7} />}
              label={capturingDiscussion ? 'Capture queued...' : 'Capture recent discussion'}
              onClick={() => {
                void captureRecentDiscussion();
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<Quote size={18} strokeWidth={1.7} />}
              label="Quote"
              onClick={() => {
                setQuotedMessage({ userName: mobileActionMsg.user_name, content: quoteText(mobileActionMsg.content) });
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<Forward size={18} strokeWidth={1.7} />}
              label="Forward"
              onClick={() => {
                setForwardMsgId(mobileActionMsg.id);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<Clock size={18} strokeWidth={1.7} />}
              label="Remind me"
              expanded={mobileRemind}
              onClick={() => setMobileRemind((open) => !open)}
            />
            {mobileRemind && REMINDER_CHOICES.map((choice) => (
              <MobileMessageAction
                key={choice.label}
                indent
                label={choice.label}
                onClick={() => {
                  const message = mobileActionMsg;
                  setMobileActionMsg(null);
                  void setMessageReminder(message, choice);
                }}
              />
            ))}
            <MobileMessageAction
              icon={<Pin size={18} strokeWidth={1.7} />}
              label={mobileActionMsg.is_pinned ? 'Unpin message' : 'Pin message'}
              onClick={() => {
                void togglePinForMessage(mobileActionMsg);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<Copy size={18} strokeWidth={1.7} />}
              label="Copy link"
              onClick={() => {
                void copyMessageLink(mobileActionMsg);
                setMobileActionMsg(null);
              }}
            />
            <MobileMessageAction
              icon={<MailOpen size={18} strokeWidth={1.7} />}
              label="Mark unread"
              onClick={() => {
                void markUnread(mobileActionMsg.id);
                setMobileActionMsg(null);
              }}
            />
            {mobileActionMsg.user_id === user?.id && (
              <>
                <div className="h-px my-1" style={{ background: 'var(--ghost-border)' }} />
                <MobileMessageAction
                  icon={<Pencil size={18} strokeWidth={1.7} />}
                  label="Edit"
                  onClick={() => {
                    startEdit(mobileActionMsg.id, mobileActionMsg.content);
                    setMobileActionMsg(null);
                  }}
                />
                <MobileMessageAction
                  icon={<Trash2 size={18} strokeWidth={1.7} />}
                  label="Delete"
                  danger
                  onClick={() => {
                    setDeleteConfirmId(mobileActionMsg.id);
                    setMobileActionMsg(null);
                  }}
                />
              </>
            )}
          </div>
        )}
      </MobileActionSheet>
      {profileCard && (
        <UserProfileCard
          userId={profileCard.userId}
          known={messages.find((message) => message.user_id === profileCard.userId)}
          anchorRect={profileCard.rect}
          onClose={() => setProfileCard(null)}
        />
      )}
      {deleteConfirmId && (
        <ConfirmDialog
          title="Delete message"
          message="Delete this message? This can't be undone."
          confirmLabel="Delete"
          danger
          onConfirm={() => { handleDelete(deleteConfirmId); setDeleteConfirmId(null); }}
          onCancel={() => setDeleteConfirmId(null)}
        />
      )}
      </div>
      {forwardMsgId && (
        <ForwardDialog key={forwardMsgId} messageId={forwardMsgId} fileCount={fileCount(messages.find((message) => message.id === forwardMsgId))} spaces={(spaces ?? []).filter(s => s.id !== spaceId)}
          onClose={() => setForwardMsgId(null)} />
      )}
    </FileDropZone>
  );
}

type RowMembers = ReturnType<typeof useChatContext>['orgMembers'];
type RowAction = Parameters<RowActions['decide']>[1];

/** What a message's row does. */
type RowActions = {
  setHoveredId: React.Dispatch<React.SetStateAction<string | null>>;
  setFocusedId: React.Dispatch<React.SetStateAction<string | null>>;
  setMoreMenuId: React.Dispatch<React.SetStateAction<string | null>>;
  setReminderMenuId: React.Dispatch<React.SetStateAction<string | null>>;
  setEmojiPickerMsgId: React.Dispatch<React.SetStateAction<string | null>>;
  setMobileActionMsg: React.Dispatch<React.SetStateAction<Message | null>>;
  startEdit: (id: string, content: string) => void;
  closeEdit: () => void;
  setEditContent: (content: string) => void;
  setDeleteConfirmId: React.Dispatch<React.SetStateAction<string | null>>;
  setForwardMsgId: React.Dispatch<React.SetStateAction<string | null>>;
  setQuotedMessage: (quoted: { userName: string; content: string }) => void;
  setProfileCard: (card: { userId: string; rect: { top: number; left: number; bottom: number } }) => void;
  setLightboxSrc: React.Dispatch<React.SetStateAction<string | null>>;
  setPostingPrompts: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
  setThreadMessage: (message: Message) => void;
  handleEdit: (id: string) => Promise<void>;
  toggleReaction: (id: string, emoji: string) => Promise<void>;
  togglePinForMessage: (message: Message) => Promise<void>;
  toggleBookmark: (id: string) => Promise<void>;
  openTaskFromMessage: (message: Message) => Promise<void>;
  copyMessageLink: (message: Message) => Promise<void>;
  markUnread: (id: string) => Promise<void>;
  saveMessageToKnowledge: (message: Message) => Promise<void>;
  captureRecentDiscussion: () => Promise<void>;
  setMessageReminder: (message: Message, choice: ReminderChoice) => Promise<void>;
  continueAfterApproval: (id: string) => Promise<void>;
  decide: ReturnType<typeof useRetainedApprovalFailures>['decide'];
  refreshApprovals: () => void;
  reportInUse: ReturnType<typeof useHeldPlacement>['reportInUse'];
};

/** The same functions on every draw, each doing what the latest one given does. */
function useSteadyActions<T extends { [K in keyof T]: (...args: never[]) => unknown }>(now: T): T {
  const latest = useRef(now);
  useLayoutEffect(() => { latest.current = now; });
  const [steady] = useState(() => Object.fromEntries((Object.keys(now) as Array<keyof T>)
    .map((name) => [name, (...args: never[]) => latest.current[name](...args)])) as T);
  return steady;
}

type MessageRowProps = {
  act: RowActions;
  msg: Message;
  sender: ReturnType<typeof messageSender>;
  /** The message as it reads now: an agent's changes when its approval is settled. */
  words: string;
  /** Today's date where the person is, and their time zone; the row's day and time words follow them. */
  today: string;
  first: boolean;
  grouped: boolean;
  showDaySeparator: boolean;
  showUnreadDivider: boolean;
  isSystemMessage: boolean;
  settledNote: string | undefined;
  isSending: boolean;
  hasActions: boolean;
  /** The pointer is over it. `isHovered`: its tools show, for that or another reason. */
  hovered: boolean;
  isHovered: boolean;
  highlighted: boolean;
  menuOpen: boolean;
  remindOpen: boolean;
  pickerOpen: boolean;
  reactionPickerOpen: boolean;
  capturingDiscussion: boolean;
  saved: boolean;
  editing: boolean;
  editContent: string;
  editError: string | null;
  editChanged: boolean;
  continueShown: boolean;
  continueDisabled: boolean;
  knowledgeMark: KnowledgeMark | undefined;
  presenceState: 'online' | 'idle' | 'offline' | undefined;
  agentState: ReturnType<ReturnType<typeof useAgentStates>['get']>;
  previews: LinkPreview[] | undefined;
  prompts: string[] | undefined;
  placed: ReadonlyArray<{ sourceId: string; action: RowAction }> | undefined;
  orgMembers: RowMembers;
  customEmojiById: ReadonlyMap<string, CustomEmojiItem>;
  customEmojiContext: ChatCustomEmojiContext | null;
  userId: string | undefined;
  userRole: string | undefined;
  sessionScope: string | null;
  spaceId: string;
  spaceName: string;
  isDm: boolean;
  broadcasts: boolean;
  moreButtonRef: React.RefObject<HTMLButtonElement | null>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  showQuickReactions: boolean;
  pendingReactions: ReadonlySet<string>;
};

/** Whether two draws of a row would be the same: every prop is, or holds the same sender, or the same cards. */
function sameRow(before: MessageRowProps, after: MessageRowProps): boolean {
  return (Object.keys(after) as Array<keyof MessageRowProps>).every((name) => {
    if (Object.is(before[name], after[name])) return true;
    if (name === 'sender') return before.sender.kind === after.sender.kind && before.sender.isAgent === after.sender.isAgent && before.sender.isDefty === after.sender.isDefty;
    if (name !== 'placed') return false;
    const was = before.placed ?? [];
    const is = after.placed ?? [];
    return was.length === is.length && was.every((one, at) => one.sourceId === is[at]!.sourceId && one.action === is[at]!.action);
  });
}

/**
 * One message in the list. It is drawn again only when something it shows changes: whatever it draws from is a prop,
 * and what it does goes through `act`.
 */
const MessageRow = memo(function MessageRow({
  act, msg, sender, words, first, grouped, showDaySeparator, showUnreadDivider, isSystemMessage, settledNote, isSending, hasActions,
  hovered, isHovered, highlighted, menuOpen, remindOpen, pickerOpen, reactionPickerOpen, capturingDiscussion, saved,
  editing, editContent, editError, editChanged, continueShown, continueDisabled, knowledgeMark, presenceState, agentState, previews, prompts, placed,
  orgMembers, customEmojiById, customEmojiContext, userId, userRole, sessionScope, spaceId,
  spaceName, isDm, broadcasts, moreButtonRef, scrollContainerRef, showQuickReactions, pendingReactions,
}: MessageRowProps) {
  const {
    setHoveredId, setFocusedId, setMoreMenuId, setReminderMenuId, setEmojiPickerMsgId, setMobileActionMsg,
    startEdit, closeEdit, setEditContent, setDeleteConfirmId, setForwardMsgId, setQuotedMessage, setProfileCard,
    setLightboxSrc, setPostingPrompts, setThreadMessage, handleEdit, toggleReaction,
    togglePinForMessage, toggleBookmark, openTaskFromMessage, copyMessageLink, markUnread, saveMessageToKnowledge,
    captureRecentDiscussion, setMessageReminder, continueAfterApproval, decide, refreshApprovals, reportInUse,
  } = act;
  const msgMeta = (msg.metadata ?? {}) as Record<string, unknown>;
  const writtenByDefty = sender.isDefty || msgMeta.is_agent_reply === true || isForwardedAnswer(msgMeta);
  const rowCustomEmoji = isEligibleCustomEmojiMessage(msg, sender) ? customEmojiContext : null;
  return (
    <div data-message-id={msg.id}>
      {/* Day separator */}
      {showDaySeparator && (
        <div className="my-5 flex items-center justify-center">
          <span className="text-[12px] font-semibold" style={{ color: 'var(--outline)' }}>
            {formatDayLabel(msg.created_at)}
          </span>
        </div>
      )}

      {/* Unread messages divider */}
      {showUnreadDivider && (
        <div className="flex items-center gap-3 my-3 px-4">
          <div className="flex-1 h-px" style={{ background: 'var(--status-red)' }} />
          <span className="text-[12px] font-semibold" style={{ color: 'var(--danger)' }}>
            New messages
          </span>
          <div className="flex-1 h-px" style={{ background: 'var(--status-red)' }} />
        </div>
      )}

      {/* System message */}
      {isSystemMessage && (
        <div className="flex justify-center py-1.5">
          <span
            className="inline-block max-w-[75ch] rounded-[var(--radius-md)] px-3 py-1 text-center text-[12px] leading-4 [&_.message-content]:!text-[12px] [&_.message-content]:!leading-4"
            data-agent-note={settledNote ? 'settled' : undefined}
            style={settledNote ? {
              // Settled: the agent answered. Muted, with no fill, in the note's own place.
              color: 'var(--outline)',
              backgroundColor: 'transparent',
            } : {
              color: 'var(--on-surface-variant)',
              backgroundColor: 'var(--surface-container-low)',
            }}
          >
            {settledNote
              ? <span className="message-content">{settledNote}</span>
              : renderContent(localDeliveryTime(words, msgMeta), broadcasts, false, writtenByDefty, msgMeta)}
          </span>
        </div>
      )}

      {/* Message row */}
      {!isSystemMessage && <div
        className={`relative px-3 -mx-2 md:-mx-1 rounded-[var(--radius-md)] ${highlighted ? 'message-highlight' : ''} ${isSending ? 'opacity-60' : ''}`}
        data-sending={isSending ? '' : undefined}
        style={{
          background: highlighted ? 'var(--accent-subtle)' : 'transparent',
          marginTop: grouped || first || showDaySeparator ? '0px' : '6px',
          transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
        }}
        onMouseEnter={() => setHoveredId(msg.id)}
        onMouseMove={() => {
          if (!hovered) setHoveredId(msg.id);
        }}
        onFocusCapture={(event) => { if (event.target.matches(':focus-visible')) setFocusedId(msg.id); }}
        onBlurCapture={(event) => {
          // Not when the focus stays in the message, or comes back to it with the window.
          const row = event.currentTarget;
          if (row.contains(event.relatedTarget) || row.contains(document.activeElement)) return;
          setFocusedId((current) => (current === msg.id ? null : current));
        }}
        onMouseLeave={() => { if (!menuOpen && !pickerOpen) setHoveredId(null); }}
      >
        {isSending && <span className="sr-only">Sending</span>}
        {/* Mobile action button — always visible on touch. A captured message's green dot is a badge on it. */}
        {hasActions && (
          <button
            type="button"
            aria-label={knowledgeActionsLabel('Open message actions', knowledgeMark)}
            className="md:hidden flex items-center justify-center min-w-[44px] min-h-[44px] rounded-full absolute top-0 right-0 z-[1]"
            style={{ color: 'var(--outline)' }}
            onClick={(e) => {
              e.stopPropagation();
              setMoreMenuId(null);
              setMobileActionMsg(msg);
            }}
          >
            <MoreHorizontal size={16} strokeWidth={1.8} />
            <KnowledgeBadge mark={knowledgeMark} className="right-2.5 top-2.5" />
          </button>
        )}

        {/* The tools of a message (desktop only). They show under the pointer, and when Tab reaches the message:
            its "…" is always there as the one Tab stop, and the arrow keys move through the others. */}
        {hasActions && (
          <div
            role={isHovered ? 'toolbar' : undefined}
            aria-label={isHovered ? 'Message actions' : undefined}
            onKeyDown={moveInToolbar}
            className={`absolute -top-5 right-3 z-10 hidden items-center rounded-[var(--radius-md)] p-0.5 md:flex ${isHovered ? '' : 'pointer-events-none opacity-0'}`}
            style={{ background: 'var(--surface-container)', border: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)' }}
          >
            {isHovered && <>
            {/* React button */}
            <div className="relative">
              <button
                type="button"
                tabIndex={-1}
                className="deft-icon-button"
                aria-expanded={pickerOpen}
                title="React"
                onClick={() => setEmojiPickerMsgId(pickerOpen ? null : msg.id)}
              >
                <Smile size={16} strokeWidth={1.5} />
              </button>
              {pickerOpen && (
                <EmojiPicker
                  enableCustomEmoji
                  onSelect={(emoji) => {
                    setHoveredId(null);
                    void toggleReaction(msg.id, emoji);
                  }}
                  onClose={() => { setEmojiPickerMsgId(null); setHoveredId(null); }}
                />
              )}
            </div>

            {/* Reply button */}
            <button
              type="button"
              tabIndex={-1}
              className="deft-icon-button"
              title="Reply"
              onClick={() => setThreadMessage(msg)}
            >
              <MessageSquare size={16} strokeWidth={1.5} />
            </button>

            <button
              type="button"
              tabIndex={-1}
              className="deft-icon-button"
              style={{ color: msg.is_pinned ? 'var(--primary)' : undefined }}
              title={msg.is_pinned ? 'Unpin' : 'Pin'}
              onClick={() => void togglePinForMessage(msg)}
            >
              <Pin size={16} strokeWidth={1.5} />
            </button>

            <button
              type="button"
              tabIndex={-1}
              className="deft-icon-button"
              style={{ color: saved ? 'var(--primary)' : undefined }}
              title={saved ? 'Remove from saved' : 'Save for later'}
              onClick={() => toggleBookmark(msg.id)}
            >
              <Bookmark size={16} strokeWidth={1.5} fill={saved ? 'currentColor' : 'none'} />
            </button>

            <button
              type="button"
              tabIndex={-1}
              className="deft-icon-button"
              title="Create task"
              onClick={() => void openTaskFromMessage(msg)}
            >
              <CheckSquare size={16} strokeWidth={1.5} />
            </button>
            {showQuickReactions && QUICK_REACTION_EMOJIS.map((emoji) => {
              const reacted = Boolean(userId && msg.reactions?.some((r) => r.emoji === emoji && r.users.includes(userId)));
              const pending = pendingReactions.has(`${msg.id}:${emoji}`);
              return (
                <button
                  key={emoji} type="button" tabIndex={-1} aria-disabled={pending || undefined}
                  className={`deft-icon-button h-8 w-8 text-[15px] leading-none${pending ? ' opacity-50 cursor-default' : ''}`}
                  style={reacted ? { background: 'var(--bg-active)' } : undefined}
                  aria-pressed={reacted} aria-label={`React with ${emoji}`} title={`React with ${emoji}`}
                  onClick={() => {
                    if (pending) return;
                    void toggleReaction(msg.id, emoji);
                  }}
                >
                  {emoji}
                </button>
              );
            })}
            </>}

            <div className="relative">
              <button
                type="button"
                className="deft-icon-button"
                aria-expanded={menuOpen}
                title="More"
                aria-label="More message actions"
                onClick={(event) => {
                  if (menuOpen) {
                    setMoreMenuId(null);
                  } else {
                    moreButtonRef.current = event.currentTarget;
                    setReminderMenuId(null);
                    setMoreMenuId(msg.id);
                  }
                }}
              >
                <MoreHorizontal size={16} strokeWidth={1.5} />
              </button>
              {menuOpen && (
                <AnchoredOverlay open onClose={() => { setMoreMenuId(null); setHoveredId(null); }} anchorRef={moreButtonRef} viewportRef={scrollContainerRef} width={236} role="menu" ariaLabel="More message actions">
                  <MenuKeys returnRef={moreButtonRef} onLeave={() => setMoreMenuId(null)}>
                  {msg.user_id === userId && (
                    <button type="button" role="menuitem"
                      className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]"
                      onClick={() => { startEdit(msg.id, msg.content); setMoreMenuId(null); }}
                    >
                      <Pencil size={16} strokeWidth={1.7} aria-hidden /> Edit
                    </button>
                  )}
                  <button type="button" role="menuitem" onClick={() => {
                    void copyMessageLink(msg);
                    setMoreMenuId(null);
                  }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]">
                    <Copy size={16} strokeWidth={1.7} aria-hidden /> Copy link
                  </button>
                  <button type="button" role="menuitem" onClick={() => {
                    void markUnread(msg.id);
                    setMoreMenuId(null);
                  }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]">
                    <MailOpen size={16} strokeWidth={1.7} aria-hidden /> Mark unread
                  </button>
                  <button type="button" role="menuitem" onClick={() => {
                    setQuotedMessage({ userName: msg.user_name, content: quoteText(msg.content) });
                    setMoreMenuId(null);
                  }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]">
                    <Quote size={16} strokeWidth={1.7} aria-hidden /> Quote
                  </button>
                  <button type="button" role="menuitem" onClick={() => {
                    setForwardMsgId(msg.id);
                    setMoreMenuId(null);
                  }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]">
                    <Forward size={16} strokeWidth={1.7} aria-hidden /> Forward
                  </button>
                  <button type="button" role="menuitem" onClick={() => {
                    void saveMessageToKnowledge(msg);
                    setMoreMenuId(null);
                  }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]">
                    <BookOpen size={16} strokeWidth={1.7} aria-hidden /> {knowledgeSaveLabel(messageHasAttachments(msg))}
                  </button>
                  <button type="button" role="menuitem"
                    onClick={() => {
                      void captureRecentDiscussion();
                      setMoreMenuId(null);
                    }}
                    disabled={capturingDiscussion}
                    className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]"
                  >
                    <ScrollText size={16} strokeWidth={1.7} aria-hidden /> Capture recent discussion
                  </button>
                  <div>
                    <button type="button" role="menuitem" aria-expanded={remindOpen} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]"
                      onClick={(e) => { e.stopPropagation(); setReminderMenuId(remindOpen ? null : msg.id); }}>
                      <Clock size={16} strokeWidth={1.7} aria-hidden /> Remind me
                    </button>
                    {/* The times open in the menu, under the button: a flyout beside it was cut off by the menu's edge. */}
                    {remindOpen && REMINDER_CHOICES.map((choice, index) => (
                      <button type="button" role="menuitem" key={choice.label} data-reminder-first={index === 0 ? '' : undefined} onClick={() => { setMoreMenuId(null); setReminderMenuId(null); void setMessageReminder(msg, choice); }}
                        className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 py-1.5 pl-10 pr-3 text-left text-[13px]">
                        {choice.label}
                      </button>
                    ))}
                  </div>
                  {msg.user_id === userId && (
                    <button type="button" role="menuitem"
                      className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]"
                      style={{ color: 'var(--danger)' }}
                      onClick={() => {
                        setDeleteConfirmId(msg.id);
                        setMoreMenuId(null);
                      }}
                    >
                      <Trash2 size={16} strokeWidth={1.7} aria-hidden /> Delete
                    </button>
                  )}
                  </MenuKeys>
                </AnchoredOverlay>
              )}
            </div>
          </div>
        )}

        {grouped ? (
          <div data-knowledge-row="" className="flex gap-3 py-[2px]">
            <div className="relative w-8 flex-shrink-0 flex items-start justify-center">
              <div className="flex items-center justify-center gap-1 pt-[3px]">
                {isHovered && (
                  <span className="deft-num whitespace-nowrap text-[11px]" style={{ color: 'var(--outline)' }}
                    title={formatTimeWithSenderZone(msg.created_at, msg.user_timezone, msg.user_name)}>
                    {/* Beside a name the time is whole; here only the digits fit. */}
                    {formatMessageTime(msg.created_at).replace(/\s*[AP]M$/i, '')}
                  </span>
                )}
              </div>
              {/* With a mouse, the dot of a message whose end takes none (a clip, a list, code): a place of its
                  own in the gutter, under the hover time's digits, so the time coming and going never moves it. */}
              <span data-knowledge-time="" className="absolute left-2 top-3 inline-flex empty:hidden max-md:hidden pointer-coarse:hidden" />
            </div>
            <div className="flex-1 min-w-0">
              {/* A phone's "…" has this corner to itself: the words go round it, and the message is as high as it.
                  The corner is the same with a green dot (a badge on the "…"), so a capture moves no word. */}
              {(hasActions || isSending) && <span aria-hidden="true" data-phone-room="" className="float-right h-10 w-8 md:hidden" />}
              {msg.is_deleted ? (
                <p className="text-[14px] leading-[21px] italic" style={{ color: 'var(--outline)' }}>This message was deleted</p>
              ) : editing ? (
                <EditBox content={editContent} onChange={setEditContent} onSave={() => handleEdit(msg.id)} onCancel={closeEdit} error={editError} changed={editChanged} />
              ) : (
                <>
                  {(() => {
                    const clipInfo = parseClipMarker(msg.content);
                    const meta = (msg as any).metadata;
                    if (clipInfo) {
                      // A saved clip has its dot too: beside the time with a mouse, on a line under the card by touch.
                      return (
                        <>
                          <ClipCard
                            clipId={clipInfo.clipId}
                            clipStatus={meta?.clip_status || clipInfo.status}
                            clipSummary={meta?.clip_summary}
                            clipDuration={meta?.clip_duration_s}
                            clipUserName={meta?.clip_user_name}
                            clipHasTranscript={meta?.clip_has_transcript}
                          />
                          <MessageEndDot mark={knowledgeMark} words={msg.content} inline={false} />
                          <KnowledgeDotLine mark={knowledgeMark} />
                        </>
                      );
                    }
                    return (
                      <>
                        <div data-knowledge-words="" className={MESSAGE_TEXT} style={{ color: 'var(--on-surface)' }}>
                          {renderContent(words, broadcasts, sender.kind === 'human', writtenByDefty, msgMeta, rowCustomEmoji)}
                          {msg.edited_at && <EditedIndicator messageId={msg.id} />}
                        </div>
                        {/* With a mouse the dot follows the last word; by touch on a wider screen, a line of its own. */}
                        <MessageEndDot mark={knowledgeMark} words={`${msg.edited_at ?? ''}:${words}`} />
                        <KnowledgeDotLine mark={knowledgeMark} />
                        <SentBySchedule metadata={meta} />
                        <MessageFiles files={[...(msg.files || []), ...getEmbeddedFiles(msg.content)]} setLightboxSrc={setLightboxSrc} />
                        {messageLinkPreviews(shownLinkPreviews(previews, meta, msg.content), meta, msg.content).map((preview, pi) => (
                          <LinkPreviewCard key={`lp-${pi}`} preview={preview} />
                        ))}
                        <MessageDocuments
                          metadata={meta}
                          sessionScope={sessionScope}
                          spaceId={spaceId}
                          spaceName={spaceName}
                          isDm={isDm}
                          promptIds={msg.user_id === userId ? prompts : undefined}
                          text={msg.content}
                          author={messageAuthor(msg, orgMembers)}
                          selfId={userId ?? null}
                          onPromptClosed={(documentId) => setPostingPrompts((current) => {
                            const left = (current[msg.id] ?? []).filter((id) => id !== documentId);
                            const next = { ...current };
                            if (left.length > 0) next[msg.id] = left; else delete next[msg.id];
                            return next;
                          })}
                        />
                      </>
                    );
                  })()}
                  {(() => {
                    const meta = ((msg as any).metadata ?? {}) as Record<string, unknown>;
                    const blocks = meta.agent_blocks as AgentBlock[] | undefined;
                    const citations = meta.citations as AgentCitation[] | null | undefined;
                    const model = meta.model as string | null | undefined;
                    const tokensIn = meta.tokens_in as number | null | undefined;
                    const tokensOut = meta.tokens_out as number | null | undefined;
                    if (!blocks && !citations && !model && !meta.web_search) return null;
                    return (
                      <AgentMessageBlocks
                        blocks={blocks ?? null}
                        citations={citations ?? null}
                        model={model ?? null}
                        tokens_in={tokensIn ?? null}
                        tokens_out={tokensOut ?? null}
                        document_edits={meta.document_edits}
                        web_search={meta.web_search}
                      />
                    );
                  })()}
                  <ApprovalContinuationControl
                    show={continueShown}
                    disabled={continueDisabled}
                    onContinue={() => { void continueAfterApproval(msg.id); }}
                  />
                  {(placed ?? []).map(({ sourceId, action }) => (
                    <Fragment key={action.id}>
                      {/* Where this card, receipt or kept failure sits, and the message it was asked in; never shown. */}
                      <span hidden data-approval-place={action.id} data-approval-source={sourceId} />
                      <AgentActionCard
                        action={action}
                        variant="compact"
                        onApprove={(mark) => decide(sourceId, action, 'approve', refreshApprovals, mark)}
                        onReject={() => decide(sourceId, action, 'reject', refreshApprovals)}
                        keepIn={sourceId}
                        onInUse={(inUse) => reportInUse(action.id, inUse)}
                      />
                    </Fragment>
                  ))}
                  <MessageReactions
                    reactions={msg.reactions}
                    userId={userId}
                    userRole={userRole}
                    sessionScope={sessionScope}
                    customEmojiById={customEmojiById}
                    onToggle={(emoji) => toggleReaction(msg.id, emoji)}
                    isPending={(emoji) => pendingReactions.has(`${msg.id}:${emoji}`)}
                    emojiPickerOpen={reactionPickerOpen}
                    onToggleEmojiPicker={() => setEmojiPickerMsgId(reactionPickerOpen ? null : `reactions-${msg.id}`)}
                    onCloseEmojiPicker={() => setEmojiPickerMsgId(null)}
                    orgMembers={orgMembers}
                  />
                  <ThreadIndicator
                    threadId={msg.id}
                    replyCount={msg.reply_count}
                    latestReplyAt={msg.latest_reply_at}
                    hasUnread={msg.has_unread_thread_replies}
                    onClick={() => setThreadMessage(msg)}
                  />
                </>
              )}
            </div>
          </div>
        ) : (
          <div data-knowledge-row="" className="flex gap-3 py-1.5">
            <div className="relative h-8 w-8 flex-shrink-0 self-start">
              <div
                className="cursor-pointer hover:opacity-80"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setProfileCard({ userId: msg.user_id, rect: { top: rect.top, left: rect.left, bottom: rect.bottom } });
                }}
              >
                <PersonAvatar name={msg.user_name} avatarUrl={msg.user_avatar} kind={sender.kind} isDefty={sender.isDefty} size={32} fontSize={12} />
              </div>
              {sender.kind === 'human' && (presenceState === 'online' || presenceState === 'idle') && (
                <div
                  className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full"
                  style={{
                    background: presenceState === 'online' ? 'var(--status-green)' : 'var(--status-amber)',
                    border: `2px solid ${isHovered ? 'var(--surface)' : 'var(--background)'}`,
                  }}
                />
              )}
            </div>
            <div className="flex-1 min-w-0">
              {(hasActions || isSending) && <span aria-hidden="true" data-phone-room="" className="float-right h-10 w-8 md:hidden" />}
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <button
                  type="button"
                  // By touch the name and the picture are one target, 44px high at the picture; the message's words lie over its end.
                  className="min-w-0 break-words text-left text-[14px] font-semibold leading-[21px] cursor-pointer hover:underline pointer-coarse:relative pointer-coarse:before:absolute pointer-coarse:before:-left-11 pointer-coarse:before:-top-1.5 pointer-coarse:before:right-0 pointer-coarse:before:h-11 pointer-coarse:before:content-['']"
                  style={{ color: 'var(--on-surface)' }}
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setProfileCard({ userId: msg.user_id, rect: { top: rect.top, left: rect.left, bottom: rect.bottom } });
                  }}
                >
                  {personName(msg.user_name)}
                </button>
                {sender.isAgent && <AIBadge />}
                {sender.isAgent && <AgentStateNote state={agentState} />}
                {/* The time, and with a mouse the dot of a message whose end takes none: they wrap together. */}
                <span className="inline-flex items-baseline whitespace-nowrap">
                  <span className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}
                    title={formatTimeWithSenderZone(msg.created_at, msg.user_timezone, msg.user_name)}>
                    {formatMessageTime(msg.created_at)}
                  </span>
                  <span data-knowledge-time="" className="ml-2 inline-flex self-center empty:hidden max-md:hidden pointer-coarse:hidden" />
                </span>
                {msg.is_pinned && (
                  <span className="text-[12px]" style={{ color: 'var(--outline)' }}>pinned</span>
                )}
              </div>
              {/* By touch over the end of the name's target, so a link in the first line is pressed as itself. */}
              <div className="pointer-coarse:relative">
              {msg.is_deleted ? (
                <p className="text-[14px] leading-[21px] italic" style={{ color: 'var(--outline)' }}>This message was deleted</p>
              ) : editing ? (
                <EditBox content={editContent} onChange={setEditContent} onSave={() => handleEdit(msg.id)} onCancel={closeEdit} error={editError} changed={editChanged} />
              ) : (
                <>
                  {(() => {
                    const clipInfo = parseClipMarker(msg.content);
                    const meta = (msg as any).metadata;
                    if (clipInfo) {
                      // A saved clip has its dot too: beside the time with a mouse, on a line under the card by touch.
                      return (
                        <>
                          <ClipCard
                            clipId={clipInfo.clipId}
                            clipStatus={meta?.clip_status || clipInfo.status}
                            clipSummary={meta?.clip_summary}
                            clipDuration={meta?.clip_duration_s}
                            clipUserName={meta?.clip_user_name}
                            clipHasTranscript={meta?.clip_has_transcript}
                          />
                          <MessageEndDot mark={knowledgeMark} words={msg.content} inline={false} />
                          <KnowledgeDotLine mark={knowledgeMark} />
                        </>
                      );
                    }
                    return (
                      <>
                        <div data-knowledge-words="" className={MESSAGE_TEXT} style={{ color: 'var(--on-surface)' }}>
                          {renderContent(words, broadcasts, sender.kind === 'human', writtenByDefty, msgMeta, rowCustomEmoji)}
                          {msg.edited_at && <EditedIndicator messageId={msg.id} />}
                        </div>
                        {/* With a mouse the dot follows the last word; by touch on a wider screen, a line of its own. */}
                        <MessageEndDot mark={knowledgeMark} words={`${msg.edited_at ?? ''}:${words}`} />
                        <KnowledgeDotLine mark={knowledgeMark} />
                        <SentBySchedule metadata={meta} />
                        <MessageFiles files={[...(msg.files || []), ...getEmbeddedFiles(msg.content)]} setLightboxSrc={setLightboxSrc} />
                        {messageLinkPreviews(shownLinkPreviews(previews, meta, msg.content), meta, msg.content).map((preview, pi) => (
                          <LinkPreviewCard key={`lp-${pi}`} preview={preview} />
                        ))}
                        <MessageDocuments
                          metadata={meta}
                          sessionScope={sessionScope}
                          spaceId={spaceId}
                          spaceName={spaceName}
                          isDm={isDm}
                          promptIds={msg.user_id === userId ? prompts : undefined}
                          text={msg.content}
                          author={messageAuthor(msg, orgMembers)}
                          selfId={userId ?? null}
                          onPromptClosed={(documentId) => setPostingPrompts((current) => {
                            const left = (current[msg.id] ?? []).filter((id) => id !== documentId);
                            const next = { ...current };
                            if (left.length > 0) next[msg.id] = left; else delete next[msg.id];
                            return next;
                          })}
                        />
                      </>
                    );
                  })()}
                  {(() => {
                    const meta = ((msg as any).metadata ?? {}) as Record<string, unknown>;
                    const blocks = meta.agent_blocks as AgentBlock[] | undefined;
                    const citations = meta.citations as AgentCitation[] | null | undefined;
                    const model = meta.model as string | null | undefined;
                    const tokensIn = meta.tokens_in as number | null | undefined;
                    const tokensOut = meta.tokens_out as number | null | undefined;
                    if (!blocks && !citations && !model && !meta.web_search) return null;
                    return (
                      <AgentMessageBlocks
                        blocks={blocks ?? null}
                        citations={citations ?? null}
                        model={model ?? null}
                        tokens_in={tokensIn ?? null}
                        tokens_out={tokensOut ?? null}
                        document_edits={meta.document_edits}
                        web_search={meta.web_search}
                      />
                    );
                  })()}
                  <ApprovalContinuationControl
                    show={continueShown}
                    disabled={continueDisabled}
                    onContinue={() => { void continueAfterApproval(msg.id); }}
                  />
                  {(placed ?? []).map(({ sourceId, action }) => (
                    <Fragment key={action.id}>
                      {/* Where this card, receipt or kept failure sits, and the message it was asked in; never shown. */}
                      <span hidden data-approval-place={action.id} data-approval-source={sourceId} />
                      <AgentActionCard
                        action={action}
                        variant="compact"
                        onApprove={(mark) => decide(sourceId, action, 'approve', refreshApprovals, mark)}
                        onReject={() => decide(sourceId, action, 'reject', refreshApprovals)}
                        keepIn={sourceId}
                        onInUse={(inUse) => reportInUse(action.id, inUse)}
                      />
                    </Fragment>
                  ))}
                  <MessageReactions
                    reactions={msg.reactions}
                    userId={userId}
                    userRole={userRole}
                    sessionScope={sessionScope}
                    customEmojiById={customEmojiById}
                    onToggle={(emoji) => toggleReaction(msg.id, emoji)}
                    isPending={(emoji) => pendingReactions.has(`${msg.id}:${emoji}`)}
                    emojiPickerOpen={reactionPickerOpen}
                    onToggleEmojiPicker={() => setEmojiPickerMsgId(reactionPickerOpen ? null : `reactions-${msg.id}`)}
                    onCloseEmojiPicker={() => setEmojiPickerMsgId(null)}
                    orgMembers={orgMembers}
                  />
                  <ThreadIndicator
                    threadId={msg.id}
                    replyCount={msg.reply_count}
                    latestReplyAt={msg.latest_reply_at}
                    hasUnread={msg.has_unread_thread_replies}
                    onClick={() => setThreadMessage(msg)}
                  />
                </>
              )}
              </div>
            </div>
          </div>
        )}
      </div>}
    </div>
  );
}, sameRow);

/** Reactions row below a message */
function MessageReactions({
  reactions,
  userId,
  userRole,
  sessionScope,
  customEmojiById,
  onToggle,
  isPending,
  emojiPickerOpen,
  onToggleEmojiPicker,
  onCloseEmojiPicker,
  orgMembers,
}: {
  reactions?: Reaction[];
  userId?: string;
  userRole?: string;
  sessionScope?: string | null;
  customEmojiById?: ReadonlyMap<string, CustomEmojiItem>;
  onToggle: (emoji: string) => void;
  isPending: (emoji: string) => boolean;
  emojiPickerOpen: boolean;
  onToggleEmojiPicker: () => void;
  onCloseEmojiPicker: () => void;
  orgMembers?: { id: string; name: string }[];
}) {
  // The first reaction, chosen from a phone's message sheet, opens the list here: there is no reaction to stand beside yet.
  if ((!reactions || reactions.length === 0) && !emojiPickerOpen) return null;

  return (
    <div className="flex flex-wrap gap-1.5 mt-1.5">
      {(reactions ?? []).map((reaction) => {
        const userReacted = userId ? reaction.users.includes(userId) : false;
        const names = orgMembers
          ? reaction.users.map(id => orgMembers.find(m => m.id === id)?.name).filter(Boolean)
          : [];
        const tooltip = names.length <= 5
          ? names.join(', ')
          : `${names.slice(0, 5).join(', ')} and ${names.length - 5} others`;
        return (
          <button
            key={reaction.emoji}
            onClick={() => onToggle(reaction.emoji)}
            disabled={isPending(reaction.emoji)}
            title={tooltip || undefined}
            type="button"
            aria-pressed={userReacted}
            className="deft-chip justify-center"
          >
            {parseCustomEmojiToken(reaction.emoji) ? (
              <CustomEmojiReaction
                token={reaction.emoji}
                customById={customEmojiById}
                size={18}
                sessionScope={sessionScope ?? null}
                role={userRole}
              />
            ) : (
              <span>{displayEmoji(reaction.emoji)}</span>
            )}
            <span className="deft-num">{reaction.count}</span>
          </button>
        );
      })}
      <div className="relative">
        <button
          type="button"
          onClick={onToggleEmojiPicker}
          aria-label="Add reaction"
          aria-expanded={emojiPickerOpen}
          className="deft-chip h-6 justify-center"
        >
          <Smile size={14} strokeWidth={1.7} aria-hidden />
        </button>
        {emojiPickerOpen && (
          <EmojiPicker
            enableCustomEmoji
            onSelect={onToggle}
            onClose={onCloseEmojiPicker}
          />
        )}
      </div>
    </div>
  );
}

/** Thread reply count indicator */
/** A line that only says what happened to a request leaves no thread unread (api lib/thread-turns.ts). */
const isUnreadReply = (message: { metadata?: unknown }) => (message.metadata as { kind?: unknown } | null | undefined)?.kind !== 'system_note';

function ThreadIndicator({
  threadId,
  replyCount,
  latestReplyAt,
  hasUnread,
  onClick,
}: {
  threadId: string;
  replyCount?: number;
  latestReplyAt?: string | null;
  hasUnread?: boolean;
  onClick: () => void;
}) {
  // Beside the open thread the dot would say what the panel shows.
  const open = useChatContext().threadMessage?.id === threadId;
  if (!replyCount || replyCount === 0) return null;

  return (
    <button
      type="button"
      onClick={onClick}
      className="group mt-1 flex min-h-6 items-center gap-1.5 text-[13px] font-medium max-md:min-h-11"
      style={{ color: 'var(--primary)' }}
    >
      {hasUnread && !open && (
        <>
          <div data-thread-unread="" className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: 'var(--primary)' }} />
          <span className="sr-only">New replies.</span>
        </>
      )}
      <span className="group-hover:underline inline-flex items-center gap-1">
        {replyCount} thread {replyCount === 1 ? 'reply' : 'replies'}
        <ChevronRight size={14} strokeWidth={2} aria-hidden />
      </span>
      {latestReplyAt && (
        <span className="deft-num text-[12px] font-normal" style={{ color: 'var(--outline)' }}>
          Last reply {formatMessageTime(latestReplyAt)}
        </span>
      )}
    </button>
  );
}

/** Clickable (edited) indicator with version history popover */
function EditedIndicator({ messageId }: { messageId: string }) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<{ id: string; content: string; edited_at: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleClick = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (versions.length === 0) {
      setLoading(true);
      setFailed(false);
      try {
        const res = await api.get(`/api/messages/${messageId}/history`);
        if (res.ok) {
          const data = await res.json();
          setVersions(data.versions || []);
        } else setFailed(true);
      } catch { setFailed(true); } finally { setLoading(false); }
    }
  };

  return (
    <span className="inline-block">
      <button ref={buttonRef} type="button" onClick={handleClick} aria-expanded={open}
        className="ml-1.5 cursor-pointer text-[12px] hover:underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        style={{ color: 'var(--outline)' }}>
        (edited)
      </button>
      <AnchoredOverlay open={open} onClose={() => setOpen(false)} anchorRef={buttonRef} width={280} align="start" ariaLabel="Edit history">
        <div className="max-h-[200px] overflow-y-auto px-3 py-1.5">
          <div className="deft-label mb-2">Edit history</div>
          {loading && <div className="text-[12px]" style={{ color: 'var(--outline)' }}>Loading...</div>}
          {!loading && failed && <div role="alert" className="text-[12px]" style={{ color: 'var(--danger)' }}>Could not load the earlier versions. Close this and try again.</div>}
          {!loading && !failed && versions.length === 0 && <div className="text-[12px]" style={{ color: 'var(--outline)' }}>No previous versions</div>}
          {versions.map((v) => (
            <div key={v.id} className="border-b last:border-b-0 py-1.5" style={{ borderColor: 'var(--ghost-border)' }}>
              <div className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}>{formatMessageTime(v.edited_at)}</div>
              <div className="text-[13px] mt-0.5 line-clamp-3" style={{ color: 'var(--on-surface-variant)' }}>
                {stripHtml(v.content).slice(0, 150)}
              </div>
            </div>
          ))}
        </div>
      </AnchoredOverlay>
    </span>
  );
}

/** File attachments below a message */
function MessageFiles({
  files,
  setLightboxSrc,
}: {
  files?: FileAttachment[];
  setLightboxSrc: React.Dispatch<React.SetStateAction<string | null>>;
}) {
  if (!files || files.length === 0) return null;
  const uniqueFiles = Array.from(files.reduce((byId, file) => {
    if (!byId.has(file.id)) byId.set(file.id, file);
    return byId;
  }, new Map<string, FileAttachment>()).values());

  return (
    <div className="flex flex-wrap gap-2 mt-2">
      {uniqueFiles.map((file) =>
        isImageType(file.type) ? (
          <ProtectedImage
            key={file.id}
            file={file}
            onOpen={setLightboxSrc}
            onRevoke={(src) => setLightboxSrc((open) => (open === src ? null : open))}
            buttonClassName="rounded-[var(--radius-md)] overflow-hidden"
            className="max-w-full md:max-w-[400px] max-h-[300px] object-cover"
          />
        ) : (
          <ProtectedDownload
            key={file.id}
            file={file}
            className="flex max-w-full items-center gap-2.5 px-3 py-2.5 rounded-[var(--radius-md)] no-underline transition-colors hover:bg-[var(--bg-hover)]"
            style={{ border: '1px solid var(--outline-variant)', color: 'var(--on-surface)' }}
          >
            <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
            <div className="min-w-0">
              <p className="text-[13px] font-medium truncate max-w-[200px]">{file.name}</p>
              <p className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}>
                {formatFileSize(file.size)}
              </p>
            </div>
          </ProtectedDownload>
        )
      )}
    </div>
  );
}

/** Link preview card rendered below a message */
function LinkPreviewCard({ preview }: { preview: LinkPreview }) {
  let hostname = '';
  try { hostname = new URL(preview.url).hostname; } catch { hostname = preview.url; }

  return (
    <a
      href={preview.url}
      target="_blank"
      rel="noopener noreferrer"
      className="block mt-2 rounded-[var(--radius-md)] overflow-hidden max-w-full md:max-w-[400px] no-underline transition-colors hover:bg-[var(--bg-hover)]"
      style={{ border: '1px solid var(--outline-variant)' }}
    >
      {preview.image && (
        <img src={preview.image} alt="" className="w-full max-w-full h-[160px] object-cover" />
      )}
      <div className="px-3 py-2.5">
        <div className="flex items-center gap-1.5 mb-1">
          {preview.favicon && <img src={preview.favicon} className="w-4 h-4 rounded" alt="" />}
          <span className="min-w-0 truncate text-[12px]" style={{ color: 'var(--outline)' }}>
            {preview.siteName || hostname}
          </span>
        </div>
        {preview.title && (
          <p
            className="text-[14px] font-semibold leading-snug"
            style={{ color: 'var(--on-surface)' }}
          >
            {preview.title}
          </p>
        )}
        {preview.description && (
          <p
            className="text-[13px] mt-0.5 line-clamp-2"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            {preview.description}
          </p>
        )}
      </div>
    </a>
  );
}

function MobileMessageAction({
  icon,
  label,
  onClick,
  href,
  danger = false,
  expanded,
  indent = false,
}: {
  icon?: React.ReactNode;
  label: string;
  onClick: () => void;
  /** A row that goes somewhere is a link. */
  href?: string;
  danger?: boolean;
  /** Set on a button that opens a list under it (Remind me). */
  expanded?: boolean;
  /** One of the choices under such a button: lined up with its label. */
  indent?: boolean;
}) {
  const inner = <>
    {icon && <span aria-hidden className="flex-shrink-0" style={{ color: danger ? undefined : 'var(--on-surface-variant)' }}>{icon}</span>}
    <span className="min-w-0 flex-1">{label}</span>
  </>;
  const className = `deft-menu-item flex w-full items-center gap-3 py-2 pr-3 text-left text-[14px] ${indent ? 'pl-[3.25rem]' : 'pl-3'}`;
  const style = { color: danger ? 'var(--danger)' : 'var(--on-surface)' };
  if (href) return <a href={href} onClick={onClick} className={className} style={style}>{inner}</a>;
  return (
    <button
      type="button"
      // The sheet closes with most of them (components/copy-by-hand.tsx).
      data-closes-itself=""
      onClick={onClick}
      aria-expanded={expanded}
      className={className}
      style={style}
    >
      {inner}
    </button>
  );
}
