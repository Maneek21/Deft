'use client';
import { NativeMentionMarkdown } from './native-mention-markdown';
import { isThreadlessChannelMessageDestination, navigateMessageLink, threadParamId } from './message-link-navigation';
import { DeftyWorkingIndicator, useDeftyWorking, visibleDeftyWork } from './defty-working-indicator';
import { splitChatMarkdownBlocks, escapeChatCode } from '@/lib/chat-markdown-blocks';
import { NativeMentionContent } from '@/components/native-mention-content';

import { SentBySchedule } from '@/components/sent-by-schedule';
import { decorateSpaceChatHtml, formatChatInline } from '@/lib/chat-links';

import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback, type RefObject } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { agentAccessNotice, sayAgentsNotInRoom } from '@/lib/agent-access';
import { tryChatWrite } from '@/lib/chat-write';
import { runThreadSlashCommand, THREAD_SLASH_COMMANDS } from '@/lib/quick-actions';
import { sanitizeHtml } from '@/lib/sanitize';
import { forwardedMarkdown, isForwardedAnswer } from '@/lib/forwarded-answer';
import { ForwardedAnswer } from './forwarded-answer';
import { getSocket } from '@/lib/socket';
import { useMessageKnowledge } from '@/hooks/use-message-knowledge';
import { KnowledgeBadge, MessageEndDot } from './knowledge-dot';
import { knowledgeActionsLabel, knowledgeHref, knowledgeOpenLabel } from '@/lib/knowledge-dot';
import { knowledgeSaveLabel, knowledgeSaveRequest, knowledgeSavedNotice } from '@/lib/save-to-knowledge';
import { MenuKeys, MessageMenuItem, useTimesInView } from './message-tools';
import { EditBox } from './message-edit-box';
import ConfirmDialog from './confirm-dialog';
import { ForwardDialog } from './forward-dialog';
import { JumpToLatestPill } from './jump-to-latest-pill';
import { TaskFromChat } from './chat-parts';
import { useMessageEdit } from '@/hooks/use-message-edit';
import { messageTaskDraft, useMessageActions } from '@/hooks/use-message-actions';
import { REMINDER_CHOICES } from '@/lib/message-reminders';
import { ACTIVITY_EVENTS, CHAT_SHOWN_EVENT, announceShown, createActivityFilter, createLiveReader, newestShown, shownFor } from '@/lib/chat-read-while-open';
import { spaceJoined, watchCatchUp, type CatchUpResult } from '@/lib/space-socket';
import { useAuth } from '@/lib/auth-context';
import { chatDraftKey } from '@/lib/chat-drafts';
import { clipboardImageFiles, hasClipboardImagePaste } from '@/lib/clipboard-images';
import { X, Smile, ArrowLeft, FileText, MoreHorizontal, BookOpen, Pencil, Trash2, CheckSquare, Bookmark, Copy, Quote, Forward, Clock } from 'lucide-react';
import { isTrustedSystemMessage, localDeliveryTime, quoteText, serializeQuotedMessage } from '@/lib/message-presentation';
import { QuotedWords } from './quoted-words';
import { formatMessageTime } from '@/lib/time';
import { EmojiPicker } from './emoji-picker';
import { displayEmoji } from '@/lib/emoji-data';
import { parseCustomEmojiToken, useCustomEmoji } from '@/hooks/use-custom-emoji';
import { CustomEmojiReaction } from './custom-emoji';
import { ClipCard } from './clip-card';
import { ClipRecorder } from './clip-recorder';
import { RichComposer, type SendTurn } from './rich-composer';
import { useRoomOutbox } from '@/hooks/use-room-outbox';
import { deleteMessage, messagesRead, postMessage, SavedThenDeletedError, type BoxQuote, type OutboxRow } from '@/lib/room-outbox';
import { UploadProgress, useFileUpload } from './file-upload';
import { BlockedFiles } from './blocked-files';
import { ProtectedDownload, ProtectedImage } from './protected-file';
import { Lightbox } from './lightbox';
import { useToast, withdrawToast } from './toast';
import { useKeepAtEnd } from '@/hooks/use-keep-at-end';
import { NoticeSlot } from '@/components/notification-toasts';
import { AgentActionCard, type AgentAction } from './agent-action-card';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { roomActions, useRoomPendingApprovals, useRoomReceipts } from '@/hooks/use-room-receipts';
import { markRoomApprovalsStale } from '@/lib/room-approvals-read';
import { AgentMessageBlocks, type AgentMessageBlocksProps } from './agent-message-blocks';
import { resolveAgentCitationLink, type AgentCitation } from '@/lib/agent-citations';
import { mutate as swrMutate } from 'swr';
import { inlineApprovalDisplayContent } from '@/lib/agent-approval-copy';
import { ConversationReads, mergeMessagesById } from '@/lib/chat-history-merge';
import { applyMessageEvent, replayMessageEvents, type MessageEvent } from '@/lib/chat-message-events';
import { ChatLoadError } from './chat-load-error';
import { MessageDocuments, messageAuthor } from './documents/document-card';
import { useChatContext } from '@/lib/chat-context';
import { PersonAvatar } from './person-avatar';
import { usePanelFillsScreen } from './side-panel-place';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { CALL_ROOM } from '@/lib/bottom-dock';
import { useAgentStates, useAgentUserIds } from '@/hooks/use-agent-states';
import { isAgentEmployeeAction, isDrawnChatMessage, isGoneNotice, placeActions, placementKey, type PlacedAction } from '@/lib/approval-place';
import { useSteadyReading } from '@/hooks/use-steady-reading';
import { useHeldPlacement } from '@/hooks/use-held-placement';
import { useCommitPlacedUnder, useReservedReplies } from '@/hooks/use-reserved-replies';
import { messageSender, type SenderKind } from '@/lib/message-sender';
import { MESSAGE_TEXT } from './message-text';
import { AnchoredOverlay, useOverlayDismiss } from './overlay-primitives';
import { adoptFetchedThreadParent, applyThreadParentEvent, refreshThreadParent, type ScopedMessageEvent } from '@/lib/thread-parent';
import { noteEmployeeIds, settledAgentNotes, type NoteRoom, type ThreadNoteIds } from '@/lib/settled-agent-note';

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

type ThreadClipSummary = {
  tldr: string;
  decisions: string[];
  actions: string[];
  blockers: string[];
};

export type ThreadClipInfo = {
  clipId: string;
  status: string;
  summary?: ThreadClipSummary;
  duration?: number;
  userName?: string;
  hasTranscript?: boolean;
};

type Message = {
  id: string;
  content: string;
  space_id?: string;
  user_id: string;
  user_name: string;
  user_avatar: string | null;
  user_kind?: SenderKind;
  is_deleted: boolean;
  edited_at: string | null;
  created_at: string;
  reactions?: Reaction[];
  file_ids?: string[];
  files?: FileAttachment[];
  metadata?: AgentMessageBlocksProps & {
    is_agent_reply?: boolean;
    agent_blocks?: AgentMessageBlocksProps['blocks'];
    /** Documents posted with the message (F13): ids only, each reader's card is read for them. */
    documents?: Array<{ id: string }>;
    clip_id?: string;
    clip_status?: string;
    clip_summary?: ThreadClipSummary;
    clip_duration_s?: number;
    clip_user_name?: string;
    clip_has_transcript?: boolean;
  };
};

const THREAD_CLIP_STATUSES = new Set(['uploading', 'processing', 'transcribing', 'summarizing', 'ready', 'failed']);
const THREAD_CLIP_MARKER = /^\[\[clip:([A-Za-z0-9_-]{1,128}):([a-z]+)\]\]$/;

function parseClipSummary(value: unknown): ThreadClipSummary | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.tldr !== 'string'
    || !Array.isArray(record.decisions) || !record.decisions.every((item) => typeof item === 'string')
    || !Array.isArray(record.actions) || !record.actions.every((item) => typeof item === 'string')
    || !Array.isArray(record.blockers) || !record.blockers.every((item) => typeof item === 'string')
  ) {
    return undefined;
  }
  return {
    tldr: record.tldr,
    decisions: record.decisions,
    actions: record.actions,
    blockers: record.blockers,
  };
}

/** Recognize a whole server-authored clip marker with a safe ID and matching clip_id metadata. */
export function parseThreadClipMarker(
  content: string,
  metadata: unknown,
  fallbackUserName?: string,
): ThreadClipInfo | null {
  const match = THREAD_CLIP_MARKER.exec(content);
  if (!match) return null;
  const clipId = match[1]!;
  const markerStatus = match[2]!;
  if (!THREAD_CLIP_STATUSES.has(markerStatus) || !metadata || typeof metadata !== 'object') return null;
  const meta = metadata as Record<string, unknown>;
  if (meta.clip_id !== clipId) return null;
  const metaStatus = meta.clip_status;
  if (metaStatus !== undefined && (typeof metaStatus !== 'string' || !THREAD_CLIP_STATUSES.has(metaStatus))) return null;
  return {
    clipId,
    status: typeof metaStatus === 'string' ? metaStatus : markerStatus,
    summary: parseClipSummary(meta.clip_summary),
    duration: typeof meta.clip_duration_s === 'number' && Number.isFinite(meta.clip_duration_s) ? meta.clip_duration_s : undefined,
    userName: typeof meta.clip_user_name === 'string' && meta.clip_user_name.trim() ? meta.clip_user_name : fallbackUserName,
    hasTranscript: typeof meta.clip_has_transcript === 'boolean' ? meta.clip_has_transcript : undefined,
  };
}

const FILE_API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

function parseLegacyFileMarkers(content: string): { text: string; files: FileAttachment[] } {
  const pattern = /\[\[file:([^:]+):([^:]+):([^:]+):([^:]+):([^\]]+)\]\]/g;
  const files: FileAttachment[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    let url = match[5]!;
    if (url.startsWith('/')) url = FILE_API_BASE + url;
    files.push({
      id: match[1]!,
      name: match[2]!,
      type: match[3]!,
      size: Number(match[4]!) || 0,
      url,
    });
  }
  return { text: content.replace(pattern, '').trim(), files };
}

