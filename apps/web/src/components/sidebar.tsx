'use client';

import { useState, useEffect, useMemo, useRef, useCallback, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import dynamic from 'next/dynamic';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { APPS_ENABLED, HUDDLES_ENABLED } from '@/lib/feature-flags';
import { agentConnectionStatus, type AgentEmployeeHealth } from '@/lib/agent-employee-status';
import { isListedInSideMenu, isListedUnderAgentEmployees, type EmployeeListState } from '@/lib/sidebar-agents';
import { registerOpenCreateSpace } from '@/lib/quick-actions';
import { TOGGLE_SIDEBAR_EVENT } from '@/lib/global-shortcuts';
import { getSettingsNavGroups, isSettingsItemActive } from '@/lib/settings-navigation';
import {
  getModuleNavigationItems,
  isPrimaryNavigationItemActive,
  type ModuleNavigationItem,
} from '@/lib/module-navigation';
import { useInstalledModules, useModuleRealtime } from '@/hooks/use-modules';
import { useAppNavigation, useAppRealtime } from '@/hooks/use-app-navigation';
import { addedApps, useAddressApps } from '@/hooks/use-address-apps';
import { isThisComputer } from '@deft/shared/address-apps';
import { ownWindow } from '@/lib/address-app-words';
import { ADDRESS_APP_ICONS } from './address-app-icon';
import { addressAppPath } from './address-app-shell';
import { appNavigationLinkKey, appNavigationModuleSlug, getAppNavigationItems, getAppNavigationModuleOwner, getVisibleModuleNavigationItems, isAppNavigationGroupActive, isAppNavigationLinkActive, type AppNavigationItem } from '@/lib/app-navigation';
import { useLogOutQuestion } from './log-out-question';
import { useTheme } from './theme-provider';
import { Logo } from './brand/logo';
import { WorkspaceBrand, WorkspaceLogo } from './workspace-logo';
import { ModuleIcon } from './modules/module-primitives';
import { useExperienceNavigation } from './apps/experience-navigation-context';
import { api } from '@/lib/api';
import { taskProjectHref } from '@/lib/task-surface-url';
import { createCoalescedRefetch } from '@/lib/task-event-refetch';
import { getSocket } from '@/lib/socket';
import { onProjectChange } from '@/lib/project-changes';
import { changeProjectList, readProjectList, readProjectListAgain, useProjectList, type ListedProject as Project } from '@/lib/project-list';
import { dateKeyInUserTimezone, formatDateTime, formatMessageTime, formatRelative, getUserTimezone, setUserTimezone } from '@/lib/time';
import { startZone } from '@/lib/time-zones';
import { reminderTime, type ReminderChoice } from '@/lib/message-reminders';
import { PAUSED_REFUSED_EVENT, PAUSED_WRITE_MESSAGE } from '@/lib/paused-notice';
import { isRealtimePaused } from '@/lib/socket';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  MessageSquare,
  CheckSquare,
  Bot,
  Settings,
  Sun,
  Moon,
  Palette,
  X,
  LogOut,
  Plus,
  Hash,
  Lock,
  User,
  Clock,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  BellOff,
  Bell,
  Bookmark,
  CalendarDays,
  CalendarCheck2,
  Headphones,
  BookOpen,
  Smile,
  Inbox,
  ChevronDown,
  AppWindow,
  Compass,
  FolderOpen,
  LifeBuoy,
  Archive,
  type LucideIcon,
} from 'lucide-react';
import { GetHelpDialog, ReportProblemDialog, useSupportConfig } from './report-problem-dialog';
import { canBrowsePublicSpaces } from '@/lib/public-spaces';
import { ProjectHealthPill, useProjectHealth } from './project-health';
import { OverflowMenu } from './overflow-menu';

const CreateSpaceModal = dynamic(() => import('./create-space-modal').then((m) => m.CreateSpaceModal), { ssr: false });
const CreateDmModal = dynamic(() => import('./create-dm-modal').then((m) => m.CreateDmModal), { ssr: false });
const BrowseSpacesModal = dynamic(() => import('./browse-spaces-modal').then((m) => m.BrowseSpacesModal), { ssr: false });
const SavedMessages = dynamic(() => import('./saved-messages').then((m) => m.SavedMessages), { ssr: false });
const CreateProjectModal = dynamic(() => import('./create-project-modal').then((m) => m.CreateProjectModal), { ssr: false });
const ProjectSettingsModal = dynamic(() => import('./project-settings-modal').then((m) => m.ProjectSettingsModal), { ssr: false });
import { DriveSidebarContent } from './drive/drive-sidebar';
import { ScrollFadeArea } from './scroll-fade-area';
import { isDriveNavActive } from '@/lib/drive-tree';
import { useInboxCount } from '@/hooks/use-inbox-count';
import { firstWholeCharacters } from '@/lib/whole-characters';
import { accepted, DO_NOT_DISTURB, NO_STATUS, useOwnStatus, type OwnStatus } from '@/hooks/use-own-status';
import { isDoNotDisturbStatus } from '@/lib/notification-toast';
import { AppDialog, AppMenu, type AppMenuItem } from './overlay-primitives';
import { useToast } from './toast';
import { useAgentListPoll } from '@/hooks/use-agent-status-poll';
import { agentStatesByUser } from '@/lib/agent-state';
import { useFadeChildrenOnChange } from '@/lib/motion';
import { useGo } from '@/lib/use-leave-question';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { PersonAvatar } from './person-avatar';
import { SearchButton } from './search-button';
import { NotificationBell } from './notification-bell';
import { DoNotDisturbSign } from './app-header';
import { SpaceSections } from './space-sections';

type AgentEmployee = AgentEmployeeHealth & {
  id: string;
  user_id: string;
  name: string;
  role: string;
  avatar_url: string | null;
  is_active: boolean;
  personal_agent?: string | null;
  access_profile?: { owner_user_id?: string | null } | null;
};

type Space = {
  id: string;
  name: string;
  type: string;
  description: string | null;
  is_default: boolean;
  is_muted?: boolean;
  member_ids?: string[];
  past_members?: Array<{ id: string; name: string }>;
};

type CoreNavigationItem = {
  kind: 'core';
  name: string;
  href: string;
  icon: LucideIcon;
  /** It opens in a window of its own. */
  ownWindow?: true;
};

type PrimaryNavigationItem = CoreNavigationItem | ModuleNavigationItem | AppNavigationItem;

const navItems: CoreNavigationItem[] = [
  { kind: 'core', name: 'Chat', href: '/chat', icon: MessageSquare },
  { kind: 'core', name: 'Tasks', href: '/tasks', icon: CheckSquare },
  { kind: 'core', name: 'Knowledge', href: '/knowledge', icon: BookOpen },
  { kind: 'core', name: 'Calendar', href: '/calendar', icon: CalendarDays },
  { kind: 'core', name: 'Drive', href: '/drive', icon: FolderOpen },
  { kind: 'core', name: 'Notifications', href: '/inbox', icon: Inbox },
];

/** What a link in the menu needs to open its item in a window of its own; that window keeps no handle to this one. */
const ownWindowLink = (item: PrimaryNavigationItem) => (item.kind === 'core' && item.ownWindow ? { target: '_blank', rel: 'noopener noreferrer' } : {});

function PrimaryNavigationIcon({ item }: { item: PrimaryNavigationItem }) {
  if (item.kind === 'module') return <ModuleIcon token={item.icon} size={16} />;
  if (item.kind === 'app') return <AppWindow size={16} strokeWidth={1.5} />;
  const Icon = item.icon;
  return <Icon size={16} strokeWidth={1.5} />;
}

/** The name above a list in the menu, with its buttons on the right. Without buttons it keeps 14 px of air above, so it does not read as one of the rows. */
function GroupLabel({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className={`flex items-center justify-between gap-2 ps-2.5 ${actions ? 'mt-1 min-h-8' : 'pb-1 pt-3.5'}`}>
      <span className="deft-label min-w-0 truncate">{children}</span>
      {actions && <div className="flex flex-shrink-0 items-center">{actions}</div>}
    </div>
  );
}

/**
 * A number at the end of a row. What is for you by name takes the highlight; the rest stays quiet. Over 99 it says 99+,
 * except where the row has always shown the whole number (`exact`).
 */
