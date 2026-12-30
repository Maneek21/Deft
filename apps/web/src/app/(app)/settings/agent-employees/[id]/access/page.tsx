/**
 * Agent access settings:
 * - "Who can use this agent": Private, Team or Workspace, with what will
 *   change shown before it is saved.
 * - "What this agent can do": everything its trust level allows, or
 *   "Post messages only" into the channels ticked here.
 * - "Projects": every project, or only the ones ticked. Not for an agent that
 *   only posts messages: it has no tasks.
 * Owners and admins change these settings; everyone else sees them read-only.
 * The API checks every save again.
 */
'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { AlertCircle, Loader2, ShieldCheck } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { pausedResponseMessage } from '@/lib/paused-notice';
import { useChatContext } from '@/lib/chat-context';
import { canManageAgent, othersPersonalAgentNote, OWNER_ONLY_AGENT_NOTE, type AgentManagement } from '@/lib/agent-management';
import { bringIntoView, send } from '@/lib/settings-request';
import { accessModeOf, accessSaveBody, fetchChannelChoices, type AccessMode, type ChannelChoice } from '@/lib/agent-posting-only';
import {
  AccessPresetSection,
  buildAccessPresetRequest,
  sharingNeverChosen,
  type AccessPresetTransitionPreview,
  type AgentAccessPreset,
  type AgentAccessProfile,
  type MemberChoice,
  type TeamChoice,
} from '@/components/agent-access-preset-section';
import { EmployeeAccessForm } from '@/components/agent-employee-access-form';
import { AgentProjectsForm } from '@/components/agent-projects-form';
import { AgentOwnerLeft } from '@/components/agent-owner-left';
import { AgentRemoved } from '@/components/agent-removed';
import { LoadFailed } from '@/components/load-failed';
import { OwnAgentAccess } from '@/components/own-agent-access';

// The Settings pages' own colours (globals.css and settings.module.css); the app defines no Tailwind theme
// colours, so its theme-colour utility classes draw nothing.
const CARD = { background: 'var(--card-bg)', border: '1px solid var(--border)' } as const;
const ERROR_BOX = {
  color: 'var(--on-surface)',
  border: '1px solid color-mix(in srgb, var(--callout-error) 35%, transparent)',
  background: 'color-mix(in srgb, var(--callout-error) 10%, transparent)',
} as const;
const SAVED_BOX = {
  color: 'var(--on-surface)',
  background: 'color-mix(in srgb, var(--callout-info) 12%, transparent)',
} as const;

type Employee = {
  id: string;
  name: string;
  is_active: boolean;
  owner_left?: boolean;
  runtime_kind?: string | null;
  personal_agent?: string | null;
  is_deleted?: boolean;
  disabled_tools: string[] | null;
  space_ids: string[] | null;
  project_ids?: string[] | null;
  heartbeat_overrides?: Record<string, unknown> | null;
  management?: AgentManagement;
  access_profile?: AgentAccessProfile;
};

/** Somebody who left and a team that was archived are in no list here: they could not be unticked, and nothing would save. */
const stillThere = (chosen: ReadonlySet<string>, list: { id: string }[]) => new Set(list.map(({ id }) => id).filter((id) => chosen.has(id)));

/** Whether an answer is a list of rows with an id. Anything else, read as an empty list, would take every choice away. */
const isListOfRows = (body: unknown): body is { id: string }[] => Array.isArray(body) && body.every((row) => typeof row?.id === 'string');

