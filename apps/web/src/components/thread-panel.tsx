'use client';
import { NativeMentionMarkdown } from './native-mention-markdown';
import { isThreadlessChannelMessageDestination, navigateMessageLink, threadParamId } from './message-link-navigation';
import { DeftyWorkingIndicator, useDeftyWorking, visibleDeftyWork } from './defty-working-indicator';
import { splitChatMarkdownBlocks, escapeChatCode } from '@/lib/chat-markdown-blocks';
import { NativeMentionContent } from '@/components/native-mention-content';

import { formatChatInline } from '@/lib/chat-links';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { tryChatWrite } from '@/lib/chat-write';
import { runThreadSlashCommand, THREAD_SLASH_COMMANDS } from '@/lib/quick-actions';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { sanitizeHtml } from '@/lib/sanitize';
import { getSocket } from '@/lib/socket';
import { ACTIVITY_EVENTS, CHAT_SHOWN_EVENT, announceShown, createActivityFilter, createLiveReader, newestShown, shownFor } from '@/lib/chat-read-while-open';
import { ROOM_PENDING_APPROVALS_REFRESH_MS, roomPendingApprovalsRequest, useRoomPendingApprovalsRefresh } from '@/hooks/use-room-pending-approvals-refresh';
import { spaceJoined, watchCatchUp, type CatchUpResult } from '@/lib/space-socket';
import { useAuth } from '@/lib/auth-context';
import { chatDraftKey } from '@/lib/chat-drafts';
import { X, Smile, ArrowLeft, FileText } from 'lucide-react';
import { formatMessageTime } from '@/lib/time';
import { EmojiPicker } from './emoji-picker';
import { RichComposer } from './rich-composer';
import { UploadProgress, useFileUpload } from './file-upload';
import { ProtectedDownload, ProtectedImage } from './protected-file';
import { Lightbox } from './lightbox';
import { AgentActionCard, type AgentAction } from './agent-action-card';
import { actionFromApproval } from '@/lib/approval-action';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { useRoomReceipts } from '@/hooks/use-room-receipts';
import { AgentMessageBlocks, type AgentMessageBlocksProps } from './agent-message-blocks';
import { resolveAgentCitationLink } from '@/lib/agent-citations';
import useSWR, { mutate as swrMutate } from 'swr';
import { inlineApprovalDisplayContent } from '@/lib/agent-approval-copy';
import { ConversationReads, mergeMessagesById } from '@/lib/chat-history-merge';
import { applyMessageEvent, replayMessageEvents, type MessageEvent } from '@/lib/chat-message-events';
import { ChatLoadError } from './chat-load-error';
import { MessageDocuments, messageAuthor } from './documents/document-card';
import { useChatContext } from '@/lib/chat-context';
import { PersonAvatar } from './person-avatar';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { CALL_ROOM } from '@/lib/bottom-dock';
import { useAgentStates } from '@/hooks/use-agent-states';
import { messageSender, type SenderKind } from '@/lib/message-sender';
import { adoptFetchedThreadParent, applyThreadParentEvent, refreshThreadParent, type ScopedMessageEvent } from '@/lib/thread-parent';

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
  };
};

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
          buttonClassName="rounded-lg overflow-hidden"
          className="max-w-full max-h-[300px] object-cover"
        />
      ) : (
        <ProtectedDownload
          key={file.id}
          file={file}
          className="flex items-center gap-2.5 px-3 py-2.5 rounded-lg no-underline"
          style={{ background: 'var(--surface-container)', color: 'var(--on-surface)' }}
        >
          <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
          <div className="min-w-0">
            <p className="text-[13px] font-medium truncate max-w-[200px]">{file.name}</p>
            <p className="text-[11px]" style={{ color: 'var(--outline)', fontFamily: 'var(--font-mono)' }}>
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

const SHORTCODE_TO_EMOJI: Record<string, string> = {
  thumbsup: '👍', thumbsdown: '👎', heart: '❤️', tada: '🎉', fire: '🔥',
  eyes: '👀', joy: '😂', open_mouth: '😮', pray: '🙏', white_check_mark: '✅',
  x: '❌', '100': '💯', rocket: '🚀', muscle: '💪', clap: '👏',
  thinking: '🤔', heart_eyes: '😍', cry: '😢', angry: '😡', handshake: '🤝',
  bulb: '💡', star: '⭐', trophy: '🏆', dart: '🎯',
  '+1': '👍', '-1': '👎', smile: '😄', laughing: '😂', wink: '😉',
  ok_hand: '👌', wave: '👋', raised_hands: '🙌',
};

function displayEmoji(emoji: string): string {
  if (/[^\x00-\x7F]/.test(emoji)) return emoji;
  const key = emoji.replace(/^:|:$/g, '').toLowerCase();
  return SHORTCODE_TO_EMOJI[key] || emoji;
}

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
    if (h2Match) { htmlParts.push(`<h2 style="font-size:15px;font-weight:600;margin:12px 0 6px">${inlineFormat(h2Match[1]!)}</h2>`); continue; }
    const h3Match = trimmed.match(/^### (.+)$/);
    if (h3Match) { htmlParts.push(`<h3 style="font-size:14px;font-weight:600;margin:10px 0 4px">${inlineFormat(h3Match[1]!)}</h3>`); continue; }

    if (trimmed.startsWith('> ')) {
      const quoteContent = lines.map(l => l.replace(/^> ?/, '')).join('<br/>');
      htmlParts.push(`<blockquote style="border-left:3px solid var(--primary-container);padding-left:12px;margin:6px 0;color:var(--on-surface-variant)">${inlineFormat(quoteContent)}</blockquote>`);
      continue;
    }

    const paraHtml = lines.map(l => inlineFormat(l)).join('<br/>');
    htmlParts.push(`<p style="margin:0 0 8px 0">${paraHtml}</p>`);
  }

  return htmlParts.join('');
}

