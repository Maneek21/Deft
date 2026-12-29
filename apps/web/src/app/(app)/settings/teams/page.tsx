'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Archive,
  ArchiveRestore,
  Bot,
  Briefcase,
  CalendarDays,
  CheckCircle2,
  CircleDot,
  Clock,
  FileText,
  Layers3,
  Link2,
  Lock,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Shield,
  ShieldCheck,
  Trash2,
  UserPlus,
  UserRound,
  Users,
} from 'lucide-react';
import { api } from '@/lib/api';
import { bringIntoView, read } from '@/lib/settings-request';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { NamingForm } from '@/components/naming-form';
import { priorityVisual } from '@/lib/task-visuals';
import { useAuth } from '@/lib/auth-context';
import { dueDateAsLocalDay } from '@/lib/due-date';
import { getUserTimezone } from '@/lib/time';
import { PersonAvatar } from '@/components/person-avatar';

type Team = {
  id: string;
  name: string;
  handle: string;
  description: string | null;
  type: string;
  visibility: 'private' | 'org';
  avatar_url: string | null;
  color: string | null;
  lead_user_id: string | null;
  default_space_id: string | null;
  is_archived: boolean;
  member_count: number;
  resource_count: number;
  current_user_role: string | null;
};

type Member = {
  id: string;
  user_id: string;
  role: 'lead' | 'member' | 'viewer';
  name: string;
  email: string | null;
  avatar_url: string | null;
  kind: 'human' | 'agent' | 'system';
  title: string | null;
};

type SimpleMember = {
  id: string;
  name: string;
  email: string | null;
  avatar_url: string | null;
  kind?: 'human' | 'agent' | 'system';
  role?: string;
};

type TeamResource = {
  id: string;
  resource_type: string;
  resource_id: string;
  label: string | null;
  access?: 'visible' | 'restricted';
  restricted_reason?: string | null;
  created_at: string;
};

type ResourceOption = {
  id: string;
  label: string;
  hint?: string | null;
};

type TeamSummary = {
  member_count: number;
  agent_count: number;
  resources_by_type: Record<string, number>;
  latest_snapshot: { snapshot_type: string; generated_at: string } | null;
};

type TeamDetail = {
  team: Team;
  lead: { id: string; name: string; email: string | null; avatar_url: string | null } | null;
  members: Member[];
  resources: TeamResource[];
  summary: TeamSummary;
};

type TeamDashboard = {
  generated_at: string;
  data_quality: {
    mode: 'live_summary';
    history_available: boolean;
    snapshot_status: 'snapshot_available' | 'no_snapshot_worker_data';
    source_scope: 'linked_team_resources';
    notes: string[];
  };
  summary: TeamSummary;
  attention: {
    overdue_tasks: number;
    due_soon_tasks: number;
    in_review_tasks: number;
    pending_agent_actions: number;
    top_tasks: Array<{
      id: string;
      title: string;
      status: string;
      priority: string;
      due_date: string | null;
      number: number;
      project_name: string;
      project_prefix: string;
      assignee_name: string | null;
    }>;
  };
  workload: {
    open_tasks: number;
    by_status: Record<string, number>;
    by_owner: Array<{ user_id: string | null; name: string; count: number }>;
  };
  context: {
    linked_projects: number;
    linked_spaces: number;
    linked_wiki_pages: number;
    linked_notes: number;
    linked_calendar_feeds: number;
    linked_agents: number;
    human_members: number;
    agent_members: number;
    latest_snapshot: { snapshot_type: string; generated_at: string } | null;
  };
};

const RESOURCE_LABELS: Record<string, string> = {
  space: 'Spaces',
  project: 'Projects',
  wiki_page: 'Wiki',
  note: 'Notes',
  calendar_feed: 'Calendar',
  task_template: 'Templates',
  agent_employee: 'Agents',
};

const RESOURCE_SINGULAR_LABELS: Record<string, string> = {
  space: 'Space',
  project: 'Project',
  wiki_page: 'Wiki',
  note: 'Note',
  calendar_feed: 'Calendar',
  task_template: 'Template',
  agent_employee: 'Agent',
};

const LINKABLE_RESOURCE_TYPES = ['project', 'space', 'wiki_page', 'agent_employee'] as const;
const TEAM_ROLES = ['lead', 'member', 'viewer'] as const;

/** A list a picker is filled from. Until it has come, an empty picker is not "there are none". */
type Lookup = 'loading' | 'ok' | { refused: boolean };

const RESOURCE_SOURCES: Record<(typeof LINKABLE_RESOURCE_TYPES)[number], { url: string; pageSize?: number; rows: (data: any) => any[]; option: (row: any) => ResourceOption }> = {
  project: {
    url: '/api/projects',
    rows: (data) => (Array.isArray(data) ? data : data.projects ?? []),
    option: (row) => ({ id: row.id, label: row.name, hint: row.prefix }),
  },
  space: {
    url: '/api/spaces',
    rows: (data) => (Array.isArray(data) ? data : data.spaces ?? []),
    option: (row) => ({ id: row.id, label: row.name, hint: row.type }),
  },
  wiki_page: {
    url: '/api/wiki?limit=100',
    // Knowledge answers this many at a time; the picker asks on until it has them all.
    pageSize: 100,
    rows: (data) => (Array.isArray(data) ? data : data.pages ?? data.items ?? []),
    option: (row) => ({ id: row.id, label: row.title || row.name || row.slug, hint: row.kind || row.slug }),
  },
  agent_employee: {
    url: '/api/agent-employees',
    rows: (data) => (Array.isArray(data) ? data : data.agents ?? data.employees ?? []),
    option: (row) => ({ id: row.id, label: row.name || row.slug, hint: row.runtime_kind || row.role }),
  },
};

