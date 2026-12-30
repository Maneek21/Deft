/**
 * "Who can use this agent": Private, Team or Workspace, with what will change
 * shown before it is saved.
 */
'use client';
import {
  AlertCircle,
  AlertTriangle,
  Eye,
  Globe,
  Loader2,
  Lock,
  Users,
} from 'lucide-react';
import { bringIntoView } from '@/lib/settings-request';

const MUTED = { color: 'var(--muted)' } as const;
const ERROR_BOX = {
  color: 'var(--on-surface)',
  border: '1px solid color-mix(in srgb, var(--callout-error) 35%, transparent)',
  background: 'color-mix(in srgb, var(--callout-error) 10%, transparent)',
} as const;
const WARN_BOX = {
  color: 'var(--on-surface)',
  border: '1px solid color-mix(in srgb, var(--callout-warn) 40%, transparent)',
  background: 'var(--warning-container)',
} as const;
const SAVED_BOX = {
  color: 'var(--on-surface)',
  background: 'color-mix(in srgb, var(--callout-info) 12%, transparent)',
} as const;
const SELECTED_OPTION_CARD = {
  background: 'var(--bg-active)',
  border: '1px solid var(--primary-container)',
} as const;
const UNSELECTED_OPTION_CARD = {
  background: 'var(--surface-container-low)',
  border: '1px solid var(--border)',
} as const;
const PREVIEW_BOX = {
  background: 'var(--surface-container-low)',
  border: '1px solid var(--outline-variant)',
} as const;
const BADGE_NEUTRAL = {
  background: 'var(--surface-container-high)',
  color: 'var(--on-surface-variant)',
  border: '1px solid var(--border)',
} as const;
const BADGE_WARN = {
  background: 'var(--warning-container)',
  color: 'var(--warning)',
  border: '1px solid color-mix(in srgb, var(--warning) 45%, transparent)',
} as const;
const BADGE_PRIMARY = {
  background: 'var(--bg-active)',
  color: 'var(--primary)',
  border: '1px solid color-mix(in srgb, var(--primary-container) 45%, transparent)',
} as const;

export type AgentAccessPreset = 'private' | 'team' | 'workspace';

export type AgentAccessProfile = {
  preset: AgentAccessPreset;
  owner_user_id: string | null;
  /** Null when the owner has left, or this viewer may not see them. */
  owner_name?: string | null;
  /** Who else may use it and where it works: not for a guest, who shares a room with it. */
  allowed_user_ids?: string[];
  allowed_team_ids?: string[];
  pickup_mode: 'paused' | 'manual_pickup' | 'listener';
  legacy_broad_project_access?: boolean;
  last_verified_at: string | null;
  invoke_summary?: string;
  resource_summary?: string;
};

export type AccessPresetSnapshot = {
  preset: AgentAccessPreset;
  allowed_user_ids: string[];
  allowed_team_ids: string[];
  project_ids: string[] | null;
  space_ids: string[] | null;
  legacy_broad_project_access: boolean;
};

export type AccessPresetTransitionPreview = {
  current: AccessPresetSnapshot;
  proposed: AccessPresetSnapshot;
  warnings: string[];
  changes_broad_project_access: boolean;
  /** Requests still waiting or running that stop when this is saved. */
  requests_stopped?: number;
  /** Who would gain or lose the agent, person by person, through teams too. Absent from older servers. */
  audience?: { gains: AudiencePeople; loses: AudiencePeople };
};

/** People by name, and how many more there are. */
export type AudiencePeople = { names: string[]; more: number };

export type AccessPresetRequestBody = {
  preset: AgentAccessPreset;
  allowed_user_ids: string[];
  allowed_team_ids: string[];
  dry_run: boolean;
};

export type TeamChoice = {
  id: string;
  name: string;
  handle?: string | null;
  member_count?: number;
};

export type MemberChoice = {
  id: string;
  name: string;
  email?: string | null;
  kind?: string | null;
  role?: string | null;
};