function renderContent(content: string, broadcasts: boolean, metadata?: Message['metadata']) {
  if (!content) return null;

  // Detect HTML content (from TipTap)
  const isHtml = content.startsWith('<') && /<\/?[a-z][\s>]/i.test(content);
  if (isHtml && (content.includes('data-deft-ref-kind') || content.includes('[[deft:'))) {
    return <span className="message-content"><NativeMentionContent html={isHtml ? content : renderSimpleMarkdown(content)} /></span>;
  }

  if (isHtml) {
    // Process mentions within HTML
    const processed = content
      .replace(/&lt;@([^|]+)\|([^&]+)&gt;/g,
        '<span class="px-1 py-0.5 rounded text-[13px] font-medium" style="background:var(--accent-subtle);color:var(--primary)">@$2</span>')
      .replace(/<@([^|]+)\|([^>]+)>/g,
        '<span class="px-1 py-0.5 rounded text-[13px] font-medium" style="background:var(--accent-subtle);color:var(--primary)">@$2</span>');
    return <span className="message-content" dangerouslySetInnerHTML={{ __html: sanitizeHtml(processed) }} />;
  }

  return <div className="message-content"><NativeMentionMarkdown content={content} chat broadcasts={broadcasts}
    linkifyTasks={shouldLinkifyTaskReferences(metadata)}
    resolveHref={metadata?.is_agent_reply ? href => resolveAgentCitationLink(href, metadata.citations) : undefined} />
  </div>;
}

export function shouldLinkifyTaskReferences(metadata?: Message['metadata']): boolean {
  return metadata?.is_agent_reply !== true;
}

export function ThreadMessageContent({ content, metadata, broadcasts = true }: Pick<Message, 'content' | 'metadata'> & { broadcasts?: boolean }) {
  return <>
    {renderContent(content, broadcasts, metadata)}
    <AgentMessageBlocks
      blocks={metadata?.agent_blocks}
      citations={metadata?.citations}
      model={metadata?.model}
      tokens_in={metadata?.tokens_in}
      tokens_out={metadata?.tokens_out}
      document_edits={metadata?.document_edits}
    />
  </>;
}

type Props = {
  parentMessage: Message;
  spaceId: string;
  /** The chat's name and whether it is a DM, for the posting prompt under a document card the viewer posts here. */
  spaceName: string;
  isDm: boolean;
  broadcasts: boolean;
  onClose: () => void;
};