export default function EmployeeAccessPage() {
  const params = useParams();
  const router = useRouter();
  const { user } = useAuth();
  const { refreshOrgMembers } = useChatContext();
  const employeeId = String(params?.id ?? '');
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [channels, setChannels] = useState<ChannelChoice[]>([]);
  const [teams, setTeams] = useState<TeamChoice[]>([]);
  const [members, setMembers] = useState<MemberChoice[]>([]);
  const [teamsLoadError, setTeamsLoadError] = useState<string | null>(null);
  const [membersLoadError, setMembersLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<AccessMode>('everything');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preset, setPreset] = useState<AgentAccessPreset>('workspace');
  const [selectedTeamIds, setSelectedTeamIds] = useState<Set<string>>(new Set());
  const [selectedUserIds, setSelectedUserIds] = useState<Set<string>>(new Set());
  const [presetPreview, setPresetPreview] = useState<AccessPresetTransitionPreview | null>(null);
  const [previewingPreset, setPreviewingPreset] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetErr, setPresetErr] = useState<string | null>(null);
  const [presetSaved, setPresetSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [channelsFailed, setChannelsFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    setLoadFailed(null);
    try {
      const res = await api.fetch(`/api/agent-employees/${employeeId}`);
      if (!res.ok) {
        // Someone who may no longer see the employee keeps nothing of it on screen.
        if (res.status === 403) setEmployee(null);
        setLoadFailed({ refused: res.status === 403 });
        return;
      }
      const row = (await res.json()) as Employee;
      setEmployee(row);
      if (row.is_deleted) return;
      setMode(accessModeOf(row.disabled_tools));
      setSelected(new Set(row.space_ids ?? []));
      setPreset(row.access_profile?.preset ?? 'workspace');
      setSelectedTeamIds(new Set(row.access_profile?.allowed_team_ids ?? []));
      setSelectedUserIds(new Set(row.access_profile?.allowed_user_ids ?? []));
      setPresetPreview(null);
      if (isAdmin) {
        const [channelsResult, teamsResult, membersResult] = await Promise.allSettled([
          fetchChannelChoices((path) => api.fetch(path)),
          api.fetch('/api/teams').then(async (r) => {
            if (!r.ok) throw new Error((await pausedResponseMessage(r)) ?? 'Could not load teams.');
            const body = await r.json();
            if (!isListOfRows(body)) throw new Error('Could not load teams.');
            return body as TeamChoice[];
          }),
          api.fetch('/api/members').then(async (r) => {
            if (!r.ok) throw new Error((await pausedResponseMessage(r)) ?? 'Could not load workspace people.');
            const body = await r.json();
            if (!isListOfRows(body)) throw new Error('Could not load workspace people.');
            return body as MemberChoice[];
          }),
        ]);

        if (channelsResult.status === 'fulfilled') {
          setChannels(channelsResult.value);
          setChannelsFailed(false);
        } else {
          // Without the full list a save could drop channels, so it can't be saved.
          setChannelsFailed(true);
          setErr((channelsResult.reason as Error)?.message ?? 'Could not load channels.');
        }

        if (teamsResult.status === 'fulfilled') {
          setTeams(teamsResult.value);
          setSelectedTeamIds((chosen) => stillThere(chosen, teamsResult.value));
          setTeamsLoadError(null);
        } else {
          setTeamsLoadError((teamsResult.reason as Error)?.message ?? 'Could not load teams.');
        }
        if (membersResult.status === 'fulfilled') {
          setMembers(membersResult.value);
          setSelectedUserIds((chosen) => stillThere(chosen, membersResult.value));
          setMembersLoadError(null);
        } else {
          setMembersLoadError((membersResult.reason as Error)?.message ?? 'Could not load workspace people.');
        }
      }
    } catch {
      setLoadFailed({ refused: false });
    } finally {
      setLoading(false);
    }
  }, [employeeId, isAdmin]);

  useEffect(() => { void load(); }, [load]);

  /** After Take over, Pause or a save: the agent as it is now. Choices not saved yet stay; what a change would do is asked again. */
  const refreshEmployee = async (): Promise<Employee | null> => {
    const res = await api.fetch(`/api/agent-employees/${employeeId}`).catch(() => null);
    if (!res?.ok) {
      await load();
      return null;
    }
    const row = (await res.json()) as Employee;
    setEmployee(row);
    setPresetPreview(null);
    return row;
  };

  // Why an admin may not change this agent: it is the workspace owner's to manage, or someone's personal agent.
  const lockedNote = !isAdmin || !employee ? undefined
    : canManageAgent(employee.management) ? othersPersonalAgentNote(employee, user?.id) ?? undefined : OWNER_ONLY_AGENT_NOTE;
  const canManage = isAdmin && !lockedNote;
  const canEdit = canManage && !channelsFailed;
  const readOnlyNote = lockedNote ?? (canManage && channelsFailed ? "This can't be changed until the channel list loads." : undefined);
  const visibleIds = useMemo(() => new Set(channels.map((channel) => channel.id)), [channels]);
  const hiddenListedCount = canEdit ? [...selected].filter((id) => !visibleIds.has(id)).length : 0;

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const handlePresetChange = (nextPreset: AgentAccessPreset) => {
    setPreset(nextPreset);
    setPresetPreview(null);
    setPresetErr(null);
    setPresetSaved(false);
  };

  const toggleTeam = (teamId: string) => {
    setSelectedTeamIds((current) => {
      const next = new Set(current);
      if (next.has(teamId)) next.delete(teamId); else next.add(teamId);
      return next;
    });
    setPresetPreview(null);
    setPresetErr(null);
    setPresetSaved(false);
  };

  const toggleUser = (userId: string) => {
    setSelectedUserIds((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId); else next.add(userId);
      return next;
    });
    setPresetPreview(null);
    setPresetErr(null);
    setPresetSaved(false);
  };

  const previewAccessPreset = async () => {
    setPreviewingPreset(true);
    setPresetErr(null);
    setPresetSaved(false);
    try {
      const payload = buildAccessPresetRequest({
        preset,
        allowedTeamIds: selectedTeamIds,
        allowedUserIds: selectedUserIds,
        dryRun: true,
      });
      const res = await api.put(`/api/agent-employees/${employeeId}/access-preset`, payload);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? 'Could not show what will change.');
      }
      const body = (await res.json()) as { dry_run: true; preview: AccessPresetTransitionPreview };
      setPresetPreview(body.preview);
    } catch (e) {
      setPresetErr((e as Error).message);
    } finally {
      setPreviewingPreset(false);
    }
  };

  const saveAccessPreset = async () => {
    setSavingPreset(true);
    setPresetErr(null);
    setPresetSaved(false);
    try {
      const payload = buildAccessPresetRequest({
        preset,
        allowedTeamIds: selectedTeamIds,
        allowedUserIds: selectedUserIds,
        dryRun: false,
      });
      const res = await api.put(`/api/agent-employees/${employeeId}/access-preset`, payload);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? 'Could not save who can use this agent.');
      }
      refreshOrgMembers?.();
      const body = (await res.json()) as {
        ok: true;
        access_profile: AgentAccessProfile;
        preview: AccessPresetTransitionPreview;
      };
      setEmployee((current) => {
        if (!current) return current;
        const nextOverrides = {
          ...(current.heartbeat_overrides ?? {}),
          access_policy: {
            preset: body.access_profile.preset,
            allowed_user_ids: body.access_profile.allowed_user_ids,
            allowed_team_ids: body.access_profile.allowed_team_ids,
          },
        };
        return {
          ...current,
          access_profile: { ...current.access_profile, ...body.access_profile },
          heartbeat_overrides: nextOverrides,
        };
      });
      setPreset(body.access_profile.preset);
      setSelectedTeamIds(new Set(body.access_profile.allowed_team_ids));
      setSelectedUserIds(new Set(body.access_profile.allowed_user_ids));
      setPresetPreview(null);
      setPresetSaved(true);
    } catch (e) {
      setPresetErr((e as Error).message);
    } finally {
      setSavingPreset(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setErr(null);
    setSaved(false);
    const ticked = [...selected].filter((id) => visibleIds.has(id));
    const answer = await send(api.put(`/api/agent-employees/${employeeId}`, accessSaveBody(mode, ticked)));
    if (answer.ok) {
      refreshOrgMembers?.();
      setSaved(true);
      // Other parts of the page may have changes that are not saved yet.
      const row = await refreshEmployee();
      if (row) {
        setMode(accessModeOf(row.disabled_tools));
        setSelected(new Set(row.space_ids ?? []));
      }
    } else {
      setErr(answer.reason);
    }
    setSaving(false);
  };

  if (employee?.is_deleted) return <AgentRemoved />;

  return (
    <div className="relative h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto w-full min-w-0 max-w-4xl px-4 py-7 md:px-6">
        <div className="mb-4">
          <button type="button" onClick={() => router.push('/settings/agent-employees')} className="deft-btn deft-btn-ghost deft-btn-sm">
            ← Back to agents
          </button>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] mt-2 flex items-start gap-2">
            <ShieldCheck className="mt-1.5 size-5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">Agent access</span>
          </h1>
          {employee && <p className="text-sm text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{employee.name}</p>}
          {employee?.access_profile?.owner_name && (
            <p className="mt-0.5 text-xs text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">Owner: {employee.access_profile.owner_name}</p>
          )}
        </div>
        {err && (
          <div role="alert" ref={bringIntoView} className="mb-3 flex items-start gap-2 rounded-lg p-3 text-sm" style={ERROR_BOX}>
            <AlertCircle className="mt-0.5 size-4 shrink-0" style={{ color: 'var(--callout-error)' }} />
            <span>{err}</span>
          </div>
        )}
        {loadFailed && (
          <LoadFailed what="this agent" refused={loadFailed.refused} onRetry={() => void load()} className="mb-3" />
        )}
        {saved && <div role="status" className="mb-3 rounded-lg px-3 py-1.5 text-xs" style={SAVED_BOX}>Saved.</div>}
        {loadFailed && !employee ? null : loading || !employee ? (
          <div className="flex items-center gap-2 rounded-xl p-3 text-sm" style={{ ...CARD, color: 'var(--muted)' }}>
            <Loader2 className="size-4 animate-spin" /> Loading…
          </div>
        ) : (
          <div className="space-y-5">
            <AgentOwnerLeft agent={employee} onChanged={async () => { await refreshEmployee(); }} />
            <OwnAgentAccess runtimeKind={employee.runtime_kind} profile={employee.access_profile ?? null} viewerId={user?.id ?? null}>
              <AccessPresetSection
                employeeName={employee.name}
                canManage={canManage}
                readOnlyNote={lockedNote}
                accessProfile={employee.access_profile ?? null}
                neverChosen={sharingNeverChosen(employee.access_profile, employee.heartbeat_overrides)}
                preset={preset}
                selectedTeamIds={selectedTeamIds}
                selectedUserIds={selectedUserIds}
                teams={teams}
                members={members}
                teamsLoadError={teamsLoadError}
                membersLoadError={membersLoadError}
                preview={presetPreview}
                previewing={previewingPreset}
                saving={savingPreset}
                error={presetErr}
                saved={presetSaved}
                onPresetChange={handlePresetChange}
                onToggleTeam={toggleTeam}
                onToggleUser={toggleUser}
                onPreview={previewAccessPreset}
                onSave={saveAccessPreset}
              />
            </OwnAgentAccess>

            <EmployeeAccessForm
              employeeName={employee.name}
              canEdit={canEdit}
              mode={mode}
              channels={channels}
              selected={selected}
              hiddenListedCount={hiddenListedCount}
              readOnlyNote={readOnlyNote}
              saving={saving}
              onModeChange={setMode}
              onToggleChannel={toggle}
              onSave={save}
            />

            {/* Whoever may not know its projects gets no list of them, and no wrong line either. */}
            {employee.project_ids !== undefined && accessModeOf(employee.disabled_tools) === 'everything' && (
              <AgentProjectsForm
                key={employee.id}
                agentId={employee.id}
                projectIds={employee.project_ids}
                canEdit={canManage && !employee.personal_agent}
                onSaved={(project_ids) => {
                  setEmployee((current) => current && { ...current, project_ids });
                  setPresetPreview(null);
                }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
