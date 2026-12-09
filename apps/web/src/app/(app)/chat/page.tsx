'use client';

import { useEffect,useRef,useState } from 'react';
import { useRouter,useSearchParams } from 'next/navigation';
import { SpaceChat } from '@/components/space-chat';
import { ThreadPanel } from '@/components/thread-panel';
import { PublicSpacePreview } from '@/components/public-space-preview';
import { chatViewFor } from '@/lib/public-spaces';
import { NO_ROOM_ACCESS_MESSAGE, showsNoAccessNotice } from '@/lib/space-access';
import { threadParamId } from '@/components/message-link-navigation';
import { api, isSameWebSession } from '@/lib/api';
import { messageDeepLinkDestination } from '@/lib/message-deep-link';
import { useChatContext } from '@/lib/chat-context';

export default function ChatPage() {
  const searchParams = useSearchParams();
  const router=useRouter();
  const currentSearch=useRef(searchParams.toString());currentSearch.current=searchParams.toString();
  const { activeSpaceId, syncActiveSpaceIdFromUrl, spaces, threadMessage, setThreadMessage, accessLostSpaceId = null, clearAccessLost } = useChatContext();

  const urlSpaceId = searchParams.get('space');
  const urlMessageId = searchParams.get('message');
  // An empty or whitespace `thread` is the same as no thread at all.
  const urlThreadId = threadParamId(searchParams.get('thread'));
  const previousUrlThreadId = useRef(urlThreadId);
  const previousUrlSpaceId = useRef(urlSpaceId);
  const resolvedThreadId = useRef<string | null>(null);
  // The thread a link is still reading; the old panel stays hidden meanwhile.
  const [loadingThreadId, setLoadingThreadId] = useState<string | null>(null);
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
    const current = () => !controller.signal.aborted && currentSearch.current === search && isSameWebSession(token, api.getAccessToken());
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
  useEffect(() => {
    if (urlSpaceId && urlSpaceId !== activeSpaceId && spaces.some(s => s.id === urlSpaceId)) {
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
    if (previous) setThreadMessage(null);
  }, [urlThreadId, setThreadMessage]);

  useEffect(() => {
    if (!urlThreadId || (urlSpaceId && !spaces.some((space) => space.id === urlSpaceId))) return;
    if (threadMessage?.id === urlThreadId) {
      resolvedThreadId.current = urlThreadId;
      return;
    }
    // Closing the panel clears its state while the URL can still name the
    // thread for one navigation tick. Never resurrect a resolved thread; a new
    // deep link resets the marker in the effect above.
    if (resolvedThreadId.current === urlThreadId) return;

    let cancelled = false;
    let settled = false;
    resolvedThreadId.current = urlThreadId;
    setLoadingThreadId(urlThreadId);
    async function loadThreadParent() {
      const res = await api.get(`/api/messages/${urlThreadId}/thread`);
      // A read cut off by a newer link must not touch the newer link's marker.
      if (cancelled) return;
      try {
        if (!res.ok) {
          resolvedThreadId.current = null;
          return;
        }
        const data = await res.json();
        const parent = data.parent;
        if (!parent || cancelled) return;
        // A link whose space is not the parent's own space never opens the thread.
        if (urlSpaceId && parent.space_id && parent.space_id !== urlSpaceId) return;
        if (parent.space_id && parent.space_id !== activeSpaceId && spaces.some(s => s.id === parent.space_id)) {
          syncActiveSpaceIdFromUrl(parent.space_id);
        }
        setThreadMessage(parent);
        settled = true;
      } finally {
        if (!cancelled) setLoadingThreadId(null);
      }
    }
    loadThreadParent();
    return () => {
      cancelled = true;
      setLoadingThreadId(null);
      // A read cut off by a re-run (an in-app link syncing the active space)
      // has not opened the thread yet, so the next run must read it again.
      if (!settled && resolvedThreadId.current === urlThreadId) resolvedThreadId.current = null;
    };
  }, [urlThreadId, urlSpaceId, threadMessage?.id, activeSpaceId, spaces, syncActiveSpaceIdFromUrl, setThreadMessage]);

  const effectiveSpaceId = urlSpaceId || threadMessage?.space_id || activeSpaceId;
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
  // Never show a thread under another space's reply box, nor an old thread
  // while a link to a newer one is still loading.
  const showThread = (!threadMessage?.space_id || threadMessage.space_id === effectiveSpaceId)
    && !(loadingThreadId && loadingThreadId === urlThreadId && threadMessage?.id !== urlThreadId);

  // A space lost while open: never its old messages, composer or a preview.
  if (showsNoAccessNotice(urlSpaceId, accessLostSpaceId)) return <div className="flex h-full items-center justify-center px-4 text-center" role="status" data-testid="space-access-lost" style={{ color: 'var(--muted)' }}>
    {NO_ROOM_ACCESS_MESSAGE}
  </div>;

  if (urlMessageId && !urlSpaceId) return <div className="flex h-full items-center justify-center" role="status" style={{ color: 'var(--muted)' }}>
    {messageLinkUnavailable ? 'This message is unavailable.' : 'Opening message…'}
  </div>;

  return (
    <div className="flex h-full">
      <div className="flex-1 min-w-0">
        {view === 'chat' && effectiveSpaceId && activeSpace ? (
          <SpaceChat
            spaceId={effectiveSpaceId}
            spaceName={activeSpace.name}
            spaceType={activeSpace.type}
            spaceTopic={activeSpace.topic}
            spaceDescription={activeSpace.description}
            highlightMessageId={urlMessageId || undefined}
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
      {threadMessage && effectiveSpaceId && view === 'chat' && showThread && (
        <ThreadPanel
          parentMessage={threadMessage}
          spaceId={effectiveSpaceId}
          onClose={() => setThreadMessage(null)}
        />
      )}
    </div>
  );
}