export type AccessPresetPreviewSummary = {
  widensAccess: boolean;
  narrowsAccess: boolean;
  hasChanges: boolean;
  addedTeamIds: string[];
  removedTeamIds: string[];
  addedUserIds: string[];
  removedUserIds: string[];
  currentInvokeSummary: string;
  proposedInvokeSummary: string;
};

export type AccessPresetOption = {
  value: AgentAccessPreset;
  label: string;
  shortLabel: string;
  description: string;
};

export const AGENT_ACCESS_PRESET_OPTIONS: readonly AccessPresetOption[] = [
  {
    value: 'private',
    label: 'Private',
    shortLabel: 'Private',
    description: 'Only the owner and the people you choose can use this agent.',
  },
  {
    value: 'team',
    label: 'Team (selected teams & people)',
    shortLabel: 'Team',
    description: 'The owner and the teams and people you choose can use this agent.',
  },
  {
    value: 'workspace',
    label: 'Workspace (everyone)',
    shortLabel: 'Workspace',
    description: 'Everyone in the workspace can use this agent.',
  },
] as const;

const PRESET_RANK: Record<AgentAccessPreset, number> = {
  private: 0,
  team: 1,
  workspace: 2,
};

function normalizeUniqueIds(ids: Iterable<string> | undefined): string[] {
  if (!ids) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function presetDisplayLabel(preset: AgentAccessPreset): string {
  const match = AGENT_ACCESS_PRESET_OPTIONS.find((opt) => opt.value === preset);
  return match ? match.label : preset;
}

export function presetShortLabel(preset: AgentAccessPreset): string {
  const match = AGENT_ACCESS_PRESET_OPTIONS.find((opt) => opt.value === preset);
  return match ? match.shortLabel : preset;
}

/**
 * Builds the exact JSON payload accepted by `PUT /api/agent-employees/:id/access-preset`.
 * Omits `project_ids` so switching sharing presets never silently widens project access.
 */
export function buildAccessPresetRequest(params: {
  preset: AgentAccessPreset;
  allowedTeamIds?: Iterable<string>;
  allowedUserIds?: Iterable<string>;
  dryRun: boolean;
}): AccessPresetRequestBody {
  const dry_run = Boolean(params.dryRun);
  if (params.preset === 'workspace') {
    return {
      preset: 'workspace',
      allowed_user_ids: [],
      allowed_team_ids: [],
      dry_run,
    };
  }
  if (params.preset === 'private') {
    return {
      preset: 'private',
      allowed_user_ids: normalizeUniqueIds(params.allowedUserIds),
      allowed_team_ids: [],
      dry_run,
    };
  }
  return {
    preset: 'team',
    allowed_team_ids: normalizeUniqueIds(params.allowedTeamIds),
    allowed_user_ids: normalizeUniqueIds(params.allowedUserIds),
    dry_run,
  };
}

/**
 * Nobody ever chose who can use this agent, so everyone in the workspace can. Only older agents: a new one is
 * saved as Private when it is made (`access_policy` in `heartbeat_overrides`).
 */
export function sharingNeverChosen(
  profile: AgentAccessProfile | null | undefined,
  heartbeatOverrides?: Record<string, unknown> | null,
): boolean {
  const hasExplicitPolicy =
    heartbeatOverrides !== undefined &&
    heartbeatOverrides !== null &&
    typeof heartbeatOverrides === 'object' &&
    !Array.isArray(heartbeatOverrides) &&
    typeof (heartbeatOverrides as { access_policy?: unknown }).access_policy === 'object' &&
    (heartbeatOverrides as { access_policy?: unknown }).access_policy !== null;

  return heartbeatOverrides !== undefined && !hasExplicitPolicy && (profile?.preset ?? 'workspace') === 'workspace';
}

function summarizeSnapshotInvoke(snapshot: AccessPresetSnapshot): string {
  if (snapshot.preset === 'private') {
    if (snapshot.allowed_user_ids.length > 0) {
      return `Only the owner and ${pluralize(snapshot.allowed_user_ids.length, 'other person', 'other people')}`;
    }
    return 'Only the owner';
  }
  if (snapshot.preset === 'team') {
    const teamCount = snapshot.allowed_team_ids.length;
    const userCount = snapshot.allowed_user_ids.length;
    if (teamCount > 0 && userCount > 0) {
      return `The owner, ${pluralize(teamCount, 'team', 'teams')} and ${pluralize(userCount, 'other person', 'other people')}`;
    }
    if (teamCount > 0) {
      return `The owner and ${pluralize(teamCount, 'team', 'teams')}`;
    }
    if (userCount > 0) {
      return `The owner and ${pluralize(userCount, 'other person', 'other people')}`;
    }
    return 'Only the owner';
  }
  return 'Everyone in the workspace';
}

/** "Ben Park, Cleo Diaz and 3 others". */
function formatPeople({ names, more }: AudiencePeople): string {
  if (names.length === 0) return pluralize(more, 'person', 'people');
  return more > 0 ? `${names.join(', ')} and ${pluralize(more, 'other', 'others')}` : names.join(', ');
}

function sortedIdsEqual(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

/**
 * Computes diff flags and human-readable summaries from a server dry-run preview. Nobody is removed by sharing with
 * the whole workspace, nor the owner by anything.
 */
export function summarizeAccessPresetPreview(preview: AccessPresetTransitionPreview, ownerId?: string | null): AccessPresetPreviewSummary {
  const everyone = preview.proposed.preset === 'workspace';
  const currentTeamSet = new Set(preview.current.allowed_team_ids);
  const proposedTeamSet = new Set(preview.proposed.allowed_team_ids);
  const currentUserSet = new Set(preview.current.allowed_user_ids);
  const proposedUserSet = new Set(preview.proposed.allowed_user_ids);

  const addedTeamIds = preview.proposed.allowed_team_ids.filter((id) => !currentTeamSet.has(id));
  const removedTeamIds = everyone ? [] : preview.current.allowed_team_ids.filter((id) => !proposedTeamSet.has(id));
  const addedUserIds = preview.proposed.allowed_user_ids.filter((id) => !currentUserSet.has(id));
  const removedUserIds = everyone ? [] : preview.current.allowed_user_ids.filter((id) => !proposedUserSet.has(id) && id !== ownerId);

  const currentRank = PRESET_RANK[preview.current.preset];
  const proposedRank = PRESET_RANK[preview.proposed.preset];

  const projectsWidened = !preview.current.legacy_broad_project_access && preview.proposed.legacy_broad_project_access;
  const projectsNarrowed = preview.current.legacy_broad_project_access && !preview.proposed.legacy_broad_project_access;

  const audience = preview.audience;
  const count = (people: AudiencePeople) => people.names.length + people.more;
  const widensAccess = audience ? count(audience.gains) > 0 :
    proposedRank > currentRank ||
    projectsWidened ||
    (preview.current.preset !== 'workspace' && (addedTeamIds.length > 0 || addedUserIds.length > 0));

  const narrowsAccess = audience ? count(audience.loses) > 0 :
    proposedRank < currentRank ||
    projectsNarrowed ||
    removedTeamIds.length > 0 ||
    removedUserIds.length > 0;

  const hasChanges =
    preview.current.preset !== preview.proposed.preset ||
    addedTeamIds.length > 0 ||
    removedTeamIds.length > 0 ||
    addedUserIds.length > 0 ||
    removedUserIds.length > 0 ||
    preview.changes_broad_project_access ||
    !sortedIdsEqual(preview.current.project_ids, preview.proposed.project_ids) ||
    !sortedIdsEqual(preview.current.space_ids, preview.proposed.space_ids);

  return {
    widensAccess,
    narrowsAccess,
    hasChanges,
    addedTeamIds,
    removedTeamIds,
    addedUserIds,
    removedUserIds,
    currentInvokeSummary: summarizeSnapshotInvoke(preview.current),
    proposedInvokeSummary: summarizeSnapshotInvoke(preview.proposed),
  };
}

export type AccessPresetSectionProps = {
  employeeName: string;
  canManage: boolean;
  readOnlyNote?: string;
  accessProfile: AgentAccessProfile | null;
  /** See sharingNeverChosen. */
  neverChosen?: boolean;
  preset: AgentAccessPreset;
  selectedTeamIds: ReadonlySet<string>;
  selectedUserIds: ReadonlySet<string>;
  teams: readonly TeamChoice[];
  members: readonly MemberChoice[];
  audienceLoadError?: string | null;
  teamsLoadError?: string | null;
  membersLoadError?: string | null;
  preview: AccessPresetTransitionPreview | null;
  previewing?: boolean;
  saving?: boolean;
  error?: string | null;
  saved?: boolean;
  onPresetChange?: (preset: AgentAccessPreset) => void;
  onToggleTeam?: (teamId: string) => void;
  onToggleUser?: (userId: string) => void;
  onPreview?: () => void;
  onSave?: () => void;
};

function presetIcon(preset: AgentAccessPreset) {
  if (preset === 'private') return <Lock className="mt-0.5 size-4 shrink-0" aria-hidden />;
  if (preset === 'team') return <Users className="mt-0.5 size-4 shrink-0" aria-hidden />;
  return <Globe className="mt-0.5 size-4 shrink-0" aria-hidden />;
}

/** "Who can use this agent": the choice, the teams and people, and what will change before it is saved. */
export function AccessPresetSection(props: AccessPresetSectionProps) {
  const {
    employeeName,
    canManage,
    readOnlyNote,
    accessProfile,
    neverChosen = false,
    preset,
    selectedTeamIds,
    selectedUserIds,
    teams,
    members,
    audienceLoadError,
    teamsLoadError,
    membersLoadError,
    preview,
    previewing = false,
    saving = false,
    error,
    saved = false,
    onPresetChange,
    onToggleTeam,
    onToggleUser,
    onPreview,
    onSave,
  } = props;

  const currentPreset: AgentAccessPreset = accessProfile?.preset ?? 'workspace';
  const previewSummary = preview ? summarizeAccessPresetPreview(preview, accessProfile?.owner_user_id) : null;

  const teamNamesById = new Map(teams.map((team) => [team.id, team.name]));
  const memberNamesById = new Map(members.map((member) => [member.id, member.name]));
  const humanMembers = members.filter((member) => member.kind !== 'agent');

  const formatIds = (ids: readonly string[], lookup: Map<string, string>, fallbackKind: string) =>
    ids.map((id) => lookup.get(id) ?? `${fallbackKind} (${id})`).join(', ');

  return (
    <section
      className="deft-soft-card min-w-0 p-5 text-sm"
      aria-label="Who can use this agent"
      data-access-preset-section="true"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-[var(--on-surface)]">Who can use this agent</h2>
          {canManage && (
            <p className="mt-0.5 text-xs" style={MUTED}>
              Choose who in your workspace can use {employeeName}.
            </p>
          )}
        </div>
        <span
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
          style={BADGE_PRIMARY}
          data-current-preset={currentPreset}
        >
          Current: {presetShortLabel(currentPreset)}
        </span>
      </div>

      {accessProfile?.invoke_summary && (
        <div
          className="mt-3 rounded-xl px-3 py-2 text-xs"
          style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}
        >
          <div className="text-[var(--on-surface)]">
            <span className="font-medium">Current access:</span> {accessProfile.invoke_summary}
          </div>
        </div>
      )}

      {neverChosen && (
        <div
          role="status"
          data-sharing-not-chosen="true"
          className="mt-3 flex items-start gap-2.5 rounded-xl p-3 text-xs"
          style={WARN_BOX}
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" style={{ color: 'var(--warning)' }} aria-hidden />
          <p className="min-w-0 text-[var(--on-surface-variant)]">
            Nobody has chosen who can use this agent, so everyone in the workspace can.
            {canManage && ' Choose Private, Team or Workspace and save.'}
          </p>
        </div>
      )}

      {error && (
        <div role="alert" ref={bringIntoView} className="mt-3 flex items-start gap-2 rounded-lg p-3 text-xs" style={ERROR_BOX}>
          <AlertCircle className="mt-0.5 size-4 shrink-0" style={{ color: 'var(--callout-error)' }} aria-hidden />
          <span>{error}</span>
        </div>
      )}

      {saved && (
        <div role="status" className="mt-3 rounded-lg px-3 py-2 text-xs" style={SAVED_BOX}>
          Sharing saved.
        </div>
      )}

      {!canManage ? (
        <div className="mt-3 space-y-1.5 text-xs" style={MUTED}>
          <div className="font-medium text-[var(--on-surface)]">{presetDisplayLabel(currentPreset)}</div>
          <p>{readOnlyNote ?? 'Only workspace owners and admins can change who can use this agent.'}</p>
        </div>
      ) : (
        <div className="mt-4">
          <fieldset className="space-y-2.5">
            <legend className="sr-only">Who can use this agent</legend>
            {AGENT_ACCESS_PRESET_OPTIONS.map((option) => {
              const checked = preset === option.value;
              return (
                <label
                  key={option.value}
                  data-preset-option={option.value}
                  className="flex cursor-pointer items-start gap-3 rounded-xl p-3 transition-colors"
                  style={checked ? SELECTED_OPTION_CARD : UNSELECTED_OPTION_CARD}
                >
                  <input
                    type="radio"
                    name="agent-access-preset"
                    value={option.value}
                    checked={checked}
                    onChange={() => onPresetChange?.(option.value)}
                    className="mt-1 shrink-0"
                  />
                  <span style={{ color: checked ? 'var(--primary)' : 'var(--on-surface-variant)' }}>
                    {presetIcon(option.value)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-[var(--on-surface)]">{option.label}</span>
                    <span className="mt-0.5 block text-xs" style={MUTED}>{option.description}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>

          {(preset === 'team' || preset === 'private') && (
            <div
              className="mt-3 min-w-0 rounded-xl p-3"
              style={{ border: '1px solid var(--border)', background: 'var(--surface-container-low)' }}
              data-team-audience-picker={preset === 'team' ? 'true' : undefined}
              data-private-audience-picker={preset === 'private' ? 'true' : undefined}
            >
              {audienceLoadError && (
                <div className="mb-3 flex items-start gap-2 rounded-lg p-2.5 text-xs" style={ERROR_BOX}>
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" style={{ color: 'var(--callout-error)' }} aria-hidden />
                  <span>{audienceLoadError}</span>
                </div>
              )}
              <div className={preset === 'team' ? 'grid grid-cols-1 gap-3 md:grid-cols-2' : 'space-y-2'}>
                {preset === 'team' && (
                  <div className="min-w-0">
                    <div className="mb-1.5 text-xs font-medium text-[var(--on-surface)]">
                      Teams ({selectedTeamIds.size})
                    </div>
                    {teamsLoadError ? (
                      <p role="alert" className="text-xs" style={MUTED}>{teamsLoadError}</p>
                    ) : teams.length === 0 ? (
                      <p className="text-xs" style={MUTED}>
                        {audienceLoadError ? 'Teams could not be loaded.' : 'No active teams in this workspace.'}
                      </p>
                    ) : (
                      <ul className="max-h-52 space-y-1 overflow-y-auto pr-1">
                        {teams.map((team) => (
                          <li key={team.id}>
                            <label className="deft-control deft-control-sm flex cursor-pointer items-center gap-2">
                              <input
                                type="checkbox"
                                checked={selectedTeamIds.has(team.id)}
                                onChange={() => onToggleTeam?.(team.id)}
                              />
                              <span className="min-w-0 flex-1 truncate text-[var(--on-surface)]">{team.name}</span>
                              {typeof team.member_count === 'number' && (
                                <span className="shrink-0 text-xs" style={MUTED}>
                                  {pluralize(team.member_count, 'member', 'members')}
                                </span>
                              )}
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="min-w-0">
                  <div className="mb-1.5 text-xs font-medium text-[var(--on-surface)]">
                    People ({selectedUserIds.size})
                  </div>
                  {preset === 'private' && (
                    <p className="mb-2 text-xs" style={MUTED}>
                      The owner can always use it. Tick anyone else who should.
                    </p>
                  )}
                  {membersLoadError ? (
                    <p role="alert" className="text-xs" style={MUTED}>{membersLoadError}</p>
                  ) : humanMembers.length === 0 ? (
                    <p className="text-xs" style={MUTED}>
                      {audienceLoadError ? 'Workspace people could not be loaded.' : 'No active workspace people available.'}
                    </p>
                  ) : (
                    <ul className="max-h-52 space-y-1 overflow-y-auto pr-1">
                      {humanMembers.map((member) => (
                        <li key={member.id}>
                          <label className="deft-control deft-control-sm flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              checked={selectedUserIds.has(member.id)}
                              onChange={() => onToggleUser?.(member.id)}
                            />
                            {/* The name keeps its space; the email takes what is left. */}
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              <span className="max-w-full shrink-0 truncate text-[var(--on-surface)]">{member.name}</span>
                              {member.email && (
                                <span className="min-w-0 flex-1 truncate text-right text-xs" style={MUTED}>
                                  {member.email}
                                </span>
                              )}
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              {preset === 'team' && selectedTeamIds.size === 0 && selectedUserIds.size === 0 && (
                <p className="mt-2.5 text-xs" style={MUTED}>
                  With no team or person chosen, only the owner can use it.
                </p>
              )}
            </div>
          )}

          {preview && previewSummary && (
            <div
              className="mt-4 rounded-xl p-3.5 text-xs"
              style={PREVIEW_BOX}
              data-access-preset-preview="true"
              data-widens-access={previewSummary.widensAccess ? 'true' : 'false'}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium text-[var(--on-surface)]">What will change</div>
                <span
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
                  style={previewSummary.widensAccess ? BADGE_WARN : BADGE_NEUTRAL}
                >
                  {preview.audience && previewSummary.widensAccess && previewSummary.narrowsAccess
                    ? 'Other people can use it'
                    : previewSummary.widensAccess
                    ? 'More people can use it'
                    : previewSummary.narrowsAccess
                      ? 'Fewer people can use it'
                      : previewSummary.hasChanges
                        ? preview.audience ? 'The same people can use it' : 'Changed'
                        : 'No changes'}
                </span>
              </div>

              <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2">
                <div
                  className="rounded-lg p-2.5"
                  style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
                >
                  <div className="font-medium" style={MUTED}>Before</div>
                  <div className="mt-1 font-medium text-[var(--on-surface)]">
                    {presetDisplayLabel(preview.current.preset)}
                  </div>
                  <div className="mt-0.5 text-[var(--on-surface-variant)]">
                    {previewSummary.currentInvokeSummary}
                  </div>
                </div>

                <div
                  className="rounded-lg p-2.5"
                  style={{
                    background: 'var(--card-bg)',
                    border: previewSummary.widensAccess
                      ? '1px solid color-mix(in srgb, var(--warning) 45%, transparent)'
                      : '1px solid var(--primary-container)',
                  }}
                >
                  <div className="font-medium" style={MUTED}>After</div>
                  <div className="mt-1 font-medium text-[var(--on-surface)]">
                    {presetDisplayLabel(preview.proposed.preset)}
                  </div>
                  <div className="mt-0.5 text-[var(--on-surface-variant)]">
                    {previewSummary.proposedInvokeSummary}
                  </div>
                </div>
              </div>

              {(previewSummary.addedTeamIds.length > 0 ||
                previewSummary.removedTeamIds.length > 0 ||
                previewSummary.addedUserIds.length > 0 ||
                previewSummary.removedUserIds.length > 0 ||
                (preview.audience && (previewSummary.widensAccess || previewSummary.narrowsAccess))) && (
                <ul className="mt-2.5 space-y-1 text-[var(--on-surface-variant)]">
                  {previewSummary.addedTeamIds.length > 0 && (
                    <li>
                      <span className="font-medium text-[var(--on-surface)]">Teams added:</span>{' '}
                      {formatIds(previewSummary.addedTeamIds, teamNamesById, 'Team')}
                    </li>
                  )}
                  {previewSummary.removedTeamIds.length > 0 && (
                    <li>
                      <span className="font-medium text-[var(--on-surface)]">Teams removed:</span>{' '}
                      {formatIds(previewSummary.removedTeamIds, teamNamesById, 'Team')}
                    </li>
                  )}
                  {preview.audience && ([['Will be able to use it:', preview.audience.gains], ['Will no longer be able to use it:', preview.audience.loses]] as const).map(([label, people]) =>
                    people.names.length + people.more > 0 && (
                      <li key={label}>
                        <span className="font-medium text-[var(--on-surface)]">{label}</span>{' '}
                        {formatPeople(people)}
                      </li>
                    ))}
                  {!preview.audience && previewSummary.addedUserIds.length > 0 && (
                    <li>
                      <span className="font-medium text-[var(--on-surface)]">People added:</span>{' '}
                      {formatIds(previewSummary.addedUserIds, memberNamesById, 'Member')}
                    </li>
                  )}
                  {!preview.audience && previewSummary.removedUserIds.length > 0 && (
                    <li>
                      {/* Who is in a team is not known here, only how many are. */}
                      <span className="font-medium text-[var(--on-surface)]">{preview.proposed.allowed_team_ids.length > 0 ? 'People no longer chosen:' : 'People removed:'}</span>{' '}
                      {formatIds(previewSummary.removedUserIds, memberNamesById, 'Member')}
                      {preview.proposed.allowed_team_ids.length > 0 && '. Anyone in a chosen team can still use it.'}
                    </li>
                  )}
                </ul>
              )}

              {(preview.requests_stopped ?? 0) > 0 && (
                <p className="mt-2.5 font-medium text-[var(--on-surface)]" data-requests-stopped={preview.requests_stopped}>
                  {preview.requests_stopped === 1 ? '1 waiting request will stop.' : `${preview.requests_stopped} waiting requests will stop.`}
                </p>
              )}

              {preview.warnings.length > 0 && (
                <div className="mt-3 rounded-lg p-2.5" style={WARN_BOX}>
                  <div className="flex items-center gap-1.5 font-medium text-[var(--on-surface)]">
                    <AlertTriangle className="size-3.5 shrink-0" style={{ color: 'var(--warning)' }} aria-hidden />
                    <span>Review before saving</span>
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[var(--on-surface-variant)]">
                    {preview.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onPreview?.()}
              disabled={previewing || saving}
              className="deft-btn deft-btn-secondary inline-flex items-center gap-1.5"
            >
              {previewing ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
              <span>{previewing ? 'Previewing…' : 'Preview changes'}</span>
            </button>
            <button
              type="button"
              onClick={() => onSave?.()}
              disabled={saving || previewing}
              className="deft-btn deft-btn-primary inline-flex items-center gap-1.5"
            >
              {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              <span>{saving ? 'Saving…' : 'Save sharing'}</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