function RowCount({ count, forYou = false, exact = false, title }: { count: number; forYou?: boolean; exact?: boolean; title?: string }) {
  if (count <= 0) return null;
  return (
    <span className={`deft-count ${forYou ? 'text-white' : ''}`} style={forYou ? { background: 'var(--accent-fill)' } : undefined} title={title}>
      {count > 99 && !exact ? '99+' : count}
    </span>
  );
}

/** A row with something new in it reads heavier than the rows around it. */
const rowWeight = (unread: boolean) => (unread ? 'font-semibold text-[var(--on-surface)]' : '');

// ── Chat sidebar content (Spaces + DMs) ──────────────────────────────
function ChatSidebarContent({
  spaces,
  activeSpaceId,
  onSpaceClick,
  presence,
  onOpenCreateSpace,
  onChatOpened,
}: {
  spaces: Space[];
  activeSpaceId: string | null;
  onSpaceClick: (id: string) => void;
  presence: Map<string, 'online' | 'idle' | 'offline'>;
  onOpenCreateSpace: () => void;
  /** A chat was opened without a link (a first chat with an agent): the phone's menu closes. */
  onChatOpened?: () => void;
}) {
  const toast = useToast();
  const { user, org } = useAuth();
  const deftyUserId = org?.defty_user_id ?? null;
  const { unreadCounts, mentionCounts, orgMembers, openDmWith, activeHuddles, huddleBusy, joinHuddleBySpace } = useChatContext();
  const pathname = usePathname();
  const router = useRouter();
  const [createDmOpen, setCreateDmOpen] = useState(false);
  const [browseSpacesOpen, setBrowseSpacesOpen] = useState(false);
  const [agentEmployees, setAgentEmployees] = useState<AgentEmployee[]>([]);
  const [employeeListState, setEmployeeListState] = useState<EmployeeListState>('loading');

  const loadAgentEmployees = useCallback(async (signal: AbortSignal) => {
    const res = await api.fetch('/api/agent-employees?expand=sidebar', { signal }).catch(() => null);
    const rows = res?.ok ? await res.json().catch(() => null) : null;
    if (signal.aborted) return;
    if (Array.isArray(rows)) {
      setAgentEmployees(rows);
      setEmployeeListState('ready');
    } else if (res?.status === 403) {
      setAgentEmployees([]);
      setEmployeeListState('failed');
    } else {
      // Keep what was there. With nothing yet, agents stay in Direct messages.
      setEmployeeListState(state => state === 'loading' ? 'failed' : state);
    }
  }, []);
  useAgentListPoll(loadAgentEmployees, setAgentEmployees, 30_000);

  const memberById = useMemo(
    () => new Map(orgMembers.map((m) => [m.id, m] as const)),
    [orgMembers],
  );
  const agentStates = useMemo(() => agentStatesByUser(agentEmployees), [agentEmployees]);
  const listedEmployees = useMemo(
    () => agentEmployees.filter((employee) => isListedInSideMenu(employee, user?.id)),
    [agentEmployees, user?.id],
  );
  const employeeUserIds = useMemo(
    () => new Set(listedEmployees.map((employee) => employee.user_id)),
    [listedEmployees],
  );
  const publicSpaces = useMemo(
    () => spaces.filter((s) => s.type === 'public' || s.type === 'private'),
    [spaces],
  );
  const dmSpaces = useMemo(
    () => spaces.filter((s) => s.type === 'dm' || s.type === 'group_dm'),
    [spaces],
  );
  /** The chat an agent's own row opens. `member_ids` leaves a paused agent out. */
  const agentChatByUserId = useMemo(() => {
    const map = new Map<string, (typeof dmSpaces)[number]>();
    for (const space of dmSpaces) {
      if (space.type !== 'dm') continue;
      for (const id of space.member_ids ?? []) {
        if (!map.has(id)) map.set(id, space);
      }
      for (const m of space.past_members ?? []) {
        if (!map.has(m.id)) map.set(m.id, space);
      }
    }
    return map;
  }, [dmSpaces]);
  const agentChat = useCallback((userId: string) => agentChatByUserId.get(userId), [agentChatByUserId]);
  const sortedDmSpaces = useMemo(() => dmSpaces
    .slice()
    .sort((a, b) => {
      // Pin Defty's 1:1 DM at top
      const aHasDefty = (a.member_ids ?? []).some((id) => memberById.get(id)?.email === 'deft-agent@system.local');
      const bHasDefty = (b.member_ids ?? []).some((id) => memberById.get(id)?.email === 'deft-agent@system.local');
      if (a.type === 'dm' && aHasDefty && !(b.type === 'dm' && bHasDefty)) return -1;
      if (b.type === 'dm' && bHasDefty && !(a.type === 'dm' && aHasDefty)) return 1;
      // Then 1:1 DMs before group DMs
      if (a.type === 'dm' && b.type !== 'dm') return -1;
      if (b.type === 'dm' && a.type !== 'dm') return 1;
      return (a.name || '').localeCompare(b.name || '');
    }), [dmSpaces, memberById]);
  const handleSpaceLinkClick = (event: ReactMouseEvent<HTMLAnchorElement>, id: string) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    onSpaceClick(id);
  };

  return (
    <>
      {/* The person's own sections, then Spaces */}
      <SpaceSections spaces={publicSpaces} onFailed={onChatOpened} news={(space) => {
        const unread = Math.max(unreadCounts.get(space.id) || 0, mentionCounts.get(space.id) || 0);
        const open = activeSpaceId === space.id && pathname.startsWith('/chat');
        return { unread, stays: open || unread > 0 || (HUDDLES_ENABLED && activeHuddles.has(space.id)) };
      }} header={(newSection) => (
        <GroupLabel actions={(
          <>
            {newSection}
            {canBrowsePublicSpaces(user?.role) && (
              <button
                onClick={() => setBrowseSpacesOpen(true)}
                className="deft-icon-button"
                title="Browse spaces"
                aria-label="Browse spaces"
              >
                <Compass size={14} strokeWidth={1.5} />
              </button>
            )}
            <button onClick={onOpenCreateSpace} className="deft-icon-button" title="Create space" aria-label="Create space">
              <Plus size={14} strokeWidth={1.5} />
            </button>
          </>
        )}>Spaces</GroupLabel>
      )} renderSpace={(space, options) => {
          const active = activeSpaceId === space.id && pathname.startsWith('/chat');
          const unread = unreadCounts.get(space.id) || 0;
          const mentions = mentionCounts.get(space.id) || 0;
          const hasUnread = unread > 0 || mentions > 0;

          return (
            <>
              <Link
                href={`/chat?space=${space.id}`}
                onClick={(event) => handleSpaceLinkClick(event, space.id)}
                aria-current={active ? 'page' : undefined}
                className={`deft-nav-row ${rowWeight(hasUnread)}`}
                style={{ paddingRight: `calc(${HUDDLES_ENABLED && activeHuddles.has(space.id) ? '3.25rem + 10px' : '10px'} + var(--row-options, 0px))` }}
              >
                {space.type === 'private'
                  ? <Lock size={16} strokeWidth={1.5} aria-label="Private channel" role="img" />
                  : <Hash size={16} strokeWidth={1.5} />}
                <span className="min-w-0 flex-1 truncate">{space.name}</span>
                {space.is_muted && (
                  <span className="inline-flex flex-shrink-0" style={{ color: 'var(--outline)' }}><BellOff size={12} strokeWidth={1.5} /></span>
                )}
                <RowCount count={mentions || unread} forYou={mentions > 0} exact={mentions > 0} />
              </Link>
              {HUDDLES_ENABLED && activeHuddles.has(space.id) && (
                <button
                  onClick={(e) => { e.stopPropagation(); joinHuddleBySpace?.(space.id); }}
                  type="button"
                  disabled={huddleBusy}
                  aria-busy={huddleBusy}
                  aria-label={`Join huddle in ${space.name} with ${activeHuddles.get(space.id)!.participants.length} participants`}
                  className="deft-control deft-slim absolute right-1 top-1/2 flex min-w-[44px] flex-shrink-0 -translate-y-1/2 items-center justify-center gap-1 rounded-full px-1.5 py-1 text-[11px] font-medium hover:opacity-80 disabled:cursor-wait disabled:opacity-60"
                  style={{ background: 'var(--success-container)', color: 'var(--success)' }}
                  title="Join huddle"
                >
                  <Headphones size={12} />
                  {activeHuddles.get(space.id)!.participants.length}
                </button>
              )}
              {options(HUDDLES_ENABLED && activeHuddles.has(space.id) ? '3.25rem' : undefined)}
            </>
          );
        }} />

      {/* DMs */}
      <div className="flex flex-col gap-px px-2 pb-1.5">
        <GroupLabel actions={(
          <button onClick={() => setCreateDmOpen(true)} className="deft-icon-button" title="New direct message" aria-label="New direct message">
            <Plus size={14} strokeWidth={1.5} />
          </button>
        )}>Direct messages</GroupLabel>
        {sortedDmSpaces.map((space) => {
            const otherIds = (space.member_ids ?? []).filter((id) => id !== user?.id);
            const present = otherIds
              .map((id) => memberById.get(id))
              .filter((m): m is NonNullable<typeof m> => Boolean(m));
            // A chat whose other people have all left, or are paused, keeps their names.
            const others: Array<{ id: string; name: string; kind?: (typeof orgMembers)[number]['kind']; avatar_url?: string | null }> = present.length > 0
              ? present : (space.past_members ?? []).filter((m) => m.id !== user?.id).map((m) => (employeeUserIds.has(m.id) ? { ...m, kind: 'agent' as const } : m));
            const active = activeSpaceId === space.id && pathname.startsWith('/chat');
            const unread = unreadCounts.get(space.id) || 0;
            const mentions = mentionCounts.get(space.id) || 0;
            const hasUnread = unread > 0 || mentions > 0;

            const isGroup = space.type === 'group_dm' || others.length > 1;
            const primary = others[0];
            const isAgent = !isGroup && primary?.kind === 'agent';
            // An agent employee is listed under Agent employees, once. Another chat with it keeps its row here.
            if (isAgent && agentChat(primary.id)?.id === space.id && isListedUnderAgentEmployees(primary, deftyUserId, employeeUserIds, employeeListState)) return null;
            const agentState = isAgent ? agentStates.get(primary.id) : undefined;
            const memberStatus = primary ? (presence.get(primary.id) || 'offline') : 'offline';

            // A group nobody else is named in goes by its title.
            const label = isGroup
              ? (others.every((m) => m.name === space.name) ? space.name : others.map((m) => m.name?.split(/\s+/)[0]).filter(Boolean).join(', '))
              : (primary?.name ?? 'Unknown');

            return (
              <Link
                key={space.id}
                href={`/chat?space=${space.id}`}
                onClick={(event) => handleSpaceLinkClick(event, space.id)}
                aria-current={active ? 'page' : undefined}
                className={`deft-nav-row ${rowWeight(hasUnread)}`}
              >
                <div className="relative flex-shrink-0 w-6 h-6">
                  {isGroup ? (
                    <div className="relative w-6 h-6">
                      {others.slice(0, others.length > 2 ? 1 : 2).map((m, i) => (
                        <PersonAvatar
                          key={m.id}
                          name={m.name}
                          avatarUrl={m.avatar_url}
                          kind={m.kind}
                          isDefty={m.id === deftyUserId}
                          size={16}
                          className={`absolute ${i === 0 ? 'left-0 top-0' : 'bottom-0 right-0'}`}
                          style={{ boxShadow: '0 0 0 1.5px var(--sidebar-bg)' }}
                        />
                      ))}
                      {others.length > 2 && (
                        <span
                          className="absolute bottom-0 right-0 flex h-4 min-w-4 items-center justify-center rounded-full text-[11px] font-medium leading-none"
                          style={{ background: 'var(--surface-container-highest)', color: 'var(--on-surface-variant)', boxShadow: '0 0 0 1.5px var(--sidebar-bg)' }}
                        >
                          +{others.length - 1}
                        </span>
                      )}
                    </div>
                  ) : (
                    <>
                      <PersonAvatar
                        name={primary?.name ?? 'Unknown'}
                        avatarUrl={primary?.avatar_url}
                        kind={primary?.kind}
                        isDefty={primary !== undefined && primary.id === deftyUserId}
                        // Defty is the slash alone here; the pixel around it keeps it in line.
                        size={primary !== undefined && primary.id === deftyUserId ? 22 : 24}
                        className={primary !== undefined && primary.id === deftyUserId ? 'm-px' : ''}
                      />
                      {!isAgent && memberStatus !== 'offline' && (
                        <div
                          className="absolute -bottom-0.5 -right-0.5 w-[10px] h-[10px] rounded-full"
                          style={{
                            background: memberStatus === 'online' ? 'var(--status-green)' : 'var(--status-amber)',
                            border: '2px solid var(--sidebar-bg)',
                          }}
                        />
                      )}
                    </>
                  )}
                </div>
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <AgentStateNote state={agentState} />
                {isAgent && !agentState && !hasUnread && <AIBadge />}
                {/* A message to you alone is for you, as one that names you is. */}
                <RowCount count={mentions || unread} forYou={mentions > 0 || !isGroup} exact={mentions > 0} />
              </Link>
            );
          })}
      </div>

      {/* Agent Employees */}
      {listedEmployees.length > 0 && (
        <div className="flex flex-col gap-px px-2 pb-1.5">
          <GroupLabel>Agent employees</GroupLabel>
          {listedEmployees.map((employee) => {
            const agentState = agentStates.get(employee.user_id);
            // Its conversation is not listed under Direct messages, so what is new in it shows here.
            const conversation = agentChat(employee.user_id);
            const unread = conversation ? unreadCounts.get(conversation.id) || 0 : 0;
            const mentions = conversation ? mentionCounts.get(conversation.id) || 0 : 0;
            const active = Boolean(conversation && activeSpaceId === conversation.id && pathname.startsWith('/chat'));
            const hasUnread = unread > 0 || mentions > 0;
            const approvals = employee.pending_action_count ?? 0;
            const content = (
              <>
                <PersonAvatar
                  name={employee.name}
                  avatarUrl={employee.avatar_url}
                  kind="agent"
                  size={24}
                />
                <span className="min-w-0 flex-1 truncate">{employee.name}</span>
                <RowCount count={mentions || unread} forYou exact={mentions > 0} title={`${mentions || unread} unread ${(mentions || unread) === 1 ? 'message' : 'messages'}`} />
                {/* A title on a span is not part of the row's name: the words are there for a screen reader. */}
                {(mentions || unread) > 0 && <span className="sr-only">{(mentions || unread) === 1 ? 'unread message' : 'unread messages'}</span>}
                <RowCount count={approvals} exact title={`${approvals} awaiting approval`} />
                {approvals > 0 && <span className="sr-only">awaiting approval</span>}
                {agentState ? <AgentStateNote state={agentState} /> : !hasUnread && <AIBadge />}
              </>
            );
            // A chat that exists is an ordinary link (open in a new tab, the phone's menu closes); the first chat is made on press.
            return conversation ? (
              <Link
                key={employee.id}
                href={`/chat?space=${conversation.id}`}
                onClick={(event) => handleSpaceLinkClick(event, conversation.id)}
                title={agentState ?? agentConnectionStatus(employee).label}
                aria-current={active ? 'page' : undefined}
                className={`deft-nav-row ${rowWeight(hasUnread)}`}
              >
                {content}
              </Link>
            ) : (
              <button
                key={employee.id}
                type="button"
                onClick={async () => {
                  const opened = await openDmWith(employee.user_id, employee.name).catch(() => false);
                  // On a phone the menu and its scrim lie over the notice column: it closes first, so the failure can be read.
                  onChatOpened?.();
                  if (!opened) toast({ tone: 'error', message: `Could not open a chat with ${employee.name}. Try again.` });
                }}
                title={agentState ?? agentConnectionStatus(employee).label}
                className="deft-nav-row"
              >
                {content}
              </button>
            );
          })}
        </div>
      )}

      {createDmOpen && typeof document !== 'undefined' && createPortal(
        <CreateDmModal onClose={() => setCreateDmOpen(false)} />,
        document.body
      )}
      {browseSpacesOpen && (
        <BrowseSpacesModal
          onClose={() => setBrowseSpacesOpen(false)}
          onOpenSpace={(id) => { onSpaceClick(id); router.push(`/chat?space=${id}`); }}
        />
      )}
    </>
  );
}