const fileCount = (message: Message | undefined) => (message ? new Set([...(message.file_ids ?? []), ...(message.files ?? []).map((file) => file.id), ...parseLegacyFileMarkers(message.content).files.map((file) => file.id)]).size : 0);

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ThreadMessageFiles({ files, onImageClick, onImageRevoked }: {
  files?: FileAttachment[]; onImageClick: (src: string) => void; onImageRevoked: (src: string) => void;
}) {
  if (!files?.length) return null;
  const uniqueFiles = Array.from(files.reduce((byId, file) => {
    if (!byId.has(file.id)) byId.set(file.id, file);
    return byId;
  }, new Map<string, FileAttachment>()).values());
  return (
    <div className="flex flex-wrap gap-2 mt-2">
      {uniqueFiles.map((file) => file.type.startsWith('image/') ? (
        <ProtectedImage
          key={file.id}
          file={file}
          onOpen={onImageClick}
          onRevoke={onImageRevoked}
          buttonClassName="rounded-[var(--radius-md)] overflow-hidden"
          className="max-w-full max-h-[300px] object-cover"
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
              {formatAttachmentSize(file.size)}
            </p>
          </div>
        </ProtectedDownload>
      ))}
    </div>
  );
}

async function apiErrorMessage(res: Response, fallback: string) {
  const body = await res.json().catch(() => null);
  if (body && typeof body.error === 'string' && body.error.trim()) return body.error;
  if (body && typeof body.message === 'string' && body.message.trim()) return body.message;
  return fallback;
}

// formatTime imported as formatMessageTime from @/lib/time

