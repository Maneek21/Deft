'use client';

import ConfirmDialog from '@/components/confirm-dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Briefcase,
  Check,
  ChevronDown,
  Clock,
  Copy,
  KeyRound,
  MailPlus,
  PlugZap,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  UserMinus,
  UserPlus,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import { useAuth } from '@/lib/auth-context';
import { buySeatsHref, buySeatsHrefForRefusal } from '@/lib/buy-seats';
import { emailedFrom, INVITE_VALIDATION_GUIDANCE, isValidInviteEmail } from '@/lib/bulk-invite';
import { BulkInvitePanel } from '@/components/bulk-invite-panel';
import { PersonalDriveNote } from './personal-drive-note';
import { GeneralGuestsNotice } from './general-guests-notice';
import { LeadingGuestsNotice } from './leading-guests-notice';
import { PersonAvatar } from '@/components/person-avatar';
import { AIBadge } from '@/components/ai-badge';
import { useAgentStates, useOthersPersonalAgents } from '@/hooks/use-agent-states';
import { currentAgentState } from '@/lib/agent-state';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { selectionInList } from '@/lib/people-selection';
import { memberIdentityLine } from '@/lib/member-identity';
import { zoneText } from '@/lib/time-zones';

const ROLE_OPTIONS = ['admin', 'member', 'guest'] as const;
const FILTERS = ['all', 'humans', 'agents', 'pending', 'inactive'] as const;

type LifecycleStatus = 'active' | 'pending' | 'inactive';

type DirectoryStats = {
  spaces: number;
  assigned_tasks_open: number;
  assigned_tasks_total: number;
  led_projects: number;
  wiki_pages: number;
  /** Not for a guest, except their own. */
  active_mcp_tokens?: number;
  active_api_keys?: number;
  active_oauth_grants?: number;
};

type AgentMeta = {
  id: string;
  name: string | null;
  role: string | null;
  /** Not for a guest, like how it is doing. */
  trust_level?: string | null;
  runtime_kind: string | null;
  certification_status: string | null;
  is_active: boolean | null;
  unhealthy: boolean | null;
  last_mcp_call_at: string | null;
  last_heartbeat_at: string | null;
};

type DirectoryMember = {
  id: string;
  name: string;
  email: string | null;
  kind: 'human' | 'agent';
  avatar_url: string | null;
  title: string | null;
  profile_summary: string | null;
  expertise_tags: string[];
  timezone: string | null;
  status_emoji: string | null;
  status_text: string | null;
  last_seen_at: string | null;
  email_verified: boolean;
  role: string;
  /** Is or was owner or admin: the owner's alone (sent with a member's detail). */
  owner_only?: boolean;
  is_active: boolean;
  joined_at: string | null;
  lifecycle_status: LifecycleStatus;
  pending_invite_id: string | null;
  pending_invite_expires_at: string | null;
  stats: DirectoryStats;
  agent: AgentMeta | null;
};

type InviteRow = {
  id: string;
  email: string;
  role: string;
  user_id: string | null;
  inviter_name: string | null;
  accepted_at: string | null;
  expires_at: string | null;
  created_at: string | null;
  status: 'pending' | 'accepted' | 'expired';
  owner_only?: boolean;
};

type MemberDetail = {
  member: DirectoryMember;
  spaces: Array<{ id: string; name: string; type: string; is_default: boolean; joined_at: string | null }>;
  open_tasks: Array<{ id: string; title: string; status: string; priority: string; due_date: string | null; updated_at: string | null }>;
  led_projects: Array<{ id: string; name: string; prefix: string; is_archived: boolean }>;
  pending_invites: InviteRow[];
  mcp_tokens: Array<{ id: string; name: string; token_prefix: string; scopes: string[]; last_used_at: string | null; created_at: string | null }>;
  oauth_grants: Array<{ id: string; app_name: string; connector_profile: string; scopes: string[]; created_at: string | null; updated_at: string | null }>;
};

type DirectoryResponse = {
  members: DirectoryMember[];
  invites: InviteRow[];
  summary: {
    active: number;
    pending: number;
    inactive: number;
    agents: number;
  };
};

type ShareLink = {
  url: string;
  expiresAt: string | null;
  context: string;
  /** What became of the email, on a hosted workspace. */
  note?: string;
  /** The pending invite it opens: the email may be refused while the link is on screen. */
  inviteId?: string;
};

type OffboardingPreview = {
  /** A live, unfrozen personal drive with a document in it: the remover chooses to hand it on or freeze it. */
  personal_drive_with_documents?: boolean;
  /** The links outside that outlive the membership: those that work, those that don't while their file or doc is in the trash or blocked, and whether links are on for the workspace. */
  links_outside?: { kept: number; waiting: number; on: boolean };
  /** The general room they are in: they leave it when they become a guest. */
  leaves_as_guest?: string | null;
  stops_leading_teams?: { names: string[]; count: number };
  stops_leading_projects?: { names: string[]; count: number };
  /** Active members who can't be given a drive (a paused agent, for one): never offered to receive it. */
  cannot_hold_drive_ids?: string[];
  revoke_now: {
    spaces: Array<{ id: string; name: string; type: string }>;
    /** Rooms the viewer cannot read, counted by type (no names). */
    hidden_spaces?: Record<string, number>;
    teams: Array<{ id: string; name: string; handle: string; role: string }>;
    groups: Array<{ id: string; name: string; handle: string }>;
    secondary_task_assignments: number;
    /** The agents they own, which pause. */
    agents?: Array<{ id: string; name: string; owner_only?: boolean; personal?: boolean }>;
    active_mcp_tokens: number;
    active_api_keys: number;
    active_channel_keys?: number;
    active_oauth_grants: number;
  };
  needs_reassignment: {
    primary_open_tasks: Array<{ id: string; title: string; status: string; priority: string; project_id: string | null }>;
    hidden_primary_open_tasks?: number;
    led_projects: Array<{ id: string; name: string; prefix: string }>;
    led_teams: Array<{ id: string; name: string; handle: string }>;
  };
  counts: {
    spaces: number;
    hidden_spaces?: number;
    teams: number;
    groups: number;
    primary_open_tasks: number;
    secondary_task_assignments: number;
    led_projects: number;
    led_teams: number;
    active_mcp_tokens: number;
    active_api_keys: number;
    active_oauth_grants: number;
  };
};

const HIDDEN_ROOM_LABELS: Record<string, [string, string]> = {
  private: ['private room', 'private rooms'],
  dm: ['direct message', 'direct messages'],
  group_dm: ['group message', 'group messages'],
  agent_conversation: ['agent conversation', 'agent conversations'],
  public: ['archived room', 'archived rooms'],
};

/** Every key that stops working: theirs, their agents', and those they made for other agents. The API counts each once. */
function endingKeyCount({ revoke_now: keys }: OffboardingPreview): number {
  return keys.active_mcp_tokens + keys.active_api_keys + (keys.active_channel_keys ?? 0);
}

function stoppingAgentsText(agents: Array<{ name: string; owner_only?: boolean; personal?: boolean }>, workspaceOwner: boolean): string {
  const list = new Intl.ListFormat('en', { type: 'conjunction' });
  const message = (some: typeof agents, next: (them: string) => string) => (some.length === 0 ? ''
    : `${list.format(some.map(agent => agent.name))} will pause. ${next(some.length === 1 ? 'it' : 'them')}`);
  const shared = agents.filter(agent => !agent.personal);
  const ownerOnly = (agent: { owner_only?: boolean }) => Boolean(!workspaceOwner && agent.owner_only);
  return [
    message(shared.filter(agent => !ownerOnly(agent)), them => `You can take ${them} over from the agents list.`),
    message(shared.filter(ownerOnly), them => `Only the workspace owner can take ${them} over.`),
    // Nobody takes over somebody's own Claude or Codex.
    message(agents.filter(agent => agent.personal), them => `You can delete ${them} from the agents list.`),
  ].filter(Boolean).join(' ');
}

/** "project Apollo", or "projects" with up to three names and how many more. */
function someNamed(kind: 'project' | 'team', all: string[], total: number): string {
  const names = all.slice(0, 3), more = Math.max(total, all.length) - names.length;
  const list = new Intl.ListFormat('en', { type: 'conjunction' }).format(more > 0 ? [...names, `${more} more`] : names);
  return `${kind}${names.length + more === 1 ? '' : 's'} ${list}`;
}