// ── Tasks sidebar content (My Tasks + Projects) ──────────────────────
function TasksSidebarContent({ onNav }: { onNav?: () => void }) {
  const { user, sessionCacheScope } = useAuth();
  const projectHealth = useProjectHealth(sessionCacheScope);
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const projects = useProjectList(sessionCacheScope).projects ?? [];
  const listed = useRef(projects);
  listed.current = projects;
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [settingsProject, setSettingsProject] = useState<Project | null>(null);

  const currentView = searchParams.get('view');
  const currentProjectId = searchParams.get('project');

  useEffect(() => onProjectChange(({ id, action }) => {
    if (action !== 'updated') changeProjectList(sessionCacheScope, (now) => now.filter((project) => project.id !== id));
    readProjectList(sessionCacheScope).catch(() => {});
  }), [sessionCacheScope]);

  // The number beside a project counts its tasks: read again once after several were made or deleted.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    // Nobody sees the numbers of a tab in the background: they are read once when it is shown again.
    let missed = false;
    const recount = createCoalescedRefetch(() => {
      missed = document.hidden;
      if (!missed) readProjectListAgain(sessionCacheScope).catch(() => {});
    }, 1000, 5000);
    const onTask = (task?: { project_id?: string }) => {
      const id = task?.project_id;
      if (!id || listed.current.some((project) => project.id === id)) recount.schedule();
    };
    const onShown = () => { if (missed && !document.hidden) recount.schedule(); };
    socket.on('task:created', onTask);
    socket.on('task:deleted', onTask);
    document.addEventListener('visibilitychange', onShown);
    return () => {
      recount.cancel();
      socket.off('task:created', onTask);
      socket.off('task:deleted', onTask);
      document.removeEventListener('visibilitychange', onShown);
    };
  }, [sessionCacheScope]);

  const isMyTasksActive = currentView === 'my' && !searchParams.get('person');
  const activeProjectId = currentProjectId;

  return (
    <>
      {/* My Tasks link */}
      <div className="px-2 pt-2">
        <Link
          href="/tasks?view=my"
          onClick={onNav}
          aria-current={isMyTasksActive ? 'page' : undefined}
          className="deft-nav-row"
        >
          <User size={16} strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">My Tasks</span>
        </Link>
      </div>

      {/* Projects section */}
      <div className="flex flex-col gap-px px-2 pb-1.5">
        {/* Guests can't create projects (the API refuses with 403). */}
        <GroupLabel actions={user?.role !== 'guest' && (
          <button onClick={() => setCreateProjectOpen(true)} className="deft-icon-button" title="Create project" aria-label="Create project">
            <Plus size={14} strokeWidth={1.5} />
          </button>
        )}>Projects</GroupLabel>
        {projects.map((project) => { const mark = projectHealth.get(project.id); return (
          <div key={project.id} className="flex items-center gap-px">
            <button
              onClick={() => { router.push(taskProjectHref(searchParams, project.id)); onNav?.(); }}
              aria-current={activeProjectId === project.id ? 'page' : undefined}
              className="deft-nav-row"
            >
              <span
                aria-hidden="true"
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[11px] font-semibold text-white"
                style={{ background: project.color || 'var(--outline)' }}
              >
                {project.prefix.charAt(0)}
              </span>
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
              {mark && <ProjectHealthPill health={mark.health} since={mark.created_at} short />}
              <span className="deft-num flex-shrink-0 text-[11px]" style={{ color: 'var(--outline)' }}>
                {project.total_tasks}
              </span>
            </button>
            {/* A guest changes nothing about a project (the API refuses them). */}
            {user?.role !== 'guest' && (
              <OverflowMenu
                className="flex-shrink-0"
                label={`More for ${project.name}`}
                items={[
                  { label: 'Project settings', icon: <Settings size={14} />, onClick: () => setSettingsProject(project) },
                  { label: 'Archived and deleted projects', icon: <Archive size={14} />, onClick: () => { router.push('/settings/projects'); onNav?.(); } },
                ]}
              />
            )}
          </div>
        ); })}
      </div>

      {settingsProject && <ProjectSettingsModal project={settingsProject} onClose={() => setSettingsProject(null)} onRemoved={onNav} />}
      {createProjectOpen && typeof document !== 'undefined' && createPortal(
        <CreateProjectModal
          onClose={() => setCreateProjectOpen(false)}
          onCreated={(p) => {
            changeProjectList(sessionCacheScope, (now) => [...now, p]);
            readProjectListAgain(sessionCacheScope).catch(() => {});
            setCreateProjectOpen(false);
            router.push(taskProjectHref(searchParams, p.id));
          }}
        />,
        document.body
      )}
    </>
  );
}

