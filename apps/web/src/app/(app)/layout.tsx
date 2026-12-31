'use client';

import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useMailPresence } from '@/hooks/use-mail-presence';
import { signedInUserId, useAuth } from '@/lib/auth-context';
import { NO_STATUS, useOwnStatus, useOwnStatusEnd, type OwnStatus } from '@/hooks/use-own-status';
import { useLiveUnread, type ArrivedMessage } from '@/hooks/use-live-unread';

import { NotificationLevels } from '@/lib/notification-levels';
import { ChatContext, type OrgMember } from '@/lib/chat-context';
import { onConnectionReturn } from '@/lib/connection-return';
import { announceProjectsAgain } from '@/lib/project-changes';
import { readByTheFrame } from '@/lib/shared-lists';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';
import { AddressAppShell } from '@/components/address-app-shell';
import dynamic from 'next/dynamic';
import { Sidebar } from '@/components/sidebar';
const CommandPalette = dynamic(() => import('@/components/command-palette').then((m) => m.CommandPalette), { ssr: false });
const KeyboardShortcuts = dynamic(() => import('@/components/keyboard-shortcuts').then((m) => m.KeyboardShortcuts), { ssr: false });
import { AppHeader } from '@/components/app-header';
import { AppHeaderProvider, useAppHeaderContext } from '@/components/app-header-context';
import { ExperienceNavigationProvider } from '@/components/apps/experience-navigation-context';
import { api } from '@/lib/api';
import { signedOutDestination } from '@/lib/two-step';
import { rememberLinkAddress } from '@/lib/return-address';
import { getSocket } from '@/lib/socket';
import { onSlowWrite, onUncaughtUnsentWrite, SLOW_WRITE_MESSAGE, UNSENT_WRITE_MESSAGE } from '@/lib/unsent-write';
import { forgetBoards } from '@/lib/task-board-memory';
import { followSpaceSections } from '@/hooks/use-space-sections';
import { isSpaceSectionsKey, withChannelIn, type SpaceSection } from '@/lib/space-sections';
import { useRoomApprovalsInvalidation } from '@/hooks/use-room-pending-approvals-refresh';
import { canBrowsePublicSpaces, onMemberJoined, publicSpaceDetailsPath } from '@/lib/public-spaces';
import {
  addressAfterLeaving,
  dropActiveSpace,
  dropSpaceCount,
  dropSpaceFromList,
  dropSpaceThread,
  isSpaceCacheKey,
  isScopedSpaceListKey,
  leavingRoom,
  LostSpaceLedger,
  isSpaceOpen,
  readdReopen,
  mustLeaveLostSpace,
  onSpaceAccessLost,
} from '@/lib/space-access';
import { forgetRoomHistory, forgetUnlistedRooms } from '@/lib/room-history-cache';
import { draftSession } from '@/lib/composer-text';
import { roomLost, roomsListed } from '@/lib/room-outbox';
import useSWR, { mutate as swrMutate, SWRConfig } from 'swr';
import { applyPresenceSnapshot, applyPresenceUpdate } from '@/lib/presence-state';
import { ACTIVITY_EVENTS, CHAT_LIST_SHOWN_EVENT, CHAT_SHOWN_EVENT, createActivityFilter, createLiveReader, roomListShown, shownFor } from '@/lib/chat-read-while-open';
import { createDocumentAndOpen, openDirectMessage } from '@/lib/quick-actions';
import { leaveScreen, useGo } from '@/lib/use-leave-question';
import { isWindowOpen } from '@/lib/window-open';
import { DocumentHistoryStack, normalizeDocumentPath } from '@/lib/document-history-nav';
import { printCurrentDocument } from '@/lib/document-export';
import {
  isDocHistoryBackShortcut,
  isDocHistoryForwardShortcut,
  isEditableEventTarget,
  isNativeFormFieldTarget,
  isPrintShortcut,
  isShortcutsHelpShortcut,
  isToggleSidebarShortcut,
  TOGGLE_SIDEBAR_EVENT,
} from '@/lib/global-shortcuts';
import { useHuddle } from '@/hooks/use-huddle';
import { useAudioLevels } from '@/hooks/use-audio-levels';
import { callParts } from '@/lib/call-parts';
import { HuddleErrorToast, HuddleRingToast } from '@/components/huddle-ring-toast';
import { answerCallWorker } from '@/lib/call-ring';
import { HUDDLES_ENABLED } from '@/lib/feature-flags';
import { Logo } from '@/components/brand/logo';
import { IosInstallHint } from '@/components/ios-install-hint';
import { BottomNotices } from '@/components/bottom-notices';
import { dropCopyByHand } from '@/lib/copy-text';
import { NotificationToasts } from '@/components/notification-toasts';
import { isToastShown, Toasts, useToast, withdrawToast } from '@/components/toast';
import { PushOffNotice } from '@/components/push-off-notice';
import { LostChangesNotice } from '@/components/documents/lost-changes-notice';
import {
  addNotificationToast,
  dismissNotificationToast,
  EMPTY_NOTIFICATION_TOASTS,
  isDoNotDisturbStatus,
  notificationToastFor,
  rememberRecent,
  type NotificationToast,
} from '@/lib/notification-toast';
import { appPushAccount, appPushRings, keepAppPushCurrent } from '@/lib/deft-app';
import { ownRoomKey, rememberOwnRoom } from '@/lib/first-reads';
import { ShownReceipts } from '@/lib/shown-receipts';
import { PausedBannerHost } from '@/components/paused-banner';
import { OnboardingGate } from '@/lib/onboarding-gate';
import { ScreenEntranceContext, useAnnounceScreen, useScreenEntrance } from '@/lib/motion';

type Space = {
  id: string;
  name: string;
  type: string;
  description: string | null;
  topic: string | null;
  is_default: boolean;
  is_muted?: boolean;
};

function AppHeaderHost({ onMenuClick }: { onMenuClick?: () => void }) {
  const { pageContext } = useAppHeaderContext();
  return <AppHeader onMenuClick={onMenuClick} pageContext={pageContext} />;
}

