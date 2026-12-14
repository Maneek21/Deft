'use client';

import { useState, useEffect, useRef, useCallback, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { APPS_ENABLED, HUDDLES_ENABLED } from '@/lib/feature-flags';
import { agentConnectionStatus } from '@/lib/agent-employee-status';
import { registerOpenCreateSpace } from '@/lib/quick-actions';
import { TOGGLE_SIDEBAR_EVENT } from '@/lib/global-shortcuts';
import { getSettingsNavGroups, isSettingsItemActive } from '@/lib/settings-navigation';
import {
  getModuleNavigationItems,
  isPrimaryNavigationItemActive,
  type ModuleNavigationItem,
} from '@/lib/module-navigation';
import { useInstalledModules, useModuleRealtime } from '@/hooks/use-modules';
import { useAppNavigation, useAppRealtime } from '@/hooks/use-apps';
import { appNavigationLinkKey, appNavigationModuleSlug, getAppNavigationItems, getAppNavigationModuleOwner, getVisibleModuleNavigationItems, isAppNavigationGroupActive, isAppNavigationLinkActive, type AppNavigationItem } from '@/lib/app-navigation';
import { useTheme } from './theme-provider';
import { Logo } from './brand/logo';
import { ModuleIcon } from './modules/module-primitives';
import { useExperienceNavigation } from './apps/experience-navigation-context';
import { api } from '@/lib/api';
import { taskProjectHref } from '@/lib/task-surface-url';
import { formatRelative } from '@/lib/time';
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
  Mail,
  ChevronDown,
  AppWindow,
  Compass,
  FolderOpen,
  LifeBuoy,
  type LucideIcon,
} from 'lucide-react';
import { GetHelpDialog, ReportProblemDialog, useSupportConfig } from './report-problem-dialog';
import { CreateSpaceModal } from './create-space-modal';
import { CreateDmModal } from './create-dm-modal';
import { BrowseSpacesModal } from './browse-spaces-modal';
import { canBrowsePublicSpaces } from '@/lib/public-spaces';
import { SavedMessages } from './saved-messages';
import { CreateProjectModal } from './create-project-modal';
import { DriveSidebarContent } from './drive/drive-sidebar';
import { ScrollFadeArea } from './scroll-fade-area';
import { isDriveNavActive } from '@/lib/drive-tree';
import { useInboxCount } from '@/hooks/use-inbox-count';
import { isDoNotDisturbStatus } from '@/lib/notification-toast';
import { AppMenu, type AppMenuItem } from './overlay-primitives';
import { getSocket } from '@/lib/socket';
import { agentStatesByUser } from '@/lib/agent-state';
import { AIBadge } from './ai-badge';
import { AgentStateNote } from './agent-state-note';
import { PersonAvatar } from './person-avatar';
import { SearchButton } from './search-button';
import { NotificationBell } from './notification-bell';
import { DoNotDisturbSign } from './app-header';

type AgentEmployee = {
  id: string;
  user_id: string;
  name: string;
  role: string;
  avatar_url: string | null;
  is_active: boolean;
  unhealthy?: boolean;
  daily_cost_cents?: number;
  daily_budget_cents?: number;
  last_heartbeat_at?: string | null;
  last_mcp_call_at?: string | null;
  channel_last_seen_at?: string | null;
  channel_status?: string | null;
  required_workspace_skill_installed?: boolean;
  pending_action_count?: number;
};

type Space = {
  id: string;
  name: string;
  type: string;
  description: string | null;
  is_default: boolean;
  is_muted?: boolean;
  member_ids?: string[];
};

type Project = {
  id: string;
  name: string;
  prefix: string;
  color: string | null;
  task_counter: number;
  total_tasks: number;
  done_tasks: number;
};