// ── App sidebar content (declared navigation) ────────────────────────
function AppSidebarContent({ app, groups, pathname, onNav }: {
  app: AppNavigationItem;
  groups: readonly AppNavigationItem[];
  pathname: string;
  onNav: () => void;
}) {
  const searchParams = useSearchParams();
  const { navigation } = useExperienceNavigation();
  const experienceNavigation = navigation?.installationId === app.installationId ? navigation : null;
  const moduleSlug = appNavigationModuleSlug(pathname);
  const followUpsHref = moduleSlug && getAppNavigationModuleOwner(moduleSlug, groups)?.installationId === app.installationId
    ? `/modules/${encodeURIComponent(moduleSlug)}?workspace=follow-ups`
    : null;
  const followUpsActive = Boolean(followUpsHref && searchParams.get('workspace') === 'follow-ups');
  return (
    <nav aria-label={`${app.name} navigation`} className="flex flex-col gap-px px-2 pb-1.5">
      <GroupLabel>{app.name}</GroupLabel>
      {experienceNavigation?.items.map(item => <button
        key={item.id} type="button" disabled={item.disabled}
        onClick={() => { experienceNavigation.select(item.id); onNav(); }}
        aria-current={item.selected ? 'page' : undefined}
        className="deft-nav-row"
      ><span className="min-w-0 flex-1 truncate">{item.label}</span></button>)}
      {app.links.filter(link => !experienceNavigation?.items.length || !isAppNavigationLinkActive(pathname, link)).map((link) => {
        const active = isAppNavigationLinkActive(pathname, link, searchParams.get('view'));
        return (
          <Link
            key={appNavigationLinkKey(link)}
            href={link.href}
            onClick={onNav}
            aria-current={active ? 'page' : undefined}
            title={link.label}
            className="deft-nav-row"
          >
            <ModuleIcon token="table" size={16} />
            <span className="min-w-0 flex-1 truncate">{link.label}</span>
          </Link>
        );
      })}
      {followUpsHref && <>
        <div className="mx-2.5 my-2 border-t" style={{ borderColor: 'var(--ghost-border)' }} />
        <Link
          href={followUpsHref}
          onClick={onNav}
          aria-current={followUpsActive ? 'page' : undefined}
          title="Linked tasks"
          className="deft-nav-row"
        >
          <CalendarCheck2 size={16} strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">Linked tasks</span>
        </Link>
      </>}
    </nav>
  );
}