function becomingGuestText({ leaves_as_guest: room, stops_leading_teams: teams, stops_leading_projects: projects }: OffboardingPreview): string {
  return [
    room ? `They leave #${room} and see only the rooms they are in.` : 'They see only the rooms they are in.',
    projects?.names.length ? `The ${someNamed('project', projects.names, projects.count)} will have no lead.` : '',
    // A team can have more than one lead.
    teams?.names.length ? `They stop leading the ${someNamed('team', teams.names, teams.count)}.` : '',
  ].filter(Boolean).join(' ');
}

function counted(count: number, label: string) {
  return `${count} ${label}${count === 1 ? '' : 's'}`;
}

/** The links to people outside that stay when the person leaves; nothing when there are none. */
function stayingLinksText(links: OffboardingPreview['links_outside']): string | null {
  if (!links || links.kept + links.waiting === 0) return null;
  const { kept, waiting, on } = links;
  const said: string[] = [];
  if (kept > 0) {
    const one = kept === 1;
    const does = on ? (one ? 'keeps working' : 'keep working') : (one ? 'stays' : 'stay');
    said.push(`${counted(kept, 'link')} outside they made ${does} until ${one ? 'its' : 'their'} end date.`);
  }
  if (waiting > 0) {
    const one = waiting === 1;
    const what = kept > 0 ? `${waiting} more link${one ? '' : 's'}` : `${counted(waiting, 'link')} outside they made`;
    said.push(`${what} ${one ? 'doesn’t' : 'don’t'} work now, because ${one ? 'its' : 'their'} file or doc is in the trash or blocked.`);
    said.push(`${one ? 'It works' : 'They work'} again if that changes${on ? '' : ' and links outside are on again'}.`);
  }
  if (!on) said.push('No link works while links outside are off.');
  said.push(`You can turn ${kept + waiting === 1 ? 'it' : 'them'} off in Settings, Links outside.`);
  return said.join(' ');
}

/** Counts of what the viewer cannot open: the preview never names those rooms or tasks. */
function hiddenOffboardingSummary(preview: OffboardingPreview): string | null {
  const rooms = Object.entries(preview.revoke_now.hidden_spaces ?? {})
    .filter(([, count]) => count > 0)
    .map(([type, count]) => {
      const [one, many] = HIDDEN_ROOM_LABELS[type] ?? ['room', 'rooms'];
      return `${count} ${count === 1 ? one : many}`;
    });
  const tasks = preview.needs_reassignment.hidden_primary_open_tasks ?? 0;
  const parts = [
    rooms.length ? `${rooms.join(', ')} you're not in` : null,
    tasks > 0 ? `${tasks} open task${tasks === 1 ? '' : 's'} you can't see` : null,
  ].filter(Boolean);
  return parts.length ? `Includes ${parts.join(' and ')}.` : null;
}


function formatExpiry(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const hrs = Math.round((d.getTime() - Date.now()) / 3_600_000);
  if (hrs <= 0) return 'expired';
  if (hrs < 48) return `expires in ${hrs}h`;
  const days = Math.round(hrs / 24);
  return `expires in ${days}d`;
}