type CoreNavigationItem = {
  kind: 'core';
  name: string;
  href: string;
  icon: LucideIcon;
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

function PrimaryNavigationIcon({ item }: { item: PrimaryNavigationItem }) {
  if (item.kind === 'module') return <ModuleIcon token={item.icon} size={16} />;
  if (item.kind === 'app') return <AppWindow size={16} strokeWidth={1.5} />;
  const Icon = item.icon;
  return <Icon size={16} strokeWidth={1.5} />;
}

/** The name above a list in the menu, with its buttons on the right. */
function GroupLabel({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mt-1 flex min-h-8 items-center justify-between gap-2 ps-2.5">
      <span className="deft-label min-w-0 truncate">{children}</span>
      {actions && <div className="flex flex-shrink-0 items-center">{actions}</div>}
    </div>
  );
}

/** A number at the end of a row. What is for you by name takes the highlight; the rest stays quiet. */
function RowCount({ count, forYou = false, className = '' }: { count: number; forYou?: boolean; className?: string }) {
  if (count <= 0) return null;
  return (
    <span className={`deft-count ${forYou ? 'text-white' : ''} ${className}`} style={forYou ? { background: 'var(--accent-fill)' } : undefined}>
      {count > 99 ? '99+' : count}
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
}: {
  spaces: Space[];
  activeSpaceId: string | null;
  onSpaceClick: (id: string) => void;
  presence: Map<string, 'online' | 'idle' | 'offline'>;
  onOpenCreateSpace: () => void;
}) {
  const { user, org } = useAuth();
  const deftyUserId = org?.defty_user_id ?? null;
  const { unreadCounts, mentionCounts, orgMembers, openDmWith, activeHuddles, huddleBusy, joinHuddleBySpace } = useChatContext();
  const pathname = usePathname();
  const router = useRouter();
  const [createDmOpen, setCreateDmOpen] = useState(false);
  const [browseSpacesOpen, setBrowseSpacesOpen] = useState(false);
  const [agentEmployees, setAgentEmployees] = useState<AgentEmployee[]>([]);

  useEffect(() => {
    let active = true;
    const loadAgentEmployees = async () => {
      const res = await api.get('/api/agent-employees?expand=stats');
      if (active && res.ok) setAgentEmployees(await res.json());
    };

    void loadAgentEmployees();
    const interval = window.setInterval(loadAgentEmployees, 30_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const token = window.localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onPresence = (event: { employee_id: string; status: string; last_seen_at: string }) => {
      setAgentEmployees((current) => current.map((employee) => employee.id === event.employee_id
        ? { ...employee, channel_status: event.status, channel_last_seen_at: event.last_seen_at }
        : employee));
    };
    socket.on('agent:presence', onPresence);
    return () => { socket.off('agent:presence', onPresence); };
  }, []);

  const agentStates = agentStatesByUser(agentEmployees);

  const publicSpaces = spaces.filter((s) => s.type === 'public' || s.type === 'private');
  const dmSpaces = spaces.filter((s) => s.type === 'dm' || s.type === 'group_dm');
  const handleSpaceLinkClick = (event: ReactMouseEvent<HTMLAnchorElement>, id: string) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    onSpaceClick(id);
  };

  return (
    <>
      {/* Spaces */}
      <div className="flex flex-col gap-px px-2 pb-1.5">
        <GroupLabel actions={(
          <>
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
        {publicSpaces.map((space) => {
          const active = activeSpaceId === space.id && pathname.startsWith('/chat');
          const unread = unreadCounts.get(space.id) || 0;
          const mentions = mentionCounts.get(space.id) || 0;
          const hasUnread = unread > 0 || mentions > 0;

          return (
            <div key={space.id} className="relative">
              <Link
                href={`/chat?space=${space.id}`}
                onClick={(event) => handleSpaceLinkClick(event, space.id)}
                aria-current={active ? 'page' : undefined}
                className={`deft-nav-row ${rowWeight(hasUnread)}`}
                style={{ paddingRight: HUDDLES_ENABLED && activeHuddles.has(space.id) ? '3.25rem' : undefined }}
              >
                {space.type === 'private'
                  ? <Lock size={16} strokeWidth={1.5} aria-label="Private channel" role="img" />
                  : <Hash size={16} strokeWidth={1.5} />}
                <span className="min-w-0 flex-1 truncate">{space.name}</span>
                {space.is_muted && (
                  <span className="inline-flex flex-shrink-0" style={{ color: 'var(--outline)' }}><BellOff size={12} strokeWidth={1.5} /></span>
                )}
                <RowCount count={mentions || unread} forYou={mentions > 0} />
              </Link>
              {HUDDLES_ENABLED && activeHuddles.has(space.id) && (
                <button
                  onClick={(e) => { e.stopPropagation(); joinHuddleBySpace?.(space.id); }}
                  type="button"
                  disabled={huddleBusy}
                  aria-busy={huddleBusy}
                  aria-label={`Join huddle in ${space.name} with ${activeHuddles.get(space.id)!.participants.length} participants`}
                  className="deft-control absolute right-1 top-1/2 flex min-w-[44px] flex-shrink-0 -translate-y-1/2 items-center justify-center gap-1 rounded-full px-1.5 py-1 text-[11px] font-medium hover:opacity-80 disabled:cursor-wait disabled:opacity-60"
                  style={{ background: 'var(--success-container)', color: 'var(--success)' }}
                  title="Join huddle"
                >
                  <Headphones size={12} />
                  {activeHuddles.get(space.id)!.participants.length}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* DMs */}
      <div className="flex flex-col gap-px px-2 pb-1.5">
        <GroupLabel actions={(
          <button onClick={() => setCreateDmOpen(true)} className="deft-icon-button" title="New direct message" aria-label="New direct message">
            <Plus size={14} strokeWidth={1.5} />
          </button>
        )}>Direct messages</GroupLabel>
        {dmSpaces
          .slice()
          .sort((a, b) => {
            // Pin Defty's 1:1 DM at top
            const aHasDefty = (a.member_ids ?? []).some((id) => orgMembers.find((m) => m.id === id)?.email === 'deft-agent@system.local');
            const bHasDefty = (b.member_ids ?? []).some((id) => orgMembers.find((m) => m.id === id)?.email === 'deft-agent@system.local');
            if (a.type === 'dm' && aHasDefty && !(b.type === 'dm' && bHasDefty)) return -1;
            if (b.type === 'dm' && bHasDefty && !(a.type === 'dm' && aHasDefty)) return 1;
            // Then 1:1 DMs before group DMs
            if (a.type === 'dm' && b.type !== 'dm') return -1;
            if (b.type === 'dm' && a.type !== 'dm') return 1;
            return (a.name || '').localeCompare(b.name || '');
          })
          .map((space) => {
            const otherIds = (space.member_ids ?? []).filter((id) => id !== user?.id);
            const others = otherIds
              .map((id) => orgMembers.find((m) => m.id === id))
              .filter((m): m is NonNullable<typeof m> => Boolean(m));
            const active = activeSpaceId === space.id && pathname.startsWith('/chat');
            const unread = unreadCounts.get(space.id) || 0;
            const mentions = mentionCounts.get(space.id) || 0;
            const hasUnread = unread > 0 || mentions > 0;

            const isGroup = space.type === 'group_dm' || others.length > 1;
            const primary = others[0];
            const isAgent = !isGroup && primary?.kind === 'agent';
            const agentState = isAgent ? agentStates.get(primary.id) : undefined;
            const memberStatus = primary ? (presence.get(primary.id) || 'offline') : 'offline';

            const label = isGroup
              ? others.map((m) => m.name?.split(/\s+/)[0]).filter(Boolean).join(', ')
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
                <RowCount count={mentions || unread} forYou={mentions > 0} />
              </Link>
            );
          })}
      </div>

      {/* Agent Employees */}
      {agentEmployees.length > 0 && (
        <div className="flex flex-col gap-px px-2 pb-1.5">
          <GroupLabel>Agent employees</GroupLabel>
          {agentEmployees.map((employee) => {
            const agentState = agentStates.get(employee.user_id);
            return (
              <button
                key={employee.id}
                onClick={() => openDmWith(employee.user_id)}
                title={agentConnectionStatus(employee).label}
                className="deft-nav-row"
              >
                <PersonAvatar
                  name={employee.name}
                  avatarUrl={employee.avatar_url}
                  kind="agent"
                  size={24}
                />
                <span className="min-w-0 flex-1 truncate">{employee.name}</span>
                <RowCount count={employee.pending_action_count ?? 0} />
                {agentState ? <AgentStateNote state={agentState} /> : <AIBadge />}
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
  const { user } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [projects, setProjects] = useState<Project[]>([]);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  const currentView = searchParams.get('view');
  const currentProjectId = searchParams.get('project');

  useEffect(() => {
    if (!user) return;
    async function load() {
      const res = await api.get('/api/projects');
      if (res.ok) setProjects(await res.json());
    }
    load();
  }, [user]);

  const isMyTasksActive = currentView === 'my';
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
        {projects.map((project) => (
          <button
            key={project.id}
            onClick={() => { router.push(taskProjectHref(searchParams, project.id)); onNav?.(); }}
            aria-current={activeProjectId === project.id ? 'page' : undefined}
            className="deft-nav-row"
          >
            <span
              className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[11px] font-semibold text-white"
              style={{ background: project.color || 'var(--outline)' }}
            >
              {project.prefix.charAt(0)}
            </span>
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
            <span className="deft-num flex-shrink-0 text-[11px]" style={{ color: 'var(--outline)' }}>
              {project.total_tasks}
            </span>
          </button>
        ))}
      </div>

      {createProjectOpen && typeof document !== 'undefined' && createPortal(
        <CreateProjectModal
          onClose={() => setCreateProjectOpen(false)}
          onCreated={(p) => {
            setProjects((prev) => [...prev, p]);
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
function NavigationCount({ item, chat, notifications, className }: { item: PrimaryNavigationItem; chat: number; notifications: number; className?: string }) {
  if (item.kind !== 'core') return null;
  if (item.href === '/chat') return <RowCount count={chat} className={className} />;
  if (item.href === '/inbox') return <RowCount count={notifications} forYou className={className} />;
  return null;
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
  const { user, logout, refreshUser } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { unreadCounts } = useChatContext();
  const pathname = usePathname();
  const router = useRouter();
  const installedModules = useInstalledModules(Boolean(user && user.role !== 'guest'));
  const appNavigation = useAppNavigation(Boolean(user && user.role !== 'guest'));
  useModuleRealtime();
  useAppRealtime();
  const appNavItems = APPS_ENABLED ? getAppNavigationItems(appNavigation.navigation) : [];
  const moduleNavItems = getModuleNavigationItems(installedModules.modules, user?.role);
  const appNavigationAuthoritative = !appNavigation.isLoading && !appNavigation.error;
  const standaloneModuleNavItems = getVisibleModuleNavigationItems(moduleNavItems, appNavigation.navigation, appNavigationAuthoritative);
  const visibleNavItems: PrimaryNavigationItem[] = [
    ...navItems.slice(0, -1),
    ...appNavItems,
    ...standaloneModuleNavItems,
    navItems[navItems.length - 1],
  ];
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [statusModalOpen, setStatusModalOpen] = useState(false);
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
  const statusIsDnd = isDoNotDisturbStatus(user?.status_text);
  const [dnd, setDnd] = useState(statusIsDnd);
  // Set or ended somewhere else (the search palette, Settings): the sign follows.
  useEffect(() => { setDnd(statusIsDnd); }, [statusIsDnd]);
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
      if (e.key === 'Escape') setMobileOpen(false);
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

  const toggleDnd = async () => {
    const next = !dnd;
    setDnd(next);
    const response = await api.patch('/api/users/dnd', { enabled: next });
    // The bar on a phone and the pop-ups read the person's own record.
    if (response.ok) await refreshUser();
    else setDnd(!next);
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
      label: theme === 'dark' ? 'Light mode' : 'Dark mode',
      icon: theme === 'dark' ? <Sun size={14} strokeWidth={1.5} /> : <Moon size={14} strokeWidth={1.5} />,
      onSelect: toggleTheme,
    },
    {
      label: 'Appearance',
      icon: <Palette size={14} strokeWidth={1.5} />,
      onSelect: () => { handleNav(); router.push('/settings/appearance'); },
    },
    ...(support?.report || support?.contact_email ? [{
      label: support.report ? 'Report a problem' : 'Get help',
      icon: <LifeBuoy size={14} strokeWidth={1.5} />,
      onSelect: () => setHelpOpen(true),
    }] : []),
    {
      label: 'Settings',
      icon: <Settings size={14} strokeWidth={1.5} />,
      onSelect: () => router.push('/settings'),
    },
    {
      label: 'Log out',
      icon: <LogOut size={14} strokeWidth={1.5} />,
      danger: true,
      onSelect: logout,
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
    if (pathname.startsWith('/drive') || pathname.startsWith('/d/')) {
      return <DriveSidebarContent role={user?.role} pathname={pathname} onNav={handleNav} />;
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
      />
    );
  };

  const contextualContent = renderContent();
  const sidebarContent = (
    <>
      {/* The logo, the bell and the fold button. On a phone the bell stays in the bar. */}
      <div className="safe-top flex min-h-14 flex-shrink-0 items-center justify-between ps-4 pe-2">
        <Link href="/dashboard" title="Dashboard" className="deft-control inline-flex items-center hover:opacity-80 transition-opacity">
          <Logo variant="wordmark" className="h-7 w-auto flex-shrink-0" priority />
        </Link>
        <div className="flex items-center">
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

      {/* Settings gets the full sidebar for its own navigation. */}
      {pathname.startsWith('/settings') ? (
        <div className="flex-shrink-0 px-2 py-1">
          <Link href="/dashboard" onClick={handleNav} className="deft-nav-row">
            <PanelLeftOpen size={16} strokeWidth={1.5} /> Back to workspace
          </Link>
        </div>
      ) : <div className={`flex flex-col gap-px px-2 py-1 overflow-y-auto ${contextualContent ? 'flex-none max-h-[50%]' : 'flex-1 min-h-0'}`}>
        {visibleNavItems.map((item) => {
          const active = item.kind === 'app'
            ? isAppNavigationGroupActive(pathname, item, appNavItems)
            : isPrimaryNavigationItemActive(pathname, item.href) || isDriveNavActive(pathname, item.href);
          return (
            <Link
              key={item.kind === 'app' ? item.installationId : item.href}
              href={item.href}
              onClick={() => setMobileOpen(false)}
              aria-current={active ? 'page' : undefined}
              className="deft-nav-row flex-shrink-0"
            >
              <PrimaryNavigationIcon item={item} />
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              <NavigationCount item={item} chat={totalUnread} notifications={inboxCount} />
            </Link>
          );
        })}
      </div>}

      {/* Scrollable content area — contextual based on pathname */}
      {/* Polish2 P12: the edge fades where more of the list is hidden (it was cut off mid-row above Settings). */}
      {contextualContent && <ScrollFadeArea className="flex-1 overflow-y-auto min-h-0">
        {contextualContent}
      </ScrollFadeArea>}

      {/* The person: name and status, Settings and the rest of their menu. */}
      <div className="flex flex-shrink-0 items-center gap-1 px-2 pt-2 pb-[max(env(safe-area-inset-bottom),10px)]">
        <div className="relative flex-shrink-0 ps-1">
          <PersonAvatar name={user?.name} avatarUrl={user?.avatar_url} size={32} />
          {!dnd && (
            <div
              className="absolute -bottom-0.5 -right-0.5 w-[10px] h-[10px] rounded-full"
              style={{ background: 'var(--status-green)', border: '2px solid var(--sidebar-bg)' }}
            />
          )}
        </div>
        <button onClick={() => setStatusModalOpen(true)} className="deft-control flex-1 min-w-0 rounded-[var(--radius-md)] px-1.5 text-left hover:bg-[var(--surface-container-high)]">
          <span
            className="block truncate text-[13px] font-medium leading-[17px]"
            style={{ color: 'var(--on-surface)' }}
          >
            {user?.name}
            {user?.status_emoji && (
              <span className="text-[14px] ml-1">{user.status_emoji}</span>
            )}
          </span>
          <span className="block truncate text-[12px] leading-[17px]" style={{ color: 'var(--outline)' }}>
            {dnd ? 'Do Not Disturb' : 'Online'}
          </span>
        </button>
        {dnd && <DoNotDisturbSign className="hidden md:inline-flex" />}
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
            header={user?.status_emoji ? (
              <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                <span>{user.status_emoji}</span>
                <span className="min-w-0 flex-1 truncate">{user.status_text || ''}</span>
                <button
                  onClick={async () => {
                    await api.delete('/api/users/status');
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
      {statusModalOpen && <StatusModal onClose={() => setStatusModalOpen(false)} />}
      {savedOpen && <SavedMessages onClose={() => setSavedOpen(false)} />}
      {support?.report && <ReportProblemDialog open={helpOpen} onClose={() => setHelpOpen(false)} />}
      {!support?.report && support?.contact_email && <GetHelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} email={support.contact_email} />}
    </>
  );

  const collapsedContent = (
    <div className="flex h-full flex-col items-center gap-px px-1.5 py-3">
      {/* Logo (collapsed) */}
      <Link href="/dashboard" title="Dashboard" className="deft-control mb-1 inline-flex flex-shrink-0 items-center justify-center hover:opacity-80 transition-opacity">
        <Logo variant="icon" className="w-8 h-8 flex-shrink-0" />
      </Link>
      <button onClick={toggleCollapsed} title="Expand sidebar" aria-label="Expand sidebar" className="deft-icon-button flex-shrink-0">
        <PanelLeftOpen size={16} strokeWidth={1.5} />
      </button>
      <NotificationBell />
      <SearchButton variant="icon" />

      {/* Nav icons */}
      <div className="mt-1 flex min-h-0 w-full flex-1 flex-col gap-px overflow-y-auto py-1">
        {visibleNavItems.map((item) => {
          const active = item.kind === 'app'
            ? isAppNavigationGroupActive(pathname, item, appNavItems)
            : isPrimaryNavigationItemActive(pathname, item.href) || isDriveNavActive(pathname, item.href);
          return (
            <Link key={item.kind === 'app' ? item.installationId : item.href} href={item.href} title={item.name} aria-label={item.name}
              aria-current={active ? 'page' : undefined}
              className="deft-nav-row relative flex-shrink-0 justify-center">
              <PrimaryNavigationIcon item={item} />
              <NavigationCount item={item} chat={totalUnread} notifications={inboxCount} className="absolute right-0 top-0" />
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
      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="deft-scrim md:hidden fixed inset-0 z-[60]"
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
          fixed md:relative z-[70] md:z-auto
          h-dvh md:h-full flex flex-col
          md:translate-x-0
          ${mobileOpen ? 'visible translate-x-0' : 'invisible -translate-x-full md:visible md:translate-x-0'}
        `}
        style={{
          width: collapsed && !mobileOpen ? '56px' : '240px',
          background: 'var(--sidebar-bg)',
          transitionProperty: 'transform, width',
          transitionDuration: '200ms',
          transitionTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)',
          overflow: 'hidden',
          paddingLeft: 'env(safe-area-inset-left)',
        }}
      >
        {collapsed && !mobileOpen ? collapsedContent : sidebarContent}
      </aside>
      {createSpaceOpen && typeof document !== 'undefined' && createPortal(
        <CreateSpaceModal onClose={() => setCreateSpaceOpen(false)} />,
        document.body
      )}
    </>
  );
}

function StatusModal({ onClose }: { onClose: () => void }) {
  const [emoji, setEmoji] = useState('');
  const [text, setText] = useState('');
  const [expiresIn, setExpiresIn] = useState<number | null>(null);

  const presets = [
    { emoji: '\u{1F3E0}', text: 'Working remotely', expires: null },
    { emoji: '\u{1F37D}\u{FE0F}', text: 'On lunch \u2014 back soon', expires: 30 },
    { emoji: '\u{1F3D6}\u{FE0F}', text: 'On vacation', expires: null },
    { emoji: '\u{1F3AF}', text: 'Heads down \u2014 do not disturb', expires: null },
    { emoji: '\u{1F912}', text: 'Out sick', expires: null },
  ];

  const save = async () => {
    const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 60000).toISOString() : null;
    await api.patch('/api/users/status', { emoji: emoji || null, text: text || null, expires_at: expiresAt });
    onClose();
  };

  const clear = async () => {
    await api.delete('/api/users/status');
    onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(4px)' }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-[calc(100vw-2rem)] max-w-[360px] max-h-[90vh] overflow-y-auto p-5 rounded-xl" style={{ background: 'var(--surface-container)', boxShadow: 'var(--glass-shadow)' }}>
        <h3 className="text-[0.875rem] font-semibold mb-4" style={{ color: 'var(--on-surface)' }}>Set your status</h3>

        <div className="flex gap-2 mb-3">
          <input value={emoji} onChange={e => setEmoji(e.target.value)} placeholder={'\u{1F600}'} maxLength={2}
            className="w-12 h-10 text-center text-[18px] rounded-lg outline-none"
            style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }} />
          <input value={text} onChange={e => setText(e.target.value)} placeholder="What's your status?"
            className="flex-1 h-10 px-3 text-[0.8125rem] rounded-lg outline-none"
            style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }} />
        </div>

        <div className="space-y-1 mb-4">
          {presets.map(p => (
            <button key={p.text} onClick={() => { setEmoji(p.emoji); setText(p.text); setExpiresIn(p.expires); }}
              className="w-full text-left px-3 py-1.5 rounded-md text-[0.75rem]"
              style={{ color: 'var(--on-surface-variant)' }}>
              {p.emoji} {p.text}
            </button>
          ))}
        </div>

        <div className="flex gap-2">
          <button onClick={save} className="flex-1 h-9 text-[0.8125rem] font-medium text-white rounded-lg"
            style={{ background: 'var(--accent-fill)' }}>Save</button>
          <button onClick={clear} className="px-4 h-9 text-[0.8125rem] rounded-lg"
            style={{ color: 'var(--outline)' }}>Clear</button>
        </div>
      </div>
    </div>,
    document.body
  );
}