// ── Settings sidebar content ─────────────────────────────────────────
function SettingsSidebarContent({ onNav }: { onNav?: () => void }) {
  const pathname = usePathname();
  const { user } = useAuth();
  const groups = getSettingsNavGroups(user?.role ?? 'member');
  const primaryGroups = groups.filter((group) => !group.advanced);
  const advancedGroup = groups.find((group) => group.advanced);
  const advancedActive = advancedGroup?.items.some((item) => isSettingsItemActive(pathname, item.href)) ?? false;
  const [advancedOpen, setAdvancedOpen] = useState(advancedActive);

  useEffect(() => {
    if (advancedActive) setAdvancedOpen(true);
  }, [advancedActive]);

  return (
    <div className="px-2 pb-4 pt-2">
      {/* Polish2 P10: the sidebar's title, not a second eyebrow over the first group's ("YOUR ACCOUNT"). */}
      <div className="flex items-center px-2.5">
        <h2 className="text-[0.9375rem] font-semibold" style={{ color: 'var(--on-surface)' }}>
          Settings
        </h2>
      </div>
      <div>
        {primaryGroups.map((group) => (
          <div key={group.label}>
            <GroupLabel>{group.label}</GroupLabel>
            <div className="flex flex-col gap-px">
              {group.items.map((section) => {
                const active = isSettingsItemActive(pathname, section.href);
                return (
                  <Link
                    key={section.href}
                    href={section.href}
                    onClick={onNav}
                    aria-current={active ? 'page' : undefined}
                    className="deft-nav-row"
                  >
                    <span className="min-w-0 truncate">{section.name}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
        {advancedGroup && (
          <div>
            <button
              type="button"
              onClick={() => setAdvancedOpen((open) => !open)}
              className="deft-nav-row mt-2 justify-between"
              aria-current={advancedActive && !advancedOpen ? 'true' : undefined}
              aria-expanded={advancedOpen}
            >
              <span className="deft-label">{advancedGroup.label}</span>
              <ChevronDown size={14} className={`transition-transform ${advancedOpen ? 'rotate-180' : ''}`} />
            </button>
            {advancedOpen && (
              <div className="flex flex-col gap-px">
                {advancedGroup.items.map((section) => {
                  const active = isSettingsItemActive(pathname, section.href);
                  return (
                    <Link
                      key={section.href}
                      href={section.href}
                      onClick={onNav}
                      aria-current={active ? 'page' : undefined}
                      className="deft-nav-row"
                    >
                      <span className="min-w-0 truncate">{section.name}</span>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Unread messages beside Chat, what waits for you beside Notifications. */
function NavigationCount({ item, count }: { item: PrimaryNavigationItem; count: number }) {
  return item.href === '/inbox'
    ? <RowCount count={count} forYou title={`${count} unread item${count === 1 ? '' : 's'}`} />
    : <RowCount count={count} />;
}

// ── Main Sidebar ─────────────────────────────────────────────────────
export function Sidebar({
  spaces,
  activeSpaceId,
  onSelectSpace,
  presence,
  mobileOpen,
  setMobileOpen,
}: {
  spaces: Space[];
  activeSpaceId: string | null;
  onSelectSpace: (id: string) => void;
  presence: Map<string, 'online' | 'idle' | 'offline'>;
  mobileOpen: boolean;
  setMobileOpen: (open: boolean) => void;
}) {
  const { user, org, logout, paused } = useAuth();
  const [livePaused, setLivePaused] = useState(() => isRealtimePaused());
  useEffect(() => {
    setLivePaused(isRealtimePaused());
    const onPaused = () => setLivePaused(true);
    window.addEventListener(PAUSED_REFUSED_EVENT, onPaused);
    return () => window.removeEventListener(PAUSED_REFUSED_EVENT, onPaused);
  }, [user?.id]);
  const liveOff = Boolean(paused) || livePaused;
  const { choose: chooseLogOut, question: logOutQuestion } = useLogOutQuestion(() => { void logout(); });
  const { saveStatus } = useOwnStatus();
  const toast = useToast();
  const { theme, toggleTheme } = useTheme();
  const { unreadCounts } = useChatContext();
  const pathname = usePathname();
  const go = useGo();
  const installedModules = useInstalledModules(Boolean(user && user.role !== 'guest'));
  const appNavigation = useAppNavigation(Boolean(user && user.role !== 'guest'));
  useModuleRealtime();
  useAppRealtime();
  const appNavItems = APPS_ENABLED ? getAppNavigationItems(appNavigation.navigation) : [];
  const moduleNavItems = getModuleNavigationItems(installedModules.modules, user?.role);
  const appNavigationAuthoritative = !appNavigation.isLoading && !appNavigation.error;
  const standaloneModuleNavItems = getVisibleModuleNavigationItems(moduleNavItems, appNavigation.navigation, appNavigationAuthoritative);
  // Apps at their own address, whatever NEXT_PUBLIC_FEATURE_APPS says. One on this computer can't be shown inside Deft.
  const addressAppNavItems = addedApps(useAddressApps().data).map(({ app, origin }): CoreNavigationItem => ({
    kind: 'core', name: app.name, icon: ADDRESS_APP_ICONS[app.icon],
    ...(isThisComputer(origin) ? { href: ownWindow(origin, user?.id ?? '', org?.id ?? ''), ownWindow: true } : { href: addressAppPath(app.id) }),
  }));
  const visibleNavItems: PrimaryNavigationItem[] = [
    ...navItems.slice(0, -1),
    ...addressAppNavItems,
    ...appNavItems,
    ...standaloneModuleNavItems,
    navItems[navItems.length - 1],
  ];
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [statusModalOpen, setStatusModalOpen] = useState(false);
  const [pauseDndOpen, setPauseDndOpen] = useState(false);
  // Create-space modal lifted from ChatSidebarContent — the parent Sidebar
  // is always mounted across all routes (chat, tasks, settings…) so the
  // module-level `registerOpenCreateSpace` callback never goes stale when
  // navigating off /chat.
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  useEffect(() => registerOpenCreateSpace(() => setCreateSpaceOpen(true)), []);
  const [savedOpen, setSavedOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // Hosted: "Report a problem". Self-hosted: the administrator's own address, if set.
  const support = useSupportConfig(Boolean(user));
  // What was just asked for shows at once, until the server has answered; from then on only what is saved does.
  const [askedDnd, setAskedDnd] = useState<boolean | null>(null);
  const dndSaved = isDoNotDisturbStatus(user?.status_text);
  const dnd = askedDnd ?? dndSaved;
  // Do Not Disturb brings a moon of its own, and the menu already shows one, or is just taking it away. Any other emoji
  // is the person's.
  const statusEmoji = (dnd || dndSaved) && user?.status_emoji === DO_NOT_DISTURB.status_emoji ? null : user?.status_emoji;
  const statusEndLabel = user?.status_expires_at ? formatUntilTime(user.status_expires_at, user.timezone) : null;
  const userMenuBtnRef = useRef<HTMLButtonElement>(null);
  const navigationRef = useRef<HTMLElement>(null);

  // Escape-key handler for mobile drawer
  useEffect(() => {
    if (!mobileOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => Array.from(navigationRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), [tabindex="0"]') ?? [])
      .filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden');
    focusable()[0]?.focus();
    const handler = (e: KeyboardEvent) => {
      // Not the Escape that closed a menu or a window above this one.
      if (e.key === 'Escape' && !e.defaultPrevented) setMobileOpen(false);
      if (e.key !== 'Tab') return;
      const items = focusable();
      const first = items[0];
      const last = items.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
      previousFocus?.focus();
    };
  }, [mobileOpen, setMobileOpen]);

  // A phone turned sideways with the menu open: the menu beside the page takes over, so this one is closed, and no
  // longer holds back Escape and Tab in what opens next.
  useEffect(() => {
    if (!mobileOpen) return;
    const wide = window.matchMedia('(min-width: 768px)');
    const close = () => { if (wide.matches) setMobileOpen(false); };
    close();
    wide.addEventListener('change', close);
    return () => wide.removeEventListener('change', close);
  }, [mobileOpen, setMobileOpen]);

  const toggleDnd = async () => {
    if (askedDnd !== null) return;
    const next = !dnd;
    setAskedDnd(next);
    try {
      await saveStatus(() => accepted(next ? DO_NOT_DISTURB : NO_STATUS, api.patch('/api/users/dnd', { enabled: next })));
    } catch {
      setMobileOpen(false); // On a phone the open menu would lie over the message.
      toast({ tone: 'error', message: `Do Not Disturb could not be turned ${next ? 'on' : 'off'}. Try again.`, once: 'own-status' });
    } finally {
      setAskedDnd(null);
    }
  };

  const clearStatus = async () => {
    try {
      await saveStatus(() => accepted(NO_STATUS, api.delete('/api/users/status')));
    } catch {
      setMobileOpen(false);
      toast({ tone: 'error', message: 'Your status could not be cleared. Try again.', once: 'own-status' });
    }
  };

  // Close sidebar on mobile when navigating
  const handleNav = () => {
    if (window.innerWidth < 768) setMobileOpen(false);
  };

  const userMenuItems: AppMenuItem[] = [
    {
      label: 'Set status',
      icon: <Smile size={14} strokeWidth={1.5} />,
      onSelect: () => setStatusModalOpen(true),
    },
    {
      label: 'Saved messages',
      icon: <Bookmark size={14} strokeWidth={1.5} />,
      onSelect: () => setSavedOpen(true),
    },
    {
      label: dnd ? 'Disable Do Not Disturb' : 'Do Not Disturb',
      icon: dnd ? <BellOff size={14} strokeWidth={1.5} /> : <Bell size={14} strokeWidth={1.5} />,
      onSelect: toggleDnd,
    },
    {
      label: 'Pause for\u2026',
      icon: <Clock size={14} strokeWidth={1.5} />,
      onSelect: () => setPauseDndOpen(true),
    },
    {
      label: theme === 'dark' ? 'Light mode' : 'Dark mode',
      icon: theme === 'dark' ? <Sun size={14} strokeWidth={1.5} /> : <Moon size={14} strokeWidth={1.5} />,
      onSelect: toggleTheme,
    },
    {
      label: 'Appearance',
      icon: <Palette size={14} strokeWidth={1.5} />,
      onSelect: () => { handleNav(); go('/settings/appearance'); },
    },
    ...(support?.report || support?.contact_email ? [{
      label: support.report ? 'Report a problem' : 'Get help',
      icon: <LifeBuoy size={14} strokeWidth={1.5} />,
      onSelect: () => setHelpOpen(true),
    }] : []),
    {
      label: 'Settings',
      icon: <Settings size={14} strokeWidth={1.5} />,
      onSelect: () => { handleNav(); go('/settings'); },
    },
    {
      label: 'Log out',
      icon: <LogOut size={14} strokeWidth={1.5} />,
      danger: true,
      onSelect: chooseLogOut,
    },
  ];

  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window !== 'undefined') return localStorage.getItem('deft-sidebar-collapsed') === 'true';
    return false;
  });

  const toggleCollapsed = () => {
    setCollapsed(prev => {
      const next = !prev;
      localStorage.setItem('deft-sidebar-collapsed', String(next));
      return next;
    });
  };
  // Folding changes the menu's width at once (it is layout); what is inside fades in (motion 170).
  useFadeChildrenOnChange(navigationRef, collapsed && !mobileOpen);

  const mobileOpenRef = useRef(mobileOpen);
  const setMobileOpenRef = useRef(setMobileOpen);
  useEffect(() => {
    mobileOpenRef.current = mobileOpen;
    setMobileOpenRef.current = setMobileOpen;
  }, [mobileOpen, setMobileOpen]);

  useEffect(() => {
    const onToggleSidebar = () => {
      if (window.innerWidth < 768) {
        setMobileOpenRef.current(!mobileOpenRef.current);
        return;
      }
      setCollapsed((prev) => {
        const next = !prev;
        localStorage.setItem('deft-sidebar-collapsed', String(next));
        return next;
      });
    };
    document.addEventListener(TOGGLE_SIDEBAR_EVENT, onToggleSidebar);
    return () => document.removeEventListener(TOGGLE_SIDEBAR_EVENT, onToggleSidebar);
  }, []);

  // Total unread across all spaces
  const totalUnread = Array.from(unreadCounts.values()).reduce((sum, c) => sum + c, 0);

  // Inbox unread count (mentions, DMs, pending approvals)
  const { count: inboxCount } = useInboxCount();
  const navigationCount = (item: PrimaryNavigationItem) => (item.kind !== 'core' ? 0 : item.href === '/chat' ? totalUnread : item.href === '/inbox' ? inboxCount : 0);

  const handleSpaceClick = (id: string) => {
    onSelectSpace(id);
    setMobileOpen(false);
  };

  // Determine which content section to render
  const renderContent = () => {
    const activeApp = appNavItems.find((item) => isAppNavigationGroupActive(pathname, item, appNavItems));
    if (activeApp) {
      return <AppSidebarContent app={activeApp} groups={appNavItems} pathname={pathname} onNav={handleNav} />;
    }
    if (pathname.startsWith('/tasks')) {
      return <TasksSidebarContent onNav={handleNav} />;
    }
    if (pathname.startsWith('/drive') || isDriveNavActive(pathname, '/drive')) {
      return <DriveSidebarContent role={user?.role} pathname={pathname} onNav={handleNav} paused={Boolean(paused)} />;
    }
    if (pathname.startsWith('/modules') || pathname.startsWith('/dashboard')) {
      return null;
    }
    if (pathname.startsWith('/settings')) {
      return <SettingsSidebarContent onNav={handleNav} />;
    }
    if (!pathname.startsWith('/chat')) return null;
    return (
      <ChatSidebarContent
        spaces={spaces}
        activeSpaceId={activeSpaceId}
        onSpaceClick={handleSpaceClick}
        presence={presence}
        onOpenCreateSpace={() => setCreateSpaceOpen(true)}
        onChatOpened={() => setMobileOpen(false)}
      />
    );
  };

  const contextualContent = renderContent();
  const sidebarContent = (
    <>
      {/* The logo, the bell and the fold button. On a phone the bell stays in the bar. */}
      <div className="safe-top flex min-h-14 flex-shrink-0 items-center justify-between ps-4 pe-2">
        <Link href="/dashboard" title="Dashboard" className="deft-control inline-flex min-w-0 items-center hover:opacity-80 transition-opacity">
          <WorkspaceBrand org={org} />
        </Link>
        <div className="flex flex-shrink-0 items-center">
          <NotificationBell className="hidden md:inline-flex" />
          <button
            onClick={toggleCollapsed}
            className="deft-icon-button hidden md:inline-flex"
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
          >
            <PanelLeftClose size={16} strokeWidth={1.5} />
          </button>
          <button
            onClick={() => setMobileOpen(false)}
            aria-label="Close navigation"
            className="deft-icon-button md:hidden"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Search, on every page that has this menu. On a phone it stays in the bar. */}
      <div className="hidden flex-shrink-0 px-2 pb-2 md:block"><SearchButton variant="field" className="flex" /></div>

      {/* Two lists, each with its own scroll. On a short screen they scroll as one (globals.css). */}
      <div className="deft-menu-lists flex min-h-0 flex-1 flex-col">
      {/* Settings gets the full sidebar for its own navigation. */}
      {pathname.startsWith('/settings') ? (
        <div className="flex-shrink-0 px-2 py-1">
          <Link href="/dashboard" onClick={handleNav} className="deft-nav-row">
            <PanelLeftOpen size={16} strokeWidth={1.5} /> Back to workspace
          </Link>
        </div>
      ) : <div className={`flex flex-col gap-px px-2 py-1 overflow-y-auto ${contextualContent ? 'flex-none max-h-[50dvh]' : 'flex-1 min-h-0'}`}>
        {visibleNavItems.map((item) => {
          const active = item.kind === 'app'
            ? isAppNavigationGroupActive(pathname, item, appNavItems)
            : isPrimaryNavigationItemActive(pathname, item.href) || isDriveNavActive(pathname, item.href);
          return (
            <Link
              key={item.kind === 'app' ? item.installationId : item.href}
              href={item.href}
              {...ownWindowLink(item)}
              onClick={() => setMobileOpen(false)}
              aria-current={active ? 'page' : undefined}
              className="deft-nav-row flex-shrink-0"
            >
              <PrimaryNavigationIcon item={item} />
              <span className="min-w-0 flex-1 truncate">{item.name}{item.kind === 'core' && item.ownWindow && <span className="sr-only"> (opens in a new tab)</span>}</span>
              <NavigationCount item={item} count={navigationCount(item)} />
            </Link>
          );
        })}
      </div>}

      {/* Scrollable content area — contextual based on pathname */}
      {/* Polish2 P12: the edge fades where more of the list is hidden (it was cut off mid-row above Settings). */}
      {contextualContent && <ScrollFadeArea className="flex-1 overflow-y-auto min-h-0">
        {contextualContent}
      </ScrollFadeArea>}
      </div>

      {/* The person: name and status, Settings and the rest of their menu. */}
      <div className="flex flex-shrink-0 items-center gap-1 px-2 pt-2 pb-[max(env(safe-area-inset-bottom),10px)]">
        <div className="relative flex-shrink-0 ps-1">
          <PersonAvatar name={user?.name} avatarUrl={user?.avatar_url} size={32} />
          {!dnd && !liveOff && (
            <div
              className="absolute -bottom-0.5 -right-0.5 w-[10px] h-[10px] rounded-full"
              style={{ background: 'var(--status-green)', border: '2px solid var(--sidebar-bg)' }}
            />
          )}
        </div>
        <button onClick={() => setStatusModalOpen(true)} className="deft-control flex-1 min-w-0 rounded-[var(--radius-md)] px-1.5 text-left hover:bg-[var(--surface-container-high)]">
          <span
            className="flex items-center gap-1 text-[13px] font-medium leading-[17px]"
            style={{ color: 'var(--on-surface)' }}
          >
            <span className="min-w-0 truncate">{user?.name}</span>
            {/* A place of its own, so a long name never hides it. */}
            {statusEmoji && (
              <span className="max-w-[40%] flex-shrink-0 truncate text-[14px]">{statusEmoji}</span>
            )}
          </span>
          {(dnd || !liveOff) && (
            <span className="block truncate text-[12px] leading-[17px]" style={{ color: 'var(--outline)' }}>
              {dnd ? 'Do Not Disturb' : 'Online'}
            </span>
          )}
        </button>
        {/* The words are beside it; on a phone the bar has the sign. */}
        {dnd && <DoNotDisturbSign decorative className="hidden md:inline-flex" />}
        {!pathname.startsWith('/settings') && (
          <Link href="/settings" onClick={handleNav} title="Settings" aria-label="Settings" className="deft-icon-button flex-shrink-0">
            <Settings size={16} strokeWidth={1.5} />
          </Link>
        )}

        <div>
          <button
            ref={userMenuBtnRef}
            className="deft-icon-button"
            title="More options"
            aria-label="More options"
            onClick={(e) => { e.stopPropagation(); setUserMenuOpen(!userMenuOpen); }}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
          >
            <MoreHorizontal size={16} strokeWidth={1.5} />
          </button>
          <AppMenu
            open={userMenuOpen}
            onClose={() => setUserMenuOpen(false)}
            anchorRef={userMenuBtnRef}
            items={userMenuItems}
            ariaLabel="User menu"
            width={230}
            header={user?.status_emoji || user?.status_text ? (
              <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                {(user.status_emoji || (dndSaved ? DO_NOT_DISTURB.status_emoji : null)) && (
                  <span className="flex-shrink-0">{user.status_emoji || DO_NOT_DISTURB.status_emoji}</span>
                )}
                <div className="min-w-0 flex-1">
                  <span className="block truncate">{user.status_text || ''}</span>
                  {statusEndLabel && (
                    <span className="block truncate text-[11px]" style={{ color: 'var(--outline)' }}>
                      {statusEndLabel}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await clearStatus();
                    setUserMenuOpen(false);
                  }}
                  className="deft-control inline-flex items-center justify-center rounded px-1.5 py-0.5 text-[11px] hover:opacity-70"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  Clear
                </button>
              </div>
            ) : undefined}
          />
        </div>
      </div>
    </>
  );

  const collapsedContent = (
    <div className="deft-menu-lists flex h-full flex-col items-center gap-px px-1.5 py-3">
      {/* Logo (collapsed) */}
      <Link href="/dashboard" title="Dashboard" className="deft-control mb-1 inline-flex flex-shrink-0 items-center justify-center hover:opacity-80 transition-opacity">
        {org?.logo_url
          ? <WorkspaceLogo name={org.name} logoUrl={org.logo_url} size={32} alt={org.name} />
          : <Logo variant="icon" className="w-8 h-8 flex-shrink-0" />}
      </Link>
      <button onClick={toggleCollapsed} title="Expand sidebar" aria-label="Expand sidebar" className="deft-icon-button flex-shrink-0">
        <PanelLeftOpen size={16} strokeWidth={1.5} />
      </button>
      <NotificationBell stacked />
      <SearchButton variant="icon" />

      {/* Nav icons */}
      <div className="mt-1 flex min-h-0 w-full flex-1 flex-col gap-px overflow-y-auto py-1">
        {visibleNavItems.map((item) => {
          const active = item.kind === 'app'
            ? isAppNavigationGroupActive(pathname, item, appNavItems)
            : isPrimaryNavigationItemActive(pathname, item.href) || isDriveNavActive(pathname, item.href);
          const count = navigationCount(item);
          return (
            <Link key={item.kind === 'app' ? item.installationId : item.href} href={item.href} {...ownWindowLink(item)} title={item.name} aria-label={count > 0 ? `${item.name}, ${count} unread` : item.kind === 'core' && item.ownWindow ? `${item.name} (opens in a new tab)` : item.name}
              aria-current={active ? 'page' : undefined}
              className="deft-nav-row flex-shrink-0 flex-col justify-center gap-1 px-0 py-1.5">
              <PrimaryNavigationIcon item={item} />
              <NavigationCount item={item} count={count} />
            </Link>
          );
        })}
      </div>

      <Link href="/settings" title="Settings" aria-label="Settings" className="deft-icon-button flex-shrink-0"><Settings size={16} strokeWidth={1.5} /></Link>
      {dnd && <DoNotDisturbSign className="my-2" />}
      <PersonAvatar name={user?.name} avatarUrl={user?.avatar_url} size={32} className="mt-1" title={user?.name ?? undefined} />
    </div>
  );

  return (
    <>
      {/* On a phone the open menu and its dimmed ground are on the windows' layer, over the notices at the bottom (z 70).
          A window opened from the menu hangs later on the page, so it lies over the menu. */}
      {mobileOpen && (
        <div
          className="deft-scrim md:hidden fixed inset-0 z-[80]"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* The side menu lies on the ground, with no edge of its own. */}
      <aside
        ref={navigationRef}
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen ? 'true' : undefined}
        aria-label={mobileOpen ? 'Navigation' : undefined}
        className={`
          fixed md:relative z-[80] md:z-auto
          h-dvh md:h-full flex flex-col
          md:translate-x-0
          ${mobileOpen ? 'visible translate-x-0' : 'invisible -translate-x-full md:visible md:translate-x-0'}
        `}
        style={{
          // A phone's notch, held sideways, is added to the width, so it takes nothing from the menu.
          width: `calc(${collapsed && !mobileOpen ? '56px' : '240px'} + env(safe-area-inset-left, 0px))`,
          background: 'var(--sidebar-bg)',
          // A phone's menu slides in (Tailwind's translate-x is the translate property). The width is never animated:
          // it would move the page beside it.
          transitionProperty: 'transform, translate',
          transitionDuration: 'var(--motion-slow)',
          transitionTimingFunction: 'var(--ease-enter)',
          overflow: 'hidden',
          paddingLeft: 'env(safe-area-inset-left, 0px)',
        }}
      >
        {collapsed && !mobileOpen ? collapsedContent : sidebarContent}
      </aside>
      {/* Outside the menu's own content, so folding it, or turning a phone, never takes away what was typed in them. */}
      {logOutQuestion}
      {statusModalOpen && <StatusModal onClose={() => setStatusModalOpen(false)} />}
      {pauseDndOpen && <PauseDndModal onClose={() => setPauseDndOpen(false)} />}
      {savedOpen && <SavedMessages onClose={() => setSavedOpen(false)} />}
      {support?.report && <ReportProblemDialog open={helpOpen} onClose={() => setHelpOpen(false)} />}
      {!support?.report && support?.contact_email && <GetHelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} email={support.contact_email} />}
      {createSpaceOpen && typeof document !== 'undefined' && createPortal(
        <CreateSpaceModal onClose={() => setCreateSpaceOpen(false)} />,
        document.body
      )}
    </>
  );
}

/** How long "On lunch" lasts. */
const LUNCH_MINUTES = 30;

function StatusModal({ onClose }: { onClose: () => void }) {
  const { user } = useAuth();
  const { saveStatus } = useOwnStatus();
  // It opens with the status as it is now, and does not change under what is typed.
  const [present] = useState(() => ({ emoji: user?.status_emoji ?? '', text: user?.status_text ?? '', end: user?.status_expires_at ?? null }));
  const [emoji, setEmoji] = useState(present.emoji);
  const [text, setText] = useState(present.text);
  /** When it ends: never, at the present end, or that many minutes after it is saved. */
  const [ends, setEnds] = useState<'never' | 'present' | number>(present.end ? 'present' : 'never');
  const [working, setWorking] = useState<'save' | 'clear' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textRef = useRef<HTMLInputElement>(null);
  // Closed while a save was on its way, and perhaps opened again since: that save has no say in the new window.
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  const presets = [
    { emoji: '\u{1F3E0}', text: 'Working remotely', expires: null },
    { emoji: '\u{1F37D}\u{FE0F}', text: 'On lunch \u2014 back soon', expires: LUNCH_MINUTES },
    { emoji: '\u{1F3D6}\u{FE0F}', text: 'On vacation', expires: null },
    { emoji: '\u{1F3AF}', text: 'Heads down \u2014 do not disturb', expires: null },
    { emoji: '\u{1F912}', text: 'Out sick', expires: null },
  ];

  // The window closes once it is saved. If it could not be, it stays, with what was typed.
  const change = async (kind: 'save' | 'clear', status: OwnStatus, write: () => Promise<Response>) => {
    if (working) return;
    setWorking(kind);
    setError(null);
    try {
      await saveStatus(() => accepted(status, write()));
      if (here.current) onClose();
    } catch {
      if (!here.current) return;
      setError(`Your status could not be ${kind === 'save' ? 'saved' : 'cleared'}. Try again.`);
      setWorking(null);
    }
  };
  const save = () => {
    // An end that passed while the window was open is no end for what is saved now.
    const kept = ends === 'present' && present.end && new Date(present.end).getTime() > Date.now() ? present.end : null;
    const expiresAt = typeof ends === 'number' ? new Date(Date.now() + ends * 60000).toISOString() : kept;
    // Without the spaces around them, as the server keeps them.
    const [picture, words] = [emoji.trim() || null, text.trim() || null];
    return change('save', { status_emoji: picture, status_text: words, status_expires_at: picture || words ? expiresAt : null },
      () => api.patch('/api/users/status', { emoji: picture, text: words, expires_at: expiresAt }));
  };
  const clear = () => change('clear', NO_STATUS, () => api.delete('/api/users/status'));

  return (
    <AppDialog
      onClose={onClose}
      title="Set your status"
      headerActions={<button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button -mr-2 flex-shrink-0"><X size={16} strokeWidth={1.5} /></button>}
      width={360}
      initialFocusRef={textRef}
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={clear} aria-disabled={working !== null} aria-busy={working === 'clear'} className="deft-btn deft-btn-secondary">Clear</button>
          <button type="button" onClick={save} aria-disabled={working !== null} aria-busy={working === 'save'} className="deft-btn deft-btn-primary">Save</button>
        </div>
      )}
    >
      <div className="mb-3 flex gap-2">
        <div className="w-14 flex-shrink-0">
          <input value={emoji} onChange={e => setEmoji(firstWholeCharacters(e.target.value, 2))} placeholder={'\u{1F600}'}
            aria-label="Status emoji" className="deft-input px-1 text-center text-[18px]" />
        </div>
        <input ref={textRef} value={text} onChange={e => setText(e.target.value)} placeholder="What's your status?"
          aria-label="Status" className="deft-input flex-1" />
      </div>
      <label className="mb-3 flex items-center gap-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
        <span className="w-14 flex-shrink-0">Ends</span>
        <select value={ends} onChange={e => setEnds(e.target.value === 'never' || e.target.value === 'present' ? e.target.value : Number(e.target.value))}
          className="deft-input min-w-0 flex-1">
          <option value="never">Does not end</option>
          {present.end && <option value="present">{formatDateTime(present.end)}</option>}
          <option value={LUNCH_MINUTES}>{LUNCH_MINUTES} minutes after you save</option>
        </select>
      </label>
      <div className="-mx-1 flex flex-col">
        {presets.map(p => (
          <button key={p.text} type="button" onClick={() => { setEmoji(p.emoji); setText(p.text); setEnds(p.expires ?? 'never'); }}
            className="deft-menu-item w-full px-2 py-1.5 text-left text-[13px]">
            {p.emoji} {p.text}{p.expires && <span style={{ color: 'var(--on-surface-variant)' }}> · {p.expires} minutes</span>}
          </button>
        ))}
      </div>
      {error && <p role="alert" className="mt-3 text-[13px]" style={{ color: 'var(--error)' }}>{error}</p>}
    </AppDialog>
  );
}

const DND_DURATIONS: readonly ReminderChoice[] = [
  { label: '30 minutes', minutes: 30 },
  { label: '1 hour', minutes: 60 },
  { label: '3 hours', minutes: 180 },
  { label: 'Until tomorrow at 9 AM', minutes: null },
];

/** Runs `run` using a valid profile timezone (falling back safely via `startZone` / `UTC`), restoring the previous zone afterwards. */
function inProfileZone<T>(timezone: string | null | undefined, run: () => T): T {
  const previous = getUserTimezone();
  const target = startZone(timezone);
  if (target === previous) {
    try {
      return run();
    } catch {
      try {
        setUserTimezone('UTC');
        return run();
      } finally {
        setUserTimezone(previous);
      }
    }
  }
  try {
    setUserTimezone(target);
    return run();
  } catch {
    setUserTimezone('UTC');
    return run();
  } finally {
    setUserTimezone(previous);
  }
}

/** Human-readable end time in the profile's timezone (e.g. "Until 3 PM", "Until tomorrow at 9 AM"). */
function formatUntilTime(iso: string, timezone: string | null | undefined, now: Date = new Date()): string | null {
  const trimmed = iso.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(trimmed) && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)
    ? `${trimmed}Z`
    : trimmed;
  const end = new Date(normalized);
  if (!Number.isFinite(end.getTime()) || end.getTime() <= now.getTime()) return null;
  try {
    return inProfileZone(timezone, () => {
      const endIso = end.toISOString();
      const endKey = dateKeyInUserTimezone(end);
      const todayKey = dateKeyInUserTimezone(now);
      const tomorrow = new Date(todayKey);
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      const tomorrowKey = tomorrow.toISOString().slice(0, 10);
      const clean = (formatted: string) => formatted.replace(/:00(?=\s)/, '').replace(/\s+/g, ' ');
      if (endKey === todayKey) return `Until ${clean(formatMessageTime(endIso))}`;
      if (endKey === tomorrowKey) return `Until tomorrow at ${clean(formatMessageTime(endIso))}`;
      return `Until ${clean(formatDateTime(endIso))}`;
    });
  } catch {
    return null;
  }
}

function PauseDndModal({ onClose }: { onClose: () => void }) {
  const { user } = useAuth();
  const { saveStatus } = useOwnStatus();
  const [selected, setSelected] = useState<ReminderChoice | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const firstChoiceRef = useRef<HTMLButtonElement>(null);
  const inFlightRef = useRef(false);
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  const choose = async (choice: ReminderChoice) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSelected(choice);
    setWorking(choice.label);
    setError(null);
    let refusal: string | null = null;
    try {
      const iso = inProfileZone(user?.timezone, () => reminderTime(choice).toISOString());
      await saveStatus(() => accepted(
        { ...DO_NOT_DISTURB, status_expires_at: iso },
        api.patch('/api/users/status', {
          emoji: DO_NOT_DISTURB.status_emoji,
          text: DO_NOT_DISTURB.status_text,
          expires_at: iso,
        }).then(async (response) => {
          if (!response.ok && response.status === 503) {
            const body = await response.json().catch(() => null) as { code?: unknown } | null;
            if (body?.code === 'PAUSED') refusal = PAUSED_WRITE_MESSAGE;
          }
          return response;
        }),
      ));
      if (here.current) onClose();
    } catch {
      inFlightRef.current = false;
      if (!here.current) return;
      setError(refusal ?? 'Do Not Disturb could not be turned on. Try again.');
      setWorking(null);
    }
  };

  return (
    <AppDialog
      onClose={onClose}
      title="Do Not Disturb"
      description="Replaces your current status"
      headerActions={
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button -mr-2 flex-shrink-0">
          <X size={16} strokeWidth={1.5} />
        </button>
      }
      width={360}
      initialFocusRef={firstChoiceRef}
    >
      <div className="-mx-1 flex flex-col gap-1">
        {DND_DURATIONS.map((choice, index) => {
          const chosen = selected?.label === choice.label;
          const busy = working === choice.label;
          return (
            <button
              key={choice.label}
              ref={index === 0 ? firstChoiceRef : undefined}
              type="button"
              onClick={() => { void choose(choice); }}
              aria-disabled={working !== null}
              aria-busy={busy}
              data-selected={chosen ? 'true' : undefined}
              className={`deft-menu-item flex min-h-11! w-full items-center gap-2 px-3 py-2 text-left text-[13px] ${chosen ? 'deft-option-chosen' : ''}`}
            >
              <span className="min-w-0 flex-1">{choice.label}</span>
            </button>
          );
        })}
      </div>
      {error && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="min-w-0 flex-1 text-[13px]" style={{ color: 'var(--error)' }}>{error}</p>
          {selected && (
            <button
              type="button"
              onClick={() => { void choose(selected); }}
              aria-disabled={working !== null}
              className="deft-btn deft-btn-secondary deft-btn-sm"
            >
              Try again
            </button>
          )}
        </div>
      )}
    </AppDialog>
  );
}