function renderSimpleMarkdown(text: string, resolveHref?: (href: string) => string | null): string {
  if (!text) return '';
  const inlineFormat = (value: string) => formatChatInline(value, resolveHref);

  const htmlParts: string[] = [];
  for (const block of splitChatMarkdownBlocks(text)) {
    if (block.kind === 'code') {
      htmlParts.push(`<pre style="background:var(--surface-container-low);border-radius:6px;padding:12px 16px;font-family:var(--font-mono);font-size:0.75rem;line-height:1.5;margin:8px 0;overflow-x:auto"><code>${escapeChatCode(block.text)}</code></pre>`);
      continue;
    }
    const trimmed = block.text.trim();
    if (!trimmed) continue;

    const lines = trimmed.split('\n');
    const allListItems = lines.every(l => /^[-*] /.test(l.trim()) || /^\d+\. /.test(l.trim()));
    if (allListItems && lines.length > 0) {
      const isOrdered = /^\d+\. /.test(lines[0]!.trim());
      const tag = isOrdered ? 'ol' : 'ul';
      const items = lines.map(l => `<li>${inlineFormat(l.trim().replace(/^[-*] |^\d+\. /, ''))}</li>`).join('');
      htmlParts.push(`<${tag} style="list-style:${isOrdered ? 'decimal' : 'disc'};padding-left:20px;margin:4px 0">${items}</${tag}>`);
      continue;
    }

    const h2Match = trimmed.match(/^## (.+)$/);
    if (h2Match) { htmlParts.push(`<h2 style="font-size:14px;font-weight:600;margin:12px 0 6px">${inlineFormat(h2Match[1]!)}</h2>`); continue; }
    const h3Match = trimmed.match(/^### (.+)$/);
    if (h3Match) { htmlParts.push(`<h3 style="font-size:14px;font-weight:600;margin:10px 0 4px">${inlineFormat(h3Match[1]!)}</h3>`); continue; }

    if (trimmed.startsWith('> ')) {
      const quoteContent = lines.map(l => l.replace(/^> ?/, '')).join('<br/>');
      // A soft panel (.deft-quote in globals.css), never a bar on one edge.
      htmlParts.push(`<blockquote class="deft-quote">${inlineFormat(quoteContent)}</blockquote>`);
      continue;
    }

    const paraHtml = lines.map(l => inlineFormat(l)).join('<br/>');
    htmlParts.push(`<p style="margin:0 0 8px 0">${paraHtml}</p>`);
  }

  return htmlParts.join('');
}

function renderContent(content: string, broadcasts: boolean, asTyped: boolean, metadata: Message['metadata'] | undefined, ownPicturesOnly: boolean, resolveHref?: (href: string) => string | null) {
  if (!content) return null;

  // Detect HTML content (from TipTap)
  const isHtml = content.startsWith('<') && /<\/?(?:[a-z]|pre)[\s>]/i.test(content);
  const forwarded = isHtml && ownPicturesOnly ? forwardedMarkdown(content) : null;
  if (forwarded) {
    return <ForwardedAnswer quotes={forwarded.quotes} label={renderContent(forwarded.label, false, false, metadata, true)}>
      {renderContent(forwarded.answer, broadcasts, false, metadata, true)}
    </ForwardedAnswer>;
  }
  if (isHtml && (content.includes('data-deft-ref-kind') || content.includes('[[deft:'))) {
    return <span className="message-content"><NativeMentionContent html={decorateSpaceChatHtml(isHtml ? content : renderSimpleMarkdown(content), broadcasts)} mode={ownPicturesOnly ? 'own-pictures' : undefined} /></span>;
  }

  if (isHtml) {
    return <span className="message-content" dangerouslySetInnerHTML={{ __html: sanitizeHtml(decorateSpaceChatHtml(content, broadcasts), undefined, ownPicturesOnly ? 'own-pictures' : undefined) }} />;
  }

  return <div className="message-content"><NativeMentionMarkdown content={content} chat broadcasts={broadcasts} asTyped={asTyped} ownPicturesOnly={ownPicturesOnly}
    linkifyTasks={shouldLinkifyTaskReferences(metadata)}
    resolveHref={resolveHref} />
  </div>;
}

export function shouldLinkifyTaskReferences(metadata?: Message['metadata']): boolean {
  return metadata?.is_agent_reply !== true;
}

export function ThreadMessageContent({ content, metadata, broadcasts = true, asTyped = false, fromDefty = false }: Pick<Message, 'content' | 'metadata'> & { broadcasts?: boolean; asTyped?: boolean; fromDefty?: boolean }) {
  // The same function while the sources say the same, also when the thread was read again: with a new one every link
  // would be drawn anew and lose the focus.
  const sources = metadata?.is_agent_reply ? JSON.stringify([metadata.citations ?? [], Boolean(metadata.web_search)]) : null;
  const resolveHref = useMemo(() => {
    if (sources === null) return undefined;
    const [citations, searchedWeb] = JSON.parse(sources) as [AgentCitation[], boolean];
    return (href: string) => resolveAgentCitationLink(href, citations, searchedWeb);
  }, [sources]);
  return <>
    {renderContent(content, broadcasts, asTyped, metadata, fromDefty || metadata?.is_agent_reply === true || isForwardedAnswer(metadata), resolveHref)}
    <AgentMessageBlocks
      blocks={metadata?.agent_blocks}
      citations={metadata?.citations}
      model={metadata?.model}
      tokens_in={metadata?.tokens_in}
      tokens_out={metadata?.tokens_out}
      document_edits={metadata?.document_edits}
      web_search={metadata?.web_search}
    />
  </>;
}

type Props = {
  parentMessage: Message;
  spaceId: string;
  /** The chat's name and whether it is a DM, for the posting prompt under a document card the viewer posts here. */
  spaceName: string;
  isDm: boolean;
  /**
   * The conversation's verified one-to-one agent and the agent ids its notes
   * name (SpaceChat's, lib/settled-agent-note.ts). Not `isDm`, which group DMs
   * share. Without it every note stays as the server wrote it.
   */
  noteRoom?: NoteRoom | null;
  /** Told the agent ids this thread's notes name, and null when the thread closes, so the conversation weighs them too. */
  onNoteIds?: (ids: ThreadNoteIds | null) => void;
  broadcasts: boolean;
  /** A deep-linked reply in this thread to center and highlight once loaded. */
  highlightMessageId?: string;
  onClose: () => void;
};

export function ThreadPanel({ parentMessage, spaceId, spaceName, isDm, noteRoom = null, onNoteIds, broadcasts, highlightMessageId, onClose }: Props) {
  const messageId = parentMessage.id;
  // The shown parent follows live edits, deletes and reactions, each thread
  // read and each new copy the caller passes; another thread replaces it.
  const [parent, setParent] = useState(parentMessage);
  const shownParent = parent.id === messageId ? parent : parentMessage;
  useEffect(() => { setParent((current) => refreshThreadParent(current, parentMessage)); }, [parentMessage]);
  // Committed space only: events and reads use it, never a render not yet committed.
  const spaceIdRef = useRef(spaceId);
  useEffect(() => { spaceIdRef.current = spaceId; }, [spaceId]);
  const { user, org, paused, sessionCacheScope } = useAuth();
  const { orgMembers, spaces, accessLostSpaceId = null } = useChatContext();
  const deftyWork = useDeftyWorking(spaceId, sessionCacheScope);
  const router = useRouter();
  const [replies, setReplies] = useState<Message[]>([]);
  const repliesRef = useRef(replies);
  repliesRef.current = replies;
  // A line about a request that Deft took away again leaves nothing behind.
  const shownReplies = useMemo(() => replies.filter((reply) => !isGoneNotice(reply)), [replies]);
  const hasCustomReaction = useMemo(
    () =>
      [shownParent, ...shownReplies].some((m) =>
        m.reactions?.some((r) => parseCustomEmojiToken(r.emoji) !== null),
      ),
    [shownParent, shownReplies],
  );
  const { byId: customEmojiById } = useCustomEmoji({ enabled: hasCustomReaction });
  const shownRepliesRef = useRef(shownReplies);
  shownRepliesRef.current = shownReplies;
  // A deleted reply keeps its place and is not counted, as under the message in the room.
  const replyCount = shownReplies.filter((reply) => !reply.is_deleted).length;
  // Voice clips are only offered on a writable live thread; switching session, space, or root unmounts the recorder.
  const currentSpace = spaces.find((s) => s.id === spaceId) as { id: string; is_archived?: boolean } | undefined;
  const canRecordClip = Boolean(
    user
    && !paused
    && spaceId
    && messageId
    && !shownParent.is_deleted
    && (!shownParent.space_id || shownParent.space_id === spaceId)
    && accessLostSpaceId !== spaceId
    && (spaces.length === 0 || Boolean(currentSpace && !currentSpace.is_archived)),
  );
  const clipRecorderKey = `${sessionCacheScope ?? ''}\0${spaceId}\0${messageId}`;
  const clipRecordingSeqRef = useRef(0);
  const [clipRecordingState, setClipRecordingState] = useState<{ key: string; token: number } | null>(null);
  if (clipRecordingState !== null && (!canRecordClip || clipRecordingState.key !== clipRecorderKey)) {
    setClipRecordingState(null);
  }
  const clipRecording = canRecordClip && clipRecordingState?.key === clipRecorderKey ? clipRecordingState : null;
  useEffect(() => () => { clipRecordingSeqRef.current += 1; }, [clipRecorderKey, canRecordClip]);
  // Deep-link reply target, captured before URL cleanup and scoped to the current session, space, and thread root.
  const targetScope = `${sessionCacheScope ?? ''}\0${spaceId}\0${messageId}`;
  const activeScopeRef = useRef(targetScope);
  activeScopeRef.current = targetScope;
  const targetSeqRef = useRef(0);
  const pendingTargetRef = useRef<{ scope: string; replyId: string; token: number } | null>(null);
  const lastHighlightRef = useRef<{ scope: string; id: string | undefined }>({ scope: targetScope, id: undefined });
  const openingBottomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedReplyId, setHighlightedReplyId] = useState<string | null>(null);
  const [loadedRead, setLoadedRead] = useState<{ scope: string; version: number } | null>(null);
  if (lastHighlightRef.current.scope !== targetScope) {
    const hydratedSameThread = lastHighlightRef.current.scope.startsWith('\0')
      && lastHighlightRef.current.scope.slice(1) === `${spaceId}\0${messageId}`
      && Boolean(sessionCacheScope);
    if (hydratedSameThread && pendingTargetRef.current && !highlightMessageId) {
      pendingTargetRef.current = { ...pendingTargetRef.current, scope: targetScope };
    } else {
      pendingTargetRef.current = highlightMessageId
        ? { scope: targetScope, replyId: highlightMessageId, token: ++targetSeqRef.current }
        : null;
    }
    lastHighlightRef.current = { scope: targetScope, id: highlightMessageId };
  } else if (highlightMessageId !== lastHighlightRef.current.id) {
    lastHighlightRef.current = { scope: targetScope, id: highlightMessageId };
    if (highlightMessageId) {
      pendingTargetRef.current = { scope: targetScope, replyId: highlightMessageId, token: ++targetSeqRef.current };
    }
  }
  const clearOpeningBottomTimer = useCallback(() => {
    if (openingBottomTimerRef.current !== null) {
      clearTimeout(openingBottomTimerRef.current);
      openingBottomTimerRef.current = null;
    }
  }, []);
  const clearFollowScrollTimer = useCallback(() => {
    if (followScrollTimerRef.current !== null) {
      clearTimeout(followScrollTimerRef.current);
      followScrollTimerRef.current = null;
    }
  }, []);
  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    setHighlightedReplyId(null);
    return () => {
      clearOpeningBottomTimer();
      clearFollowScrollTimer();
      clearHighlightTimer();
    };
  }, [targetScope, clearOpeningBottomTimer, clearFollowScrollTimer, clearHighlightTimer]);
  // The green dot (170), read as the channel reads it: the thread's own messages, so a reply captured as Knowledge shows it too.
  const knowledgeMessageIds = useMemo(() => [shownParent, ...replies].filter((m) => !m.is_deleted).map((m) => m.id), [shownParent, replies]);
  const { marks: knowledgeMarks, refresh: refreshKnowledgeDots, sent: noteOwnMessage } = useMessageKnowledge(spaceId, knowledgeMessageIds);
  // A message's "…" menu: Save to Knowledge, as in the channel.
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const deftyUserId = org?.defty_user_id ?? null;
  const connectedAgentShown = [shownParent, ...replies].some((message) => {
    const sender = messageSender(message, deftyUserId);
    return sender.isAgent && !sender.isDefty;
  });
  const agentStates = useAgentStates(connectedAgentShown);
  // An open picture belongs to its thread: another thread never shows it.
  const [lightbox, setLightbox] = useState<{ threadId: string; src: string } | null>(null);
  const lightboxSrc = lightbox?.threadId === messageId ? lightbox.src : null;
  // Leaving a thread closes its picture, so coming back never reopens it.
  useEffect(() => { setLightbox(null); }, [messageId]);
  const [loading, setLoading] = useState(true);
  const [catchUps, setCatchUps] = useState(0);
  const [emojiPickerMsgId, setEmojiPickerMsgId] = useState<string | null>(null);
  const repliesEndRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listContentRef = useRef<HTMLDivElement>(null);
  // As in the channel: the thread stays at its newest reply while approvals and pictures arrive.
  // `newBelow`: a reply came while the person read further up.
  const [newBelow, setNewBelow] = useState(false);
  useEffect(() => { setNewBelow(false); }, [messageId]);
  const listEnd = useKeepAtEnd(listRef, listContentRef, (away) => { if (away <= 2) setNewBelow(false); });
  const isMobile = usePanelFillsScreen();
  // The person's replies on their way, and what is in the reply box beside the text (lib/room-outbox.ts).
  const outbox = useRoomOutbox<OutboxRow>(sessionCacheScope, `thread:${messageId}`);
  const { files: pendingFiles, quotes: [quotedMessage = null] } = outbox.read();
  const setQuotedMessage = (quote: BoxQuote | null) => outbox.change(({ quotes }) => ({ quotes: [...(quote ? [quote] : []), ...quotes.slice(1)] }));
  const activeMessageIdRef = useRef(messageId);
  activeMessageIdRef.current = messageId;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { uploadFile, uploadFiles, uploading, progress: uploadProgress, error: uploadError, setError: setUploadError } = useFileUpload();
  // The poster's prompts (reply id -> documents) under a card `/note` posted here, as in the chat (F13), and the
  // notice that says it was posted. Keyed by reply, so a prompt shows only under its own card.
  const [postingPrompts, setPostingPrompts] = useState<Record<string, string[]>>({});
  const toast = useToast();
  /** `once`: the name by which the message goes away when the same thing worked later. */
  const sayFailed = useCallback((message: string, once?: string) => toast({ message, tone: 'error', once }), [toast]);
  // What a reply's menu opens: the same edit box, question, forms and requests as a message in the room.
  const { editingId, changedMeanwhile, startEdit, closeEdit, endEditOf, editContent, setEditContent, editError, saveEdit } = useMessageEdit(sayFailed, (id) => setDeleteConfirmId(id), spaceId, messageId);
  const { savedMessageIds, toggleBookmark, setMessageReminder, copyMessageLink } = useMessageActions(spaceId, messageId);
  const [reminderMenuId, setReminderMenuId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [forwardMsgId, setForwardMsgId] = useState<string | null>(null);
  const [createTask, setCreateTask] = useState<{ title: string; description: string; messageId: string } | null>(null);
  const taskRequest = useRef(0);
  // They belong to the thread they were opened in. An edit does too: it waits there, with its text.
  useEffect(() => {
    taskRequest.current += 1;
    setMoreMenuId(null);
    setDeleteConfirmId(null);
    setForwardMsgId(null);
    setCreateTask(null);
  }, [messageId]);
  useEffect(() => { if (!moreMenuId) setReminderMenuId(null); }, [moreMenuId]);
  useTimesInView(reminderMenuId, '[data-reminder-choices] button + button');

  const { decide, retainedFor: retainedFailures } = useRetainedApprovalFailures();
  // Q06: read as the channel reads it (hooks/use-room-receipts.ts).
  const { key: pendingBySpaceKey, data: pendingByMessage, error: pendingActionsError } = useRoomPendingApprovals(spaceId, { fallbackData: {} });
  const threadMessages = useMemo(() => [shownParent, ...replies], [shownParent, replies]);
  const { receiptsKey, receiptsFor } = useRoomReceipts(spaceId, threadMessages, loading ? 0 : 1 + catchUps);
  // A "Sent to…"/"Queued for…" note asked inside this thread settles as in the conversation: the agent's own later
  // reply, file or approval request in this thread (lib/settled-agent-note.ts). Every reply here is in this thread.
  const roomAgent = noteRoom?.spaceId === spaceId ? noteRoom : null;
  const settledNotes = useMemo(() => settledAgentNotes({
    messages: replies.map((reply) => ({ ...reply, parent_id: messageId })),
    agent: roomAgent?.agent ?? null,
    deftyUserId,
    actionsFor: (id) => roomActions(pendingByMessage?.[id], receiptsFor(id), retainedFailures(id)),
    otherNoteEmployeeIds: roomAgent?.noteEmployeeIds ?? [],
  }), [replies, messageId, roomAgent, deftyUserId, pendingByMessage, receiptsFor, retainedFailures]);
  // This thread's note agent ids go back to the conversation; a closed thread takes them away again.
  const threadNoteEmployeeIds = useMemo(() => noteEmployeeIds(replies, deftyUserId), [replies, deftyUserId]);
  const threadNoteKey = threadNoteEmployeeIds.join(',');
  const onNoteIdsRef = useRef(onNoteIds);
  useEffect(() => { onNoteIdsRef.current = onNoteIds; }, [onNoteIds]);
  useEffect(() => {
    onNoteIdsRef.current?.({ spaceId, threadId: messageId, noteEmployeeIds: threadNoteEmployeeIds });
    return () => onNoteIdsRef.current?.(null);
    // threadNoteKey stands for threadNoteEmployeeIds, which is a new array on every reply.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, messageId, threadNoteKey]);

  // The address of the step this panel added to the history when it opened over the room.
  const ownStep = useRef<string | null>(null);
  const closeThread = useCallback(() => {
    // Its own step is taken back, so Back does not stop at the same room twice.
    if (ownStep.current && ownStep.current === window.location.pathname + window.location.search) router.back();
    else router.replace(spaceId ? `/chat?space=${spaceId}` : '/chat');
    onClose();
  }, [onClose, router, spaceId]);

  // Sync ?thread= URL param on open. Closing owns URL cleanup explicitly via
  // closeThread; doing this in effect cleanup races with React dev remounts and
  // can strip a valid deep link before the thread has hydrated.
  useEffect(() => {
    const nextUrl = `/chat?space=${spaceId}&thread=${messageId}`;
    const { pathname, search, href } = window.location;
    if (pathname !== '/chat' || pathname + search === nextUrl) return;

    // Let a simultaneous navigation commit before syncing the panel. For a
    // link already naming this thread, tidy the current entry in place so a
    // queued router navigation can never land after the user has left.
    const linkedThread = threadParamId(new URLSearchParams(search).get('thread'));
    const frame = window.requestAnimationFrame(() => {
      if (window.location.href !== href) return;
      if (linkedThread === messageId) window.history.replaceState(null, '', nextUrl);
      // Opening a thread over the room is a step of its own, so Back returns to the room. Another thread takes its place.
      else if (linkedThread) {
        if (ownStep.current) ownStep.current = nextUrl;
        router.replace(nextUrl);
      } else if (ownStep.current !== nextUrl) {
        ownStep.current = nextUrl;
        router.push(nextUrl);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [messageId, router, spaceId, highlightMessageId]);

  const scrollToBottom = useCallback(() => {
    listEnd.toEnd();
    repliesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [listEnd]);
  const scheduleFollowScroll = useCallback((scope: string, requireStaying = true) => {
    if (loadingRef.current || pendingTargetRef.current) return;
    clearFollowScrollTimer();
    followScrollTimerRef.current = setTimeout(() => {
      followScrollTimerRef.current = null;
      if (activeScopeRef.current === scope && !pendingTargetRef.current && (!requireStaying || listEnd.staying)) scrollToBottom();
    }, 50);
  }, [clearFollowScrollTimer, listEnd, scrollToBottom]);

  const [loadError, setLoadError] = useState(false);
  const [loadRetrying, setLoadRetrying] = useState(false);
  // Orders this thread's reads and buffers live socket events received while
  // a read is in flight, to replay them onto its result. Disposed when the
  // thread changes or the panel closes.
  const threadReadsRef = useRef(new ConversationReads<MessageEvent<Message>>());
  const loadingRef = useRef(loading);
  useEffect(() => { loadingRef.current = loading; }, [loading]);
  // Every outcome of the latest read ends the loading state it may have
  // superseded; a failure while nothing has loaded shows the load error.
  const failLatestRead = useCallback((scope: 'load' | 'catch-up') => {
    // Always end loading: the ref can lag a just-queued load, and a spinner
    // left on would hide the error and its Retry. The ref only picks the copy.
    setLoading(false);
    if (scope === 'load' || loadingRef.current) setLoadError(true);
    else setCatchUpError(true);
  }, []);
  // A catch-up read after a reconnect failed: shown replies stay, and the
  // catch-up stays pending until a read succeeds.
  const [catchUpError, setCatchUpError] = useState(false);
  const [catchUpRetrying, setCatchUpRetrying] = useState(false);
  const catchUpRetryRef = useRef<(() => Promise<CatchUpResult>) | null>(null);

  // Load thread replies only (parent message is passed as a prop)
  useEffect(() => {
    setLoading(true);
    setLoadError(false);
    setCatchUpError(false);
    setReplies([]);
    setLoadedRead(null);
    let cancelled = false;
    const loadScope = targetScope;
    clearOpeningBottomTimer();
    clearFollowScrollTimer();
    threadReadsRef.current.dispose();
    const reads = new ConversationReads<MessageEvent<Message>>(() => {
      void api.post(`/api/messages/${messageId}/thread-read`).catch(() => {});
      if (pendingTargetRef.current?.scope === loadScope) {
        listEnd.open(false);
        return;
      }
      listEnd.open(true);
      // A later read of this same thread must not cancel its opening scroll.
      clearOpeningBottomTimer();
      openingBottomTimerRef.current = setTimeout(() => {
        openingBottomTimerRef.current = null;
        if (!cancelled && activeScopeRef.current === loadScope && activeMessageIdRef.current === messageId && listEnd.staying) scrollToBottom();
      }, 100);
    });
    threadReadsRef.current = reads;

    // Ignore a superseded response. The first read to apply owns the
    // opening scroll and marks the thread as read.
    const ticket = reads.begin();
    async function load() {
      try {
        const threadRes = await api.get(`/api/messages/${messageId}/thread`);
        if (cancelled || activeScopeRef.current !== loadScope || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return;
        if (!threadRes.ok) {
          setLoadError(true);
          return;
        }
        const data = await threadRes.json();
        const events = reads.settle(ticket);
        if (cancelled || activeScopeRef.current !== loadScope || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return;
        const loaded: Message[] = data.replies || data.messages || [];
        messagesRead(loaded);
        // Fetched rows are authoritative; live events received during the
        // read are replayed on top.
        setReplies((previous) => replayMessageEvents(mergeMessagesById(previous, loaded), events));
        const readSpaceId = spaceIdRef.current;
        setParent((current) => adoptFetchedThreadParent(current, data.parent, events, readSpaceId));
        setLoadedRead((prev) => ({ scope: loadScope, version: (prev?.version ?? 0) + 1 }));
        reads.finishInitialLoad(ticket);
      } catch {
        if (!cancelled && activeScopeRef.current === loadScope && activeMessageIdRef.current === messageId && reads.isLatest(ticket)) setLoadError(true);
      } finally {
        reads.settle(ticket);
        if (!cancelled && activeScopeRef.current === loadScope && activeMessageIdRef.current === messageId && reads.isLatest(ticket)) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => { cancelled = true; clearOpeningBottomTimer(); clearFollowScrollTimer(); reads.dispose(); };
  }, [messageId, targetScope, scrollToBottom, listEnd, clearOpeningBottomTimer, clearFollowScrollTimer]);

  // Center and highlight a deep-linked reply once on the latest successful render, or fall back to ordinary opening.
  useEffect(() => {
    const target = pendingTargetRef.current;
    if (!target || target.scope !== targetScope) return;
    if (loading || loadedRead?.scope !== targetScope) return;

    pendingTargetRef.current = null;
    const liveReply = shownRepliesRef.current.find((reply) => reply.id === target.replyId && !reply.is_deleted);
    const scroller = listRef.current;
    const row = liveReply && scroller
      ? scroller.querySelector<HTMLElement>(`[data-thread-reply="${CSS.escape(target.replyId)}"]`)
      : null;
    const visible = Boolean(
      row
      && !row.hidden
      && scroller?.contains(row)
      && (typeof getComputedStyle !== 'function' || getComputedStyle(row).display !== 'none'),
    );

    if (row && visible) {
      clearOpeningBottomTimer();
      clearFollowScrollTimer();
      listEnd.open(false);
      row.scrollIntoView({ block: 'center' });
      listEnd.hold(() => {
        const currentScroller = listRef.current;
        const currentRow = currentScroller?.querySelector<HTMLElement>(`[data-thread-reply="${CSS.escape(target.replyId)}"]`);
        return currentScroller && currentRow
          ? currentRow.getBoundingClientRect().top - currentScroller.getBoundingClientRect().top
          : null;
      });
      clearHighlightTimer();
      setHighlightedReplyId(target.replyId);
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedReplyId((current) => (current === target.replyId ? null : current));
      }, 3000);
      return;
    }

    // Absent or deleted target always clears any active highlight and falls back to ordinary bottom opening.
    clearHighlightTimer();
    setHighlightedReplyId(null);
    clearFollowScrollTimer();
    listEnd.open(true);
    clearOpeningBottomTimer();
    const fallbackScope = targetScope;
    openingBottomTimerRef.current = setTimeout(() => {
      openingBottomTimerRef.current = null;
      if (activeScopeRef.current === fallbackScope && listEnd.staying) scrollToBottom();
    }, 100);
  }, [loadedRead, targetScope, loading, highlightMessageId, listEnd, scrollToBottom, clearOpeningBottomTimer, clearFollowScrollTimer, clearHighlightTimer]);

  // Retry a failed replies read without resetting the thread: shown replies,
  // the draft and pending attachments stay, and a successful read is merged in.
  const retryLoad = useCallback(async () => {
    const requestMessageId = messageId;
    const requestScope = targetScope;
    const reads = threadReadsRef.current;
    const ticket = reads.begin();
    setLoadRetrying(true);
    try {
      const res = await api.get(`/api/messages/${requestMessageId}/thread`);
      if (activeScopeRef.current !== requestScope || activeMessageIdRef.current !== requestMessageId || !reads.isLatest(ticket)) return;
      if (!res.ok) {
        failLatestRead('load');
        return;
      }
      const data = await res.json();
      const events = reads.settle(ticket);
      if (activeScopeRef.current !== requestScope || activeMessageIdRef.current !== requestMessageId || !reads.isLatest(ticket)) return;
      const loaded: Message[] = data.replies || data.messages || [];
      messagesRead(loaded);
      setReplies((prev) => replayMessageEvents(mergeMessagesById(prev, loaded), events));
      setCatchUps((count) => count + 1);
      const readSpaceId = spaceIdRef.current;
      setParent((current) => adoptFetchedThreadParent(current, data.parent, events, readSpaceId));
      setLoadedRead((prev) => ({ scope: requestScope, version: (prev?.version ?? 0) + 1 }));
      setLoadError(false);
      setCatchUpError(false);
      setLoading(false);
      if (!reads.finishInitialLoad(ticket)) {
        void api.post(`/api/messages/${requestMessageId}/thread-read`).catch(() => {});
      }
    } catch {
      if (activeScopeRef.current === requestScope && activeMessageIdRef.current === requestMessageId && reads.isLatest(ticket)) failLatestRead('load');
    } finally {
      reads.settle(ticket);
      setLoadRetrying(false);
    }
  }, [messageId, targetScope, failLatestRead]);
  const retryCatchUp = useCallback(() => {
    const retry = catchUpRetryRef.current;
    setCatchUpRetrying(true);
    void (retry ? retry() : retryLoad()).finally(() => setCatchUpRetrying(false));
  }, [retryLoad]);

  // Replies the server has said are deleted: one whose delete lost its answer on the way is not brought back.
  const deletedLive = useRef(new Set<string>());

  // Every live change goes through the same pure reducer that replays it onto
  // a read that was in flight when it arrived: the socket's events, and a reply
  // this panel posted itself (`/note`'s card), once per id.
  const applyLive = useCallback((event: ScopedMessageEvent<Message>) => {
    threadReadsRef.current.record(event);
    setReplies((prev) => applyMessageEvent(prev, event));
    const eventSpaceId = spaceIdRef.current;
    setParent((current) => applyThreadParentEvent(current, event, eventSpaceId));
  }, []);

  // The server accepted a reply to this thread, also one sent before the thread was closed and opened again.
  useEffect(() => outbox.listen(() => {}, (created) => {
    noteOwnMessage(created.id);
    applyLive({ type: 'new', message: created as Message });
  }), [outbox, applyLive, noteOwnMessage]);

  // Socket listeners
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const live = applyLive;
    const onNewMessage = (msg: Message & { parent_id?: string }) => {
      if (msg.parent_id === messageId) {
        const follow = listEnd.atEnd();
        live({ type: 'new', message: msg });
        if (pendingBySpaceKey) swrMutate(pendingBySpaceKey);
        if (follow) scheduleFollowScroll(activeScopeRef.current);
        else if (msg.user_id !== user?.id) setNewBelow(true);
      }
    };

    const onReactionAdded = (data: { message_id: string; emoji: string; user_id: string; space_id?: string | null }) => {
      live({ type: 'reaction_added', message_id: data.message_id, emoji: data.emoji, user_id: data.user_id, space_id: data.space_id });
    };

    const onReactionRemoved = (data: { message_id: string; emoji: string; user_id: string; space_id?: string | null }) => {
      live({ type: 'reaction_removed', message_id: data.message_id, emoji: data.emoji, user_id: data.user_id, space_id: data.space_id });
    };

    // Edits and deletes of the parent and its replies show live; events for
    // messages not in this thread change nothing.
    const onEdited = (msg: { id: string; content: string; edited_at: string | null; metadata?: unknown; space_id?: string | null }) => {
      live({ type: 'edited', id: msg.id, content: msg.content, edited_at: msg.edited_at, metadata: msg.metadata, space_id: msg.space_id });
    };
    const onDeleted = (data: { id: string; space_id?: string | null }) => {
      deletedLive.current.add(data.id);
      live({ type: 'deleted', id: data.id, space_id: data.space_id });
    };

    socket.on('message:new', onNewMessage);
    socket.on('message:edited', onEdited);
    socket.on('message:deleted', onDeleted);
    socket.on('reaction:added', onReactionAdded);
    socket.on('reaction:removed', onReactionRemoved);

    // Replies sent while the socket was down never arrive as events. After a
    // reconnect, read the thread again and merge by id without touching the
    // draft or the scroll position.
    const catchUp = async (): Promise<CatchUpResult> => {
      const requestScope = activeScopeRef.current;
      const reads = threadReadsRef.current;
      const ticket = reads.begin();
      if (pendingBySpaceKey) void swrMutate(pendingBySpaceKey).catch(() => undefined);
      try {
        const res = await api.get(`/api/messages/${messageId}/thread`);
        if (activeScopeRef.current !== requestScope || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return 'superseded';
        if (!res.ok) {
          failLatestRead('catch-up');
          return 'failed';
        }
        const data = await res.json();
        const events = reads.settle(ticket);
        if (activeScopeRef.current !== requestScope || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return 'superseded';
        const fetched: Message[] = data.replies || data.messages || [];
        messagesRead(fetched);
        setReplies((prev) => replayMessageEvents(mergeMessagesById(prev, fetched), events));
        setCatchUps((count) => count + 1);
        // The opening read already marks the thread. Later reads tell the
        // live reader how far the screen now goes.
        if (!reads.finishInitialLoad(ticket)) {
          const newestReply = newestShown(fetched, { replies: true });
          if (newestReply) announceShown(window, { kind: 'thread', key: messageId, messageId: newestReply.id, createdAt: newestReply.createdAt });
        }
        const readSpaceId = spaceIdRef.current;
        setParent((current) => adoptFetchedThreadParent(current, data.parent, events, readSpaceId));
        setLoadedRead((prev) => ({ scope: requestScope, version: (prev?.version ?? 0) + 1 }));
        setLoadError(false);
        setCatchUpError(false);
        // It may have superseded the initial read, which then never ends loading.
        setLoading(false);
        return 'ok';
      } catch {
        if (activeScopeRef.current !== requestScope || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return 'superseded';
        // Network or JSON failure: also ends the loading state it superseded.
        failLatestRead('catch-up');
        return 'failed';
      } finally {
        reads.settle(ticket);
      }
    };
    // Starts from the socket's real connection state, so a thread opened
    // while offline also catches up on the next connect.
    const catchUpWatch = watchCatchUp(socket, `thread:${messageId}`, catchUp, () => spaceJoined(spaceIdRef.current));
    catchUpRetryRef.current = catchUpWatch.retry;

    return () => {
      catchUpWatch.dispose();
      if (catchUpRetryRef.current === catchUpWatch.retry) catchUpRetryRef.current = null;
      socket.off('message:new', onNewMessage);
      socket.off('message:edited', onEdited);
      socket.off('message:deleted', onDeleted);
      socket.off('reaction:added', onReactionAdded);
      socket.off('reaction:removed', onReactionRemoved);
    };
  }, [messageId, pendingBySpaceKey, listEnd, user?.id, scheduleFollowScroll, failLatestRead, applyLive]);

  // An open thread is read as replies arrive while the person is at it, so a
  // delayed phone alert for one of them is not sent as well
  // (lib/chat-read-while-open.ts).
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const reader = createLiveReader((parentId, through) => {
      void api.post(`/api/messages/${parentId}/thread-read`, { through }).catch(() => {});
    }, () => document, () => messageId);
    const onReply = (msg: { id?: string; parent_id?: string | null; user_id?: string; created_at?: string }) => {
      if (msg.id && msg.parent_id === messageId && msg.user_id !== user?.id) reader.arrived(messageId, msg.id, msg.created_at);
    };
    const onShown = (event: Event) => {
      const shown = shownFor(event, 'thread');
      if (shown && shown.key === messageId) reader.arrived(messageId, shown.messageId, shown.createdAt);
    };
    const onReturn = () => reader.returned();
    const personActed = createActivityFilter();
    const onActivity = (event: Event) => { if (personActed(event as PointerEvent)) reader.interacted(); };
    socket.on('message:new', onReply);
    window.addEventListener(CHAT_SHOWN_EVENT, onShown);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    for (const event of ACTIVITY_EVENTS) window.addEventListener(event, onActivity, { capture: true, passive: true });
    return () => {
      socket.off('message:new', onReply);
      window.removeEventListener(CHAT_SHOWN_EVENT, onShown);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, onActivity, { capture: true });
      reader.dispose();
    };
  }, [messageId, user?.id]);

  // Escape closes the thread; a menu, a dialog or a picture open above it closes first.
  useOverlayDismiss({ open: true, onClose: closeThread, refs: [panelRef], closeOnOutside: false, closeOnEscape: !lightboxSrc });

  const handleRichSend = async (html: string, text: string, turn: SendTurn) => {
    if (!user) throw new Error('Failed to send reply');
    const requestMessageId = messageId;
    const sendScope = targetScope;
    const { files, quotes: [quote = null] } = outbox.read();
    // Send pressed twice before the box was drawn again: the first press took everything.
    if (!text.trim() && files.length === 0) return;
    const body = {
      content: `${quote ? serializeQuotedMessage(quote) : ''}${html}` || '(attached files)',
      parent_id: requestMessageId,
      file_ids: files.map((file) => file.id),
    };
    const sentAs = `sending:${turn.at}`;
    const row = { id: sentAs, user_id: user.id, created_at: new Date().toISOString(), content: body.content };
    const path = `/api/messages/${spaceId}`;
    const before = outbox.begin(row, JSON.stringify(body), { quote, files, documents: [] }, [], turn.at, { ...turn, path, post: body });
    let postedUnder = before;
    let createdReply: Message;
    try {
      await turn.come();
      const { key, kept } = outbox.leave(sentAs, []);
      postedUnder = key;
      const response = await postMessage(path, body, key, kept);
      if (!response.ok) {
        throw new Error(await apiErrorMessage(response, 'Failed to send reply'));
      }
      createdReply = await response.json() as Message;
    } catch (error) {
      const deleted = error instanceof SavedThenDeletedError;
      if (deleted && !before) return outbox.accept(sentAs, null);
      outbox.fail(sentAs, deleted ? null : postedUnder);
      throw error;
    }
    outbox.accept(sentAs, createdReply);
    const accessLine = agentAccessNotice(createdReply);
    if (accessLine) toast({ message: accessLine, tone: 'error' });
    void sayAgentsNotInRoom(createdReply, spaceId, toast, { text, html, members: orgMembers });
    if (activeScopeRef.current !== sendScope || activeMessageIdRef.current !== requestMessageId) return;
    setReplies((prev) => (
      prev.some((reply) => reply.id === createdReply.id) ? prev : [...prev, createdReply]
    ));
    if (pendingBySpaceKey) swrMutate(pendingBySpaceKey);
    scheduleFollowScroll(sendScope, false);
  };

  const handleClipComplete = useCallback((
    capturedScope: string,
    requestSpaceId: string,
    requestMessageId: string,
    capturedKey: string,
    capturedToken: number,
    createdMessageId?: string,
  ) => {
    if (activeScopeRef.current !== capturedScope) return;
    setClipRecordingState((cur) => (cur?.key === capturedKey && cur.token === capturedToken ? null : cur));
    if (!createdMessageId || repliesRef.current.some((reply) => reply.id === createdMessageId) || deletedLive.current.has(createdMessageId)) {
      scheduleFollowScroll(capturedScope);
      return;
    }
    const reads = threadReadsRef.current;
    const ticket = reads.begin();
    void (async () => {
      try {
        const res = await api.get(`/api/messages/${requestMessageId}/thread`);
        if (activeScopeRef.current !== capturedScope || activeMessageIdRef.current !== requestMessageId || !reads.isLatest(ticket)) return;
        if (!res.ok) {
          failLatestRead('catch-up');
          return;
        }
        const data = await res.json();
        const events = reads.settle(ticket);
        if (activeScopeRef.current !== capturedScope || activeMessageIdRef.current !== requestMessageId || !reads.isLatest(ticket)) return;
        const loaded: Message[] = data.replies || data.messages || [];
        messagesRead(loaded);
        setReplies((prev) => replayMessageEvents(mergeMessagesById(prev, loaded), events));
        setCatchUps((count) => count + 1);
        setParent((current) => adoptFetchedThreadParent(current, data.parent, events, requestSpaceId));
        setLoadedRead((prev) => ({ scope: capturedScope, version: (prev?.version ?? 0) + 1 }));
        setLoadError(false);
        setCatchUpError(false);
        setLoading(false);
        if (!reads.finishInitialLoad(ticket)) {
          void api.post(`/api/messages/${requestMessageId}/thread-read`).catch(() => {});
        }
        if (pendingBySpaceKey) void swrMutate(pendingBySpaceKey).catch(() => undefined);
        scheduleFollowScroll(capturedScope);
      } catch {
        if (activeScopeRef.current === capturedScope && activeMessageIdRef.current === requestMessageId && reads.isLatest(ticket)) {
          failLatestRead('catch-up');
        }
      } finally {
        reads.settle(ticket);
      }
    })();
  }, [pendingBySpaceKey, scheduleFollowScroll, failLatestRead]);

  const handlePaste = async (e: React.ClipboardEvent) => {
    // Every pasted image in one batch, so a refusal for one is still shown when another succeeds.
    if (!hasClipboardImagePaste(e.clipboardData)) return;
    e.preventDefault();
    const files = clipboardImageFiles(e.clipboardData);
    if (files.length === 0) return;
    const results = await uploadFiles(files);
    if (results.length > 0) outbox.change(({ files: attached }) => ({ files: [...attached, ...results] }));
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const results = await uploadFiles(files);
    if (results.length > 0) outbox.change(({ files: attached }) => ({ files: [...attached, ...results] }));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // The box is gone, so the keyboard goes back to the reply's "…", unless it has moved on. Looked for in the whole page:
  // the thread can have been closed and opened again while its save was on its way.
  const focusMenuButton = (id: string) => {
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>(`[data-thread-reply="${CSS.escape(id)}"] [data-reply-more]`)?.focus({ preventScroll: true });
    });
  };
  const endEdit = (id: string) => {
    closeEdit();
    focusMenuButton(id);
  };

  const handleDelete = async (id: string) => {
    const mark = (is_deleted: boolean) => setReplies((prev) => prev.map((reply) => (reply.id === id ? { ...reply, is_deleted } : reply)));
    mark(true);
    // 404: the reply is already gone.
    const { done } = await deleteMessage(id);
    if (done || deletedLive.current.has(id)) { withdrawToast(`message-delete:${id}`); endEditOf(id); return; }
    mark(false);
    sayFailed("Couldn't delete the message. Try again.", `message-delete:${id}`);
  };

  const openTaskFromReply = async (msg: Message) => {
    const request = ++taskRequest.current;
    const draft = await messageTaskDraft(msg.content, { isDm, spaceName });
    // The person may have gone to another thread while the names were read.
    if (request === taskRequest.current) setCreateTask({ ...draft, messageId: msg.id });
  };

  const [reactionError, setReactionError] = useState<string | null>(null);
  useEffect(() => { setReactionError(null); }, [messageId]);
  const handleReaction = async (msgId: string, emoji: string) => {
    setEmojiPickerMsgId(null);
    const { done, said, paused } = await tryChatWrite(() => api.post(`/api/messages/${msgId}/reactions`, { emoji }), [409]);
    setReactionError(done ? null : paused && said ? said : "Couldn't add your reaction. Try again.");
  };

  const toggleReaction = async (msgId: string, emoji: string) => {
    const msg = msgId === messageId ? shownParent : replies.find((r) => r.id === msgId);
    if (!msg) return;
    const reaction = msg.reactions?.find((r) => r.emoji === emoji);
    if (reaction && user && reaction.users.includes(user.id)) {
      const { done, said, paused } = await tryChatWrite(() => api.delete(`/api/messages/${msgId}/reactions/${encodeURIComponent(emoji)}`), [404]);
      setReactionError(done ? null : paused && said ? said : "Couldn't remove your reaction. Try again.");
    } else {
      await handleReaction(msgId, emoji);
    }
  };

  const refreshApprovals = () => {
    // Fresh lists: a read already out (a poll) may be from before the decision (lib/room-approvals-read.ts).
    if (receiptsKey) { markRoomApprovalsStale(receiptsKey); swrMutate(receiptsKey); }
    if (pendingBySpaceKey) { markRoomApprovalsStale(pendingBySpaceKey); swrMutate(pendingBySpaceKey); }
    // An approved Knowledge card shows its dot at once, as in the channel.
    refreshKnowledgeDots();
  };
  // A reply's cards, receipts and kept failures sit under the proposing agent's own later reply in this thread once
  // there is one (lib/approval-place.ts); the parent keeps its own. A decision still names the message asked in.
  // Which user each agent is, so a card asked in this thread sits under the agent's own reply (170, piece 32); read as
  // soon as the room has an agent's action, so the first live answer does not show the card above it first.
  const roomHasAgentActions = Object.values(pendingByMessage ?? {}).some((list) => list.some(isAgentEmployeeAction))
    || replies.some((reply) => roomActions(undefined, receiptsFor(reply.id), retainedFailures(reply.id)).some(isAgentEmployeeAction));
  const agentUserIds = useAgentUserIds(connectedAgentShown || roomHasAgentActions);
  // Only replies drawn and not deleted: a held card never stays under a reply that is gone.
  const shownReplyIds = useMemo(() => new Set(replies
    .filter((reply) => !reply.is_deleted && isDrawnChatMessage(reply as { metadata?: unknown }))
    .map((reply) => reply.id)), [replies]);
  // Every action the replies' lists hold now; a card that has gone keeps only the reply it was drawn under (round 4).
  const listedReplyActionIds = useMemo(() => new Set(replies.flatMap((reply) =>
    roomActions(pendingByMessage?.[reply.id], receiptsFor(reply.id), retainedFailures(reply.id)).map((action) => action.id))),
  [replies, pendingByMessage, receiptsFor, retainedFailures]);
  const { reserved: reservedReplyIds, commit: commitPlacedUnder } = useReservedReplies(listedReplyActionIds, shownReplyIds);
  const placedNextReplyActions = useMemo(() => placeActions({
    messages: replies.map((reply) => ({ ...reply, parent_id: messageId })),
    actionsFor: (id) => roomActions(pendingByMessage?.[id], receiptsFor(id), retainedFailures(id)),
    agentUserIds,
    // The parent draws its own, also when a reply names one of them.
    shownElsewhere: new Set([messageId]),
    reserved: reservedReplyIds,
  }), [replies, messageId, agentUserIds, pendingByMessage, receiptsFor, retainedFailures, reservedReplyIds]);
  // A card the person is using stays where it is until they put it down (hooks/use-held-placement.ts).
  const { placed: placedReplyActions, reportInUse } = useHeldPlacement(placedNextReplyActions, listRef, shownReplyIds);
  useCommitPlacedUnder(commitPlacedUnder, placedReplyActions, listedReplyActionIds, shownReplyIds);
  // A card that moves to the agent's reply leaves what the person is reading where it was.
  useSteadyReading(listRef, listEnd, placementKey(placedReplyActions), '[data-thread-reply]', 'data-thread-reply');
  const renderPendingActions = (msgId: string, isParent: boolean) => {
    const placed: readonly PlacedAction<AgentAction>[] = isParent
      ? roomActions(pendingByMessage?.[msgId], receiptsFor(msgId), retainedFailures(msgId)).map((action) => ({ sourceId: msgId, action }))
      : placedReplyActions.get(msgId) ?? [];
    if (placed.length === 0) return null;
    return (
      <div className="mt-3 space-y-2">
        {placed.map(({ sourceId, action }) => (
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
      </div>
    );
  };

  const saveToKnowledge = async (msg: Message, hasFiles: boolean) => {
    const res = await api.post(`/api/spaces/${spaceId}/knowledge`, knowledgeSaveRequest(msg));
    if (res.ok) {
      refreshKnowledgeDots();
      withdrawToast(`message-knowledge:${msg.id}`);
      toast({ message: knowledgeSavedNotice(hasFiles) });
    }
    else toast({ message: 'Failed to save knowledge', tone: 'error', once: `message-knowledge:${msg.id}` });
  };

  const renderMessage = (msg: Message, isParent = false) => {
    const sender = messageSender(msg, deftyUserId);
    const settledNote = isParent ? undefined : settledNotes.get(msg.id);
    const legacyContent = parseLegacyFileMarkers(msg.content);
    const displayContent = localDeliveryTime(inlineApprovalDisplayContent(msg, legacyContent.text, pendingByMessage), msg.metadata);
    const clipInfo = !settledNote ? parseThreadClipMarker(msg.content, msg.metadata, msg.user_name) : null;
    const messageFiles = [...(msg.files ?? []), ...legacyContent.files];
    const hasFiles = Boolean(msg.file_ids?.length || messageFiles.length);
    const knowledgeMark = msg.is_deleted ? null : knowledgeMarks[msg.id];
    const editing = !isParent && editingId === msg.id && !msg.is_deleted;
    // The room has the whole menu of the message the thread is under; a line Deft wrote has none there either.
    const wholeMenu = !isParent && !isTrustedSystemMessage(msg.metadata);
    const own = wholeMenu && msg.user_id === user?.id;
    const pick = (act: () => void) => () => { setMoreMenuId(null); act(); };
    return (
      <div data-knowledge-row="" className={`flex gap-3 ${isParent ? 'py-3' : 'py-2'}`}>
        <div className="flex-shrink-0">
          <PersonAvatar name={msg.user_name} avatarUrl={msg.user_avatar} kind={sender.kind} isDefty={sender.isDefty} size={32} fontSize={12} />
        </div>
        <div className="relative flex-1 min-w-0">
          {!msg.is_deleted && !editing && (
            <>
              {/* The "…" has the top corner; the words go round it. The corner is the same with a green dot
                  (a badge on the "…" by touch or on a phone), so a capture moves no word. */}
              <span aria-hidden="true" data-thread-room="" className="float-right h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11" />
              <button
                type="button"
                data-reply-more=""
                className="deft-icon-button absolute right-0 top-0 z-[1]"
                style={{ color: 'var(--outline)' }}
                aria-label={knowledgeActionsLabel('More message actions', knowledgeMark)}
                aria-expanded={moreMenuId === msg.id}
                title="More"
                onClick={(event) => {
                  if (moreMenuId === msg.id) setMoreMenuId(null);
                  else {
                    moreButtonRef.current = event.currentTarget;
                    setMoreMenuId(msg.id);
                  }
                }}
              >
                <MoreHorizontal size={16} strokeWidth={1.5} aria-hidden />
                {/* 4px from the corner: clear of the icon in a 32px button (a narrow window with a mouse) and a 44px one. */}
                <KnowledgeBadge mark={knowledgeMark} className="right-1 top-1 hidden max-md:block pointer-coarse:block" />
              </button>
              {moreMenuId === msg.id && (
                <AnchoredOverlay open onClose={() => setMoreMenuId(null)} anchorRef={moreButtonRef} viewportRef={listRef} width={236} role="menu" ariaLabel="More message actions">
                  <MenuKeys returnRef={moreButtonRef} onLeave={() => setMoreMenuId(null)}>
                    {knowledgeMark && (
                      <a role="menuitem" href={knowledgeHref(knowledgeMark.slug)} onClick={() => setMoreMenuId(null)}
                        className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-1.5 text-left text-[13px]">
                        <span aria-hidden className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
                          <span className="block h-2 w-2 rounded-full" style={{ background: 'var(--success)' }} />
                        </span>
                        <span className="min-w-0 truncate">{knowledgeOpenLabel(knowledgeMark)}</span>
                      </a>
                    )}
                    {wholeMenu && <>
                      <MessageMenuItem icon={<Smile size={16} strokeWidth={1.7} aria-hidden />} label="React" onClick={pick(() => setEmojiPickerMsgId(msg.id))} />
                      {own && <MessageMenuItem icon={<Pencil size={16} strokeWidth={1.7} aria-hidden />} label="Edit" onClick={pick(() => startEdit(msg.id, msg.content))} />}
                      <MessageMenuItem icon={<CheckSquare size={16} strokeWidth={1.7} aria-hidden />} label="Create task" onClick={pick(() => { void openTaskFromReply(msg); })} />
                      <MessageMenuItem icon={<Bookmark size={16} strokeWidth={1.7} fill={savedMessageIds.has(msg.id) ? 'currentColor' : 'none'} aria-hidden />}
                        label={savedMessageIds.has(msg.id) ? 'Remove from saved' : 'Save for later'} onClick={pick(() => { void toggleBookmark(msg.id); })} />
                      <MessageMenuItem icon={<Copy size={16} strokeWidth={1.7} aria-hidden />} label="Copy link" onClick={pick(() => { void copyMessageLink(msg); })} />
                      <MessageMenuItem icon={<Quote size={16} strokeWidth={1.7} aria-hidden />} label="Quote"
                        onClick={pick(() => setQuotedMessage({ userName: msg.user_name, content: quoteText(msg.content) }))} />
                      <MessageMenuItem icon={<Forward size={16} strokeWidth={1.7} aria-hidden />} label="Forward" onClick={pick(() => setForwardMsgId(msg.id))} />
                    </>}
                    <MessageMenuItem icon={<BookOpen size={16} strokeWidth={1.7} aria-hidden />} label={knowledgeSaveLabel(hasFiles)} onClick={pick(() => { void saveToKnowledge(msg, hasFiles); })} />
                    {wholeMenu && <div data-reminder-choices="">
                      <MessageMenuItem icon={<Clock size={16} strokeWidth={1.7} aria-hidden />} label="Remind me" expanded={reminderMenuId === msg.id}
                        onClick={() => setReminderMenuId(reminderMenuId === msg.id ? null : msg.id)} />
                      {reminderMenuId === msg.id && REMINDER_CHOICES.map((choice) => (
                        <MessageMenuItem key={choice.label} indent label={choice.label} onClick={pick(() => { void setMessageReminder(msg, choice); })} />
                      ))}
                    </div>}
                    {own && <MessageMenuItem danger icon={<Trash2 size={16} strokeWidth={1.7} aria-hidden />} label="Delete" onClick={pick(() => setDeleteConfirmId(msg.id))} />}
                  </MenuKeys>
                </AnchoredOverlay>
              )}
            </>
          )}
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span
              className="min-w-0 break-words text-[14px] font-semibold leading-[21px]"
              style={{ color: 'var(--on-surface)' }}
            >
              {msg.user_name}
            </span>
            {sender.isAgent && <AIBadge />}
            {sender.isAgent && <AgentStateNote state={agentStates.get(msg.user_id)} />}
            {/* The time, and with a mouse the dot of a message whose end takes none: they wrap together. */}
            <span className="inline-flex items-baseline whitespace-nowrap">
              <span className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}>
                {formatMessageTime(msg.created_at)}
              </span>
              <span data-knowledge-time="" className="ml-2 inline-flex self-center empty:hidden max-md:hidden pointer-coarse:hidden" />
            </span>
          </div>
          {msg.is_deleted ? (
            <p className="text-[14px] leading-[21px] italic" style={{ color: 'var(--outline)' }}>
              This message was deleted
            </p>
          ) : editing ? (
            <EditBox content={editContent} onChange={setEditContent} onSave={() => { void saveEdit(msg.id, hasFiles).then((saved) => { if (saved) focusMenuButton(msg.id); }); }}
              onCancel={() => endEdit(msg.id)} error={editError} changed={changedMeanwhile(msg.content)} />
          ) : (
            <>
              {clipInfo && (
                <>
                  <ClipCard
                    key={clipInfo.clipId}
                    clipId={clipInfo.clipId}
                    clipStatus={clipInfo.status}
                    clipSummary={clipInfo.summary}
                    clipDuration={clipInfo.duration}
                    clipUserName={clipInfo.userName}
                    clipHasTranscript={clipInfo.hasTranscript}
                  />
                  <MessageEndDot mark={knowledgeMark} words={msg.content} inline={false} />
                </>
              )}
              {!clipInfo && <>
              <div
                data-knowledge-words=""
                className={MESSAGE_TEXT}
                style={{ color: 'var(--on-surface)' }}
              >
                {settledNote
                  // Settled: the agent answered. Its words, muted, in the note's own row.
                  ? <span data-agent-note="settled" style={{ color: 'var(--outline)' }}>{settledNote}</span>
                  : <ThreadMessageContent content={displayContent} metadata={msg.metadata} broadcasts={isParent && broadcasts} asTyped={sender.kind === 'human'} fromDefty={sender.isDefty} />}
                {msg.edited_at && (
                  <span className="text-[12px] ml-1.5" style={{ color: 'var(--outline)' }}>
                    (edited)
                  </span>
                )}
              </div>
              {/* With a mouse the dot follows the last word (or stands by the time); by touch it is the badge on the "…". */}
              <MessageEndDot mark={knowledgeMark} words={`${msg.edited_at ?? ''}:${displayContent}`} />
              </>}
              <SentBySchedule metadata={msg.metadata} />

              <ThreadMessageFiles files={messageFiles} onImageClick={(src) => setLightbox({ threadId: messageId, src })}
                // A picture that leaves the thread (its reply deleted or edited) closes its preview.
                onImageRevoked={(src) => setLightbox((open) => (open?.src === src ? null : open))} />

              <MessageDocuments metadata={msg.metadata} sessionScope={sessionCacheScope} text={msg.content}
                author={messageAuthor(msg, orgMembers)} selfId={user?.id ?? null}
                spaceId={spaceId} spaceName={spaceName} isDm={isDm}
                promptIds={msg.user_id === user?.id ? postingPrompts[msg.id] : undefined}
                onPromptClosed={(documentId) => setPostingPrompts((current) => {
                  const left = (current[msg.id] ?? []).filter((id) => id !== documentId);
                  const next = { ...current };
                  if (left.length > 0) next[msg.id] = left; else delete next[msg.id];
                  return next;
                })} />

              {renderPendingActions(msg.id, isParent)}

              {/* Reactions */}
              {/* The first one, chosen from the menu, opens the list here: there is no reaction to stand beside yet. */}
              {(Boolean(msg.reactions?.length) || emojiPickerMsgId === msg.id) && (
                <div className="flex flex-wrap gap-1.5 mt-1.5">
                  {(msg.reactions ?? []).map((reaction) => {
                    const userReacted = user ? reaction.users.includes(user.id) : false;
                    return (
                      <button
                        key={reaction.emoji}
                        onClick={() => toggleReaction(msg.id, reaction.emoji)}
                        type="button"
                        aria-pressed={userReacted}
                        className="deft-chip justify-center"
                      >
                        {parseCustomEmojiToken(reaction.emoji) ? (
                          <CustomEmojiReaction
                            token={reaction.emoji}
                            customById={customEmojiById}
                            size={18}
                            sessionScope={sessionCacheScope}
                            role={user?.role}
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
                      onClick={() => setEmojiPickerMsgId(emojiPickerMsgId === msg.id ? null : msg.id)}
                      type="button"
                      aria-label="Add reaction"
                      aria-expanded={emojiPickerMsgId === msg.id}
                      className="deft-chip h-6 justify-center"
                    >
                      <Smile size={14} strokeWidth={1.7} aria-hidden />
                    </button>
                    {emojiPickerMsgId === msg.id && (
                      <EmojiPicker
                        enableCustomEmoji
                        onSelect={(emoji) => handleReaction(msg.id, emoji)}
                        // Without a reaction the button beside it goes too, and the focus with it.
                        onClose={() => { setEmojiPickerMsgId(null); focusMenuButton(msg.id); }}
                      />
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  };

  const renderMessageRef = useRef(renderMessage);
  useLayoutEffect(() => { renderMessageRef.current = renderMessage; });

  return (
    <div
      ref={panelRef}
      onClick={(event) => navigateMessageLink(event, href => {
        // A channel-message link owns the destination URL. Close the overlay
        // first so a full-screen mobile thread cannot cover that message.
        if (isThreadlessChannelMessageDestination(href, window.location.origin)) onClose();
        router.push(href);
      })}
      className={isMobile
        ? "fixed inset-0 z-50 flex flex-col"
        : "w-[400px] h-full flex flex-col flex-shrink-0"
      }
      style={{ background: 'var(--surface)', borderLeft: isMobile ? undefined : '1px solid var(--ghost-border)' }}
    >
      {/* Header; notification cards stand under it (components/notification-toasts.tsx). */}
      <div
        data-room-header=""
        className="flex min-h-[48px] flex-shrink-0 items-center justify-between px-4"
        style={{ borderBottom: '1px solid var(--ghost-border)' }}
      >
        <div className="flex items-center gap-2">
          {isMobile && (
            <button
              type="button"
              onClick={closeThread}
              aria-label="Back to the chat"
              className="deft-icon-button -ml-2"
            >
              <ArrowLeft size={18} strokeWidth={1.5} />
            </button>
          )}
          <h3 className="deft-section-title">Thread</h3>
        </div>
        {!isMobile && (
          <button
            type="button"
            onClick={closeThread}
            aria-label="Close thread"
            className="deft-icon-button -mr-2"
          >
            <X size={18} strokeWidth={1.7} />
          </button>
        )}
      </div>

      {/* Notification cards take their room here, under the header, at every width (components/notification-toasts.tsx). */}
      <NoticeSlot listRef={listRef} />

      {/* Content */}
      <div ref={listRef} className="flex-1 overflow-y-auto px-4">
        <div ref={listContentRef}>
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="flex gap-1.5">
              <div className="skeleton w-1.5 h-1.5 rounded-full" />
              <div className="skeleton w-1.5 h-1.5 rounded-full" style={{ animationDelay: '0.2s' }} />
              <div className="skeleton w-1.5 h-1.5 rounded-full" style={{ animationDelay: '0.4s' }} />
            </div>
          </div>
        ) : (
          <>
            {/* Parent message */}
            {shownParent && (
              <div className="mb-1 mt-3 rounded-[var(--radius-md)] px-3" style={{ background: 'var(--surface-container-low)' }}>
                {renderMessage(shownParent, true)}
              </div>
            )}

            {/* Reply count */}
            {replyCount > 0 && (
              <div className="flex items-center justify-center py-3">
                <span className="deft-num text-[12px] font-semibold" style={{ color: 'var(--outline)' }}>
                  {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
                </span>
              </div>
            )}

            {loadError && (
              <ChatLoadError message="Could not load replies." onRetry={() => { void retryLoad(); }} retrying={loadRetrying} />
            )}
            {catchUpError && (
              <ChatLoadError message="Could not load new replies." onRetry={retryCatchUp} retrying={catchUpRetrying} />
            )}
            {pendingActionsError && (
              <ChatLoadError
                message="Could not load approvals."
                onRetry={() => { if (pendingBySpaceKey) void swrMutate(pendingBySpaceKey).catch(() => undefined); }}
              />
            )}

            {/* Replies */}
            {shownReplies.map((reply) => {
              const editing = editingId === reply.id && !reply.is_deleted;
              const highlighted = highlightedReplyId === reply.id && !reply.is_deleted;
              const legacy = parseLegacyFileMarkers(reply.content);
              const displayContent = localDeliveryTime(inlineApprovalDisplayContent(reply, legacy.text, pendingByMessage), reply.metadata);
              return (
                <ThreadReplyRow
                  key={reply.id}
                  reply={reply}
                  renderRef={renderMessageRef}
                  displayContent={displayContent}
                  deftyUserId={deftyUserId}
                  settledNote={settledNotes.get(reply.id)}
                  knowledgeMark={reply.is_deleted ? null : knowledgeMarks[reply.id]}
                  highlighted={highlighted}
                  editing={editing}
                  editContent={editing ? editContent : ''}
                  editError={editing ? editError : null}
                  editChanged={editing ? changedMeanwhile(reply.content) : false}
                  menuOpen={moreMenuId === reply.id}
                  reminderOpen={reminderMenuId === reply.id}
                  pickerOpen={emojiPickerMsgId === reply.id}
                  saved={savedMessageIds.has(reply.id)}
                  agentState={agentStates.get(reply.user_id)}
                  prompts={reply.user_id === user?.id ? postingPrompts[reply.id] : undefined}
                  placed={placedReplyActions.get(reply.id)}
                  orgMembers={orgMembers}
                  userId={user?.id}
                  sessionScope={sessionCacheScope}
                  spaceId={spaceId}
                  spaceName={spaceName}
                  isDm={isDm}
                />
              );
            })}
            <div ref={repliesEndRef} className={CALL_ROOM} />
            {newBelow && <JumpToLatestPill onClick={scrollToBottom} news />}
          </>
        )}
        </div>
      </div>

      {/* Composer */}
      <div className="flex-shrink-0">
        {/* In here, so that the call and the notices keep off it too (lib/bottom-dock.ts). */}
        {visibleDeftyWork(deftyWork, spaceId, messageId).length > 0 && <DeftyWorkingIndicator />}
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          multiple
          onChange={handleFileSelect}
        />
        <UploadProgress progress={uploadProgress} uploading={false} error={uploadError} onDismissError={() => setUploadError(null)} />
        <BlockedFiles files={pendingFiles} />
        {reactionError && <div role="alert" className="px-4 py-1.5 text-[13px]" style={{ color: 'var(--danger)' }}>{reactionError}</div>}
        {!clipRecording && quotedMessage && (
          <div className="mx-4 mb-1.5 flex items-center gap-2 rounded-[var(--radius-md)] py-1 pl-3 pr-1 text-[13px]" style={{ background: 'var(--surface-container-high)' }}>
            <div className="min-w-0 flex-1 truncate">
              <span className="font-semibold" style={{ color: 'var(--on-surface)' }}>{quotedMessage.userName}</span>
              <span className="ml-2" style={{ color: 'var(--on-surface-variant)' }}><QuotedWords content={quotedMessage.content} /></span>
            </div>
            <button type="button" onClick={() => setQuotedMessage(null)} aria-label="Remove quote" className="deft-icon-button flex-shrink-0">
              <X size={16} strokeWidth={1.7} />
            </button>
          </div>
        )}
        {clipRecording && (
          <div className="px-3 md:px-4 py-2 md:py-3">
            <ClipRecorder
              key={`${clipRecording.key}:${clipRecording.token}`}
              spaceId={spaceId}
              contextType="thread"
              contextId={messageId}
              parentId={messageId}
              onComplete={(_clipId, createdMessageId) => handleClipComplete(targetScope, spaceId, messageId, clipRecording.key, clipRecording.token, createdMessageId)}
              onCancel={() => setClipRecordingState((cur) => (cur?.key === clipRecording.key && cur.token === clipRecording.token ? null : cur))}
            />
          </div>
        )}
        {!clipRecording && (
        <RichComposer
          key={messageId}
          draftKey={chatDraftKey(sessionCacheScope && org && user ? { orgId: org.id, userId: user.id } : null, spaceId, messageId)}
          placeholder="Reply..."
          onSend={handleRichSend}
          onEmptied={outbox.emptied}
          pendingFiles={pendingFiles}
          onRemovePendingFile={(id) => outbox.change(({ files }) => ({ files: files.filter((file) => file.id !== id) }))}
          onFileSelect={() => fileInputRef.current?.click()}
          onPaste={handlePaste}
          onClipRecord={canRecordClip ? () => setClipRecordingState({ key: clipRecorderKey, token: ++clipRecordingSeqRef.current }) : undefined}
          uploading={uploading}
          uploadProgress={uploadProgress}
          spaceId={spaceId}
          broadcasts={false}
          mentionReach={{ kind: 'space', id: spaceId, label: isDm ? null : spaceName }}
          onSlashCommand={(command, args) => {
            // `/note` posts its document's card as a reply here (CONN-A4); a failure is thrown and shown by the composer.
            const requestParentId = messageId;
            const requestScope = targetScope;
            return runThreadSlashCommand<Message>(command, args, {
              api,
              spaceId,
              parentId: requestParentId,
              onPosted: ({ messageId: replyId, documentId, message }) => {
                if (activeScopeRef.current !== requestScope || activeMessageIdRef.current !== requestParentId) return;
                // The card shows from the post's answer, as a socket `message:new` would add it, so it appears even
                // while the socket is down; the later socket event adds nothing.
                applyLive({ type: 'new', message });
                setPostingPrompts((current) => ({ ...current, [replyId]: [documentId] }));
                toast({ message: `Document "${args.trim() || 'Untitled'}" posted` });
                scheduleFollowScroll(requestScope, false);
              },
            });
          }}
          slashCommandsOnly={THREAD_SLASH_COMMANDS}
        />
        )}
      </div>
      {lightboxSrc && <Lightbox src={lightboxSrc} alt="Image preview" onClose={() => setLightbox(null)} />}
      {createTask && <TaskFromChat key={createTask.messageId} spaceId={spaceId} {...createTask} onReopen={() => { if (activeMessageIdRef.current === messageId) setCreateTask(createTask); }} onClose={() => setCreateTask(null)} />}
      {deleteConfirmId && (
        <ConfirmDialog
          title="Delete message"
          message="Delete this message? This can't be undone."
          confirmLabel="Delete"
          danger
          onConfirm={() => { void handleDelete(deleteConfirmId); setDeleteConfirmId(null); }}
          onCancel={() => setDeleteConfirmId(null)}
        />
      )}
      {forwardMsgId && (
        <ForwardDialog key={forwardMsgId} messageId={forwardMsgId} fileCount={fileCount(replies.find((reply) => reply.id === forwardMsgId))} spaces={(spaces ?? []).filter((space) => space.id !== spaceId)}
          onClose={() => setForwardMsgId(null)} />
      )}
    </div>
  );
}

type ThreadReplyRowProps = {
  reply: Message;
  renderRef: RefObject<(msg: Message, isParent?: boolean) => React.ReactNode>;
  displayContent: string;
  deftyUserId: string | null;
  settledNote: string | undefined;
  knowledgeMark: ReturnType<typeof useMessageKnowledge>['marks'][string] | null | undefined;
  highlighted: boolean;
  editing: boolean;
  editContent: string;
  editError: string | null;
  editChanged: boolean;
  menuOpen: boolean;
  reminderOpen: boolean;
  pickerOpen: boolean;
  saved: boolean;
  agentState: ReturnType<ReturnType<typeof useAgentStates>['get']>;
  prompts: string[] | undefined;
  placed: ReadonlyArray<PlacedAction<AgentAction>> | undefined;
  orgMembers: ReturnType<typeof useChatContext>['orgMembers'];
  userId: string | undefined;
  sessionScope: string | null;
  spaceId: string;
  spaceName: string;
  isDm: boolean;
};

function sameThreadReplyRow(before: ThreadReplyRowProps, after: ThreadReplyRowProps): boolean {
  return (Object.keys(after) as Array<keyof ThreadReplyRowProps>).every((key) => {
    if (Object.is(before[key], after[key])) return true;
    if (key !== 'placed') return false;
    const was = before.placed ?? [];
    const is = after.placed ?? [];
    return was.length === is.length && was.every((one, index) => one.sourceId === is[index]!.sourceId && one.action === is[index]!.action);
  });
}

const ThreadReplyRow = memo(function ThreadReplyRow({ reply, renderRef, highlighted }: ThreadReplyRowProps) {
  return (
    <div
      data-thread-reply={reply.id}
      data-highlighted={highlighted ? 'true' : undefined}
      className={`rounded-[var(--radius-md)] px-2 -mx-2 ${highlighted ? 'message-highlight' : ''}`}
      style={{
        background: highlighted ? 'var(--accent-subtle)' : 'transparent',
        transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
      }}
    >
      {renderRef.current(reply)}
    </div>
  );
}, sameThreadReplyRow);
