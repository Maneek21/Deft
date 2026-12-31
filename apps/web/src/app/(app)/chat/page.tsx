'use client';

import { useEffect,useRef,useState } from 'react';
import { useRouter,useSearchParams } from 'next/navigation';
import { SpaceChat } from '@/components/space-chat';
import { SidePanelPlace, type PanelLies } from '@/components/side-panel-place';
import { ThreadPanel } from '@/components/thread-panel';
import { supportsChatBroadcasts } from '@/lib/mention-suggestions';
import { PublicSpacePreview } from '@/components/public-space-preview';
import { chatViewFor } from '@/lib/public-spaces';
import { leavingRoom, NO_ROOM_ACCESS_MESSAGE, showsNoAccessNotice } from '@/lib/space-access';
import { threadParamId } from '@/components/message-link-navigation';
import { api } from '@/lib/api';
import { isSignedInStill } from '@/lib/session-writer';
import { messageDeepLinkDestination } from '@/lib/message-deep-link';
import { useChatContext } from '@/lib/chat-context';
import { useAnnounceScreen } from '@/lib/motion';
import type { NoteRoom, ThreadNoteIds } from '@/lib/settled-agent-note';

export default function ChatPage() {
  const searchParams = useSearchParams();
  const router=useRouter();
  const currentSearch=useRef(searchParams.toString());currentSearch.current=searchParams.toString();
  const { activeSpaceId, syncActiveSpaceIdFromUrl, spaces, threadMessage, setThreadMessage, accessLostSpaceId = null, clearAccessLost } = useChatContext();

  const [threadLies, setThreadLies] = useState<PanelLies>('beside');
  // The open conversation's verified one-to-one agent, so its thread settles agent notes as the conversation does.
  const [noteRoom, setNoteRoom] = useState<NoteRoom | null>(null);
  // The open thread's note agent ids, the other way: the conversation settles none when the two name different agents.
  const [threadNoteIds, setThreadNoteIds] = useState<ThreadNoteIds | null>(null);

  const urlSpaceId = searchParams.get('space');
  const urlMessageId = searchParams.get('message');
  // An empty or whitespace `thread` is the same as no thread at all.
  const urlThreadId = threadParamId(searchParams.get('thread'));
  // Undefined until the first run, so a mount counts as arriving at the URL.
  const previousUrlThreadId = useRef<string | null | undefined>(undefined);
  const previousUrlSpaceId = useRef(urlSpaceId);
  const resolvedThreadId = useRef<string | null>(null);
  // The address whose thread link failed; it is not read again until the address changes.
  const failedSearch = useRef<string | null>(null);
  const searchKey = searchParams.toString();
  const openThread = useRef(threadMessage);
  openThread.current = threadMessage;
  // Which URL thread was named when the open thread was set. A thread opened
  // under another link, or under none, is hidden while the URL names a
  // different thread, from the first render of the new link onwards. Once
  // the URL names the open thread (the panel writes it), it counts as opened there.
  const [openedUnder, setOpenedUnder] = useState(() => ({ message: threadMessage, urlThreadId: threadMessage?.id ?? null }));
  if (openedUnder.message !== threadMessage || (threadMessage && urlThreadId === threadMessage.id && openedUnder.urlThreadId !== urlThreadId)) {
    setOpenedUnder({ message: threadMessage, urlThreadId });
  }
  // The message the channel was last sent to. A thread that opens or closes over the channel, also with a link to one of
  // its replies, sends it nowhere: what it shows stays. `visit` counts the links, so one followed again goes there again.
  const isReply = !!urlMessageId && !!urlThreadId && urlThreadId !== urlMessageId;
  // Back from a thread to the link the channel was opened with leaves the channel where it is too.
  const traversed = useRef(false);
  useEffect(() => {
    const onTraverse = () => { traversed.current = true; };
    window.addEventListener('popstate', onTraverse);
    return () => window.removeEventListener('popstate', onTraverse);
  }, []);
  useEffect(() => { traversed.current = false; }, [searchKey]);
  const [sentTo, setSentTo] = useState({ urlSpaceId, urlThreadId, urlMessageId, messageId: urlMessageId, isReply, visit: 0 });
  if (sentTo.urlSpaceId !== urlSpaceId || sentTo.urlThreadId !== urlThreadId || sentTo.urlMessageId !== urlMessageId) {
    const stays = sentTo.urlSpaceId === urlSpaceId && (isReply || (!urlMessageId && !!(urlThreadId || sentTo.urlThreadId))
      || (traversed.current && !urlThreadId && !!sentTo.urlThreadId && urlMessageId === sentTo.messageId));
    setSentTo({ urlSpaceId, urlThreadId, urlMessageId, ...(stays ? { messageId: sentTo.messageId, isReply: sentTo.isReply } : { messageId: urlMessageId, isReply }),
      visit: !stays && urlMessageId && urlMessageId !== sentTo.urlMessageId ? sentTo.visit + 1 : sentTo.visit });
  }
  const [messageLinkUnavailable, setMessageLinkUnavailable] = useState(false);

  // Bound both unavailable space discovery and a stalled message lookup.
  useEffect(() => {
    if (!urlMessageId || urlSpaceId) return;
    setMessageLinkUnavailable(false);
    const timeout = setTimeout(() => setMessageLinkUnavailable(true), 15000);
    return () => clearTimeout(timeout);
  }, [urlMessageId, urlSpaceId]);

  useEffect(() => {
    if (!urlMessageId || urlSpaceId) return;
    const controller = new AbortController(), token = api.getAccessToken(), search = currentSearch.current;
    const current = () => !controller.signal.aborted && currentSearch.current === search && isSignedInStill(token);
    setMessageLinkUnavailable(false);
    void api.fetch(`/api/messages/${encodeURIComponent(urlMessageId)}/thread`, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw Error('Message unavailable');
      const destination = messageDeepLinkDestination(await response.json(), urlMessageId, search);
      if (!current()) return;
      if (!destination) throw Error('Message unavailable');
      if (!urlThreadId) setThreadMessage(null);
      router.replace(destination);
    }).catch(() => { if (current()) setMessageLinkUnavailable(true); });
    return () => controller.abort();
  }, [urlMessageId, urlSpaceId, urlThreadId, spaces, router, setThreadMessage]);

  // W2-LIFE-003: the no-access notice lasts until the person opens a space
  // again; the layout first takes the URL off the lost space.
  useEffect(() => {
    const previous = previousUrlSpaceId.current;
    previousUrlSpaceId.current = urlSpaceId;
    if (accessLostSpaceId && urlSpaceId && urlSpaceId !== previous) clearAccessLost?.();
  }, [urlSpaceId, accessLostSpaceId, clearAccessLost]);

  // Sync layout's activeSpaceId state from the URL (back/forward, deep links).
  // MUST use the state-only setter — calling the navigating setActiveSpaceId
  // here re-issues a router.replace mid-transition and races against the
  // in-flight nav from the sidebar click, wedging the router and starving
  // React's event loop until the chat sidebar stops responding to clicks.
  // Also when both say the same room: that is how the layout learns that the address has caught up with a press.
  useEffect(() => {
    if (urlSpaceId && spaces.some(s => s.id === urlSpaceId)) {
      syncActiveSpaceIdFromUrl(urlSpaceId);
    }
  }, [urlSpaceId, activeSpaceId, spaces, syncActiveSpaceIdFromUrl]);

  // The URL owns a deep-linked thread. A missing, empty or whitespace `thread`
  // closes the panel, so back/forward and channel-message links can never leave
  // a full-screen mobile panel covering the destination message.
  useEffect(() => {
    const previous = previousUrlThreadId.current;
    previousUrlThreadId.current = urlThreadId;
    if (urlThreadId) return;
    resolvedThreadId.current = null;
    // Arriving without a thread (a mount, or a link away from one) closes a
    // thread the layout still holds.
    if (previous !== null) setThreadMessage(null);
  }, [urlThreadId, setThreadMessage]);

  useEffect(() => {
    // Any other address, even the same link followed again later, may retry.
    if (failedSearch.current !== searchKey) failedSearch.current = null;
    if (!urlThreadId || (urlSpaceId && !spaces.some((space) => space.id === urlSpaceId))) return;
    if (threadMessage?.id === urlThreadId) {
      resolvedThreadId.current = urlThreadId;
      return;
    }
    // Closing the panel clears its state while the URL can still name the
    // thread for one navigation tick. Never resurrect a resolved thread; a new
    // deep link resets the marker in the effect above.
    if (resolvedThreadId.current === urlThreadId) return;
    if (failedSearch.current === searchKey) return;

    let cancelled = false;
    let settled = false;
    resolvedThreadId.current = urlThreadId;
    // A link that cannot open its thread (404, 500, network error, or a parent
    // from another space) closes whatever thread was open before it.
    const fail = () => {
      resolvedThreadId.current = null;
      failedSearch.current = searchKey;
      if (openThread.current && openThread.current.id !== urlThreadId) setThreadMessage(null);
    };
    async function loadThreadParent() {
      try {
        const res = await api.get(`/api/messages/${urlThreadId}/thread`);
        // A read cut off by a newer link must not touch the newer link's state.
        if (cancelled) return;
        if (!res.ok) return fail();
        const data = await res.json();
        if (cancelled) return;
        const parent = data.parent;
        // A link whose space is not the parent's own space never opens the thread.
        if (!parent || (urlSpaceId && parent.space_id && parent.space_id !== urlSpaceId)) return fail();
        if (parent.space_id && parent.space_id !== activeSpaceId && spaces.some(s => s.id === parent.space_id)) {
          syncActiveSpaceIdFromUrl(parent.space_id);
        }
        setThreadMessage(parent);
        settled = true;
      } catch {
        if (!cancelled) fail();
      }
    }
    void loadThreadParent();
    return () => {
      cancelled = true;
      // A read cut off by a re-run (an in-app link syncing the active space)
      // has not opened the thread yet, so the next run must read it again.
      if (!settled && resolvedThreadId.current === urlThreadId) resolvedThreadId.current = null;
    };
  }, [urlThreadId, urlSpaceId, searchKey, threadMessage?.id, activeSpaceId, spaces, syncActiveSpaceIdFromUrl, setThreadMessage]);

  const effectiveSpaceId = urlSpaceId || threadMessage?.space_id || activeSpaceId;
  // The room shown until now, whether or not the address named it, is left once another one, or another page, is open.
  useEffect(() => (effectiveSpaceId ? () => leavingRoom.end(effectiveSpaceId) : undefined), [effectiveSpaceId]);
  // The screen enters once per channel shown here (motion 170): a deep link, a reload, a preview or Back. A link that
  // names only a message has no channel yet (the lookup above replaces the URL with it), so it plays once, for that one.
  useAnnounceScreen(effectiveSpaceId && !(urlMessageId && !urlSpaceId) ? `/chat#${effectiveSpaceId}` : null);
  const activeSpace = spaces.find((s) => s.id === effectiveSpaceId);
  // A space named in the URL that is not in the joined list is shown read-only
  // (a public space may be read before joining). Wait for the joined list
  // first, so a joined space is not previewed while that list is loading.
  const [spacesSettled, setSpacesSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSpacesSettled(true), 1500);
    return () => clearTimeout(timer);
  }, []);
  const view = chatViewFor(urlSpaceId, spaces.map((space) => space.id), effectiveSpaceId ?? null);
  // Never show a thread under another space's reply box, nor a thread opened
  // under a different URL thread while the URL does not name it, even when
  // the URL names no thread: the panel would write that thread back into it.
  const openedUnderUrl = openedUnder.message === threadMessage ? openedUnder.urlThreadId : urlThreadId;
  const showThread = (!threadMessage?.space_id || threadMessage.space_id === effectiveSpaceId)
    && !(threadMessage && threadMessage.id !== urlThreadId && openedUnderUrl !== urlThreadId);

  // A space lost while open: never its old messages, composer or a preview.
  if (showsNoAccessNotice(urlSpaceId, accessLostSpaceId)) return <div className="flex h-full items-center justify-center px-4 text-center" role="status" data-testid="space-access-lost" style={{ color: 'var(--muted)' }}>
    {NO_ROOM_ACCESS_MESSAGE}
  </div>;

  // A room this person has just left, until the next one opens: nothing of it, and no preview is asked for.
  if (urlSpaceId && !activeSpace && leavingRoom.has(urlSpaceId)) return <div className="h-full" />;

  if (urlMessageId && !urlSpaceId) return <div className="flex h-full items-center justify-center" role="status" style={{ color: 'var(--muted)' }}>
    {messageLinkUnavailable ? 'This message is unavailable.' : 'Opening message…'}
  </div>;

  return (
    <div className="relative flex h-full">
      <div className="flex-1 min-w-0">
        {view === 'chat' && effectiveSpaceId && activeSpace ? (
          <SpaceChat
            spaceId={effectiveSpaceId}
            spaceName={activeSpace.name}
            spaceType={activeSpace.type}
            spaceTopic={activeSpace.topic}
            spaceDescription={activeSpace.description}
            highlightMessageId={sentTo.messageId || undefined}
            highlightIsReply={sentTo.isReply}
            highlightVisit={sentTo.visit}
            threadLies={threadLies}
            onNoteRoom={setNoteRoom}
            threadNoteEmployeeIds={threadNoteIds?.spaceId === effectiveSpaceId && threadNoteIds.threadId === threadMessage?.id
              ? threadNoteIds.noteEmployeeIds : undefined}
          />
        ) : view === 'preview' && urlSpaceId ? (
          <PublicSpacePreview key={urlSpaceId} spaceId={urlSpaceId} ready={spaces.length > 0 || spacesSettled}
            highlightMessageId={urlMessageId || undefined} initialThreadId={urlThreadId || undefined} />
        ) : (
          <div
            className="flex items-center justify-center h-full"
            style={{ color: 'var(--muted)' }}
          >
            Select a space to start chatting
          </div>
        )}
      </div>
      {/* The thread panel has a reply box, so it is only for a space the viewer has joined. */}
      {threadMessage && effectiveSpaceId && activeSpace && view === 'chat' && showThread && (
        <SidePanelPlace onLies={setThreadLies}>
          <ThreadPanel
            parentMessage={threadMessage}
            spaceId={effectiveSpaceId}
            spaceName={activeSpace.name}
            isDm={activeSpace.type === 'dm' || activeSpace.type === 'group_dm'}
            noteRoom={noteRoom?.spaceId === effectiveSpaceId ? noteRoom : null}
            onNoteIds={setThreadNoteIds}
            broadcasts={supportsChatBroadcasts(activeSpace.type)}
            highlightMessageId={isReply && urlThreadId === threadMessage.id && urlMessageId ? urlMessageId : undefined}
            onClose={() => setThreadMessage(null)}
          />
        </SidePanelPlace>
      )}
    </div>
  );
}