export function ThreadPanel({ parentMessage, spaceId, spaceName, isDm, broadcasts, onClose }: Props) {
  const messageId = parentMessage.id;
  // The shown parent follows live edits, deletes and reactions, each thread
  // read and each new copy the caller passes; another thread replaces it.
  const [parent, setParent] = useState(parentMessage);
  const shownParent = parent.id === messageId ? parent : parentMessage;
  useEffect(() => { setParent((current) => refreshThreadParent(current, parentMessage)); }, [parentMessage]);
  // Committed space only: events and reads use it, never a render not yet committed.
  const spaceIdRef = useRef(spaceId);
  useEffect(() => { spaceIdRef.current = spaceId; }, [spaceId]);
  const { user, org, sessionCacheScope } = useAuth();
  const { orgMembers } = useChatContext();
  const deftyWork = useDeftyWorking(spaceId, sessionCacheScope);
  const router = useRouter();
  const [replies, setReplies] = useState<Message[]>([]);
  const deftyUserId = org?.defty_user_id ?? null;
  const agentStates = useAgentStates([shownParent, ...replies].some((message) => {
    const sender = messageSender(message, deftyUserId);
    return sender.isAgent && !sender.isDefty;
  }));
  // An open picture belongs to its thread: another thread never shows it.
  const [lightbox, setLightbox] = useState<{ threadId: string; src: string } | null>(null);
  const lightboxSrc = lightbox?.threadId === messageId ? lightbox.src : null;
  // Leaving a thread closes its picture, so coming back never reopens it.
  useEffect(() => { setLightbox(null); }, [messageId]);
  const [loading, setLoading] = useState(true);
  const [emojiPickerMsgId, setEmojiPickerMsgId] = useState<string | null>(null);
  const repliesEndRef = useRef<HTMLDivElement>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<{ id: string; url: string; name: string; type: string; size: number }[]>([]);
  const activeMessageIdRef = useRef(messageId);
  activeMessageIdRef.current = messageId;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replyIntentRef = useRef<{ scope: string; intent: ReturnType<typeof createNativeCreateIntent> } | null>(null);
  const { uploadFile, uploadFiles, uploading, progress: uploadProgress, error: uploadError, setError: setUploadError } = useFileUpload();
  // The poster's prompts (reply id -> documents) under a card `/note` posted here, as in the chat (F13), and the
  // notice that says it was posted. Keyed by reply, so a prompt shows only under its own card.
  const [postingPrompts, setPostingPrompts] = useState<Record<string, string[]>>({});
  const [noteToast, setNoteToast] = useState<string | null>(null);
  useEffect(() => {
    if (noteToast) { const t = setTimeout(() => setNoteToast(null), 3000); return () => clearTimeout(t); }
  }, [noteToast]);

  const { retain: retainFailure, retainedFor: retainedFailures } = useRetainedApprovalFailures();
  const pendingBySpaceKey = spaceId
    ? `/api/agent/actions/pending-by-space?space_id=${spaceId}`
    : null;

  const { data: pendingByMessage, error: pendingActionsError } = useSWR(
    pendingBySpaceKey,
    async (url: string) => {
      const res = await roomPendingApprovalsRequest(url);
      if (!res.ok) throw new Error(`Unable to load pending actions (${res.status})`);
      const list: Array<AgentAction & { message_id: string }> = await res.json();
      const map: Record<string, AgentAction[]> = {};
      for (const action of list) {
        if (!action.message_id) continue;
        (map[action.message_id] ??= []).push(actionFromApproval(action));
      }
      return map;
    },
    { refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS, fallbackData: {} },
  );
  useRoomPendingApprovalsRefresh(pendingBySpaceKey);
  const { receiptsKey, receiptsFor } = useRoomReceipts(spaceId);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const closeThread = useCallback(() => {
    router.replace(spaceId ? `/chat?space=${spaceId}` : '/chat');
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
      else router.replace(nextUrl);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [messageId, router, spaceId]);

  const scrollToBottom = useCallback(() => {
    repliesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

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
  const retryCatchUp = useCallback(() => {
    const retry = catchUpRetryRef.current;
    if (!retry) return;
    setCatchUpRetrying(true);
    void retry().finally(() => setCatchUpRetrying(false));
  }, []);

  // Load thread replies only (parent message is passed as a prop)
  useEffect(() => {
    setLoading(true);
    setLoadError(false);
    setCatchUpError(false);
    setReplies([]);
    setPendingFiles([]);
    let cancelled = false;
    threadReadsRef.current.dispose();
    const reads = new ConversationReads<MessageEvent<Message>>(() => {
      void api.post(`/api/messages/${messageId}/thread-read`).catch(() => {});
      // A later read of this same thread must not cancel its opening scroll.
      setTimeout(() => {
        if (!cancelled && activeMessageIdRef.current === messageId) scrollToBottom();
      }, 100);
    });
    threadReadsRef.current = reads;

    // Ignore a superseded response. The first read to apply owns the
    // opening scroll and marks the thread as read.
    const ticket = reads.begin();
    async function load() {
      try {
        const threadRes = await api.get(`/api/messages/${messageId}/thread`);
        if (cancelled || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return;
        if (!threadRes.ok) {
          setLoadError(true);
          return;
        }
        const data = await threadRes.json();
        const events = reads.settle(ticket);
        if (cancelled || activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return;
        const loaded: Message[] = data.replies || data.messages || [];
        // Fetched rows are authoritative; live events received during the
        // read are replayed on top.
        setReplies((previous) => replayMessageEvents(mergeMessagesById(previous, loaded), events));
        const readSpaceId = spaceIdRef.current;
        setParent((current) => adoptFetchedThreadParent(current, data.parent, events, readSpaceId));
        reads.finishInitialLoad(ticket);
      } catch {
        if (!cancelled && activeMessageIdRef.current === messageId && reads.isLatest(ticket)) setLoadError(true);
      } finally {
        reads.settle(ticket);
        if (!cancelled && activeMessageIdRef.current === messageId && reads.isLatest(ticket)) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => { cancelled = true; reads.dispose(); };
  }, [messageId, scrollToBottom]);

  // Retry a failed replies read without resetting the thread: shown replies,
  // the draft and pending attachments stay, and a successful read is merged in.
  const retryLoad = useCallback(async () => {
    const requestMessageId = messageId;
    const reads = threadReadsRef.current;
    const ticket = reads.begin();
    setLoadRetrying(true);
    try {
      const res = await api.get(`/api/messages/${requestMessageId}/thread`);
      if (activeMessageIdRef.current !== requestMessageId || !reads.isLatest(ticket)) return;
      if (!res.ok) {
        failLatestRead('load');
        return;
      }
      const data = await res.json();
      const events = reads.settle(ticket);
      if (activeMessageIdRef.current !== requestMessageId || !reads.isLatest(ticket)) return;
      const loaded: Message[] = data.replies || data.messages || [];
      setReplies((prev) => replayMessageEvents(mergeMessagesById(prev, loaded), events));
      const readSpaceId = spaceIdRef.current;
      setParent((current) => adoptFetchedThreadParent(current, data.parent, events, readSpaceId));
      setLoadError(false);
      setCatchUpError(false);
      setLoading(false);
      if (!reads.finishInitialLoad(ticket)) {
        void api.post(`/api/messages/${requestMessageId}/thread-read`).catch(() => {});
      }
    } catch {
      if (activeMessageIdRef.current === requestMessageId && reads.isLatest(ticket)) failLatestRead('load');
    } finally {
      reads.settle(ticket);
      setLoadRetrying(false);
    }
  }, [messageId, failLatestRead]);

  // Every live change goes through the same pure reducer that replays it onto
  // a read that was in flight when it arrived: the socket's events, and a reply
  // this panel posted itself (`/note`'s card), once per id.
  const applyLive = useCallback((event: ScopedMessageEvent<Message>) => {
    threadReadsRef.current.record(event);
    setReplies((prev) => applyMessageEvent(prev, event));
    const eventSpaceId = spaceIdRef.current;
    setParent((current) => applyThreadParentEvent(current, event, eventSpaceId));
  }, []);

  // Socket listeners
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const live = applyLive;
    const onNewMessage = (msg: Message & { parent_id?: string }) => {
      if (msg.parent_id === messageId) {
        live({ type: 'new', message: msg });
        if (pendingBySpaceKey) swrMutate(pendingBySpaceKey);
        setTimeout(scrollToBottom, 50);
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
      const reads = threadReadsRef.current;
      const ticket = reads.begin();
      if (pendingBySpaceKey) void swrMutate(pendingBySpaceKey).catch(() => undefined);
      try {
        const res = await api.get(`/api/messages/${messageId}/thread`);
        if (activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return 'superseded';
        if (!res.ok) {
          failLatestRead('catch-up');
          return 'failed';
        }
        const data = await res.json();
        const events = reads.settle(ticket);
        if (activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return 'superseded';
        const fetched: Message[] = data.replies || data.messages || [];
        setReplies((prev) => replayMessageEvents(mergeMessagesById(prev, fetched), events));
        // The opening read already marks the thread. Later reads tell the
        // live reader how far the screen now goes.
        if (!reads.finishInitialLoad(ticket)) {
          const newestReply = newestShown(fetched, { replies: true });
          if (newestReply) announceShown(window, { kind: 'thread', key: messageId, messageId: newestReply.id, createdAt: newestReply.createdAt });
        }
        const readSpaceId = spaceIdRef.current;
        setParent((current) => adoptFetchedThreadParent(current, data.parent, events, readSpaceId));
        setLoadError(false);
        setCatchUpError(false);
        // It may have superseded the initial read, which then never ends loading.
        setLoading(false);
        return 'ok';
      } catch {
        if (activeMessageIdRef.current !== messageId || !reads.isLatest(ticket)) return 'superseded';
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
  }, [messageId, pendingBySpaceKey, scrollToBottom, failLatestRead, applyLive]);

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

  // Escape to close; an open picture closes first.
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !lightboxSrc) closeThread();
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [closeThread, lightboxSrc]);

  const handleRichSend = async (html: string, _text: string) => {
    const requestMessageId = messageId;
    const pendingFilesToSend = [...pendingFiles];
    const body = {
      content: html || '(attached files)',
      parent_id: requestMessageId,
      file_ids: pendingFilesToSend.map((file) => file.id),
    };
    const scope = `message:${spaceId}:thread:${requestMessageId}`;
    if (replyIntentRef.current?.scope !== scope) replyIntentRef.current = { scope, intent: createNativeCreateIntent(scope) };
    const intent = replyIntentRef.current.intent;
    const intentKey = await intent.keyFor(body);
    const response = await api.post(`/api/messages/${spaceId}`, body, { headers: { 'Idempotency-Key': intentKey } });
    if (!response.ok) {
      throw new Error(await apiErrorMessage(response, 'Failed to send reply'));
    }
    const createdReply = await response.json() as Message;
    intent.acknowledgeSuccess(intentKey);
    if (activeMessageIdRef.current !== requestMessageId) return;
    const sentFileIds = new Set(pendingFilesToSend.map((file) => file.id));
    setPendingFiles((current) => current.filter((file) => !sentFileIds.has(file.id)));
    setReplies((prev) => (
      prev.some((reply) => reply.id === createdReply.id) ? prev : [...prev, createdReply]
    ));
    if (pendingBySpaceKey) swrMutate(pendingBySpaceKey);
    setTimeout(scrollToBottom, 50);
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    // Every pasted image in one batch, so a refusal for one is still shown when another succeeds.
    const images = Array.from(e.clipboardData.items).filter((item) => item.type.startsWith('image/'));
    const files = images.map((item) => item.getAsFile()).filter((file): file is File => file !== null);
    if (images.length > 0) {
    }
    if (files.length === 0) return;
    const results = await uploadFiles(files);
    if (results.length > 0) setPendingFiles((prev) => [...prev, ...results]);
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const results = await uploadFiles(files);
    if (results.length > 0) setPendingFiles((prev) => [...prev, ...results]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const [reactionError, setReactionError] = useState<string | null>(null);
  useEffect(() => { setReactionError(null); }, [messageId]);
  const handleReaction = async (msgId: string, emoji: string) => {
    setEmojiPickerMsgId(null);
    const { done } = await tryChatWrite(() => api.post(`/api/messages/${msgId}/reactions`, { emoji }), [409]);
    setReactionError(done ? null : "Couldn't add your reaction. Try again.");
  };

  const toggleReaction = async (msgId: string, emoji: string) => {
    const msg = msgId === messageId ? shownParent : replies.find((r) => r.id === msgId);
    if (!msg) return;
    const reaction = msg.reactions?.find((r) => r.emoji === emoji);
    if (reaction && user && reaction.users.includes(user.id)) {
      const { done } = await tryChatWrite(() => api.delete(`/api/messages/${msgId}/reactions/${encodeURIComponent(emoji)}`), [404]);
      setReactionError(done ? null : "Couldn't remove your reaction. Try again.");
    } else {
      await handleReaction(msgId, emoji);
    }
  };

  const renderPendingActions = (msgId: string) => {
    const waiting = pendingByMessage?.[msgId] ?? [];
    const liveActions = [...waiting, ...receiptsFor(msgId, waiting)];
    const actions = [...liveActions, ...retainedFailures(msgId, liveActions)];
    if (actions.length === 0) return null;
    return (
      <div className="mt-3 space-y-2">
        {actions.map((action) => (
          <AgentActionCard
            key={action.id}
            action={action}
            variant="compact"
            onApprove={async () => {
              const res = await api.post(`/api/agent/actions/${action.id}/approve`, {});
              if (!res.ok) throw new Error(await apiErrorMessage(res, `Approve failed (${res.status})`));
              const body = await res.json().catch(() => ({ status: 'approved' }));
              retainFailure(msgId, action, body);
              if (receiptsKey) swrMutate(receiptsKey);
              if (pendingBySpaceKey) swrMutate(pendingBySpaceKey);
              return body;
            }}
            onReject={async () => {
              const res = await api.post(`/api/agent/actions/${action.id}/reject`, {});
              if (!res.ok) throw new Error(await apiErrorMessage(res, `Reject failed (${res.status})`));
              const body = await res.json().catch(() => ({ status: 'rejected' }));
              if (pendingBySpaceKey) swrMutate(pendingBySpaceKey);
              return body;
            }}
          />
        ))}
      </div>
    );
  };

  const renderMessage = (msg: Message, isParent = false) => {
    const sender = messageSender(msg, deftyUserId);
    const legacyContent = parseLegacyFileMarkers(msg.content);
    const displayContent = inlineApprovalDisplayContent(msg, legacyContent.text, pendingByMessage);
    const messageFiles = [...(msg.files ?? []), ...legacyContent.files];
    return (
      <div className={`flex gap-3 ${isParent ? 'py-3' : 'py-2'}`}>
        <div className="flex-shrink-0">
          <PersonAvatar name={msg.user_name} avatarUrl={msg.user_avatar} kind={sender.kind} isDefty={sender.isDefty} size={36} fontSize={12} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2">
            <span
              className="text-[13px] font-medium"
              style={{ color: 'var(--on-surface)' }}
            >
              {msg.user_name}
            </span>
            {sender.isAgent && <AIBadge />}
            {sender.isAgent && <AgentStateNote state={agentStates.get(msg.user_id)} />}
            <span className="text-[11px]" style={{ color: 'var(--outline)', fontFamily: 'var(--font-mono)' }}>
              {formatMessageTime(msg.created_at)}
            </span>
          </div>
          {msg.is_deleted ? (
            <p className="text-[13px] italic mt-0.5" style={{ color: 'var(--muted)' }}>
              This message was deleted
            </p>
          ) : (
            <>
              <div
                className="text-[13px] break-words mt-0.5"
                style={{ color: 'var(--text-primary)', lineHeight: '20px' }}
              >
                <ThreadMessageContent content={displayContent} metadata={msg.metadata} broadcasts={isParent && broadcasts} />
                {msg.edited_at && (
                  <span className="text-[10px] ml-1.5" style={{ color: 'var(--muted)' }}>
                    (edited)
                  </span>
                )}
              </div>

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

              {renderPendingActions(msg.id)}

              {/* Reactions */}
              {msg.reactions && msg.reactions.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1.5">
                  {msg.reactions.map((reaction) => {
                    const userReacted = user ? reaction.users.includes(user.id) : false;
                    return (
                      <button
                        key={reaction.emoji}
                        onClick={() => toggleReaction(msg.id, reaction.emoji)}
                        className="flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[11px]"
                        style={{
                          background: userReacted ? 'var(--accent-fill)' : 'var(--surface-container-highest)',
                          color: userReacted ? '#fff' : 'var(--on-surface)',
                          transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                        }}
                      >
                        <span>{displayEmoji(reaction.emoji)}</span>
                        <span className="text-[11px]" style={{ color: userReacted ? '#fff' : 'var(--outline)' }}>
                          {reaction.count}
                        </span>
                      </button>
                    );
                  })}
                  <div className="relative">
                    <button
                      onClick={() => setEmojiPickerMsgId(emojiPickerMsgId === msg.id ? null : msg.id)}
                      className="flex items-center justify-center w-9 h-9 md:w-6 md:h-6 rounded-md"
                      style={{ background: 'var(--surface-container-highest)', color: 'var(--outline)' }}
                    >
                      <Smile size={12} strokeWidth={1.5} />
                    </button>
                    {emojiPickerMsgId === msg.id && (
                      <EmojiPicker
                        onSelect={(emoji) => handleReaction(msg.id, emoji)}
                        onClose={() => setEmojiPickerMsgId(null)}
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

  return (
    <div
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
      style={{ background: 'var(--surface)', borderLeft: isMobile ? undefined : '1px solid var(--border)' }}
    >
      {/* Header */}
      <div
        className="px-4 h-[48px] flex items-center justify-between flex-shrink-0"
        style={isMobile ? { borderBottom: '1px solid var(--border, var(--ghost-border))' } : undefined}
      >
        <div className="flex items-center gap-2">
          {isMobile && (
            <button
              onClick={closeThread}
              className="flex items-center justify-center min-h-[44px] min-w-[44px] rounded-md mr-1"
              style={{ color: 'var(--muted)' }}
            >
              <ArrowLeft size={18} strokeWidth={1.5} />
            </button>
          )}
          <h3
            className="text-[14px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            Thread
          </h3>
        </div>
        {!isMobile && (
          <button
            onClick={closeThread}
            className="flex items-center justify-center min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 md:p-1 rounded-md"
            style={{ color: 'var(--muted)' }}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-4">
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
              <div style={{ paddingBottom: '12px', marginBottom: '4px', background: 'var(--surface-container-low)', borderRadius: 'var(--radius-lg)', padding: '12px' }}>
                {renderMessage(shownParent, true)}
              </div>
            )}

            {/* Reply count */}
            {replies.length > 0 && (
              <div className="flex items-center justify-center py-3">
                <span
                  className="text-[11px] font-semibold uppercase"
                  style={{ color: 'var(--outline)', letterSpacing: '0.05em', fontFamily: 'var(--font-mono)' }}
                >
                  {replies.length} {replies.length === 1 ? 'reply' : 'replies'}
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
            {replies.map((reply) => (
              <div key={reply.id}>{renderMessage(reply)}</div>
            ))}
            <div ref={repliesEndRef} className={CALL_ROOM} />
          </>
        )}
      </div>

      {visibleDeftyWork(deftyWork, spaceId, messageId).length > 0 && <DeftyWorkingIndicator />}

      {/* Composer */}
      <div className="flex-shrink-0">
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          multiple
          onChange={handleFileSelect}
        />
        <UploadProgress progress={uploadProgress} uploading={false} error={uploadError} onDismissError={() => setUploadError(null)} />
        {reactionError && <div role="alert" className="px-4 py-1.5 text-[12px]" style={{ color: 'var(--danger)' }}>{reactionError}</div>}
        <RichComposer
          key={messageId}
          draftKey={chatDraftKey(sessionCacheScope && org && user ? { orgId: org.id, userId: user.id } : null, spaceId, messageId)}
          placeholder="Reply..."
          onSend={handleRichSend}
          pendingFiles={pendingFiles}
          onRemovePendingFile={(id) => setPendingFiles((prev) => prev.filter((f) => f.id !== id))}
          onFileSelect={() => fileInputRef.current?.click()}
          onPaste={handlePaste}
          uploading={uploading}
          uploadProgress={uploadProgress}
          spaceId={spaceId}
          broadcasts={false}
          mentionReach={{ kind: 'space', id: spaceId, label: isDm ? null : spaceName }}
          onSlashCommand={(command, args) => {
            // `/note` posts its document's card as a reply here (CONN-A4); a failure is thrown and shown by the composer.
            const requestParentId = messageId;
            return runThreadSlashCommand<Message>(command, args, {
              api,
              spaceId,
              parentId: requestParentId,
              onPosted: ({ messageId: replyId, documentId, message }) => {
                if (activeMessageIdRef.current !== requestParentId) return;
                // The card shows from the post's answer, as a socket `message:new` would add it, so it appears even
                // while the socket is down; the later socket event adds nothing.
                applyLive({ type: 'new', message });
                setPostingPrompts((current) => ({ ...current, [replyId]: [documentId] }));
                setNoteToast(`Document "${args.trim() || 'Untitled'}" posted`);
                setTimeout(scrollToBottom, 50);
              },
            });
          }}
          slashCommandsOnly={THREAD_SLASH_COMMANDS}
        />
      </div>
      {noteToast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-lg text-[12px] font-medium bg-[var(--foreground)] text-[var(--background)]" role="status">
          {noteToast}
        </div>
      )}
      {lightboxSrc && <Lightbox src={lightboxSrc} alt="Image preview" onClose={() => setLightbox(null)} />}
    </div>
  );
}