const FRAME_LISTS = { use: [readByTheFrame], focusThrottleInterval: 30_000 };
const EMPTY_MEMBERS: OrgMember[] = [];

/**
 * The frame holds a lot of whoever is signed in: rooms, an open thread, counts, who is online, a call and what rings, all
 * heard over their connection. Another tab can sign in the next one while this frame stands, so a frame goes with the
 * session it was for, also for a late answer. The next one waits for its session as the first did, already connected; a
 * renewal is no new session.
 */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { sessionCacheScope } = useAuth();
  const [frame, setFrame] = useState({ of: sessionCacheScope, turn: 0 });
  if (sessionCacheScope !== frame.of) setFrame({ of: sessionCacheScope, turn: frame.of ? frame.turn + 1 : frame.turn });
  return <AppFrame key={frame.turn}>{children}</AppFrame>;
}

function AppFrame({ children }: { children: React.ReactNode }) {
  const { user, org, loading, paused, mail, sessionCacheScope, updateOrg } = useAuth();
  useMailPresence(Boolean(mail) && !paused);
  const { confirmStatus } = useOwnStatus();
  const docHistoryRef = useRef<DocumentHistoryStack>(new DocumentHistoryStack());
  const router = useRouter();
  const go = useGo();
  const pathname = usePathname();
  const notificationLevels = useMemo(() => new NotificationLevels(), [sessionCacheScope, user?.id]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [activeSpaceId, setActiveSpaceId] = useState<string | null>(null);
  // A space this person lost while it was open; the chat page says so (W2-LIFE-003).
  const [accessLostSpaceId, setAccessLostSpaceId] = useState<string | null>(null);
  const [presence, setPresence] = useState<Map<string, 'online' | 'idle' | 'offline'>>(new Map());
  const [threadMessage, setThreadMessage] = useState<{
    id: string;
    content: string;
    space_id?: string;
    user_id: string;
    user_name: string;
    user_avatar: string | null;
    is_deleted: boolean;
    edited_at: string | null;
    created_at: string;
    reactions?: { emoji: string; count: number; users: string[] }[];
    file_ids?: string[];
  } | null>(null);
  const [unreadCounts, setUnreadCounts] = useState<Map<string, number>>(new Map());
  // Whether unreadCounts holds the server's answer yet: an empty map before that is not "nothing unread" (Home, Q18).
  const [unreadCountsLoaded, setUnreadCountsLoaded] = useState(false);
  const [mentionCounts, setMentionCounts] = useState<Map<string, number>>(new Map());
  // After a lost connection they are read again below (onConnectionReturn), the one way.
  const { data: members, mutate: refreshOrgMembers, isValidating: loadingMembers, error: membersError } =
    useSWR<OrgMember[]>(membersKey(user ? sessionCacheScope : null), fetchScopedJson, { revalidateOnFocus: false, revalidateOnReconnect: false });
  const orgMembers = members ?? EMPTY_MEMBERS;
  const showMemberStatus = useCallback((id: string, { status_emoji, status_text }: OwnStatus) => {
    void refreshOrgMembers(prev => prev?.map(m => m.id === id ? { ...m, status_emoji, status_text } : m), { revalidate: members => !members });
  }, [refreshOrgMembers]);
  useOwnStatusEnd(() => { if (user) showMemberStatus(user.id, NO_STATUS); });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const pendingChord = useRef<string | null>(null);
  const chordTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const unreadMutationVersions = useRef<Map<string, number>>(new Map());
  const pendingReadRequests = useRef<Map<string, number>>(new Map());
  const spacesLoadGeneration = useRef(0);
  // Read by the realtime handlers below without re-subscribing on every change.
  const spacesRef = useRef<Space[]>([]);
  spacesRef.current = spaces;
  const activeSpaceIdRef = useRef<string | null>(null);
  activeSpaceIdRef.current = activeSpaceId;
  const pathnameRef = useRef(pathname);
  // Written when the page change is on screen: React can render the next page long before it shows it.
  useLayoutEffect(() => { pathnameRef.current = pathname; }, [pathname]);
  // Seen only when the address and the page on screen both say chat: on a browser Back the address goes first. A message
  // counted in between is cleared when its room opens.
  const roomOnScreen = useCallback((spaceId: string) => spaceId === activeSpaceIdRef.current
    && window.location.pathname.startsWith('/chat') && pathnameRef.current.startsWith('/chat'), []);
  const liveUnread = useLiveUnread({
    onScreen: roomOnScreen,
    spaces: spacesRef, versions: unreadMutationVersions, unread: unreadCounts, mentions: mentionCounts, setUnread: setUnreadCounts, setMentions: setMentionCounts,
  });
  // A new screen fades in with a small rise (motion 170): another place, or another channel; never on a re-render. The
  // chat page announces the channel it shows (its URL first), so a channel plays once, when its own messages are there.
  const screenRef = useRef<HTMLDivElement>(null);
  const screenEntrance = useScreenEntrance(screenRef);
  useAnnounceScreen(pathname.startsWith('/chat') ? null : pathname, screenEntrance);
  // In-app pop-ups for arriving notifications (lib/notification-toast.ts, 169).
  const [notificationToasts, setNotificationToasts] = useState(EMPTY_NOTIFICATION_TOASTS);
  const ownMessageIds = useRef<Set<string>>(new Set());
  // Top-level messages from others as they arrived: a plain mention in the room on screen does not pop up.
  const topLevelMessageIds = useRef<Set<string>>(new Set());
  // Notifications already shown here: the same event again (a reconnect) does not bring a closed card back.
  const toastedIds = useRef<Set<string>>(new Set());
  const shownReceipts = useMemo(() => new ShownReceipts(), []);
  // A page that is hidden or closed sends what waits at once. When another person signs in it is forgotten (flush).
  useEffect(() => {
    const leave = () => shownReceipts.flush();
    const onVisibility = () => { if (document.visibilityState === 'hidden') leave(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [shownReceipts, user?.id]);
  const doNotDisturbRef = useRef(false);
  useEffect(() => { doNotDisturbRef.current = isDoNotDisturbStatus(user?.status_text); }, [user?.status_text]);
  useEffect(() => {
    setNotificationToasts(EMPTY_NOTIFICATION_TOASTS);
    ownMessageIds.current.clear();
    topLevelMessageIds.current.clear();
    toastedIds.current.clear();
  }, [user?.id]);
  const dismissNotificationToastById = useCallback((id: string) => {
    setNotificationToasts((stack) => dismissNotificationToast(stack, id));
  }, []);
  const openNotificationToast = useCallback((card: NotificationToast) => {
    setNotificationToasts((stack) => dismissNotificationToast(stack, card.id));
    go(card.href);
  }, [go]);
  const dismissAllNotificationToasts = useCallback(() => {
    setNotificationToasts(EMPTY_NOTIFICATION_TOASTS);
  }, []);
  const openMoreNotificationToasts = useCallback(() => {
    setNotificationToasts(EMPTY_NOTIFICATION_TOASTS);
    go('/inbox');
  }, [go]);
  const accessLostSpaceIdRef = useRef<string | null>(null);
  accessLostSpaceIdRef.current = accessLostSpaceId;
  // Spaces this screen lost, so an older list read cannot bring one back (W2-LIFE-003).
  const lostSpaces = useRef(new LostSpaceLedger());
  // The room this screen left, re-added since: reopened once any list read shows it.
  const reopenAfterReadd = useRef<string | null>(null);
  // Preserve hook ordering while keeping disabled builds free of huddle socket work.
  const huddleState = useHuddle(HUDDLES_ENABLED, user?.id ?? null);
  useEffect(answerCallWorker, []);
  const showToast = useToast();
  // A change that did not reach the server never passes in silence, on any screen.
  useEffect(() => onUncaughtUnsentWrite(window, () => showToast({ message: UNSENT_WRITE_MESSAGE, tone: 'error', once: 'unsent-write' }), { shown: () => isToastShown('unsent-write'), over: () => withdrawToast('unsent-write') }), [showToast]);
  // Nor one that has no answer yet: said until it comes.
  useEffect(() => onSlowWrite((waits) => { if (waits) showToast({ message: SLOW_WRITE_MESSAGE, tone: 'error', once: 'slow-write' }); else withdrawToast('slow-write'); }), [showToast]);
  const huddleStreams = huddleState.getStreams();
  const speakingMap = useAudioLevels(huddleStreams.localStream, user?.id || null, huddleStreams.peers);

  useEffect(() => {
    if (!loading && !user) {
      // Mid-setup (a recovery-code sign-in, or an owner or admin who must
      // enrol): back to setup. A dead token there offers sign-in.
      const destination = signedOutDestination();
      // An unfinished setup already knows where it ends.
      if (destination === '/login') rememberLinkAddress(signedInUserId());
      router.push(destination);
    }
  }, [user, loading, router]);

  // Remembers a finished onboarding per account, so navigating does not ask
  // again (lib/onboarding-gate.ts, 164 SPEED-007).
  const onboardingGate = useRef<OnboardingGate | null>(null);
  onboardingGate.current ??= new OnboardingGate();
  const onboardingAccount = user ? `${user.id}:${org?.id ?? ''}` : null;
  useEffect(() => {
    onboardingGate.current?.setAccount(onboardingAccount);
  }, [onboardingAccount]);

  // In the phone app: the server hears when this phone's push address changes (lib/deft-app.ts).
  const pushAccount = appPushAccount(user, org);
  useEffect(() => keepAppPushCurrent(pushAccount), [pushAccount]);
  const phoneRings = useCallback(() => appPushRings(pushAccount), [pushAccount]);

  // Redirect users with incomplete onboarding to /welcome. Owners who
  // bootstrap a workspace go through /setup; everyone else (invited members)
  // flows through /welcome. Skip if we're already there to avoid loops.
  useEffect(() => {
    if (!user || !onboardingAccount) return;
    // Paused: onboarding cannot be saved, so /welcome would loop back here,
    // and it has no paused banner. Stay in the shell, which explains it.
    if (paused) return;
    const role = (user as { role?: string }).role;
    if (role === 'owner') return; // owners use /setup, not /welcome
    if (pathname === '/welcome' || pathname === '/setup') return;
    onboardingGate.current?.needsWelcome(onboardingAccount, () => api.get('/api/auth/onboarding')).then((needsWelcome) => {
      if (needsWelcome) router.replace('/welcome');
    }).catch(() => {});
  }, [user, onboardingAccount, paused, pathname, router]);

  // Auto-detect and save timezone if not set or still default 'UTC'
  useEffect(() => {
    if (!user) return;
    const tz = (user as { timezone?: string | null }).timezone;
    if (!tz || tz === 'UTC') {
      const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (detected && detected !== 'UTC') {
        api.patch('/api/auth/me', { timezone: detected }).catch(() => {});
        // Also update the time utility immediately
        import('@/lib/time').then(({ setUserTimezone }) => setUserTimezone(detected));
      }
    }
  }, [user]);

  // Resolves to the spaces it loaded (and stored), or null when it did not.
  const loadSpaces = useCallback(() => liveUnread.track(async (): Promise<Space[] | null> => {
    if (!user) return null;
    const loadGeneration = ++spacesLoadGeneration.current;
    const session = draftSession();
    // Another tab can end the session while an answer is on its way. The list is nobody's then.
    const over = () => session !== draftSession();
    const current = () => loadGeneration === spacesLoadGeneration.current && !over();
    const acceptLevels = notificationLevels.beginRead();
    const lossMark = lostSpaces.current.mark();
    const unreadVersionsAtStart = new Map(unreadMutationVersions.current);
    const pendingReadsAtStart = new Map(pendingReadRequests.current);
    const ownRoom = ownRoomKey();
    const spacesPromise = api.get('/api/spaces');
    const unreadPromise = api.get('/api/spaces/unread');
    const res = await spacesPromise;
    if (!res.ok || !current()) {
      void unreadPromise.catch(() => undefined);
      return null;
    }
    const rows = await res.json();
    if (!current()) {
      void unreadPromise.catch(() => undefined);
      return null;
    }
    const loadedSpaces = lostSpaces.current.filterRead<Space>(rows, lossMark);

    const loadedSpaceIds = new Set(loadedSpaces.map((space) => space.id));
    acceptLevels();
    forgetUnlistedRooms(loadedSpaceIds);
    roomsListed(loadedSpaceIds);
    setSpaces(loadedSpaces);
    // The room that opens when nothing says which. The next visit reads its messages ahead (lib/first-reads.ts).
    const opens = loadedSpaces.find((space) => space.is_default)?.id || loadedSpaces[0]?.id || null;
    rememberOwnRoom(ownRoom, opens);
    setActiveSpaceId((prev) => (prev && loadedSpaceIds.has(prev) ? prev : opens));
    setUnreadCounts((previous) => new Map(
      [...previous].filter(([spaceId]) => loadedSpaceIds.has(spaceId)),
    ));
    setMentionCounts((previous) => new Map(
      [...previous].filter(([spaceId]) => loadedSpaceIds.has(spaceId)),
    ));

    // Await initial unread counts started alongside /api/spaces
    const unreadRes = await unreadPromise;
    if (unreadRes.ok && current()) {
      const counts: { space_id: string; unread: number }[] = await unreadRes.json();
      if (!current()) return over() ? null : loadedSpaces;
      const serverCounts = new Map(counts.map((count) => [count.space_id, count.unread]));
      setUnreadCounts((previous) => {
        const next = new Map<string, number>();
        for (const space of loadedSpaces) {
          const versionAtStart = unreadVersionsAtStart.get(space.id) ?? 0;
          const currentVersion = unreadMutationVersions.current.get(space.id) ?? 0;
          if (versionAtStart !== currentVersion || pendingReadsAtStart.has(space.id) || roomListShown(space.id)) {
            const currentUnread = previous.get(space.id) ?? 0;
            if (currentUnread > 0) next.set(space.id, currentUnread);
            continue;
          }

          const unread = serverCounts.get(space.id) ?? 0;
          if (unread > 0) next.set(space.id, unread);
          else next.delete(space.id);
        }
        return next;
      });
      setUnreadCountsLoaded(true);
    }
    return over() ? null : loadedSpaces;
  }), [user, notificationLevels, liveUnread]);

  useEffect(() => {
    // Without a connection: read again once it is back.
    void loadSpaces().catch(() => undefined);
  }, [loadSpaces]);

  const markSpaceRead = useCallback(
    // `through`: the newest message the person's screen showed; the server reads up to it and no further.
    async (spaceId: string, through?: string): Promise<string | null> => {
      const mutationVersion = (unreadMutationVersions.current.get(spaceId) ?? 0) + 1;
      unreadMutationVersions.current.set(spaceId, mutationVersion);
      pendingReadRequests.current.set(spaceId, mutationVersion);
      setUnreadCounts((prev) => {
        const next = new Map(prev);
        next.delete(spaceId);
        return next;
      });
      setMentionCounts((prev) => {
        const next = new Map(prev);
        next.delete(spaceId);
        return next;
      });
      let shouldReload = false;
      try {
        const response = await api.post(`/api/spaces/${spaceId}/read`, through === undefined ? undefined : { through });
        shouldReload = !response.ok;
        const body = response.ok && through === undefined ? await response.json().catch(() => null) : null;
        return typeof body?.read_before === 'string' ? body.read_before : null;
      } catch {
        shouldReload = true;
        return null;
      } finally {
        if (pendingReadRequests.current.get(spaceId) === mutationVersion) {
          pendingReadRequests.current.delete(spaceId);
        }
        if (shouldReload) void loadSpaces();
      }
    },
    [loadSpaces]
  );

  const refreshSpaces = useCallback(() => {
    return loadSpaces();
  }, [loadSpaces]);

  // Q06: an approval event or decision reaches every room this tab has read, not only the one on screen.
  useRoomApprovalsInvalidation(user?.id);

  // Each page change gives the shared connection the current sign-in, and starts it again if it had given up.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (token) getSocket(token);
  }, [user?.id, pathname]);

  // Socket: presence, notifications, unread. The listeners stay up over page changes: they read the page when an event arrives.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);

    // Initial presence snapshot from server
    const handlePresenceInit = (list: { user_id: string; status: 'online' | 'idle' }[]) => {
      setPresence((prev) => applyPresenceSnapshot(prev, Array.isArray(list) ? list : [], user?.id));
    };

    // Live presence updates
    const handlePresence = (data: { user_id: string; status: 'online' | 'idle' | 'offline' }) => {
      setPresence((prev) => applyPresenceUpdate(prev, data));
    };

    const handleNewMessage = (data: ArrivedMessage) => {
      if (!data.space_id) return;
      if (data.user_id === user?.id) {
        rememberRecent(ownMessageIds.current, data.id);
        return;
      }
      if (data.parent_id) return; // thread replies don't count as unread for the space
      // Sent before its notifications (api routes/messages.ts), so the pop-up for it can tell it is on screen.
      rememberRecent(topLevelMessageIds.current, data.id);
      liveUnread.arrived(data, roomOnScreen(data.space_id));
    };

    socket.on('presence:init', handlePresenceInit);
    socket.on('presence:update', handlePresence);
    // A notification arriving while Deft is open pops up (lib/notification-toast.ts decides which).
    const handleNotification = (notification: unknown) => {
      const room = activeSpaceIdRef.current;
      const openRoomId = room && window.location.pathname.startsWith('/chat') && roomListShown(room) ? room : null;
      const toast = notificationToastFor(notification, {
        userId: user?.id,
        doNotDisturb: doNotDisturbRef.current,
        ownMessageIds: ownMessageIds.current,
        topLevelMessageIds: topLevelMessageIds.current,
        visible: document.visibilityState === 'visible',
        openRoomId,
      });
      if (!toast || toastedIds.current.has(toast.id)) return;
      rememberRecent(toastedIds.current, toast.id);
      setNotificationToasts((stack) => addNotificationToast(stack, toast));
      // Seen in a tab the person is at: its browser alert, still waiting, is not sent as well (api lib/web-push.ts shownInApp).
      if (document.visibilityState === 'visible' && document.hasFocus()) {
        shownReceipts.add(toast.id);
      }
    };
    socket.on('notification:new', handleNotification);
    socket.on('message:new', handleNewMessage);
    const stopSignals = liveUnread.listen(socket, handleNewMessage);

    // Update org members when someone changes their status
    const handleStatusChanged = (data: { user_id: string; status_emoji: string | null; status_text: string | null; status_expires_at?: string | null }) => {
      // Do Not Disturb set in another tab, or with /dnd, holds pop-ups here at once.
      // The side menu and the phone's bar follow too.
      if (data.user_id === user?.id) {
        doNotDisturbRef.current = isDoNotDisturbStatus(data.status_text);
        confirmStatus({ status_emoji: data.status_emoji, status_text: data.status_text, status_expires_at: data.status_expires_at });
      }
      showMemberStatus(data.user_id, data);
    };
    socket.on('user:status_changed', handleStatusChanged);
    // A new workspace name or logo (Settings, Workspace) shows for everybody at once.
    socket.on('workspace:updated', updateOrg);

    // Activity within the same second shares one five-minute timer.
    let idleTimer: ReturnType<typeof setTimeout>;
    let lastReset = -Infinity;
    let isIdle = false;

    const resetIdleTimer = () => {
      const now = performance.now();
      if (!isIdle && now - lastReset < 1000) return;
      lastReset = now;
      if (isIdle) {
        isIdle = false;
        socket.emit('presence:active');
      }
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        isIdle = true;
        socket.emit('presence:idle');
      }, 5 * 60 * 1000);
    };

    window.addEventListener('mousemove', resetIdleTimer, { passive: true });
    window.addEventListener('keydown', resetIdleTimer);
    window.addEventListener('click', resetIdleTimer);
    resetIdleTimer();

    return () => {
      socket.off('presence:init', handlePresenceInit);
      socket.off('presence:update', handlePresence);
      socket.off('notification:new', handleNotification);
      socket.off('message:new', handleNewMessage);
      stopSignals();
      socket.off('user:status_changed', handleStatusChanged);
      socket.off('workspace:updated', updateOrg);
      clearTimeout(idleTimer);
      window.removeEventListener('mousemove', resetIdleTimer);
      window.removeEventListener('keydown', resetIdleTimer);
      window.removeEventListener('click', resetIdleTimer);
    };
  }, [user?.id, confirmStatus, showMemberStatus, liveUnread, roomOnScreen, shownReceipts]);

  // The chat open on screen is read as messages arrive while the person is
  // at it (visible, focused, touched within a minute), so a delayed phone
  // alert for one of them is not sent as well (lib/chat-read-while-open.ts).
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !user?.id) return;
    const socket = getSocket(token);
    // The room being visited, and the chat really on screen: that room while
    // its message list is shown (not its Docs tab, not a view without the room).
    const roomOnPage = () => (window.location.pathname.startsWith('/chat') ? activeSpaceIdRef.current : null);
    const openChat = () => {
      const spaceId = roomOnPage();
      return spaceId && roomListShown(spaceId) ? spaceId : null;
    };
    const reader = createLiveReader((spaceId, through) => { void markSpaceRead(spaceId, through); }, () => document, openChat);
    // Arrivals in the visited room are kept even while its list is hidden, and read once it is shown.
    const onMessage = (data: { id?: string; space_id?: string; user_id?: string; parent_id?: string | null; created_at?: string }) => {
      if (!data.id || !data.space_id || data.user_id === user.id || data.parent_id) return;
      if (data.space_id === roomOnPage()) reader.arrived(data.space_id, data.id, data.created_at);
    };
    const onShown = (event: Event) => {
      const shown = shownFor(event, 'room');
      if (shown && shown.key === roomOnPage()) reader.arrived(shown.key, shown.messageId, shown.createdAt);
    };
    const onReturn = () => reader.returned();
    const personActed = createActivityFilter();
    const onActivity = (event: Event) => { if (personActed(event as PointerEvent)) reader.interacted(); };
    socket.on('message:new', onMessage);
    window.addEventListener(CHAT_SHOWN_EVENT, onShown);
    window.addEventListener(CHAT_LIST_SHOWN_EVENT, onReturn);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    for (const event of ACTIVITY_EVENTS) window.addEventListener(event, onActivity, { capture: true, passive: true });
    return () => {
      socket.off('message:new', onMessage);
      window.removeEventListener(CHAT_SHOWN_EVENT, onShown);
      window.removeEventListener(CHAT_LIST_SHOWN_EVENT, onReturn);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, onActivity, { capture: true });
      reader.dispose();
    };
  }, [user?.id, markSpaceRead]);

  // The connection is back after a loss. The rooms are read again by liveUnread; the members here, and the
  // projects by whoever shows them.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !user?.id) return;
    return onConnectionReturn(getSocket(token), () => {
      void refreshOrgMembers().catch(() => undefined);
      announceProjectsAgain();
    });
  }, [user?.id, refreshOrgMembers]);

  // Their channel sections, changed on another page or device.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (token && user?.id) return followSpaceSections(getSocket(token));
  }, [user?.id]);

  // This person joined a space, or was added (back) to one, from another tab,
  // device or person: show it here too. A room this screen just left because
  // access was lost opens again (W2-LIFE-003).
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !user?.id) return;
    return onMemberJoined(getSocket(token), (event) => event.user_id === user.id, (event) => {
      lostSpaces.current.regain(event.space_id);
      leavingRoom.end(event.space_id);
      if (accessLostSpaceIdRef.current === event.space_id) reopenAfterReadd.current = event.space_id;
      // Whichever list read brings the room back (this one, or a later one
      // that supersedes it) triggers the reopen in the effect below.
      void loadSpaces().catch(() => undefined);
      void swrMutate(isSpaceSectionsKey).catch(() => undefined);
    });
  }, [user?.id, loadSpaces]);

  // The room of the notice opens again as soon as a list has it, also when no
  // event said so (the connection is cut while a role changes).
  useEffect(() => {
    const spaceId = reopenAfterReadd.current ?? accessLostSpaceIdRef.current;
    const decision = readdReopen(spaceId, spaces.map((space) => space.id), accessLostSpaceIdRef.current);
    if (!spaceId || decision === 'none' || decision === 'wait') return;
    reopenAfterReadd.current = null;
    if (decision !== 'reopen') return;
    setAccessLostSpaceId(null);
    const { pathname: path, search } = window.location;
    if (path.startsWith('/chat') && !new URLSearchParams(search).get('space')) {
      router.replace(`/chat?space=${encodeURIComponent(spaceId)}`);
    }
  }, [spaces, router]);

  // W2-LIFE-003: this person lost a space (removed, left it elsewhere, or it
  // was archived). Drop it from every list and cache at once; when it is open,
  // leave it with a plain notice instead of its old messages and composer.
  const userRole = (user as { role?: string } | null)?.role;
  // Another role sees other tasks. The server cuts the connection when it changes one, before this page hears which.
  const boardsRole = useRef(userRole);
  useEffect(() => {
    if (userRole && boardsRole.current && userRole !== boardsRole.current) forgetBoards();
    boardsRole.current = userRole ?? boardsRole.current;
  }, [userRole]);
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !user?.id) return;
    const socket = getSocket(token);
    const onCut = (why: unknown) => { if (why === 'io server disconnect') forgetBoards(); };
    socket.on('disconnect', onCut);
    return () => { socket.off('disconnect', onCut); };
  }, [user?.id]);
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !user?.id) return;
    return onSpaceAccessLost(getSocket(token), (spaceId, reason) => {
      const lost = spacesRef.current.find((space) => space.id === spaceId);
      const open = isSpaceOpen(window.location.pathname, window.location.search, activeSpaceIdRef.current, spaceId);
      const wasActive = open || activeSpaceIdRef.current === spaceId;
      // Recorded first, so no list read already in flight can bring it back.
      lostSpaces.current.lose(spaceId);
      forgetRoomHistory(spaceId);
      roomLost(spaceId);
      // A guest sees a project through its space.
      if (reason === 'removed') forgetBoards();
      if (reopenAfterReadd.current === spaceId) reopenAfterReadd.current = null;
      // An archive is announced to the whole workspace; most people never had
      // the room, and the record above is all they need. An access-lost event
      // is always this person's own and is handled in full.
      if (reason === 'archived' && !lost && !open) return;
      setSpaces((previous) => dropSpaceFromList(previous, spaceId));
      setActiveSpaceId((previous) => dropActiveSpace(previous, spaceId));
      setUnreadCounts((previous) => dropSpaceCount(previous, spaceId));
      setMentionCounts((previous) => dropSpaceCount(previous, spaceId));
      setThreadMessage((previous) => dropSpaceThread(previous, spaceId, wasActive));
      void swrMutate((key) => isSpaceCacheKey(key, spaceId), undefined, { revalidate: false }).catch(() => undefined);
      // The scoped chat lists (the Inbox's chat names, B4) drop it too, then
      // read again; their reads filter through the record above.
      void swrMutate(isScopedSpaceListKey, (current: unknown) => (Array.isArray(current) ? dropSpaceFromList(current, spaceId) : current))
        .catch(() => undefined);
      void swrMutate(isSpaceSectionsKey, (current: SpaceSection[] | undefined) => current && withChannelIn(current, spaceId, null)).catch(() => undefined);
      const leave = () => {
        dropCopyByHand();
        setAccessLostSpaceId(spaceId);
        router.replace('/chat');
      };
      if (open && leavingRoom.has(spaceId)) {
        dropCopyByHand();
        router.replace(addressAfterLeaving(spacesRef.current, spaceId));
      }
      else if (open && mustLeaveLostSpace(reason, lost, canBrowsePublicSpaces(userRole))) leave();
      // Made a guest, they lost the public room too, and this page may still hold their old role: the server says.
      else if (open) void api.get(publicSpaceDetailsPath(spaceId)).then((res) => {
        if ((res.status !== 403 && res.status !== 404) || !lostSpaces.current.isLost(spaceId)) return;
        const { pathname: path, search } = window.location;
        const named = new URLSearchParams(search).get('space');
        if (path.startsWith('/chat') && (named ? named === spaceId : !activeSpaceIdRef.current)) leave();
      }).catch(() => undefined);
      // Also supersedes a list read that started before the loss.
      void loadSpaces();
    });
  }, [user?.id, userRole, loadSpaces, router]);

  const clearAccessLost = useCallback(() => setAccessLostSpaceId(null), []);
  // The notice belongs to the chat screen it replaced; elsewhere it is forgotten.
  useEffect(() => {
    if (!pathname.startsWith('/chat')) setAccessLostSpaceId(null);
  }, [pathname]);

  // Visited-documents stack for Cmd/Ctrl+[ and Cmd/Ctrl+]; reset whenever the signed-in session changes (rule C4).
  const lastHistoryScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const scopeKey = sessionCacheScope ?? null;
    if (lastHistoryScopeRef.current !== scopeKey) {
      docHistoryRef.current.reset();
      lastHistoryScopeRef.current = scopeKey;
    }
    if (scopeKey) docHistoryRef.current.visit(pathname);
  }, [sessionCacheScope, pathname]);

  // Global keyboard shortcuts: Cmd/Ctrl+\ sidebar, Cmd/Ctrl+Shift+P print, Cmd/Ctrl+[/] doc history,
  // Shift+? for help, G then X for navigation, Shift+Esc mark all read.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;

      // Shortcuts that work even while focused inside the document editor or inputs.
      if (isToggleSidebarShortcut(e)) {
        e.preventDefault();
        document.dispatchEvent(new CustomEvent(TOGGLE_SIDEBAR_EVENT));
        return;
      }

      if (!isNativeFormFieldTarget(e.target) && isPrintShortcut(e)) {
        // Sheets share /d/ with documents, but only documents render the printable main area.
        if (!document.querySelector('[data-print-main]')) return;
        e.preventDefault();
        void printCurrentDocument();
        return;
      }

      if (normalizeDocumentPath(pathname) !== null) {
        if (isDocHistoryBackShortcut(e)) {
          e.preventDefault();
          const prev = docHistoryRef.current.back();
          if (prev) router.push(prev);
          return;
        }
        if (isDocHistoryForwardShortcut(e)) {
          e.preventDefault();
          const next = docHistoryRef.current.forward();
          if (next) router.push(next);
          return;
        }
      }

      // Don't trigger non-modifier / chord shortcuts inside inputs or editable documents.
      if (isEditableEventTarget(e.target)) return;

      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        if (!isWindowOpen()) go('/settings');
        return;
      }

      if (e.key === 'Escape' && e.shiftKey) {
        e.preventDefault();
        // Mark all notifications as read
        void api.post('/api/notifications/read-all').catch(() => {});
        // Use the same optimistic mutation/version tracking as a single-space
        // read so an older unread refresh cannot repopulate cleared badges.
        void Promise.allSettled(spaces.map((space) => markSpaceRead(space.id)));
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        e.preventDefault();
        if (activeSpaceId && pathname.startsWith('/chat')) {
          markSpaceRead(activeSpaceId);
        }
        return;
      }

      if (isShortcutsHelpShortcut(e)) {
        e.preventDefault();
        setShowShortcuts((open) => !open);
        return;
      }

      // Chord handling
      if (pendingChord.current) {
        const chord = pendingChord.current;
        pendingChord.current = null;
        clearTimeout(chordTimer.current);

        if (chord === 'g' && !isWindowOpen()) {
          const secondKey = e.key.toLowerCase();
          if (['d', 'c', 't', 'a', 's', 'n', 'l', 'k', 'r'].includes(secondKey)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            switch (secondKey) {
              case 'd': go('/dashboard'); break;
              case 'c': go('/chat'); break;
              case 't': go('/tasks'); break;
              case 'a': go('/inbox?tab=approvals'); break;
              case 's': go('/settings'); break;
              case 'n':
                leaveScreen(() => {
                  void createDocumentAndOpen(api, router).then((outcome) => { if (!outcome.ok) showToast({ message: outcome.message, tone: 'error' }); });
                });
                break;
              case 'l': go('/calendar'); break;
              case 'k': go('/knowledge'); break;
              case 'r': go('/reminders'); break;
            }
          }
        }
        return;
      }

      if (e.key === 'g' && !isWindowOpen()) {
        pendingChord.current = 'g';
        chordTimer.current = setTimeout(() => { pendingChord.current = null; }, 1500);
        return;
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [router, go, activeSpaceId, pathname, spaces, markSpaceRead, showToast]);

  // Tracks the space id we just clicked. The URL update from router.replace
  // commits one render after our setState, so during that gap chat/page's
  // URL→state sync would call back into the state setter with the STALE
  // urlSpaceId, causing the sidebar highlight to flash old→new→old→new. We
  // gate syncActiveSpaceIdFromUrl on this ref to ignore intermediate URL
  // states until the URL catches up to our intended target.
  const pendingSpaceIdRef = useRef<string | null>(null);
  // Back and Forward end it too: from there on the address says which room is open.
  useEffect(() => {
    const onTraverse = () => { pendingSpaceIdRef.current = null; };
    window.addEventListener('popstate', onTraverse);
    return () => window.removeEventListener('popstate', onTraverse);
  }, []);

  const showSpace = useCallback(
    (id: string, options?: { navigate?: boolean }) => {
      // An address that names this room already does not change, so there is nothing to wait for.
      pendingSpaceIdRef.current = isSpaceOpen(window.location.pathname, window.location.search, null, id) ? null : id;
      setActiveSpaceId(id);
      setAccessLostSpaceId(null);
      setThreadMessage(null);
      if (options?.navigate === false) return;
      if (pathname.startsWith('/chat')) {
        // Preserve existing query params (e.g. ?thread=) but update ?space=
        const params = new URLSearchParams(window.location.search);
        params.set('space', id);
        router.replace(`/chat?${params.toString()}`);
      } else {
        router.push(`/chat?space=${id}`);
      }
    },
    [pathname, router],
  );
  const handleSelectSpace = useCallback((id: string) => { leaveScreen(() => showSpace(id)); }, [showSpace]);

  const handleSidebarSelectSpace = useCallback(
    (id: string) => {
      showSpace(id, { navigate: false });
    },
    [showSpace],
  );

  const syncActiveSpaceIdFromUrl = useCallback((urlId: string) => {
    if (pendingSpaceIdRef.current !== null) {
      // URL has caught up to our pending click — clear the gate, the URL is
      // already the source of truth from here on.
      if (pendingSpaceIdRef.current === urlId) {
        pendingSpaceIdRef.current = null;
      }
      // Either way, don't override the just-set state with an in-flight
      // intermediate URL value.
      return;
    }
    setActiveSpaceId(urlId);
  }, []);

  const openDmWith = useCallback(
    async (memberId: string, memberName?: string): Promise<boolean> => {
      if (!user) return false;
      return openDirectMessage({
        api,
        currentUserName: user.name,
        memberId,
        memberName,
        cachedMembers: orgMembers,
        reloadSpaces: loadSpaces,
        selectSpace: handleSelectSpace,
      });
    },
    [orgMembers, user, loadSpaces, handleSelectSpace],
  );

  const orgMembersLoaded = Array.isArray(members) && !loadingMembers && !membersError;
  const huddleSpaceId = huddleState.active ? huddleState.spaceId : null;
  const chatContextValue = useMemo(() => ({
    spaces,
    notificationLevels,
    activeSpaceId,
    setActiveSpaceId: handleSelectSpace,
    syncActiveSpaceIdFromUrl,
    presence,
    threadMessage,
    setThreadMessage,
    unreadCounts,
    unreadCountsLoaded,
    mentionCounts,
    markSpaceRead,
    refreshSpaces,
    orgMembers,
    orgMembersLoaded,
    refreshOrgMembers,
    openDmWith,
    startHuddle: huddleState.startHuddle,
    joinHuddleBySpace: huddleState.joinHuddleBySpace,
    huddleSpaceId,
    huddleBusy: huddleState.busy,
    huddleError: huddleState.error,
    clearHuddleError: huddleState.clearError,
    activeHuddles: huddleState.activeHuddles,
    accessLostSpaceId,
    clearAccessLost,
    spaceLossLedger: lostSpaces.current,
  }), [
    spaces,
    notificationLevels,
    activeSpaceId,
    handleSelectSpace,
    syncActiveSpaceIdFromUrl,
    presence,
    threadMessage,
    unreadCounts,
    unreadCountsLoaded,
    mentionCounts,
    markSpaceRead,
    refreshSpaces,
    orgMembers,
    orgMembersLoaded,
    refreshOrgMembers,
    openDmWith,
    huddleState.startHuddle,
    huddleState.joinHuddleBySpace,
    huddleSpaceId,
    huddleState.busy,
    huddleState.error,
    huddleState.clearError,
    huddleState.activeHuddles,
    accessLostSpaceId,
    clearAccessLost,
  ]);

  if (loading) {
    return (
      <div
        className="min-h-screen flex items-center justify-center"
        style={{ background: 'var(--surface-lowest)' }}
      >
        <div className="flex items-center gap-4">
          <Logo variant="icon" className="h-9 w-auto" priority />
          <div className="flex gap-1.5">
            <div className="skeleton w-1.5 h-1.5 rounded-full" />
            <div className="skeleton w-1.5 h-1.5 rounded-full" style={{ animationDelay: '0.2s' }} />
            <div className="skeleton w-1.5 h-1.5 rounded-full" style={{ animationDelay: '0.4s' }} />
          </div>
        </div>
      </div>
    );
  }

  if (!user) return null;

  // Fetched before a call is joined, so it is there whenever a call is active.
  const HuddleOverlay = callParts()?.Screen;

  return (
    <SWRConfig value={FRAME_LISTS}>
    <ChatContext.Provider value={chatContextValue}>
      <AppHeaderProvider>
        <ExperienceNavigationProvider>
        <div data-print-shell="" className="flex h-dvh overflow-hidden" style={{ background: 'var(--surface-lowest)' }}>
          <div data-print-hide="" className="flex shrink-0 print:hidden">
            <Sidebar
              spaces={spaces}
              activeSpaceId={activeSpaceId}
              onSelectSpace={handleSidebarSelectSpace}
              presence={presence}
              mobileOpen={mobileMenuOpen}
              setMobileOpen={setMobileMenuOpen}
            />
          </div>
          {/* The page's panel: inset on the ground from 1024 px, the whole screen below. */}
          <main data-print-shell-main="" className="min-h-0 min-w-0 flex-1 overflow-hidden flex flex-col lg:my-2.5 lg:mr-2.5 deft-page-panel lg:shadow-[0_0_0_1px_var(--ghost-border),var(--shadow-card)]" style={{ background: 'var(--background)' }}>
            <div data-print-hide="" className="print:hidden">
              <PausedBannerHost />
              <AppHeaderHost onMenuClick={() => setMobileMenuOpen(true)} />
            </div>
            <div data-print-shell-content="" ref={screenRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden"><ScreenEntranceContext.Provider value={screenEntrance}>{children}</ScreenEntranceContext.Provider><AddressAppShell /></div>
          </main>
          <CommandPalette />
          <KeyboardShortcuts open={showShortcuts} onClose={() => setShowShortcuts(false)} />
          {HUDDLES_ENABLED && huddleState.active && huddleState.huddleId && huddleState.spaceId && HuddleOverlay && (
            <HuddleOverlay
              huddleId={huddleState.huddleId}
              spaceId={huddleState.spaceId}
              participants={huddleState.participants}
              muted={huddleState.muted}
              duration={huddleState.duration}
              expanded={huddleState.expanded}
              speakingMap={speakingMap}
              connection={huddleState.connection}
              selfUserId={user?.id ?? null}
              cameraOn={huddleState.cameraOn}
              localVideo={huddleState.localVideo}
              remoteVideos={huddleState.remoteVideos}
              onToggleMute={huddleState.toggleMute}
              onToggleExpanded={huddleState.toggleExpanded}
              onLeave={huddleState.leaveHuddle}
              onToggleCamera={() => { void huddleState.toggleCamera(); }}
              screen={{
                sharer: huddleState.screenSharer, mine: huddleState.sharingScreen, ending: huddleState.screenEnding, supported: huddleState.canShareScreen,
                onToggle: () => { void huddleState.toggleScreen(); },
              }}
            />
          )}
          <BottomNotices>
            {/* From the bottom up: what stays longest is lowest, so what comes and goes moves nothing below it. */}
            <IosInstallHint />
            {HUDDLES_ENABLED && huddleState.pendingRings.length > 0 && (
              <HuddleRingToast
                rings={huddleState.pendingRings}
                spaces={spaces}
                busy={huddleState.busy}
                phoneRings={phoneRings}
                onJoin={huddleState.joinHuddleBySpace}
                onDismiss={huddleState.dismissRing}
              />
            )}
            {HUDDLES_ENABLED && huddleState.error && (
              <HuddleErrorToast error={huddleState.error} onDismiss={huddleState.clearError} />
            )}
            <Toasts key={user.id} />
            <PushOffNotice />
            <LostChangesNotice />
            <NotificationToasts
              stack={notificationToasts}
              onOpen={openNotificationToast}
              onDismiss={dismissNotificationToastById}
              onMore={openMoreNotificationToasts}
              onDismissAll={dismissAllNotificationToasts}
            />
          </BottomNotices>
        </div>
        </ExperienceNavigationProvider>
      </AppHeaderProvider>
    </ChatContext.Provider>
    </SWRConfig>
  );
}