function relativeTime(iso: string | null): string {
  if (!iso) return 'Never';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return 'Just now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

function lifecycleTone(status: LifecycleStatus) {
  if (status === 'active') return { label: 'Active', color: 'var(--status-done-fg)', bg: 'var(--status-done-bg)' };
  if (status === 'pending') return { label: 'Pending', color: 'var(--status-review-fg)', bg: 'var(--status-review-bg)' };
  return { label: 'Inactive', color: 'var(--on-surface-variant)', bg: 'var(--surface)' };
}

/**
 * Only the owner manages a member who is an owner or admin, a person or an
 * agent alike (the API also refuses for a former admin; see
 * apps/api/src/lib/membership-guard.ts and lib/agent-management.ts).
 */
function ownerOnly(member: Pick<DirectoryMember, 'role' | 'owner_only'>) {
  // `owner_only` also counts a former admin; without it (an older API), the current role.
  return member.owner_only ?? (member.role === 'owner' || member.role === 'admin');
}

function roleLabel(role: string) {
  return role ? role.charAt(0).toUpperCase() + role.slice(1) : 'Member';
}

const AVATAR_PX = { sm: 32, md: 36, lg: 56 } as const;

function Avatar({ member, deftyUserId, size = 'md' }: { member: Pick<DirectoryMember, 'id' | 'name' | 'avatar_url' | 'kind'>; deftyUserId: string | null; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <PersonAvatar
      name={member.name}
      avatarUrl={member.avatar_url}
      kind={member.kind}
      isDefty={member.id === deftyUserId}
      size={AVATAR_PX[size]}
      fontSize={size === 'lg' ? 17 : 12}
    />
  );
}

function StatCard({ icon: Icon, label, value }: { icon: any; label: string; value: number | string }) {
  return (
    <div className="deft-soft-card min-w-0 p-2.5">
      <div className="flex flex-wrap items-center gap-x-1.5 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
        <Icon size={12} />
        {label}
      </div>
      <div className="mt-1 text-[19px] font-semibold" style={{ color: 'var(--on-surface)' }}>{value}</div>
    </div>
  );
}

function SummaryCard({ icon: Icon, label, value }: { icon: any; label: string; value: number | string }) {
  return (
    <div
      className="deft-soft-card flex min-h-[62px] items-center justify-between gap-2 px-3 py-2"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
          <Icon size={12} />
          <span className="truncate">{label}</span>
        </div>
        <div className="mt-1 text-[22px] font-semibold leading-none" style={{ color: 'var(--on-surface)' }}>{value}</div>
      </div>
    </div>
  );
}

function Pill({ children, tone, className = '' }: { children: React.ReactNode; tone?: { color: string; bg: string }; className?: string }) {
  return (
    <span
      className={`deft-chip min-w-0 whitespace-normal [overflow-wrap:anywhere] ${className}`}
      style={tone ? { color: tone.color, background: tone.bg } : undefined}
    >
      {children}
    </span>
  );
}

const stateTone = (state: string | null) => state === 'Stopped' ? { color: 'var(--status-blocked-fg)', bg: 'var(--status-blocked-bg)' } : undefined;

type SeatStatus = {
  hosted: boolean;
  seats_in_use: number;
  seat_limit: number | null;
  growth_frozen: boolean;
  frozen_reason: string | null;
  /** Sent only to the owner of a hosted workspace whose seats page is set. */
  buy_seats_url?: string | null;
};

/** Opens the control plane's seats page; renders nothing without an address. */
function BuySeatsLink({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <>
      {' '}
      <a href={href} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2" style={{ color: 'var(--accent)' }}>
        Buy more seats
      </a>
    </>
  );
}

/** Hosted workspaces: what became of the email of a pending invite. */
type InviteEmailState = 'queued' | 'sent' | 'not_sent';
const INVITE_EMAIL_TEXT: Record<InviteEmailState, string> = {
  queued: 'Email on its way',
  sent: 'Emailed',
  not_sent: "May not have been emailed. If they don't have the link, reissue it to get a new one.",
};
const EMAIL_STATES_AGAIN_MS = 2 * 60 * 1000;

function inviteEmailNote(email: string, emailed?: boolean): string | undefined {
  if (emailed === undefined) return undefined;
  return emailed
    ? `We're emailing this link to ${email}. You can also send it yourself.`
    : 'This invitation may not have been emailed. Copy the link and send it yourself.';
}

/** Why an action was refused, beside the button that was pressed: `at` is the person or the invite it was for. */
type Refusal = { at: string; reason: string; seatsHref?: string | null };

/** The invite form, as the place of a refusal. */
const INVITE_FORM = 'invite-form';

function RefusalNote({ refusal, at }: { refusal: Refusal | null; at: string }) {
  if (refusal?.at !== at) return null;
  return (
    <p role="alert" ref={bringIntoView} className="w-full rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)] [overflow-wrap:anywhere]">
      {refusal.reason}
      <BuySeatsLink href={refusal.seatsHref ?? null} />
    </p>
  );
}

const FROZEN_REASON_TEXT: Record<string, string> = {
  not_configured: 'seat settings are missing on this server',
  not_fetched_since_start: 'the seat limit has not been confirmed since the server started',
  no_statement: 'no seat limit has been received yet',
  expired: 'the seat limit has expired and could not be renewed',
  statement_invalid: 'the stored seat limit could not be verified',
};

function seatLine(status: SeatStatus): string {
  if (status.growth_frozen) {
    const reason = FROZEN_REASON_TEXT[status.frozen_reason ?? ''] ?? 'the seat limit could not be confirmed';
    return `${status.seats_in_use} seats in use. Adding people is paused because ${reason}. Nobody already here is affected.`;
  }
  return `${status.seats_in_use} of ${status.seat_limit ?? 0} paid seats in use. Guests and agents do not use a seat.`;
}

export default function MembersPage() {
  const { user, org } = useAuth();
  const deftyUserId = org?.defty_user_id ?? null;
  const [members, setMembers] = useState<DirectoryMember[]>([]);
  // The directory says paused and stopped; the agents' own list adds what its program says.
  const agentStates = useAgentStates(members.some((member) => member.agent));
  // Only their owner changes the role of a personal agent, removes it or gives it work.
  const othersPersonalAgents = useOthersPersonalAgents(members.some((member) => member.agent));
  const agentStateOf = (member: DirectoryMember) => (member.agent ? currentAgentState(agentStates, member.id, member.agent) : null);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [summary, setSummary] = useState<DirectoryResponse['summary']>({ active: 0, pending: 0, inactive: 0, agents: 0 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemberDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailFailed, setDetailFailed] = useState<{ refused: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('all');
  const [showInvite, setShowInvite] = useState(false);
  const [showBulkInvite, setShowBulkInvite] = useState(false);
  const [bulkInviteBusy, setBulkInviteBusy] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<string>('member');
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [inviteSeatsHref, setInviteSeatsHref] = useState<string | null>(null);
  /** The open invitation of the address that was just typed, for who may send it again. */
  const [openInvite, setOpenInvite] = useState<Pick<InviteRow, 'id' | 'email'> | null>(null);
  const [shareLink, setShareLink] = useState<ShareLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [roleDropdown, setRoleDropdown] = useState<string | null>(null);
  const [agentConfirmation, setAgentConfirmation] = useState<{ title: string; message: string; confirm: () => void } | null>(null);
  const previewNumber = useRef(0);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // The loaded preview and the member it is for. Each request has a number
  // (offboardingPreviewRequest); only the latest one writes the preview, the
  // error or the loading flag, so a slow answer for someone the dialog has
  // moved on from never lands. Closing the dialog supersedes them all.
  const [offboardingPreviewState, setOffboardingPreviewState] = useState<{ memberId: string; preview: OffboardingPreview } | null>(null);
  const offboardingPreviewRequest = useRef(0);
  // The preview counts only for the member the dialog is removing.
  const offboardingPreview = offboardingPreviewState && offboardingPreviewState.memberId === confirmRemove
    ? offboardingPreviewState.preview
    : null;
  const [offboardingReplacementId, setOffboardingReplacementId] = useState('');
  const [offboardingDriveChoice, setOffboardingDriveChoice] = useState<'hand_over' | 'freeze' | null>(null);
  const [offboardingLoading, setOffboardingLoading] = useState(false);
  const [offboardingError, setOffboardingError] = useState('');
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [workingInviteId, setWorkingInviteId] = useState<string | null>(null);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [seatStatus, setSeatStatus] = useState<SeatStatus | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [directoryFailed, setDirectoryFailed] = useState<{ refused: boolean } | null>(null);

  const isAdmin = user?.role === 'owner' || user?.role === 'admin';

  // By invite. Asked for when the page opens and once more two minutes after an invitation, when the email has
  // normally gone. Only the latest question writes; an answer from an invitation overtakes one still on its way.
  const [emailStates, setEmailStates] = useState<Partial<Record<string, InviteEmailState>>>({});
  const emailStatesRequest = useRef(0);
  const emailStatesTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fetchEmailStates = async () => {
    const request = ++emailStatesRequest.current;
    const answer = await read<{ states: Record<string, InviteEmailState> }>(api.get('/api/members/invites/email-status'));
    if (request !== emailStatesRequest.current || !answer.ok) return;
    // An invite without news is not in the answer: it keeps what the page knows.
    setEmailStates((current) => ({ ...current, ...answer.data.states }));
  };
  const noteEmailed = (answers: Array<{ id: string; emailed?: boolean }>) => {
    emailStatesRequest.current++;
    setEmailStates((current) => ({
      ...current,
      ...Object.fromEntries(answers.map(({ id, emailed }) => [id, emailed === undefined ? undefined : emailed ? 'queued' : 'not_sent'])),
    }));
    if (answers.every(({ emailed }) => emailed === undefined)) return;
    clearTimeout(emailStatesTimer.current);
    emailStatesTimer.current = setTimeout(() => void fetchEmailStates(), EMAIL_STATES_AGAIN_MS);
  };
  const hostedAdmin = isAdmin && seatStatus?.hosted === true;
  useEffect(() => { if (hostedAdmin) void fetchEmailStates(); }, [hostedAdmin]);
  useEffect(() => () => clearTimeout(emailStatesTimer.current), []);

  const showInviteError = (message: string, seatsHref: string | null = null) => {
    setInviteError(message);
    setInviteSeatsHref(seatsHref);
    setOpenInvite(null);
    // What was said about a fresh link was for the address before.
    setRefusal((current) => (current?.at === INVITE_FORM ? null : current));
  };

  // Only the latest directory request writes, the bulk check's too: an older answer that lands late (the one
  // asked before the viewer was known) never moves the selection.
  const directoryRequest = useRef(0);
  // Someone who may no longer see the directory keeps none of it on screen: people, or invitations, their addresses
  // and a link just made. The refusals are counted, so a link asked for before one is not shown after it.
  const refusals = useRef(0);
  /** Call before sending: what it returns shows the link that comes back. */
  const linkAsked = () => {
    const sentAt = refusals.current;
    return (link: ShareLink) => { if (sentAt === refusals.current) setShareLink(link); };
  };
  const clearDirectory = () => {
    refusals.current++;
    previewNumber.current++;
    setAgentConfirmation(null);
    setShareLink(null);
    setMembers([]);
    setInvites([]);
    emailStatesRequest.current++;
    clearTimeout(emailStatesTimer.current);
    setEmailStates({});
    setSummary({ active: 0, pending: 0, inactive: 0, agents: 0 });
    setSelectedId(null);
  };

  const refreshBulkPreflight = async () => {
    if (!isAdmin) return null;
    const request = ++directoryRequest.current;
    const latest = () => request === directoryRequest.current;
    // Asked at the same time, but the directory's answer is judged as soon as it is in: a seat read that fails or
    // hangs must not keep what a refusal takes away on screen.
    const seats = api.get('/api/members/seats').catch(() => null);
    try {
      const dirRes = await api.get('/api/members/directory');
      if (latest()) setDirectoryFailed(dirRes.ok ? null : { refused: dirRes.status === 403 });
      if (dirRes.status === 403) {
        if (latest()) clearDirectory();
        return null;
      }
      const dirData = dirRes.ok ? await dirRes.json() as DirectoryResponse : null;
      if (dirData && latest()) {
        setMembers(dirData.members);
        setInvites(dirData.invites);
        setSummary(dirData.summary);
      }
      const seatsRes = await seats;
      const nextSeats = seatsRes?.ok ? await seatsRes.json() as SeatStatus : null;
      if (latest()) setSeatStatus(nextSeats);
      // A check that was overtaken gives no plan to send.
      if (!latest() || !dirData || !nextSeats) return null;
      return {
        seatStatus: nextSeats,
        existingActiveEmails: dirData.members
          .filter((member) => member.is_active && member.email)
          .map((member) => member.email!),
      };
    } catch {
      if (latest()) setSeatStatus(null);
      return null;
    } finally {
      // It may have taken over from a load still on its way.
      if (latest()) setLoading(false);
    }
  };

  // A superseded answer's caller still gets the invites that answer listed.
  const fetchDirectory = async (removedId?: string): Promise<InviteRow[]> => {
    const request = ++directoryRequest.current;
    const latest = () => request === directoryRequest.current;
    setLoading(true);
    let latestInvites: InviteRow[] = [];
    try {
      const res = await api.get('/api/members/directory');
      if (latest()) setDirectoryFailed(res.ok ? null : { refused: res.status === 403 });
      if (res.status === 403 && latest()) clearDirectory();
      if (res.ok) {
        const data = await res.json() as DirectoryResponse;
        latestInvites = data.invites;
        if (latest()) {
          setMembers(data.members);
          setInvites(data.invites);
          setSummary(data.summary);
          // A pending action may have started before the viewer picked someone else.
          setSelectedId((current) => current && current !== removedId && data.members.some((m) => m.id === current)
            ? current
            : data.members[0]?.id ?? null);
        }
      }
    } catch (error) {
      if (latest()) setDirectoryFailed({ refused: false });
      throw error;
    } finally {
      if (latest()) setLoading(false);
    }
    if (isAdmin && latest()) {
      try {
        const seats = await api.get('/api/members/seats');
        if (!latest()) return latestInvites;
        const nextSeats = seats.ok ? await seats.json() as SeatStatus : null;
        if (latest()) setSeatStatus(nextSeats);
      } catch {
        if (latest()) setSeatStatus(null);
      }
    }
    return latestInvites;
  };

  // Likewise only the latest detail request writes, so a slow answer for a
  // member someone has moved on from never replaces the one they picked.
  const detailRequest = useRef(0);
  const detailMemberId = useRef<string | null>(null);
  const fetchDetail = async (id: string | null) => {
    // A late action must not start a newer request for the previous member.
    if (id !== detailMemberId.current) return;
    const request = ++detailRequest.current;
    setDetailFailed(null);
    if (!id) {
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    setDetailLoading(true);
    const answer = await read<MemberDetail>(api.get(`/api/members/${id}/detail`));
    if (request !== detailRequest.current) return;
    setDetail(answer.ok ? answer.data : null);
    setDetailFailed(answer.ok ? null : { refused: answer.refused });
    setDetailLoading(false);
  };

  useEffect(() => { fetchDirectory().catch(() => {}); }, [isAdmin]);
  useEffect(() => {
    detailMemberId.current = selectedId;
    fetchDetail(selectedId);
  }, [selectedId]);

  const countsUnknown = members.length === 0 && (loading || directoryFailed);

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return members.filter((m) => {
      if (filter === 'humans' && m.kind !== 'human') return false;
      if (filter === 'agents' && m.kind !== 'agent') return false;
      if (filter === 'pending' && m.lifecycle_status !== 'pending') return false;
      if (filter === 'inactive' && m.lifecycle_status !== 'inactive') return false;
      if (!q) return true;
      return [
        m.name,
        m.email ?? '',
        m.title ?? '',
        m.profile_summary ?? '',
        ...m.expertise_tags,
      ].some((value) => value.toLowerCase().includes(q));
    });
  }, [members, filter, search]);

  // Q11: a filter or search that hides the selected person moves the pane to the first match, or clears it.
  const listedIds = useMemo(() => filteredMembers.map((m) => m.id), [filteredMembers]);
  useEffect(() => {
    setSelectedId((current) => selectionInList(current, listedIds));
  }, [listedIds]);
  const detailListed = detail !== null && listedIds.includes(detail.member.id);
  const personalAgentNote = detail ? othersPersonalAgents.get(detail.member.id) : undefined;
  // Whether this viewer may change the shown member's role or remove them.
  const mayChangeMember = detail !== null && detail.member.role !== 'owner' && (user?.role === 'owner' || !ownerOnly(detail.member))
    && detail.member.id !== user?.id && detail.member.is_active && !personalAgentNote;

  const pendingInvites = invites.filter((invite) => invite.status === 'pending');
  const existingActiveEmails = useMemo(
    () => members.filter((member) => member.is_active && member.email).map((member) => member.email!),
    [members],
  );
  const offboardingReplacementOptions = useMemo(() => {
    const removedId = detail?.member.id ?? confirmRemove;
    return members.filter((member) => (
      member.id !== removedId &&
      member.lifecycle_status === 'active' &&
      !othersPersonalAgents.has(member.id)
    ));
  }, [members, detail?.member.id, confirmRemove, othersPersonalAgents]);

  const offboardingHandoffCount = offboardingPreview
    ? offboardingPreview.counts.primary_open_tasks + offboardingPreview.counts.led_projects + offboardingPreview.counts.led_teams
    : 0;
  // The person's personal drive (spec 5.2): when it holds documents the
  // remover chooses to hand it to the replacement or freeze it until the
  // owner hands it on.
  const offboardingHasDrive = offboardingPreview?.personal_drive_with_documents === true;
  // Who can be handed the drive: everyone offered, less those the preview
  // says can't hold it. The picker narrows to them only when the remover
  // chooses to hand the drive over; with "Freeze it", or before a choice, any
  // active member can take the open work, as the API accepts.
  const offboardingDriveHolders = useMemo(() => {
    if (!offboardingHasDrive) return offboardingReplacementOptions;
    const cannotHold = new Set(offboardingPreview?.cannot_hold_drive_ids ?? []);
    return offboardingReplacementOptions.filter((member) => !cannotHold.has(member.id));
  }, [offboardingHasDrive, offboardingPreview, offboardingReplacementOptions]);
  const offboardingDriveTransfer = offboardingHasDrive && offboardingDriveChoice === 'hand_over';
  // A channel-only handoff is optional.
  const offboardingChannelOnly = offboardingHandoffCount === 0
    && (!offboardingHasDrive || offboardingDriveChoice === 'freeze')
    && (offboardingPreview?.counts.spaces ?? 0) > 0;
  const offboardingPickerOptions = offboardingDriveTransfer
    ? offboardingDriveHolders
    : offboardingChannelOnly
      ? offboardingReplacementOptions.filter(member => member.kind === 'human' && member.role !== 'guest')
      : offboardingReplacementOptions;
  // Nobody is picked for the remover: a choice that isn't offered (any more) is no choice.
  const offboardingSelected = offboardingPickerOptions.find((member) => member.id === offboardingReplacementId) ?? null;
  // Who "Hand My drive to" names: the current choice, if they can hold it.
  const offboardingDriveHeir = offboardingDriveHolders.find((member) => member.id === offboardingReplacementId) ?? null;
  const offboardingSendsReplacement = offboardingHandoffCount > 0 || offboardingDriveTransfer || offboardingChannelOnly;

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    showInviteError('');
    setShareLink(null);
    setInviteLoading(true);
    try {
      const showLink = linkAsked();
      const res = await api.post('/api/members/invite', { email: inviteEmail, role: inviteRole });
      const data = await res.json();
      if (!res.ok) {
        const message = data.code === 'VALIDATION_ERROR' && isValidInviteEmail(inviteEmail)
          ? INVITE_VALIDATION_GUIDANCE
          : data.error || 'Failed to create invite';
        showInviteError(message, buySeatsHrefForRefusal(data));
        if (data.code === 'ALREADY_INVITED' && data.invite_id) setOpenInvite({ id: data.invite_id, email: inviteEmail });
        return;
      }
      const { emailed } = emailedFrom(data);
      showLink({
        url: data.invite_url,
        expiresAt: data.expires_at,
        context: `Invite link for ${inviteEmail}`,
        note: inviteEmailNote(inviteEmail, emailed),
      });
      setInviteEmail('');
      setInviteRole('member');
      setShowInvite(false);
      const listed = await fetchDirectory();
      // The list is newest first.
      const made = listed.find((invite) => invite.email.toLowerCase() === inviteEmail.toLowerCase());
      if (made && emailed !== undefined) {
        noteEmailed([{ id: made.id, emailed }]);
        setShareLink((link) => (link && link.url === data.invite_url ? { ...link, inviteId: made.id } : link));
      }
    } catch (err: any) {
      showInviteError(err.message);
    } finally {
      setInviteLoading(false);
    }
  };

  // Use the same preview as removal for changes that also pause agents. `also`
  // says what else the change does; without it, nothing to pause asks nothing.
  const confirmAgentPause = async (memberId: string, title: string, confirm: () => void, { inviteId, also }: { inviteId?: string; also?: (preview: OffboardingPreview) => string } = {}) => {
    const request = ++previewNumber.current;
    setRefusal(null);
    const asked = api.get(`/api/members/${memberId}/offboarding-preview`);
    const answer = await read<OffboardingPreview>(asked);
    if (request !== previewNumber.current) return;
    if (!answer.ok) {
      if (inviteId && (await asked.catch(() => null))?.status === 404) return confirm();
      return setRefusal({ at: inviteId ?? memberId, reason: answer.reason });
    }
    const agents = answer.data.revoke_now.agents ?? [];
    const message = [also?.(answer.data) ?? '', stoppingAgentsText(agents, user?.role === 'owner')].filter(Boolean).join(' ');
    if (!message) return confirm();
    setAgentConfirmation({ title, message, confirm });
  };

  const handleRoleChange = async (memberId: string, newRole: string, confirmed = false) => {
    if (newRole === 'guest' && !confirmed && detail?.member.role !== 'guest') {
      setRoleDropdown(null);
      return confirmAgentPause(memberId, `Make ${detail?.member.name} a guest?`, () => void handleRoleChange(memberId, newRole, true), { also: becomingGuestText });
    }
    setRefusal(null);
    setRoleDropdown(null);
    const asked = api.patch(`/api/members/${memberId}`, { role: newRole });
    const answer = await send(asked.then((res) => res.clone()));
    if (answer.ok) {
      await fetchDirectory();
      await fetchDetail(memberId);
    } else {
      const body = await asked.then((res) => res.json()).catch(() => ({}));
      setRefusal({ at: memberId, reason: answer.reason, seatsHref: buySeatsHrefForRefusal(body) });
    }
  };

  const openRemovePreview = async (memberId: string) => {
    setConfirmRemove(memberId);
    setOffboardingPreviewState(null);
    setOffboardingReplacementId('');
    setOffboardingDriveChoice(null);
    await loadOffboardingPreview(memberId);
  };

  // The preview says what the removal hands over, the personal drive
  // included: removal stays disabled until one has loaded, and a failed load
  // offers a retry.
  const loadOffboardingPreview = async (memberId: string) => {
    const request = ++offboardingPreviewRequest.current;
    const latest = () => request === offboardingPreviewRequest.current;
    setOffboardingPreviewState(null);
    setOffboardingError('');
    setOffboardingLoading(true);
    try {
      const res = await api.get(`/api/members/${memberId}/offboarding-preview`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to load offboarding preview');
      if (latest()) setOffboardingPreviewState({ memberId, preview: data });
    } catch (err: any) {
      if (latest()) setOffboardingError(err.message || 'Failed to load offboarding preview');
    } finally {
      if (latest()) setOffboardingLoading(false);
    }
  };

  const closeRemovePreview = () => {
    // Any preview still on its way is for a dialog that is gone.
    offboardingPreviewRequest.current += 1;
    setConfirmRemove(null);
    setOffboardingPreviewState(null);
    setOffboardingLoading(false);
    setOffboardingReplacementId('');
    setOffboardingDriveChoice(null);
    setOffboardingError('');
  };

  const handleRemove = async (memberId: string) => {
    setRemovingId(memberId);
    setOffboardingError('');
    try {
      const answer = await send(api.delete(`/api/members/${memberId}`, {
        replacement_user_id: offboardingSendsReplacement ? offboardingSelected?.id ?? null : null,
        // Without documents in it, an empty personal drive is just frozen.
        personal_drive: offboardingHasDrive && offboardingDriveChoice === 'hand_over' ? 'hand_over' : 'freeze',
      }));
      if (!answer.ok) return setOffboardingError(answer.reason);
      await fetchDirectory(memberId);
      setDetail((current) => current?.member.id === memberId ? null : current);
      closeRemovePreview();
    } finally {
      setRemovingId(null);
    }
  };

  const handleRecoveryLink = async (m: DirectoryMember) => {
    setRecoveringId(m.id);
    setShareLink(null);
    setRefusal(null);
    const showLink = linkAsked();
    const answer = await read<{ recovery_url: string; expires_at: string }>(api.post(`/api/members/${m.id}/recovery-url`, {}));
    if (answer.ok) {
      showLink({
        url: answer.data.recovery_url,
        expiresAt: answer.data.expires_at,
        context: `Password recovery link for ${m.name}`,
      });
    } else {
      setRefusal({ at: m.id, reason: answer.reason });
    }
    setRecoveringId(null);
  };

  /** `at`: where a refusal is said, when not beside the invitation in the list. */
  const handleReissueInvite = async (invite: Pick<InviteRow, 'id' | 'email'>, at = invite.id) => {
    setWorkingInviteId(invite.id);
    setShareLink(null);
    setRefusal(null);
    const showLink = linkAsked();
    const answer = await read<{ invite_url: string; expires_at: string; email?: string }>(api.post(`/api/members/invites/${invite.id}/reissue`, {}));
    if (answer.ok) {
      const { emailed } = emailedFrom(answer.data);
      noteEmailed([{ id: invite.id, emailed }]);
      showLink({
        url: answer.data.invite_url,
        expiresAt: answer.data.expires_at,
        context: `Fresh invite link for ${invite.email}`,
        note: inviteEmailNote(invite.email, emailed),
        inviteId: invite.id,
      });
      if (at === INVITE_FORM) {
        setInviteEmail('');
        setInviteRole('member');
        setShowInvite(false);
        showInviteError('');
      }
      await fetchDirectory().catch(() => {});
    } else {
      setRefusal({ at, reason: answer.reason });
    }
    setWorkingInviteId(null);
  };

  const handleRevokeInvite = async (invite: InviteRow, confirmed = false) => {
    const invited = members.find(member => invite.user_id ? member.id === invite.user_id : member.email === invite.email);
    if (!confirmed && invited?.is_active) {
      return confirmAgentPause(invited.id, `Revoke the invite for ${invite.email}?`, () => void handleRevokeInvite(invite, true), { inviteId: invite.id });
    }
    setWorkingInviteId(invite.id);
    setRefusal(null);
    const answer = await send(api.delete(`/api/members/invites/${invite.id}`));
    if (answer.ok) {
      setShareLink(null);
      await fetchDirectory();
      if (detail?.pending_invites.some((i) => i.id === invite.id)) {
        await fetchDetail(detail.member.id);
      }
    } else {
      setRefusal({ at: invite.id, reason: answer.reason });
    }
    setWorkingInviteId(null);
  };

  const copyShareLink = async () => {
    if (!shareLink) return;
    if (!(await copyOrShow(shareLink.url))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="h-full overflow-y-auto">
      {agentConfirmation && (
        <ConfirmDialog
          title={agentConfirmation.title}
          message={agentConfirmation.message}
          danger
          onCancel={() => setAgentConfirmation(null)}
          onConfirm={() => { setAgentConfirmation(null); agentConfirmation.confirm(); }}
        />
      )}
      <div className="mx-auto max-w-[1180px] space-y-4 p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">People</h1>
            <p className="mt-1 max-w-2xl text-[13px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
              Manage humans, agent employees, pending invites, access recovery, and workspace offboarding from one place.
            </p>
          </div>
          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                data-testid="open-bulk-invite-btn"
                disabled={bulkInviteBusy}
                onClick={() => {
                  if (bulkInviteBusy) return;
                  setShowBulkInvite(!showBulkInvite);
                  setShowInvite(false);
                  setShareLink(null);
                  showInviteError('');
                }}
                className="deft-btn deft-btn-secondary shrink-0"
              >
                <Users size={14} />
                Bulk invite
              </button>
              <button
                disabled={bulkInviteBusy}
                onClick={() => {
                  if (bulkInviteBusy) return;
                  setShowInvite(!showInvite);
                  setShowBulkInvite(false);
                  setShareLink(null);
                  showInviteError('');
                }}
                className="deft-btn deft-btn-primary shrink-0"
              >
                <UserPlus size={14} />
                <span className="lg:hidden">Invite</span>
                <span className="hidden lg:inline">Invite teammate</span>
              </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <SummaryCard icon={Users} label="Active" value={countsUnknown ? '—' : summary.active} />
          <SummaryCard icon={MailPlus} label="Pending" value={countsUnknown ? '—' : summary.pending} />
          <SummaryCard icon={Bot} label="Agents" value={countsUnknown ? '—' : summary.agents} />
          <SummaryCard icon={UserMinus} label="Inactive" value={countsUnknown ? '—' : summary.inactive} />
        </div>

        {isAdmin && seatStatus?.hosted && (
          <p className="text-[12px]" style={{ color: seatStatus.growth_frozen ? 'var(--error)' : 'var(--on-surface-variant)' }}>
            {seatLine(seatStatus)}
            <BuySeatsLink href={buySeatsHref(seatStatus.buy_seats_url)} />
          </p>
        )}

        {/* The person beside the list may be the one who left the room. */}
        {isAdmin && (members.length > 0 || directoryFailed) && <GeneralGuestsNotice people={members} onRemoved={(id) => void fetchDetail(id)} />}
        {isAdmin && (members.length > 0 || directoryFailed) && <LeadingGuestsNotice people={members} onEnded={(id) => void fetchDetail(id)} />}

        {isAdmin && (showBulkInvite || bulkInviteBusy) && (
          <BulkInvitePanel
            existingActiveEmails={existingActiveEmails}
            invites={invites}
            viewerIsOwner={user?.role === 'owner'}
            seatStatus={seatStatus}
            onRefreshPreflight={refreshBulkPreflight}
            onRefreshDirectory={fetchDirectory}
            onSendingChange={setBulkInviteBusy}
            onEmailed={noteEmailed}
            emailStates={emailStates}
            onClose={() => { if (!bulkInviteBusy) setShowBulkInvite(false); }}
          />
        )}

        {isAdmin && showInvite && (
          <form onSubmit={handleInvite} className="deft-soft-card p-4">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Create an invite link</p>
                <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                  Links expire in 7 days. New teammates appear as pending until they accept and set a password.
                </p>
              </div>
              <button className="deft-icon-button" type="button" onClick={() => setShowInvite(false)} aria-label="Close invite form">
                <X size={16} />
              </button>
            </div>
            {inviteError && (
              <div role="alert" className="mb-3 rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)]">
                {inviteError}
                <BuySeatsLink href={inviteSeatsHref} />
                {openInvite && (
                  <button
                    type="button"
                    disabled={workingInviteId === openInvite.id}
                    onClick={() => handleReissueInvite(openInvite, INVITE_FORM)}
                    className="deft-btn deft-btn-secondary deft-btn-sm mt-2 flex"
                  >
                    <RefreshCw size={12} /> Send the invitation again
                  </button>
                )}
                <RefusalNote refusal={refusal} at={INVITE_FORM} />
              </div>
            )}
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_130px_auto]">
              <input
                type="email"
                value={inviteEmail}
                onChange={e => { setInviteEmail(e.target.value); if (openInvite) showInviteError(''); }}
                placeholder="name@company.com"
                className="deft-input min-w-0"
                required
              />
              <select
                value={inviteRole}
                onChange={e => setInviteRole(e.target.value)}
                className="deft-input"
              >
                {ROLE_OPTIONS.map(r => <option key={r} value={r}>{roleLabel(r)}</option>)}
              </select>
              <button
                type="submit"
                disabled={inviteLoading}
                className="deft-btn deft-btn-primary"
              >
                {inviteLoading ? 'Generating...' : 'Generate'}
              </button>
            </div>
            {inviteRole === 'guest' && (
              <p className="mt-2 text-[12px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
                A guest starts with no channels. Add them to the ones they should see once you have the link.
              </p>
            )}
          </form>
        )}

        {shareLink && (
          <div className="deft-soft-card p-4" style={{ borderColor: 'var(--primary)' }}>
            <div className="mb-2 flex items-start justify-between gap-3">
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{shareLink.context}</p>
                {shareLink.expiresAt && <p className="mt-0.5 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>{formatExpiry(shareLink.expiresAt)}</p>}
                {shareLink.note && <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>{shareLink.inviteId && emailStates[shareLink.inviteId] === 'not_sent' ? inviteEmailNote('', false) : shareLink.note}</p>}
              </div>
              <button className="deft-icon-button" onClick={() => setShareLink(null)} aria-label="Dismiss">
                <X size={14} />
              </button>
            </div>
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <input
                type="text"
                readOnly
                value={shareLink.url}
                onFocus={e => e.currentTarget.select()}
                className="deft-input min-w-0 font-mono"
              />
              <button
                type="button"
                onClick={copyShareLink}
                className={`deft-btn ${copied ? 'deft-btn-primary' : 'deft-btn-secondary'}`}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-[minmax(360px,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_390px]">
          <section className="deft-soft-card min-w-0 overflow-hidden">
            <div className="border-b p-3" style={{ borderColor: 'var(--border-default)' }}>
              <div className="space-y-2">
                <div className="relative min-w-0">
                  <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--on-surface-variant)' }} />
                  <input
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="Search people, roles, expertise..."
                    className="deft-input w-full min-w-0 pl-9"
                  />
                </div>
                <div className="flex flex-wrap gap-1 p-0.5">
                  {FILTERS.map((f) => (
                    <button
                      key={f}
                      onClick={() => setFilter(f)}
                      type="button"
                      className="deft-pill shrink-0"
                      data-active={filter === f}
                      aria-pressed={filter === f}
                    >
                      {f.charAt(0).toUpperCase() + f.slice(1)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div>
              {!loading && directoryFailed && members.length > 0 && (
                <LoadFailed what="people" refused={directoryFailed.refused} onRetry={() => { fetchDirectory().catch(() => {}); }} className="m-3" />
              )}
              {loading ? (
                <div className="p-6 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Loading people...</div>
              ) : directoryFailed && members.length === 0 ? (
                <LoadFailed what="people" refused={directoryFailed.refused} onRetry={() => { fetchDirectory().catch(() => {}); }} className="m-3" />
              ) : filteredMembers.length === 0 ? (
                <div className="p-6 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No people match this filter.</div>
              ) : filteredMembers.map((m) => {
                const tone = lifecycleTone(m.lifecycle_status);
                const selected = selectedId === m.id;
                return (
                  <button
                    key={m.id}
                    onClick={() => setSelectedId(m.id)}
                    className="deft-list-row group flex w-full min-w-0 items-start gap-3 rounded-none border-b border-[var(--ghost-border)] px-3 py-2 text-left font-normal last:border-b-0"
                    data-selected={selected}
                    aria-current={selected ? 'true' : undefined}
                  >
                    <Avatar member={m} deftyUserId={deftyUserId} />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <p title={m.name} className={`truncate text-[14px] ${selected ? 'font-bold' : 'font-medium'}`} style={{ color: 'var(--on-surface)' }}>
                          {m.name}
                          {m.id === user?.id && <span className="ml-1 text-[11px] font-normal" style={{ color: 'var(--on-surface-variant)' }}>(you)</span>}
                        </p>
                        <Pill tone={tone}>{tone.label}</Pill>
                        {m.kind === 'agent' && <AIBadge />}
                      </div>
                      <p className="mt-0.5 truncate text-[12px] font-normal text-[var(--on-surface-variant)]">
                        {m.title || m.email || 'No role title yet'}
                      </p>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        <Pill>{roleLabel(m.role)}</Pill>
                        <Pill>{m.stats.assigned_tasks_open} open {m.stats.assigned_tasks_open === 1 ? 'task' : 'tasks'}</Pill>
                        <Pill className="hidden sm:inline-flex">{m.stats.spaces} {m.stats.spaces === 1 ? 'space' : 'spaces'}</Pill>
                        {agentStateOf(m) && <Pill tone={stateTone(agentStateOf(m))}>{agentStateOf(m)}</Pill>}
                      </div>
                    </div>
                    {selected
                      ? <Check size={14} aria-hidden="true" data-member-chosen="" className="flex-shrink-0" style={{ color: 'var(--primary)' }} />
                      : <ChevronDown size={14} aria-hidden="true" className="-rotate-90 opacity-40" />}
                  </button>
                );
              })}
            </div>

            {isAdmin && pendingInvites.length > 0 && (
              <div className="border-t p-3" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
                  <MailPlus size={13} />
                  Pending invites
                </div>
                <div className="space-y-2">
                  {pendingInvites.map((invite) => (
                    <div key={invite.id} className="grid gap-2 rounded-md p-3 md:grid-cols-[minmax(0,1fr)_auto]" style={{ background: 'var(--surface)' }}>
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{invite.email}</p>
                        <p className="mt-0.5 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                          {roleLabel(invite.role)} - {formatExpiry(invite.expires_at)} - invited by {invite.inviter_name || 'Unknown'}
                        </p>
                        {emailStates[invite.id] && (
                          <p className="mt-0.5 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                            {INVITE_EMAIL_TEXT[emailStates[invite.id]!]}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => handleReissueInvite(invite)}
                          disabled={workingInviteId === invite.id}
                          className="deft-btn deft-btn-secondary deft-btn-sm"
                        >
                          <RefreshCw size={12} />
                          Reissue
                        </button>
                        <button
                          onClick={() => handleRevokeInvite(invite)}
                          disabled={workingInviteId === invite.id}
                          className="deft-btn deft-btn-ghost text-[var(--danger)] hover:!text-[var(--danger)] deft-btn-sm"
                        >
                          <Trash2 size={12} />
                          Revoke
                        </button>
                      </div>
                      <RefusalNote refusal={refusal} at={invite.id} />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <aside className="deft-soft-card min-w-0 p-4 xl:sticky xl:top-4 xl:self-start">
            {detailLoading ? (
              <div className="py-8 text-center text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Loading member detail...</div>
            ) : detailFailed ? (
              <LoadFailed what="this person" refused={detailFailed.refused} onRetry={() => void fetchDetail(selectedId)} />
            ) : !detail || !detailListed ? (
              <div className="py-8 text-center text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
                {listedIds.length === 0 && members.length > 0 ? 'No one to show for this filter.' : 'Select a person to inspect access and work context.'}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex min-w-0 items-start gap-3">
                  <Avatar member={detail.member} deftyUserId={deftyUserId} size="lg" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 title={detail.member.name} className="deft-section-title min-w-0 max-w-full truncate text-[var(--on-surface)]">
                        {detail.member.name}
                      </h3>
                      <Pill tone={lifecycleTone(detail.member.lifecycle_status)}>{lifecycleTone(detail.member.lifecycle_status).label}</Pill>
                      {detail.member.kind === 'agent' && <AIBadge />}
                      {agentStateOf(detail.member) && <Pill tone={stateTone(agentStateOf(detail.member))}>{agentStateOf(detail.member)}</Pill>}
                    </div>
                    {memberIdentityLine(detail.member) && (
                      <p title={detail.member.email ?? undefined} className="mt-1 truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{memberIdentityLine(detail.member)}</p>
                    )}
                    <p className="mt-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{detail.member.title || 'No title set'}</p>
                  </div>
                </div>

                {detail.member.profile_summary && (
                  <p className="rounded-md p-3 text-[12px] leading-relaxed" style={{ background: 'var(--surface)', color: 'var(--on-surface-variant)' }}>
                    {detail.member.profile_summary}
                  </p>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {detail.member.expertise_tags.map((tag) => <Pill key={tag}>{tag}</Pill>)}
                  {detail.member.timezone && <Pill>{zoneText(detail.member.timezone)}</Pill>}
                  {detail.member.status_text && <Pill>{detail.member.status_emoji} {detail.member.status_text}</Pill>}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <StatCard icon={Briefcase} label="Open tasks" value={detail.member.stats.assigned_tasks_open} />
                  <StatCard icon={Users} label="Spaces" value={detail.member.stats.spaces} />
                  <StatCard icon={Activity} label="Knowledge pages" value={detail.member.stats.wiki_pages} />
                  {detail.member.stats.active_mcp_tokens !== undefined && (
                    <StatCard icon={PlugZap} label="AI access" value={detail.member.stats.active_mcp_tokens + (detail.member.stats.active_oauth_grants ?? 0)} />
                  )}
                </div>

                <div className="rounded-xl bg-[var(--surface-container-low)] p-3">
                  <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                    <Clock size={13} />
                    Presence
                  </div>
                  <div className="space-y-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                    <p>Joined {relativeTime(detail.member.joined_at)}</p>
                    <p>Last seen {relativeTime(detail.member.last_seen_at)}</p>
                    <p>Email {detail.member.email_verified ? 'verified' : 'not verified'}</p>
                  </div>
                </div>

                {detail.member.agent && (
                  <div className="rounded-xl bg-[var(--surface-container-low)] p-3">
                    <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                      <Bot size={13} />
                      Agent employee
                    </div>
                    <div className="space-y-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {/* A guest is told which program it is, and when it cannot work. */}
                      {detail.member.agent.trust_level === undefined ? <>
                        <p>{detail.member.agent.runtime_kind || 'custom'}</p>
                        {agentStateOf(detail.member) && <p>{agentStateOf(detail.member)}</p>}
                      </> : <>
                        <p>{detail.member.agent.runtime_kind || 'custom'} - {detail.member.agent.trust_level || 'standard'} trust</p>
                        <p>{agentStateOf(detail.member) ?? 'Healthy'} - {detail.member.agent.certification_status || 'uncertified'}</p>
                        <p>Last MCP call {relativeTime(detail.member.agent.last_mcp_call_at)}</p>
                        <p>Last heartbeat {relativeTime(detail.member.agent.last_heartbeat_at)}</p>
                      </>}
                    </div>
                  </div>
                )}

                {isAdmin && (
                  <div className="rounded-xl bg-[var(--surface-container-low)] p-3">
                    <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                      <Shield size={13} />
                      Admin actions
                    </div>
                    {personalAgentNote && <p className="mb-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{personalAgentNote}</p>}
                    <div className="flex flex-wrap gap-2">
                      {/* Only the owner can make a recovery link for a person who is an owner or admin.
                          Agent accounts can't sign in, so they have none. */}
                      {detail.member.kind === 'human' && detail.member.id !== user?.id && (user?.role === 'owner' || !ownerOnly(detail.member)) && (
                        <button
                          onClick={() => handleRecoveryLink(detail.member)}
                          disabled={recoveringId === detail.member.id}
                          className="deft-btn deft-btn-secondary deft-btn-sm"
                        >
                          <KeyRound size={12} />
                          Recovery link
                        </button>
                      )}

                      {mayChangeMember && (
                        <div className="relative">
                          <button
                            onClick={() => setRoleDropdown(roleDropdown === detail.member.id ? null : detail.member.id)}
                            className="deft-btn deft-btn-secondary deft-btn-sm"
                          >
                            {roleLabel(detail.member.role)}
                            <ChevronDown size={11} />
                          </button>
                          {roleDropdown === detail.member.id && (
                            <>
                              <div className="fixed inset-0 z-10" onClick={() => setRoleDropdown(null)} />
                              <div className="deft-menu-surface absolute left-0 top-full z-20 mt-1 w-32 p-1">
                                {ROLE_OPTIONS.map((r) => (
                                  <button
                                    key={r}
                                    onClick={() => handleRoleChange(detail.member.id, r)}
                                    className="deft-menu-item flex w-full items-center px-3 text-left text-[12px]"
                                    aria-current={detail.member.role === r ? 'true' : undefined}
                                    style={detail.member.role === r ? { color: 'var(--primary)' } : undefined}
                                  >
                                    {roleLabel(r)}
                                  </button>
                                ))}
                              </div>
                            </>
                          )}
                        </div>
                      )}

                      {mayChangeMember && (
                        confirmRemove === detail.member.id ? (
                          <div
                            data-testid="remove-question"
                          className="w-full min-w-0 rounded-xl border border-[var(--outline-variant)] bg-[var(--surface-container-low)] p-3 [overflow-wrap:anywhere] max-w-[420px]"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-[12px] font-semibold" style={{ color: 'var(--on-surface)' }}>Remove {detail.member.name}?</p>
                                <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                                  Deft will revoke workspace access, tokens, app grants, team memberships, group mentions, and secondary task assignments.
                                </p>
                              </div>
                              <button className="deft-icon-button" onClick={closeRemovePreview} aria-label="Cancel removal">
                                <X size={14} />
                              </button>
                            </div>

                            {offboardingLoading ? (
                              <p className="mt-3 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Loading offboarding preview...</p>
                            ) : (
                              <>
                              {/* A refused removal keeps the loaded choices, so another can be picked. */}
                              {offboardingError && (
                              <div className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-2">
                                <p role="alert" className="rounded-[10px] bg-[var(--danger-subtle)] px-2 py-1.5 text-[12px] text-[var(--on-surface)]">{offboardingError}</p>
                                {!offboardingPreview && (
                                  <button
                                    type="button"
                                    data-testid="offboarding-preview-retry"
                                    onClick={() => loadOffboardingPreview(detail.member.id)}
                                    className="deft-btn deft-btn-secondary deft-btn-sm justify-self-start"
                                  >
                                    Try again
                                  </button>
                                )}
                              </div>
                              )}
                              {offboardingPreview && (
                              <div className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-2">
                                <div className="grid grid-cols-3 gap-2">
                                  <StatCard icon={Users} label="Spaces" value={offboardingPreview.counts.spaces} />
                                  <StatCard icon={Briefcase} label="Teams" value={offboardingPreview.counts.teams} />
                                  <StatCard icon={Activity} label="Groups" value={offboardingPreview.counts.groups} />
                                </div>
                                {hiddenOffboardingSummary(offboardingPreview) && (
                                  <p data-testid="offboarding-hidden-summary" className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                                    {hiddenOffboardingSummary(offboardingPreview)}
                                  </p>
                                )}
                                <div className="rounded-md px-2 py-2 text-[11px]" style={{ background: 'var(--card-bg)', color: 'var(--on-surface-variant)' }}>
                                  Also revokes {counted(endingKeyCount(offboardingPreview), 'key')}, {counted(offboardingPreview.counts.active_oauth_grants, 'app grant')}, and {counted(offboardingPreview.counts.secondary_task_assignments, 'secondary task assignment')}.
                                </div>
                                {stayingLinksText(offboardingPreview.links_outside) && (
                                  <p data-testid="offboarding-links" className="rounded-md px-2 py-2 text-[11px]" style={{ background: 'var(--card-bg)', color: 'var(--on-surface-variant)' }}>
                                    {stayingLinksText(offboardingPreview.links_outside)}
                                  </p>
                                )}
                                {(offboardingPreview.revoke_now.agents ?? []).length > 0 && (
                                  <p data-testid="offboarding-agents" className="rounded-md px-2 py-2 text-[11px]" style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' }}>
                                    {stoppingAgentsText(offboardingPreview.revoke_now.agents!, user?.role === 'owner')}
                                  </p>
                                )}
                                {(offboardingHandoffCount > 0 || offboardingHasDrive || offboardingChannelOnly) && (
                                  <div className="grid grid-cols-[minmax(0,1fr)] gap-2 rounded-md px-2 py-2 text-[11px]" style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' }}>
                                    {offboardingHandoffCount > 0 && (
                                      <p>
                                        Transfer ownership for {counted(offboardingPreview.counts.primary_open_tasks, 'open primary task')}, {counted(offboardingPreview.counts.led_projects, 'project')}, and {counted(offboardingPreview.counts.led_teams, 'team lead role')}.
                                      </p>
                                    )}
                                    {offboardingPreview.counts.spaces > 0 && (
                                      <p>
                                        {offboardingChannelOnly && 'Channel handoff is optional. '}
                                        The replacement can manage this member’s public and private channels only where they already belong. Guests and agents can’t take over. Nobody is added.
                                      </p>
                                    )}
                                    <select
                                      data-testid="offboarding-replacement-select"
                                      aria-label={offboardingChannelOnly ? 'Channel manager' : 'Replacement'}
                                      value={offboardingSelected?.id ?? ''}
                                      onChange={(e) => setOffboardingReplacementId(e.target.value)}
                                      className="deft-input w-full min-w-0"
                                      disabled={offboardingPickerOptions.length === 0}
                                    >
                                      {offboardingPickerOptions.length > 0 && <option value="">{offboardingChannelOnly ? 'No channel handoff' : 'Choose a replacement'}</option>}
                                      {offboardingPickerOptions.length === 0 ? (
                                        <option value="">No active replacement available</option>
                                      ) : offboardingPickerOptions.map((member) => (
                                        <option key={member.id} value={member.id}>
                                          {member.name}{member.title ? ` - ${member.title}` : ''}
                                        </option>
                                      ))}
                                    </select>
                                    {offboardingHasDrive && (
                                      <div role="radiogroup" aria-label="Their personal drive" className="grid grid-cols-[minmax(0,1fr)] gap-1">
                                        <label className="deft-control deft-control-sm flex items-center gap-2">
                                          <input
                                            type="radio"
                                            name="offboarding-personal-drive"
                                            data-testid="offboarding-drive-hand-over"
                                            checked={offboardingDriveChoice === 'hand_over'}
                                            onChange={() => setOffboardingDriveChoice('hand_over')}
                                            disabled={offboardingDriveHolders.length === 0}
                                          />
                                          <span>Hand My drive to {offboardingDriveHeir?.name ?? 'the replacement'}</span>
                                        </label>
                                        <label className="deft-control deft-control-sm flex items-center gap-2">
                                          <input
                                            type="radio"
                                            name="offboarding-personal-drive"
                                            data-testid="offboarding-drive-freeze"
                                            checked={offboardingDriveChoice === 'freeze'}
                                            onChange={() => {
                                              setOffboardingDriveChoice('freeze');
                                              if (offboardingHandoffCount === 0) setOffboardingReplacementId('');
                                            }}
                                          />
                                          <span>Freeze it</span>
                                        </label>
                                      </div>
                                    )}
                                  </div>
                                )}
                                {offboardingHasDrive && (offboardingDriveChoice === 'freeze' || (offboardingDriveTransfer && offboardingSelected)) && (
                                  <PersonalDriveNote replacementName={offboardingDriveChoice === 'hand_over' ? offboardingSelected?.name ?? null : null} />
                                )}
                              </div>
                              )}
                              </>
                            )}

                            <div className="mt-3 flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={closeRemovePreview}
                                className="deft-btn deft-btn-secondary deft-btn-sm flex-1"
                              >
                                Cancel
                              </button>
                              <button
                                onClick={() => handleRemove(detail.member.id)}
                                disabled={
                                  offboardingLoading || removingId === detail.member.id || !offboardingPreview
                                  || (offboardingHandoffCount > 0 && !offboardingSelected)
                                  || (offboardingHasDrive && !offboardingDriveChoice)
                                  || (offboardingHasDrive && offboardingDriveChoice === 'hand_over' && !offboardingSelected)
                                }
                                className="deft-btn deft-btn-danger deft-btn-sm flex-1"
                              >
                                {removingId === detail.member.id ? 'Removing...' : offboardingHandoffCount > 0 ? 'Transfer and remove' : 'Confirm remove'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            onClick={() => openRemovePreview(detail.member.id)}
                            className="deft-btn deft-btn-ghost text-[var(--danger)] hover:!text-[var(--danger)] deft-btn-sm"
                          >
                            <Trash2 size={12} />
                            Remove
                          </button>
                        )
                      )}
                      <RefusalNote refusal={refusal} at={detail.member.id} />
                    </div>
                  </div>
                )}

                <div className="rounded-xl bg-[var(--surface-container-low)] p-3">
                  <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                    <UserRound size={13} />
                    Work context
                  </div>
                  <div className="space-y-3">
                    <div>
                      <p className="mb-1 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>Spaces</p>
                      <div className="flex flex-wrap gap-1.5">
                        {detail.spaces.length ? detail.spaces.map((space) => <Pill key={space.id}>#{space.name}</Pill>) : <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No spaces</span>}
                      </div>
                    </div>
                    <div>
                      <p className="mb-1 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>Open tasks</p>
                      <div className="space-y-1">
                        {detail.open_tasks.length ? detail.open_tasks.slice(0, 4).map((task) => (
                          <div key={task.id} className="rounded px-2 py-1.5 text-[12px]" style={{ background: 'var(--card-bg)', color: 'var(--on-surface-variant)' }}>
                            {task.title}
                          </div>
                        )) : <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No open assigned tasks</span>}
                      </div>
                    </div>
                    {detail.mcp_tokens.length > 0 && (
                      <div>
                        <p className="mb-1 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>MCP tokens</p>
                        <div className="space-y-1">
                          {detail.mcp_tokens.map((token) => (
                            <div key={token.id} className="rounded px-2 py-1.5 text-[12px]" style={{ background: 'var(--card-bg)', color: 'var(--on-surface-variant)' }}>
                              {token.name} - {token.token_prefix} - used {relativeTime(token.last_used_at)}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {detail.oauth_grants.length > 0 && (
                      <div>
                        <p className="mb-1 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>Connected AI apps</p>
                        <div className="space-y-1">
                          {detail.oauth_grants.map((grant) => (
                            <div key={grant.id} className="rounded px-2 py-1.5 text-[12px]" style={{ background: 'var(--card-bg)', color: 'var(--on-surface-variant)' }}>
                              {grant.app_name} - {grant.connector_profile}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