const STATUS_LABELS: Record<string, string> = {
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  cancelled: 'Cancelled',
};

// Whole characters as a reader sees them (an emoji, a letter with its vowel sign), as the avatar splits them.
const graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const firstCharacter = (word: string) => (graphemes ? Array.from(graphemes.segment(word), (part) => part.segment)[0] : Array.from(word)[0]) ?? '';

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => firstCharacter(part).toUpperCase())
    .join('') || '?';
}

function resourceLabel(type: string) {
  return RESOURCE_LABELS[type] ?? type.replace(/_/g, ' ');
}

function resourceSingularLabel(type: string) {
  return RESOURCE_SINGULAR_LABELS[type] ?? resourceLabel(type);
}

function relativeTime(iso: string | null | undefined) {
  if (!iso) return 'No recent snapshot';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return 'just now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

const AVATAR_PX = { sm: 32, md: 40, lg: 56 } as const;

function Avatar({ name, avatarUrl, kind, isDefty, size = 'md' }: { name: string; avatarUrl?: string | null; kind?: string; isDefty?: boolean; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <PersonAvatar
      name={name}
      avatarUrl={avatarUrl}
      kind={kind}
      isDefty={isDefty}
      initials={initials(name)}
      size={AVATAR_PX[size]}
      fontSize={size === 'lg' ? 17 : size === 'sm' ? 11 : 13}
    />
  );
}

function Pill({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: 'neutral' | 'accent' | 'warning' | 'success' }) {
  const styles = {
    neutral: undefined,
    accent: { color: 'var(--primary)', background: 'var(--bg-active)' },
    warning: { color: 'var(--status-review-fg)', background: 'var(--status-review-bg)' },
    success: { color: 'var(--status-done-fg)', background: 'var(--status-done-bg)' },
  }[tone];
  return (
    <span className="deft-chip" style={styles}>
      {children}
    </span>
  );
}

/** What a guest gets as lead of a team; nothing to say of anybody else. */
const guestLeadText = (person: SimpleMember | undefined) =>
  person?.role === 'guest' ? `${person.name} is a guest. As lead they can change this team and who is in it.` : null;

/** Under a picker that names a lead. */
function GuestLeadNote({ person }: { person: SimpleMember | undefined }) {
  const text = guestLeadText(person);
  return text && (
    <p role="status" className="col-span-full text-[12px] leading-relaxed [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
      {text}
    </p>
  );
}

function MetricCard({ icon: Icon, label, value, tone = 'neutral' }: { icon: any; label: string; value: number | string; tone?: 'neutral' | 'warning' | 'success' | 'accent' }) {
  const colors = {
    neutral: 'var(--on-surface)',
    warning: 'var(--status-review-fg)',
    success: 'var(--status-done-fg)',
    accent: 'var(--primary)',
  };
  return (
    <div className="deft-soft-card min-h-[74px] p-3">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
        <Icon size={12} />
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-2 text-[24px] font-semibold leading-none" style={{ color: colors[tone] }}>
        {value}
      </div>
    </div>
  );
}

function SectionTitle({ icon: Icon, title, eyebrow }: { icon: any; title: string; eyebrow?: string }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <div className="min-w-0">
        {eyebrow && <p className="text-[11px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>{eyebrow}</p>}
        <h3 className="mt-0.5 flex items-center gap-2 truncate text-[14px] font-semibold" style={{ color: 'var(--on-surface)', fontFamily: 'var(--font-heading)' }}>
          <Icon size={15} />
          {title}
        </h3>
      </div>
    </div>
  );
}

export default function TeamsSettingsPage() {
  const { user, org } = useAuth();
  const [teams, setTeams] = useState<Team[]>([]);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [members, setMembers] = useState<SimpleMember[]>([]);
  const [membersLookup, setMembersLookup] = useState<Lookup>('loading');
  const [resourceLookups, setResourceLookups] = useState<Partial<Record<string, Lookup>>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loadedDetail, setLoadedDetail] = useState<TeamDetail | null>(null);
  // Only the chosen team is shown and acted on. An answer for another one may still be on its way.
  const detail = loadedDetail && loadedDetail.team.id === selectedId ? loadedDetail : null;
  const chosenTeam = useRef<string | null>(null);
  chosenTeam.current = selectedId;
  const detailRequest = useRef(0);
  const listRequest = useRef(0);
  const [figuresFailed, setFiguresFailed] = useState<{ refused: boolean } | null>(null);
  const [dashboard, setDashboard] = useState<TeamDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [guestToLead, setGuestToLead] = useState<SimpleMember | null>(null);
  const [createError, setCreateError] = useState('');
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const [detailFailed, setDetailFailed] = useState<{ refused: boolean } | null>(null);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState('');
  const [workingKey, setWorkingKey] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [archiveConfirm, setArchiveConfirm] = useState<'archive' | 'restore' | null>(null);
  const [resourceOptions, setResourceOptions] = useState<Record<string, ResourceOption[]>>({});
  const [memberForm, setMemberForm] = useState<{ user_id: string; role: (typeof TEAM_ROLES)[number] }>({ user_id: '', role: 'member' });
  const [resourceForm, setResourceForm] = useState<{ resource_type: (typeof LINKABLE_RESOURCE_TYPES)[number]; resource_id: string; label: string }>({
    resource_type: 'project',
    resource_id: '',
    label: '',
  });
  const [form, setForm] = useState({
    name: '',
    handle: '',
    description: '',
    visibility: 'org' as 'org' | 'private',
    lead_user_id: '',
  });

  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const canManageSelectedTeam = Boolean(
    detail && (
      isAdmin ||
      detail.team.lead_user_id === user?.id ||
      detail.members.some((member) => member.user_id === user?.id && member.role === 'lead')
    ),
  );

  // Read when a request goes out: an action started before "Show archived" was ticked still asks for them.
  const withArchived = useRef(showArchived);
  withArchived.current = showArchived;

  async function loadTeams(preferredId?: string) {
    const request = ++listRequest.current;
    setLoading(true);
    const answer = await read<Team[]>(api.get(`/api/teams${withArchived.current ? '?include_archived=true' : ''}`));
    if (request !== listRequest.current) return;
    setLoadFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) {
      const rows = answer.data;
      setTeams(rows);
      // The team on screen stays chosen, unless another was asked for or it has left the list.
      const listed = (id: string | null | undefined) => (id && rows.some((team) => team.id === id) ? id : null);
      setSelectedId((current) => listed(preferredId) ?? listed(current) ?? rows[0]?.id ?? null);
    } else if (answer.refused) {
      setTeams([]);
      setSelectedId(null);
    }
    setLoading(false);
  }

  async function loadMembers() {
    setMembersLookup('loading');
    const answer = await read<SimpleMember[]>(api.get('/api/members'));
    if (answer.ok) setMembers(answer.data);
    setMembersLookup(answer.ok ? 'ok' : { refused: answer.refused });
  }

  async function loadResource(type: (typeof LINKABLE_RESOURCE_TYPES)[number]) {
    const source = RESOURCE_SOURCES[type];
    setResourceLookups((prev) => ({ ...prev, [type]: 'loading' }));
    const rows = new Map<string, any>();
    let answer = await read<any>(api.get(source.url));
    for (let page = 2; answer.ok; page++) {
      const batch = source.rows(answer.data);
      const known = rows.size;
      for (const row of batch) rows.set(row.id, row);
      // The end: a page that is not full, or one that brings nothing new.
      if (!source.pageSize || batch.length < source.pageSize || rows.size === known) break;
      answer = await read<any>(api.get(`${source.url}&page=${page}`));
    }
    if (answer.ok) {
      const options = [...rows.values()].map(source.option).filter((row) => row.id && row.label);
      setResourceOptions((prev) => ({ ...prev, [type]: options }));
    }
    setResourceLookups((prev) => ({ ...prev, [type]: answer.ok ? 'ok' : { refused: answer.refused } }));
  }

  async function loadTeamDetail(teamId: string | null) {
    // A reload asked for by something done to a team that is no longer chosen is dropped.
    if (teamId && teamId !== chosenTeam.current) return;
    const request = ++detailRequest.current;
    if (!teamId) {
      setLoadedDetail(null);
      setDashboard(null);
      setDetailFailed(null);
      setFiguresFailed(null);
      setDetailLoading(false);
      return;
    }
    setDetailLoading(true);
    setDetailFailed(null);
    const [team, figures] = await Promise.all([
      read<TeamDetail>(api.get(`/api/teams/${teamId}`)),
      // Overdue and due soon are the viewer's days, as on the dashboard.
      read<any>(api.get(`/api/teams/${teamId}/dashboard?tz=${encodeURIComponent(getUserTimezone())}`)),
    ]);
    if (request !== detailRequest.current) return;
    setLoadedDetail(team.ok ? team.data : null);
    setDetailFailed(team.ok ? null : { refused: team.refused });
    setDashboard(figures.ok ? figures.data : null);
    setFiguresFailed(figures.ok ? null : { refused: figures.refused });
    setDetailLoading(false);
  }

  useEffect(() => {
    loadMembers();
    LINKABLE_RESOURCE_TYPES.forEach((type) => void loadResource(type));
  }, []);

  useEffect(() => {
    loadTeams();
  }, [showArchived]);

  useEffect(() => {
    setEditing(false);
    loadTeamDetail(selectedId);
  }, [selectedId]);

  useEffect(() => {
    setArchiveConfirm(null);
  }, [selectedId, detail?.team.is_archived]);

  const filteredTeams = useMemo(() => {
    const q = query.trim().toLowerCase();
    return teams.filter((team) => {
      if (!showArchived && team.is_archived) return false;
      if (!q) return true;
      return [team.name, team.handle, team.description ?? '', team.type].some((value) => value.toLowerCase().includes(q));
    });
  }, [teams, query, showArchived]);

  const countsUnknown = teams.length === 0 && (loading || loadFailed);
  const summary = useMemo(() => ({
    teams: teams.filter((team) => !team.is_archived).length,
    members: teams.reduce((sum, team) => sum + Number(team.member_count || 0), 0),
    resources: teams.reduce((sum, team) => sum + Number(team.resource_count || 0), 0),
    private: teams.filter((team) => team.visibility === 'private' && !team.is_archived).length,
  }), [teams]);

  const availableMembers = useMemo(() => {
    const existing = new Set(detail?.members.map((member) => member.user_id) ?? []);
    return members.filter((member) => !existing.has(member.id));
  }, [members, detail]);

  const resourceLookup: Lookup = resourceLookups[resourceForm.resource_type] ?? 'loading';
  const availableResources = useMemo(() => {
    const existing = new Set(detail?.resources.map((resource) => `${resource.resource_type}:${resource.resource_id}`) ?? []);
    return (resourceOptions[resourceForm.resource_type] ?? []).filter((option) => !existing.has(`${resourceForm.resource_type}:${option.id}`));
  }, [detail, resourceOptions, resourceForm.resource_type]);

  useEffect(() => {
    if (memberForm.user_id && availableMembers.some((member) => member.id === memberForm.user_id)) return;
    setMemberForm((prev) => ({ ...prev, user_id: availableMembers[0]?.id ?? '' }));
  }, [availableMembers, memberForm.user_id]);

  useEffect(() => {
    if (resourceForm.resource_id && availableResources.some((resource) => resource.id === resourceForm.resource_id)) return;
    setResourceForm((prev) => ({ ...prev, resource_id: availableResources[0]?.id ?? '' }));
  }, [availableResources, resourceForm.resource_id]);

  async function refreshSelectedTeam() {
    if (!selectedId) return;
    await Promise.all([loadTeamDetail(selectedId), loadTeams()]);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setCreateError('');
    setCreating(true);
    try {
      const payload = {
        name: form.name.trim(),
        handle: form.handle.trim() || undefined,
        description: form.description.trim() || null,
        visibility: form.visibility,
        lead_user_id: form.lead_user_id || null,
      };
      const res = await api.post('/api/teams', payload);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to create team');
      setShowCreate(false);
      setForm({ name: '', handle: '', description: '', visibility: 'org', lead_user_id: '' });
      await loadTeams(data.id);
    } catch (err: any) {
      setCreateError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleAddMember(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId || !memberForm.user_id) return;
    setActionError('');
    setWorkingKey('add-member');
    try {
      const res = await api.post(`/api/teams/${selectedId}/members`, memberForm);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to add team member');
      setMemberForm({ user_id: '', role: 'member' });
      await refreshSelectedTeam();
    } catch (err: any) {
      setActionError(err.message);
    } finally {
      setWorkingKey(null);
    }
  }

  async function handleMemberRole(userId: string, role: (typeof TEAM_ROLES)[number]) {
    if (!selectedId) return;
    setActionError('');
    setWorkingKey(`role-${userId}`);
    try {
      const res = await api.patch(`/api/teams/${selectedId}/members/${userId}`, { role });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to update team role');
      await refreshSelectedTeam();
    } catch (err: any) {
      setActionError(err.message);
    } finally {
      setWorkingKey(null);
    }
  }

  async function handleRemoveMember(userId: string) {
    if (!selectedId) return;
    setActionError('');
    setWorkingKey(`remove-member-${userId}`);
    try {
      const res = await api.delete(`/api/teams/${selectedId}/members/${userId}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to remove team member');
      await refreshSelectedTeam();
    } catch (err: any) {
      setActionError(err.message);
    } finally {
      setWorkingKey(null);
    }
  }

  async function handleLinkResource(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId || !resourceForm.resource_id) return;
    setActionError('');
    setWorkingKey('link-resource');
    try {
      const selectedOption = (resourceOptions[resourceForm.resource_type] ?? []).find((option) => option.id === resourceForm.resource_id);
      const res = await api.post(`/api/teams/${selectedId}/resources`, {
        resource_type: resourceForm.resource_type,
        resource_id: resourceForm.resource_id,
        label: resourceForm.label.trim() || selectedOption?.label || null,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to link resource');
      setResourceForm((prev) => ({ ...prev, resource_id: '', label: '' }));
      await refreshSelectedTeam();
    } catch (err: any) {
      setActionError(err.message);
    } finally {
      setWorkingKey(null);
    }
  }

  async function handleDetachResource(resource: TeamResource) {
    if (!selectedId) return;
    setActionError('');
    setWorkingKey(`detach-${resource.id}`);
    try {
      const res = await api.delete(`/api/teams/${selectedId}/resources/${resource.resource_type}/${resource.resource_id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to detach resource');
      await refreshSelectedTeam();
    } catch (err: any) {
      setActionError(err.message);
    } finally {
      setWorkingKey(null);
    }
  }

  async function handleEditTeam(teamId: string, changes: object): Promise<string | null> {
    const saved = await read<Team>(api.patch(`/api/teams/${teamId}`, changes));
    if (!saved.ok) return saved.reason;
    if (chosenTeam.current === teamId) setEditing(false);
    await Promise.all([loadTeamDetail(teamId), loadTeams()]);
    return null;
  }

  async function handleArchiveSelectedTeam(isArchived: boolean) {
    if (!selectedId || !detail) return;
    const verb = isArchived ? 'archive' : 'restore';

    setActionError('');
    setWorkingKey(`${verb}-team`);
    try {
      const res = await api.patch(`/api/teams/${selectedId}`, { is_archived: isArchived });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Failed to ${verb} team`);

      if (isArchived && !withArchived.current) {
        if (chosenTeam.current === selectedId) {
          setLoadedDetail(null);
          setDashboard(null);
        }
        await loadTeams();
        return;
      }

      await Promise.all([loadTeams(), loadTeamDetail(selectedId)]);
      setArchiveConfirm(null);
    } catch (err: any) {
      setActionError(err.message);
    } finally {
      setWorkingKey(null);
    }
  }

  // Everybody who leads it: the named lead first, then whoever has the role as well.
  const leads = detail ? [
    ...(detail.lead ? [detail.lead] : []),
    ...detail.members.filter((member) => member.role === 'lead' && member.user_id !== detail.lead?.id),
  ] : [];
  const leadName = leads.map((person) => person.name).join(', ') || (detail?.team.lead_user_id ? 'Assigned lead' : 'No lead yet');

  return (
    <div className="h-full min-w-0 overflow-x-hidden overflow-y-auto">
      <div className="mx-auto w-full min-w-0 max-w-[1220px] space-y-4 p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Teams</h1>
            <p className="mt-1 max-w-2xl text-[13px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
              Shape work around real operating teams, then give managers one place to see people, linked work, context, and agent activity.
            </p>
          </div>
          {isAdmin && (
            <button
              onClick={() => { setShowCreate(!showCreate); setCreateError(''); }}
              className="deft-btn deft-btn-primary shrink-0 self-start"
            >
              <Plus size={14} />
              New team
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <MetricCard icon={Users} label="Teams" value={countsUnknown ? '—' : summary.teams} />
          <MetricCard icon={UserRound} label="Seats" value={countsUnknown ? '—' : summary.members} />
          <MetricCard icon={Link2} label="Links" value={countsUnknown ? '—' : summary.resources} />
          <MetricCard icon={Lock} label="Private" value={countsUnknown ? '—' : summary.private} />
        </div>

        {showCreate && (
          <form onSubmit={handleCreate} className="deft-soft-card p-4">
            <div className="mb-3">
              <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Create a team</p>
              <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                Start simple: name, lead, and visibility. Members and linked resources can be expanded as the team gets real work.
              </p>
            </div>
            {createError && (
              <div role="alert" className="mb-3 rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)]">
                {createError}
              </div>
            )}
            <div className="grid gap-2 md:grid-cols-[minmax(0,1.2fr)_minmax(160px,0.8fr)_160px]">
              <input
                value={form.name}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="Marketing"
                className="deft-input min-w-0"
                required
              />
              <input
                value={form.handle}
                onChange={(e) => setForm((prev) => ({ ...prev, handle: e.target.value }))}
                placeholder="marketing"
                className="deft-input min-w-0"
              />
              <select
                value={form.visibility}
                onChange={(e) => setForm((prev) => ({ ...prev, visibility: e.target.value as 'org' | 'private' }))}
                className="deft-input"
              >
                <option value="org">Org-visible</option>
                <option value="private">Private</option>
              </select>
            </div>
            <div className="mt-2 grid gap-2 md:grid-cols-[minmax(0,1fr)_auto]">
              <textarea
                value={form.description}
                onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="What this team owns..."
                rows={2}
                className="deft-input min-w-0 resize-none"
              />
              <div className="grid gap-2 sm:grid-cols-[180px_auto] md:grid-cols-1">
                <select
                  value={form.lead_user_id}
                  onChange={(e) => setForm((prev) => ({ ...prev, lead_user_id: e.target.value }))}
                  className="deft-input"
                >
                  <option value="">No lead yet</option>
                  {members.map((member) => (
                    <option key={member.id} value={member.id}>{member.name}</option>
                  ))}
                  {members.length === 0 && membersLookup === 'loading' && <option disabled value="loading">Loading people...</option>}
                </select>
                <GuestLeadNote person={members.find((member) => member.id === form.lead_user_id)} />
                <button
                  type="submit"
                  disabled={creating}
                  className="deft-btn deft-btn-primary"
                >
                  {creating ? 'Creating...' : 'Create'}
                </button>
              </div>
            </div>
            {typeof membersLookup === 'object' && (
              <LoadFailed what="people" refused={membersLookup.refused} onRetry={() => void loadMembers()} className="mt-2" />
            )}
          </form>
        )}

        <div className="grid gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
          <section className={`${mobileDetailOpen ? 'hidden lg:block' : 'block'} deft-soft-card min-w-0 overflow-hidden`}>
            <div className="border-b p-3" style={{ borderColor: 'var(--border-default)' }}>
              <div className="relative">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--on-surface-variant)' }} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search teams..."
                  className="deft-input w-full min-w-0 pl-9"
                />
              </div>
              <label className="deft-control deft-control-sm mt-2 flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
                Show archived teams
              </label>
            </div>

            <div>
              {!loading && loadFailed && teams.length > 0 && (
                <LoadFailed what="teams" refused={loadFailed.refused} onRetry={() => void loadTeams()} className="m-3" />
              )}
              {loading ? (
                <div className="p-6 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Loading teams...</div>
              ) : loadFailed && teams.length === 0 ? (
                <LoadFailed what="teams" refused={loadFailed.refused} onRetry={() => void loadTeams()} className="m-3" />
              ) : filteredTeams.length === 0 ? (
                <div className="p-6 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No teams match this view.</div>
              ) : filteredTeams.map((team) => {
                const selected = selectedId === team.id;
                return (
                  <button
                    key={team.id}
                    onClick={() => { setSelectedId(team.id); setMobileDetailOpen(true); }}
                    className="deft-list-row flex w-full min-w-0 items-start gap-3 rounded-none border-b border-[var(--ghost-border)] px-3 py-3 text-left font-normal last:border-b-0"
                    data-selected={selected}
                  >
                    <div
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] text-[13px] font-semibold text-white"
                      style={{ background: team.color || 'var(--accent-fill)' }}
                    >
                      {initials(team.name)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <p className="truncate text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>{team.name}</p>
                        {team.visibility === 'private' ? <Pill><Lock size={11} />Private</Pill> : <Pill>Org</Pill>}
                        {team.is_archived && <Pill tone="warning">Archived</Pill>}
                      </div>
                      <p className="mt-0.5 truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>#{team.handle}</p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <Pill><Users size={11} />{team.member_count}</Pill>
                        <Pill><Link2 size={11} />{team.resource_count}</Pill>
                        {team.current_user_role && <Pill tone="accent">{team.current_user_role}</Pill>}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          <section className={`${mobileDetailOpen ? 'block' : 'hidden lg:block'} min-w-0 space-y-4`}>
            <button type="button" onClick={() => setMobileDetailOpen(false)} className="deft-btn deft-btn-secondary deft-btn-sm lg:hidden">
              <ArrowLeft size={13} /> All teams
            </button>
            {detailLoading ? (
              <div className="deft-soft-card p-8 text-center text-[13px] text-[var(--on-surface-variant)]">
                Loading team dashboard...
              </div>
            ) : detailFailed ? (
              <LoadFailed what="this team" refused={detailFailed.refused} onRetry={() => void loadTeamDetail(selectedId)} />
            ) : !detail ? (
              <div className="deft-soft-card p-8 text-center text-[13px] text-[var(--on-surface-variant)]">
                Select a team to inspect its roster, work, context, and operating signals.
              </div>
            ) : (
              <>
                <div className="deft-soft-card p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 title={detail.team.name} className="truncate text-[22px] font-semibold" style={{ color: 'var(--on-surface)', fontFamily: 'var(--font-heading)' }}>
                          {detail.team.name}
                        </h3>
                        {detail.team.visibility === 'private' ? <Pill><Lock size={11} />Private</Pill> : <Pill tone="success"><Shield size={11} />Org-visible</Pill>}
                        {detail.team.is_archived && <Pill tone="warning">Archived</Pill>}
                      </div>
                      <p className="mt-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
                        #{detail.team.handle} - {leads.length > 1 ? 'Leads' : 'Lead'}: {leadName}
                      </p>
                      {detail.team.description && (
                        <p className="mt-3 max-w-3xl text-[13px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                          {detail.team.description}
                        </p>
                      )}
                    </div>
                    <div className="min-w-0 flex flex-col gap-2 sm:w-[320px] sm:max-w-full">
                      {canManageSelectedTeam && (
                        <button type="button" aria-expanded={editing} onClick={() => setEditing(!editing)} className="deft-btn deft-btn-secondary">
                          <Pencil size={14} /> Edit team
                        </button>
                      )}
                      {canManageSelectedTeam && (
                        archiveConfirm === (detail.team.is_archived ? 'restore' : 'archive') ? (
                          <div
                            className="rounded-md p-2"
                            style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                          >
                            <p className="text-[11px] leading-snug" style={{ color: 'var(--on-surface-variant)' }}>
                              {detail.team.is_archived
                                ? 'Restore this team to the active teams view?'
                                : 'Archive this team? Members and links stay intact.'}
                            </p>
                            <div className="mt-2 grid grid-cols-2 gap-2">
                              <button
                                data-testid="team-archive-cancel-button"
                                type="button"
                                onClick={() => setArchiveConfirm(null)}
                                className="deft-btn deft-btn-secondary deft-btn-sm"
                              >
                                Cancel
                              </button>
                              <button
                                data-testid={detail.team.is_archived ? 'team-restore-confirm-button' : 'team-archive-confirm-button'}
                                type="button"
                                onClick={() => handleArchiveSelectedTeam(!detail.team.is_archived)}
                                disabled={workingKey === 'archive-team' || workingKey === 'restore-team'}
                                className={`deft-btn deft-btn-sm ${detail.team.is_archived ? 'deft-btn-primary' : 'deft-btn-ghost text-[var(--danger)] hover:!text-[var(--danger)]'}`}
                              >
                                {detail.team.is_archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                                {detail.team.is_archived ? 'Restore' : 'Archive'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            data-testid={detail.team.is_archived ? 'team-restore-button' : 'team-archive-button'}
                            type="button"
                            onClick={() => setArchiveConfirm(detail.team.is_archived ? 'restore' : 'archive')}
                            disabled={workingKey === 'archive-team' || workingKey === 'restore-team'}
                            className={`deft-btn ${detail.team.is_archived ? 'deft-btn-primary' : 'deft-btn-secondary'}`}
                          >
                            {detail.team.is_archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                            {detail.team.is_archived ? 'Restore team' : 'Archive team'}
                          </button>
                        )
                      )}
                      <div className="grid grid-cols-3 gap-2">
                        <MetricCard icon={Users} label="People" value={detail.summary.member_count} />
                        <MetricCard icon={Bot} label="Agents" value={detail.summary.agent_count} />
                        <MetricCard icon={Link2} label="Links" value={detail.resources.length} />
                      </div>
                    </div>
                  </div>
                  {editing && canManageSelectedTeam && (
                    <div className="mt-4 border-t border-[var(--ghost-border)] pt-4">
                      <NamingForm
                        label={`Edit ${detail.team.name}`}
                        initial={detail.team}
                        onSave={(changes) => handleEditTeam(detail.team.id, changes)}
                        onCancel={() => setEditing(false)}
                      />
                    </div>
                  )}
                </div>

                {figuresFailed && (
                  <LoadFailed what="this team’s figures" refused={figuresFailed.refused} onRetry={() => void loadTeamDetail(selectedId)} />
                )}

                <div className="grid gap-3 md:grid-cols-4">
                  <MetricCard icon={AlertTriangle} label="Overdue" value={dashboard?.attention.overdue_tasks ?? '—'} tone={!dashboard ? 'neutral' : dashboard.attention.overdue_tasks > 0 ? 'warning' : 'success'} />
                  <MetricCard icon={Clock} label="Due soon" value={dashboard?.attention.due_soon_tasks ?? '—'} />
                  <MetricCard icon={CheckCircle2} label="In review" value={dashboard?.attention.in_review_tasks ?? '—'} />
                  <MetricCard icon={ShieldCheck} label="Approvals" value={dashboard?.attention.pending_agent_actions ?? '—'} />
                </div>

                {dashboard?.data_quality && (
                  <div
                    data-testid="team-dashboard-truth-label"
                    className="rounded-lg p-3"
                    style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                  >
                    <div className="flex flex-wrap items-start gap-3">
                      <div className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md" style={{ background: 'var(--accent-subtle)', color: 'var(--accent)' }}>
                        <Shield size={15} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Live team summary</p>
                          <Pill tone={dashboard.data_quality.history_available ? 'success' : 'neutral'}>
                            {dashboard.data_quality.history_available ? 'Snapshot available' : 'No trend snapshot'}
                          </Pill>
                        </div>
                        <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                          Task and context counts are computed from linked team resources. Pending approvals are counted for team members across the workspace. Historical trends are shown only after snapshot data exists.
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {actionError && (
                  <div role="alert" ref={bringIntoView} className="rounded-xl bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)]">
                    {actionError}
                  </div>
                )}

                <div className="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(320px,0.8fr)]">
                  <div className="space-y-4">
                    <div className="deft-soft-card p-4">
                      <SectionTitle icon={Briefcase} title="Team Workload" eyebrow="Action surface" />
                      <div className="grid gap-3 md:grid-cols-[140px_minmax(0,1fr)]">
                        <div>
                          <p className="text-[34px] font-semibold leading-none" style={{ color: 'var(--on-surface)' }}>{dashboard?.workload.open_tasks ?? '—'}</p>
                          <p className="mt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>open tasks in linked projects</p>
                        </div>
                        <div className="space-y-2">
                          {Object.entries(dashboard?.workload.by_status ?? {}).length === 0 ? (
                            <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{dashboard ? 'Link a project to this team to populate workload.' : 'Not loaded.'}</p>
                          ) : Object.entries(dashboard?.workload.by_status ?? {}).map(([status, count]) => (
                            <div key={status} className="flex items-center justify-between gap-3 rounded-md px-3 py-2" style={{ background: 'var(--surface)' }}>
                              <span className="text-[12px] font-medium" style={{ color: 'var(--on-surface)' }}>{STATUS_LABELS[status] ?? status}</span>
                              <span className="text-[12px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>{count}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div className="deft-soft-card p-4">
                      <SectionTitle icon={CircleDot} title="Needs Attention" eyebrow="Manager view" />
                      <div className="space-y-2">
                        {(dashboard?.attention.top_tasks ?? []).length === 0 ? (
                          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{dashboard ? 'No linked task needs attention right now.' : 'Not loaded.'}</p>
                        ) : dashboard!.attention.top_tasks.map((task) => (
                          <div key={task.id} className="rounded-md p-3" style={{ background: 'var(--surface)' }}>
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="min-w-0 flex-1 truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                                {task.project_prefix}-{task.number} {task.title}
                              </p>
                              <span className="deft-chip border-transparent" style={{ background: priorityVisual(task.priority).bg, color: priorityVisual(task.priority).fg }}>{priorityVisual(task.priority).label}</span>
                            </div>
                            <p className="mt-1 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                              {STATUS_LABELS[task.status] ?? task.status} - {task.assignee_name ?? 'Unassigned'} - {task.due_date ? dueDateAsLocalDay(task.due_date)?.toLocaleDateString() ?? 'No due date' : 'No due date'}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-4">
                    <div className="deft-soft-card p-4">
                      <SectionTitle icon={Users} title="Roster" eyebrow="People and agents" />
                      {canManageSelectedTeam && typeof membersLookup === 'object' && (
                        <LoadFailed what="people" refused={membersLookup.refused} onRetry={() => void loadMembers()} className="mb-3" />
                      )}
                      {canManageSelectedTeam && (
                        <form onSubmit={handleAddMember} className="mb-3 grid gap-2 rounded-lg p-2 sm:grid-cols-[minmax(0,1fr)_100px_auto]" style={{ background: 'var(--surface)' }}>
                          <select
                            data-testid="team-add-member-select"
                            value={memberForm.user_id}
                            onChange={(e) => setMemberForm((prev) => ({ ...prev, user_id: e.target.value }))}
                            className="deft-input min-w-0"
                            disabled={availableMembers.length === 0}
                          >
                            {availableMembers.length === 0 ? (
                              <option value="">{membersLookup === 'ok' ? 'Everyone is on this team' : membersLookup === 'loading' ? 'Loading...' : 'People not loaded'}</option>
                            ) : availableMembers.map((member) => (
                              <option key={member.id} value={member.id}>{member.name}</option>
                            ))}
                          </select>
                          <select
                            data-testid="team-add-member-role"
                            value={memberForm.role}
                            onChange={(e) => setMemberForm((prev) => ({ ...prev, role: e.target.value as (typeof TEAM_ROLES)[number] }))}
                            className="deft-input"
                          >
                            {TEAM_ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
                          </select>
                          <button
                            data-testid="team-add-member-submit"
                            type="submit"
                            disabled={!memberForm.user_id || workingKey === 'add-member'}
                            className="deft-btn deft-btn-primary deft-btn-sm"
                          >
                            <UserPlus size={12} />
                            Add
                          </button>
                          {memberForm.role === 'lead' && <GuestLeadNote person={members.find((member) => member.id === memberForm.user_id)} />}
                        </form>
                      )}
                      <div className="space-y-2">
                        {detail.members.length === 0 ? (
                          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No members have been added yet.</p>
                        ) : detail.members.map((member) => (
                          <div key={member.id} className="flex min-w-0 items-center gap-3 rounded-md p-2" style={{ background: 'var(--surface)' }}>
                            <Avatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={Boolean(org?.defty_user_id) && member.user_id === org?.defty_user_id} size="sm" />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{member.name}</p>
                              <p className="truncate text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>{member.title || member.email || member.kind}</p>
                            </div>
                            {canManageSelectedTeam ? (
                              <div className="flex shrink-0 items-center gap-1">
                                <select
                                  data-testid={`team-member-role-${member.user_id}`}
                                  value={member.role}
                                  onChange={(e) => {
                                    const role = e.target.value as (typeof TEAM_ROLES)[number];
                                    // This picker saves at once, so what a guest gets with it is a question. It waits for the people to know who is one.
                                    const guest = role === 'lead' ? members.find((person) => person.id === member.user_id && person.role === 'guest') : undefined;
                                    if (guest) setGuestToLead(guest);
                                    else void handleMemberRole(member.user_id, role);
                                  }}
                                  disabled={workingKey === `role-${member.user_id}` || membersLookup !== 'ok'}
                                  className="deft-input w-auto"
                                >
                                  {TEAM_ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
                                </select>
                                <button
                                  data-testid={`team-member-remove-${member.user_id}`}
                                  type="button"
                                  onClick={() => handleRemoveMember(member.user_id)}
                                  disabled={workingKey === `remove-member-${member.user_id}`}
                                  aria-label={`Remove ${member.name}`}
                                  className="deft-icon-button"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            ) : (
                              <Pill tone={member.role === 'lead' ? 'accent' : 'neutral'}>{member.role}</Pill>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="deft-soft-card p-4">
                      <SectionTitle icon={Layers3} title="Team Context" eyebrow="Knowledge surface" />
                      <div className="grid grid-cols-2 gap-2">
                        <MetricCard icon={MessageSquare} label="Spaces" value={dashboard?.context.linked_spaces ?? '—'} />
                        <MetricCard icon={Briefcase} label="Projects" value={dashboard?.context.linked_projects ?? '—'} />
                        <MetricCard icon={FileText} label="Knowledge pages" value={dashboard?.context.linked_wiki_pages ?? '—'} />
                        <MetricCard icon={CalendarDays} label="Calendars" value={dashboard?.context.linked_calendar_feeds ?? '—'} />
                      </div>
                      <p className="mt-3 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                        Snapshot freshness: {relativeTime(dashboard?.context.latest_snapshot?.generated_at)}
                        {dashboard?.data_quality.snapshot_status === 'no_snapshot_worker_data' ? ' - live summary only' : ''}
                      </p>
                    </div>

                    <div className="deft-soft-card p-4">
                      <SectionTitle icon={Link2} title="Linked Resources" eyebrow="Operating map" />
                      <p className="mb-3 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                        Teams organize context. They do not grant private space access; restricted links stay hidden until you are a member of that space.
                      </p>
                      {canManageSelectedTeam && typeof resourceLookup === 'object' && (
                        <LoadFailed
                          what={resourceForm.resource_type === 'wiki_page' ? 'wiki pages' : resourceLabel(resourceForm.resource_type).toLowerCase()}
                          refused={resourceLookup.refused}
                          onRetry={() => void loadResource(resourceForm.resource_type)}
                          className="mb-3"
                        />
                      )}
                      {canManageSelectedTeam && (
                        <form onSubmit={handleLinkResource} className="mb-3 grid gap-2 rounded-lg p-2" style={{ background: 'var(--surface)' }}>
                          <div className="grid gap-2 sm:grid-cols-[120px_minmax(0,1fr)]">
                            <select
                              data-testid="team-resource-type-select"
                              value={resourceForm.resource_type}
                              onChange={(e) => setResourceForm({ resource_type: e.target.value as (typeof LINKABLE_RESOURCE_TYPES)[number], resource_id: '', label: '' })}
                              className="deft-input"
                            >
                              {LINKABLE_RESOURCE_TYPES.map((type) => <option key={type} value={type}>{resourceLabel(type)}</option>)}
                            </select>
                            <select
                              data-testid="team-resource-select"
                              value={resourceForm.resource_id}
                              onChange={(e) => setResourceForm((prev) => ({ ...prev, resource_id: e.target.value }))}
                              className="deft-input w-full min-w-0 max-w-full"
                              disabled={availableResources.length === 0}
                            >
                              {availableResources.length === 0 ? (
                                <option value="">
                                  {resourceLookup === 'ok'
                                    ? `No available ${resourceLabel(resourceForm.resource_type).toLowerCase()}`
                                    : resourceLookup === 'loading' ? 'Loading...' : 'Not loaded'}
                                </option>
                              ) : availableResources.map((resource) => (
                                <option key={resource.id} value={resource.id}>
                                  {resource.label}{resource.hint ? ` - ${resource.hint}` : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                            <input
                              data-testid="team-resource-label-input"
                              value={resourceForm.label}
                              onChange={(e) => setResourceForm((prev) => ({ ...prev, label: e.target.value }))}
                              placeholder="Optional label"
                              className="deft-input min-w-0"
                            />
                            <button
                              data-testid="team-resource-link-submit"
                              type="submit"
                              disabled={!resourceForm.resource_id || workingKey === 'link-resource'}
                              className="deft-btn deft-btn-primary deft-btn-sm"
                            >
                              <Link2 size={12} />
                              Link
                            </button>
                          </div>
                        </form>
                      )}
                      <div className="flex flex-wrap gap-1.5">
                        {detail.resources.length === 0 ? (
                          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No linked resources yet.</p>
                        ) : detail.resources.map((resource) => {
                          const restricted = resource.access === 'restricted';
                          const hiddenNote = restricted && resource.restricted_reason === 'note_not_visible';
                          const label = restricted
                            ? (hiddenNote ? 'Note you can’t open' : 'Restricted private space')
                            : (resource.label || resource.resource_id.slice(0, 8));
                          return (
                            <span
                              key={resource.id}
                              className="deft-chip"
                              title={restricted
                                ? (hiddenNote
                                  ? 'This note is not shared with you, so its title is hidden.'
                                  : 'You need to be a member of this private space to see its name and messages.')
                                : undefined}
                              style={restricted ? undefined : { background: 'var(--bg-active)', color: 'var(--primary)' }}
                            >
                              {restricted && <Lock size={10} className="shrink-0" />}
                              <span className="truncate">{resourceSingularLabel(resource.resource_type)}: {label}</span>
                              {canManageSelectedTeam && (
                                <button
                                  data-testid={`team-resource-detach-${resource.resource_type}-${resource.resource_id}`}
                                  type="button"
                                  onClick={() => handleDetachResource(resource)}
                                  disabled={workingKey === `detach-${resource.id}`}
                                  aria-label={`Detach ${label}`}
                                  className="deft-icon-button -mr-2 ml-0.5 rounded-full"
                                >
                                  <Trash2 size={10} />
                                </button>
                              )}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
      {guestToLead && (
        <ConfirmDialog
          title={`Make ${guestToLead.name} a lead of this team?`}
          message={guestLeadText(guestToLead)!}
          confirmLabel="Make lead"
          onConfirm={() => { void handleMemberRole(guestToLead.id, 'lead'); setGuestToLead(null); }}
          onCancel={() => setGuestToLead(null)}
        />
      )}
    </div>
  );
}
