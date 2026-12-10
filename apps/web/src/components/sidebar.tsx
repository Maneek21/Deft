'use client';

import { useState, useEffect, useRef, useCallback, type MouseEvent as ReactMouseEvent } from 'react';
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
import { AppMenu, type AppMenuItem } from './overlay-primitives';
import { getSocket } from '@/lib/socket';

type AgentEmployee = {
  id: string;
  user_id: string;
  name: string;
  role: string;
  avatar_url: string | null;
  is_active: boolean;
  unhealthy?: boolean;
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
  if (item.kind === 'module') return <ModuleIcon token={item.icon} size={18} />;
  if (item.kind === 'app') return <AppWindow size={18} strokeWidth={1.5} />;
  const Icon = item.icon;
  return <Icon size={18} strokeWidth={1.5} />;
}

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
  const { user } = useAuth();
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

  const agentStatusColor = (employee: AgentEmployee) => {
    if (!employee.is_active || employee.unhealthy || employee.required_workspace_skill_installed === false) {
      return 'var(--outline)';
    }
    const status = agentConnectionStatus(employee);
    if (status.tone === 'green') return 'var(--status-green)';
    if (status.tone === 'amber') return 'var(--status-amber)';
    return 'var(--outline)';
  };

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
      <div className="px-3 pt-5 pb-1">
        <div className="flex items-center justify-between px-2 mb-2">
          <span
            className="text-[0.6875rem] font-semibold uppercase tracking-[0.05em]"
            style={{ color: 'var(--outline)' }}
          >
            Spaces
          </span>
          <div className="flex items-center gap-1">
            {canBrowsePublicSpaces(user?.role) && (
              <button
                onClick={() => setBrowseSpacesOpen(true)}
                className="deft-control inline-flex items-center justify-center p-0.5 rounded"
                style={{ color: 'var(--outline)' }}
                title="Browse spaces"
                aria-label="Browse spaces"
              >
                <Compass size={13} strokeWidth={1.5} />
              </button>
            )}
            <button
              onClick={onOpenCreateSpace}
              className="deft-control inline-flex items-center justify-center p-0.5 rounded"
              style={{ color: 'var(--outline)' }}
              title="Create space"
            >
              <Plus size={13} strokeWidth={1.5} />
            </button>
          </div>
        </div>
        {publicSpaces.map((space) => {
          const active = activeSpaceId === space.id && pathname.startsWith('/chat');
          const unread = unreadCounts.get(space.id) || 0;
          const mentions = mentionCounts.get(space.id) || 0;
          const hasUnread = unread > 0;
          const hasMentions = mentions > 0;

          return (
            <div key={space.id} className="relative">
              <Link
                href={`/chat?space=${space.id}`}
                onClick={(event) => handleSpaceLinkClick(event, space.id)}
                className="deft-control deft-control-sm w-full text-left px-2 flex items-center gap-1.5 relative"
                style={{
                  background: active ? 'var(--bg-active)' : 'transparent',
                  color: active ? 'var(--on-surface)' : hasUnread ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                  fontWeight: active ? 500 : hasUnread ? 600 : 500,
                  fontSize: '0.8125rem',
                  borderRadius: '999px',
                  paddingRight: activeHuddles.has(space.id) ? '3rem' : undefined,
                }}
              >
                {space.type === 'private' ? (
                  <Lock size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ opacity: active ? 0.7 : 0.4 }}
                    aria-label="Private channel" role="img" />
                ) : (
                  <Hash size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ opacity: active ? 0.7 : 0.4 }} />
                )}
                <span className="truncate flex-1">{space.name}</span>
                {space.is_muted && (
                  <BellOff size={10} className="flex-shrink-0" style={{ color: 'var(--outline)', opacity: 0.5 }} />
                )}
                {hasMentions ? (
                  <div
                    className="min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[10px] font-bold text-white px-1 flex-shrink-0"
                    style={{ background: 'var(--accent-fill)' }}
                  >
                    {mentions}
                  </div>
                ) : hasUnread ? (
                  <div
                    className="min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[10px] font-medium text-white px-1 flex-shrink-0"
                    style={{ background: 'var(--accent-fill)' }}
                  >
                    {unread > 99 ? '99+' : unread}
                  </div>
                ) : null}
              </Link>
              {HUDDLES_ENABLED && activeHuddles.has(space.id) && (
                <button
                  onClick={(e) => { e.stopPropagation(); joinHuddleBySpace?.(space.id); }}
                  type="button"
                  disabled={huddleBusy}
                  aria-busy={huddleBusy}
                  aria-label={`Join huddle in ${space.name} with ${activeHuddles.get(space.id)!.participants.length} participants`}
                  className="deft-control deft-control-sm absolute right-1 top-1/2 -translate-y-1/2 flex min-w-[44px] items-center justify-center gap-1 text-[9px] font-medium flex-shrink-0 px-1.5 py-0.5 rounded-full hover:opacity-80 disabled:cursor-wait disabled:opacity-60"
                  style={{ background: 'rgba(34,197,94,0.15)', color: '#22c55e' }}
                  title="Join huddle"
                >
                  <Headphones size={10} />
                  {activeHuddles.get(space.id)!.participants.length}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* DMs */}
      <div className="px-3 pt-5 pb-1">
        <div className="flex items-center justify-between px-2 mb-2">
          <span
            className="text-[0.6875rem] font-semibold uppercase tracking-[0.05em]"
            style={{ color: 'var(--outline)' }}
          >
            Direct Messages
          </span>
          <button
            onClick={() => setCreateDmOpen(true)}
            className="deft-control inline-flex items-center justify-center p-0.5 rounded"
            style={{ color: 'var(--outline)' }}
            title="New direct message"
          >
            <Plus size={13} strokeWidth={1.5} />
          </button>
        </div>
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
            const hasUnread = unread > 0;
            const hasMentions = mentions > 0;

            const isGroup = space.type === 'group_dm' || others.length > 1;
            const primary = others[0];
            const isAgent = !isGroup && primary && (primary.kind === 'agent' || primary.kind === 'system');
            const memberStatus = primary ? (presence.get(primary.id) || 'offline') : 'offline';

            const label = isGroup
              ? others.map((m) => m.name?.split(/\s+/)[0]).filter(Boolean).join(', ')
              : (primary?.name ?? 'Unknown');

            const initial = primary?.name?.charAt(0).toUpperCase() ?? '?';

            return (
              <Link
                key={space.id}
                href={`/chat?space=${space.id}`}
                onClick={(event) => handleSpaceLinkClick(event, space.id)}
                className="deft-control deft-control-sm w-full text-left px-2 flex items-center gap-2"
                style={{
                  background: active ? 'var(--bg-active)' : 'transparent',
                  color: active ? 'var(--on-surface)' : hasUnread ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                  fontWeight: active ? 500 : hasUnread ? 600 : 500,
                  fontSize: '0.8125rem',
                  borderRadius: '999px',
                }}
              >
                <div className="relative flex-shrink-0 w-6 h-6">
                  {isGroup ? (
                    <div className="relative w-6 h-6">
                      {others.slice(0, 2).map((m, i) => (
                        m.avatar_url ? (
                          <img
                            key={m.id}
                            src={m.avatar_url}
                            alt=""
                            className="absolute w-[14px] h-[14px] rounded-full object-cover"
                            style={{
                              border: '1.5px solid var(--surface-container-low)',
                              top: i === 0 ? 0 : 'auto',
                              bottom: i === 1 ? 0 : 'auto',
                              left: i === 0 ? 0 : 'auto',
                              right: i === 1 ? 0 : 'auto',
                            }}
                          />
                        ) : (
                          <div
                            key={m.id}
                            className="absolute w-[14px] h-[14px] rounded-full flex items-center justify-center text-[8px] font-medium text-white"
                            style={{
                              background: 'var(--accent-fill)',
                              border: '1.5px solid var(--surface-container-low)',
                              top: i === 0 ? 0 : 'auto',
                              bottom: i === 1 ? 0 : 'auto',
                              left: i === 0 ? 0 : 'auto',
                              right: i === 1 ? 0 : 'auto',
                            }}
                          >
                            {m.name?.charAt(0).toUpperCase() ?? '?'}
                          </div>
                        )
                      ))}
                      {others.length > 2 && (
                        <div
                          className="absolute -bottom-0.5 -right-0.5 text-[8px] font-medium"
                          style={{ color: 'var(--outline)' }}
                        >
                          +{others.length - 2}
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      {primary?.avatar_url ? (
                        <img src={primary.avatar_url} alt="" className="w-6 h-6 rounded-full object-cover" />
                      ) : (
                        <div
                          className="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-medium text-white"
                          style={{ background: 'var(--accent-fill)' }}
                        >
                          {initial}
                        </div>
                      )}
                      {!isAgent && memberStatus !== 'offline' && (
                        <div
                          className="absolute -bottom-0.5 -right-0.5 w-[10px] h-[10px] rounded-full"
                          style={{
                            background: memberStatus === 'online' ? 'var(--status-green)' : 'var(--status-amber)',
                            border: '2px solid var(--surface-container-low)',
                          }}
                        />
                      )}
                    </>
                  )}
                </div>
                <span className="truncate flex-1">{label}</span>
                {isAgent && !hasMentions && !hasUnread && (
                  <span
                    className="text-[9px] font-semibold px-1 py-0 rounded-full flex-shrink-0 leading-[16px]"
                    style={{ background: 'var(--surface-variant)', color: 'var(--on-surface-variant)' }}
                  >
                    AI
                  </span>
                )}
                {hasMentions ? (
                  <div
                    className="min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[10px] font-bold text-white px-1 flex-shrink-0"
                    style={{ background: 'var(--accent-fill)' }}
                  >
                    {mentions}
                  </div>
                ) : hasUnread ? (
                  <div
                    className="min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[10px] font-medium text-white px-1 flex-shrink-0"
                    style={{ background: 'var(--accent-fill)' }}
                  >
                    {unread > 99 ? '99+' : unread}
                  </div>
                ) : null}
              </Link>
            );
          })}
      </div>

      {/* Agent Employees */}
      {agentEmployees.length > 0 && (
        <div className="px-3 pt-5 pb-1">
          <div className="flex items-center justify-between px-2 mb-2">
            <span
              className="text-[0.6875rem] font-semibold uppercase tracking-[0.05em]"
              style={{ color: 'var(--outline)' }}
            >
              Agent Employees
            </span>
          </div>
          {agentEmployees.map((employee) => {
            const initial = employee.name.charAt(0).toUpperCase();
            return (
              <button
                key={employee.id}
                onClick={() => openDmWith(employee.user_id)}
                className="deft-control deft-control-sm w-full text-left px-2 flex items-center gap-2"
                style={{
                  background: 'transparent',
                  color: 'var(--on-surface-variant)',
                  fontWeight: 500,
                  fontSize: '0.8125rem',
                  borderRadius: '999px',
                }}
              >
                <div className="relative flex-shrink-0">
                  {employee.avatar_url ? (
                    <img src={employee.avatar_url} alt="" className="w-6 h-6 rounded-full object-cover" />
                  ) : (
                    <div
                      className="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-medium text-white"
                      style={{ background: 'var(--accent-fill)' }}
                    >
                      {initial}
                    </div>
                  )}
                  <div
                    className="absolute -bottom-0.5 -right-0.5 w-[10px] h-[10px] rounded-full"
                    title={agentConnectionStatus(employee).label}
                    style={{
                      background: agentStatusColor(employee),
                      border: '2px solid var(--surface-container-low)',
                    }}
                  />
                </div>
                <span className="truncate flex-1">{employee.name}</span>
                {(employee.pending_action_count ?? 0) > 0 && (
                  <span
                    className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full flex-shrink-0"
                    style={{ background: 'var(--surface-variant)', color: 'var(--on-surface-variant)' }}
                  >
                    {employee.pending_action_count}
                  </span>
                )}
                <span
                  className="text-[9px] font-semibold uppercase px-1.5 py-0.5 rounded flex-shrink-0"
                  style={{
                    background: 'var(--accent-subtle, rgba(124,107,79,0.12))',
                    color: 'var(--accent)',
                    borderRadius: '4px',
                  }}
                >
                  AI
                </span>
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
      <div className="px-3 pt-3 pb-1">
        <Link
          href="/tasks?view=my"
          onClick={onNav}
          className="deft-control w-full text-left px-2 flex items-center gap-2"
          style={{
            height: '36px',
            background: isMyTasksActive ? 'var(--bg-active)' : 'transparent',
            color: isMyTasksActive ? 'var(--on-surface)' : 'var(--on-surface-variant)',
            fontWeight: isMyTasksActive ? 500 : 500,
            fontSize: '0.8125rem',
            borderRadius: '999px',
          }}
        >
          <User size={18} strokeWidth={1.5} className="flex-shrink-0" style={{ opacity: isMyTasksActive ? 0.7 : 0.4 }} />
          <span className="truncate flex-1">My Tasks</span>
        </Link>
      </div>

      {/* Projects section */}
      <div className="px-3 pt-4 pb-1">
        <div className="flex items-center justify-between px-2 mb-2">
          <span
            className="text-[0.6875rem] font-semibold uppercase tracking-[0.05em]"
            style={{ color: 'var(--outline)' }}
          >
            Projects
          </span>
          {/* Guests can't create projects (the API refuses with 403). */}
          {user?.role !== 'guest' && (
            <button
              onClick={() => setCreateProjectOpen(true)}
              className="deft-control inline-flex items-center justify-center p-0.5 rounded"
              style={{ color: 'var(--outline)' }}
              title="Create project"
            >
              <Plus size={13} strokeWidth={1.5} />
            </button>
          )}
        </div>
        {projects.map((project) => {
          const active = activeProjectId === project.id;
          return (
            <button
              key={project.id}
              onClick={() => { router.push(taskProjectHref(searchParams, project.id)); onNav?.(); }}
              className="deft-control deft-control-sm w-full text-left px-2 flex items-center gap-2"
              style={{
                background: active ? 'var(--bg-active)' : 'transparent',
                color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                fontWeight: active ? 500 : 500,
                fontSize: '0.8125rem',
                borderRadius: '999px',
              }}
            >
              <div
                className="w-5 h-5 rounded flex items-center justify-center text-[10px] font-bold text-white flex-shrink-0"
                style={{ background: project.color || 'var(--outline)' }}
              >
                {project.prefix.charAt(0)}
              </div>
              <span className="truncate flex-1">{project.name}</span>
              <span className="text-[11px] flex-shrink-0" style={{ color: 'var(--outline)', fontFamily: 'var(--font-mono)' }}>
                {project.total_tasks}
              </span>
            </button>
          );
        })}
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
    <nav aria-label={`${app.name} navigation`} className="px-3 pt-4 pb-1">
      <div className="px-2 mb-2 text-[0.6875rem] font-semibold uppercase tracking-[0.05em]" style={{ color: 'var(--outline)' }}>
        {app.name}
      </div>
      {experienceNavigation?.items.map(item => <button
        key={item.id} type="button" disabled={item.disabled}
        onClick={() => { experienceNavigation.select(item.id); onNav(); }}
        aria-current={item.selected ? 'page' : undefined}
        className="deft-control deft-control-sm flex w-full min-w-0 items-center gap-2 rounded-full px-3 text-left text-[0.8125rem] font-medium hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-50"
        style={{ background: item.selected ? 'var(--bg-active)' : undefined, color: item.selected ? 'var(--on-surface)' : 'var(--on-surface-variant)' }}
      ><span className="truncate flex-1">{item.label}</span></button>)}
      {app.links.filter(link => !experienceNavigation?.items.length || !isAppNavigationLinkActive(pathname, link)).map((link) => {
        const active = isAppNavigationLinkActive(pathname, link, searchParams.get('view'));
        return (
          <Link
            key={appNavigationLinkKey(link)}
            href={link.href}
            onClick={onNav}
            aria-current={active ? 'page' : undefined}
            title={link.label}
            className="deft-control deft-control-sm flex w-full min-w-0 items-center gap-2 rounded-full px-2 text-left text-[0.8125rem] font-medium hover:bg-[var(--bg-hover)]"
            style={{
              background: active ? 'var(--bg-active)' : undefined,
              color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
            }}
          >
            <span className="flex-shrink-0" style={{ opacity: active ? 0.7 : 0.4 }}><ModuleIcon token="table" size={18} /></span>
            <span className="truncate flex-1">{link.label}</span>
          </Link>
        );
      })}
      {followUpsHref && <>
        <div className="mx-2 my-2 border-t" style={{ borderColor: 'var(--ghost-border)' }} />
        <Link
          href={followUpsHref}
          onClick={onNav}
          aria-current={followUpsActive ? 'page' : undefined}
          title="Linked tasks"
          className="deft-control deft-control-sm flex w-full min-w-0 items-center gap-2 rounded-full px-2 text-left text-[0.8125rem] font-medium hover:bg-[var(--bg-hover)]"
          style={{
            background: followUpsActive ? 'var(--bg-active)' : undefined,
            color: followUpsActive ? 'var(--on-surface)' : 'var(--on-surface-variant)',
          }}
        >
          <CalendarCheck2 size={18} className="flex-shrink-0" style={{ opacity: followUpsActive ? 0.7 : 0.4 }} />
          <span className="truncate flex-1">Linked tasks</span>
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
    <div className="px-3 pt-5 pb-6 overflow-y-auto">
      {/* Polish2 P10: the sidebar's title, not a second eyebrow over the first group's ("YOUR ACCOUNT"). */}
      <div className="flex items-center px-2 mb-3">
        <h2 className="text-[0.9375rem] font-semibold" style={{ color: 'var(--on-surface)' }}>
          Settings
        </h2>
      </div>
      <div className="space-y-4">
        {primaryGroups.map((group) => (
          <div key={group.label}>
            <div className="px-2 pb-1 text-[0.625rem] font-semibold uppercase tracking-[0.06em]" style={{ color: 'var(--outline)' }}>
              {group.label}
            </div>
            <div className="space-y-0.5">
              {group.items.map((section) => {
                const active = isSettingsItemActive(pathname, section.href);
                return (
                  <Link
                    key={section.href}
                    href={section.href}
                    onClick={onNav}
                    className="deft-control w-full text-left px-2 flex items-center gap-2 block"
                    style={{
                      height: '34px',
                      background: active ? 'var(--bg-active)' : 'transparent',
                      color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                      fontWeight: 500,
                      fontSize: '0.8125rem',
                      borderRadius: '999px',
                    }}
                  >
                    <span className="truncate">{section.name}</span>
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
              className="deft-control deft-control-sm flex w-full items-center justify-between rounded-full px-2 text-left"
              style={{
                background: advancedActive ? 'var(--bg-active)' : 'transparent',
                color: advancedActive ? 'var(--on-surface)' : 'var(--outline)',
              }}
              aria-expanded={advancedOpen}
            >
              <span className="text-[0.625rem] font-semibold uppercase tracking-[0.06em]">{advancedGroup.label}</span>
              <ChevronDown size={13} className={`transition-transform ${advancedOpen ? 'rotate-180' : ''}`} />
            </button>
            {advancedOpen && (
              <div className="mt-1 space-y-0.5">
                {advancedGroup.items.map((section) => {
                  const active = isSettingsItemActive(pathname, section.href);
                  return (
                    <Link
                      key={section.href}
                      href={section.href}
                      onClick={onNav}
                      className="deft-control block flex h-[34px] w-full items-center gap-2 px-2 text-left"
                      style={{
                        background: active ? 'var(--bg-active)' : 'transparent',
                        color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                        fontWeight: 500,
                        fontSize: '0.8125rem',
                        borderRadius: '999px',
                      }}
                    >
                      <span className="truncate">{section.name}</span>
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
  const { user, org, logout } = useAuth();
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
  const [dnd, setDnd] = useState(() => user?.status_text === 'Do Not Disturb');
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
    await api.patch('/api/users/dnd', { enabled: next });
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

  // Close sidebar on mobile when navigating
  const handleNav = () => {
    if (window.innerWidth < 768) setMobileOpen(false);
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
      {/* Logo + org — no border, tonal separation */}
      <div
        className="px-4 flex items-center justify-between flex-shrink-0 safe-top"
        style={{ height: '56px' }}
      >
        <div className="flex items-center gap-2.5">
          <Link href="/dashboard" title="Dashboard" className="deft-control inline-flex items-center hover:opacity-80 transition-opacity">
            <Logo variant="wordmark" className="h-7 w-auto flex-shrink-0" priority />
          </Link>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={toggleCollapsed}
            className="deft-control hidden md:flex p-1 rounded-md items-center justify-center"
            style={{ color: 'var(--outline)' }}
            title="Collapse sidebar"
          >
            <PanelLeftClose size={15} strokeWidth={1.5} />
          </button>
          <button
            onClick={() => setMobileOpen(false)}
            aria-label="Close navigation"
            className="deft-control md:hidden p-1 rounded items-center justify-center"
            style={{ color: 'var(--outline)' }}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Settings gets the full sidebar for its own navigation. */}
      {pathname.startsWith('/settings') ? (
        <Link href="/dashboard" onClick={handleNav} className="deft-control deft-control-lg mx-3 mb-2 flex items-center gap-2 rounded-lg px-3 text-sm hover:bg-[var(--bg-hover)]" style={{ color: 'var(--on-surface-variant)' }}>
          <PanelLeftOpen size={16} /> Back to workspace
        </Link>
      ) : <div className={`px-3 py-1 overflow-y-auto ${contextualContent ? 'flex-none max-h-[50%]' : 'flex-1 min-h-0'}`}>
        {visibleNavItems.map((item) => {
          const active = item.kind === 'app'
            ? isAppNavigationGroupActive(pathname, item, appNavItems)
            : isPrimaryNavigationItemActive(pathname, item.href) || isDriveNavActive(pathname, item.href);
          return (
            <div key={item.kind === 'app' ? item.installationId : item.href}>
              <Link
              href={item.href}
              onClick={() => setMobileOpen(false)}
              className="deft-control relative flex items-center gap-2.5 px-2"
              style={{
                height: '36px',
                color: active ? 'var(--primary)' : 'var(--on-surface-variant)',
                background: active ? 'var(--bg-active)' : 'transparent',
                borderRadius: '999px',
                fontSize: '0.8125rem',
                fontWeight: active ? 500 : 400,
              }}
              >
                <PrimaryNavigationIcon item={item} />
                <span>{item.name}</span>
              {item.kind === 'core' && item.href === '/chat' && totalUnread > 0 && (
                <div
                  className="ml-auto min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[10px] font-bold text-white px-1"
                  style={{ background: 'var(--accent-fill)' }}
                >
                  {totalUnread > 99 ? '99+' : totalUnread}
                </div>
              )}
              {item.kind === 'core' && item.href === '/inbox' && inboxCount > 0 && (
                <div
                  className="ml-auto min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[10px] font-bold text-white px-1"
                  style={{ background: 'var(--danger-fill)' }}
                  title={`${inboxCount} unread item${inboxCount === 1 ? '' : 's'}`}
                >
                  {inboxCount > 99 ? '99+' : inboxCount}
                </div>
              )}
              </Link>
            </div>
          );
        })}
      </div>}

      {/* Scrollable content area — contextual based on pathname */}
      {/* Polish2 P12: the edge fades where more of the list is hidden (it was cut off mid-row above Settings). */}
      {contextualContent && <ScrollFadeArea className="flex-1 overflow-y-auto min-h-0">
        {contextualContent}
      </ScrollFadeArea>}

      {!pathname.startsWith('/settings') && <div className="flex-shrink-0 pt-2" style={{ borderTop: '1px solid var(--outline-variant)' }}><Link href="/settings" onClick={handleNav} className="deft-control deft-control-lg mx-3 mb-2 flex items-center gap-2.5 rounded-lg px-2 text-[0.8125rem] hover:bg-[var(--bg-hover)]" style={{ color: 'var(--on-surface-variant)' }}><Settings size={18} strokeWidth={1.5} /> Settings</Link></div>}

      {/* Bottom user section — no border, tonal separation */}
      <div
        className="px-3 flex items-center gap-2 flex-shrink-0 pb-[max(env(safe-area-inset-bottom),12px)]"
        style={{
          height: '56px',
          background: 'rgba(0,0,0,0.08)',
        }}
      >
        <div className="relative flex-shrink-0">
          {user?.avatar_url ? (
            <img src={user.avatar_url} alt="" className="w-8 h-8 rounded-full object-cover" />
          ) : (
            <div
              className="w-8 h-8 rounded-full flex items-center justify-center text-[12px] font-medium text-white"
              style={{ background: 'var(--accent-fill)' }}
            >
              {user?.name?.charAt(0).toUpperCase()}
            </div>
          )}
          <div
            className="absolute -bottom-0.5 -right-0.5 w-[10px] h-[10px] rounded-full"
            style={{ background: 'var(--status-green)', border: '2px solid var(--surface-container-low)' }}
          />
        </div>
        <button onClick={() => setStatusModalOpen(true)} className="deft-control flex-1 min-w-0 text-left">
          <span
            className="text-[0.8125rem] font-medium truncate block"
            style={{ color: 'var(--on-surface)' }}
          >
            {user?.name}
            {user?.status_emoji && (
              <span className="text-[14px] ml-1">{user.status_emoji}</span>
            )}
          </span>
          <span
            className="text-[0.6875rem] block"
            style={{ color: 'var(--status-green)' }}
          >
            Online
          </span>
        </button>

        <div>
          <button
            ref={userMenuBtnRef}
            className="deft-control inline-flex items-center justify-center p-1.5 rounded-md"
            style={{ color: 'var(--outline)' }}
            title="More options"
            onClick={(e) => { e.stopPropagation(); setUserMenuOpen(!userMenuOpen); }}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
          >
            <MoreHorizontal size={15} strokeWidth={1.5} />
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
                  className="deft-control inline-flex items-center justify-center rounded px-1.5 py-0.5 text-[10px] hover:opacity-70"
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
    <div className="flex flex-col h-full items-center py-3 gap-1">
      {/* Logo (collapsed) */}
      <Link href="/dashboard" title="Dashboard" className="deft-control inline-flex items-center justify-center hover:opacity-80 transition-opacity">
        <Logo variant="icon" className="w-8 h-8 mb-2 flex-shrink-0" />
      </Link>


      {/* Nav icons */}
      {visibleNavItems.map((item) => {
        const active = item.kind === 'app'
          ? isAppNavigationGroupActive(pathname, item, appNavItems)
          : isPrimaryNavigationItemActive(pathname, item.href) || isDriveNavActive(pathname, item.href);
        return (
          <Link key={item.kind === 'app' ? item.installationId : item.href} href={item.href} title={item.name}
            className="deft-control w-9 h-9 flex items-center justify-center rounded-full"
            style={{
              background: active ? 'var(--bg-active)' : 'transparent',
              color: active ? 'var(--primary)' : 'var(--outline)',
            }}>
            <PrimaryNavigationIcon item={item} />
          </Link>
        );
      })}

      <div className="flex-1" />

      <Link href="/settings" title="Settings" className="deft-control flex h-9 w-9 items-center justify-center rounded-lg" style={{ color: 'var(--outline)' }}><Settings size={18} /></Link>

      {/* Expand button */}
      <button onClick={toggleCollapsed} title="Expand sidebar"
        className="deft-control w-9 h-9 flex items-center justify-center rounded-lg"
        style={{ color: 'var(--outline)' }}>
        <PanelLeftOpen size={16} strokeWidth={1.5} />
      </button>

      {/* User avatar */}
      {user?.avatar_url ? (
        <img src={user.avatar_url} alt="" className="w-8 h-8 rounded-full object-cover" />
      ) : (
        <div className="w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-medium text-white"
          style={{ background: 'var(--accent-fill)' }}>
          {user?.name?.charAt(0).toUpperCase()}
        </div>
      )}
    </div>
  );

  return (
    <>
      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="md:hidden fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Sidebar — NO borderRight, tonal layering only */}
      <aside
        ref={navigationRef}
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen ? 'true' : undefined}
        aria-label={mobileOpen ? 'Navigation' : undefined}
        className={`
          fixed md:relative z-[70] md:z-auto
          h-full flex flex-col
          md:translate-x-0
          ${mobileOpen ? 'visible translate-x-0' : 'invisible -translate-x-full md:visible md:translate-x-0'}
        `}
        style={{
          width: collapsed && !mobileOpen ? '48px' : '240px',
          background: 'var(--surface-container-low)',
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
