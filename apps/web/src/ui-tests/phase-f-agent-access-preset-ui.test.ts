import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AccessPresetSection,
  buildAccessPresetRequest,
  hasLegacyBroadAccess,
  summarizeAccessPresetPreview,
  type AccessPresetTransitionPreview,
  type AgentAccessProfile,
  type MemberChoice,
  type TeamChoice,
} from '../components/agent-access-preset-section';
import { countUiDebt } from '../lib/ui-debt';

const here = dirname(fileURLToPath(import.meta.url));
const accessPagePath = resolve(
  here,
  '..',
  'app',
  '(app)',
  'settings',
  'agent-employees',
  '[id]',
  'access',
  'page.tsx',
);

const TEAMS: TeamChoice[] = [
  { id: 'team-eng', name: 'Engineering', handle: 'engineering', member_count: 6 },
  { id: 'team-ops', name: 'Operations', handle: 'ops', member_count: 3 },
];

const MEMBERS: MemberChoice[] = [
  { id: 'user-ana', name: 'Ana Ortiz', email: 'ana@acme.test', kind: 'human', role: 'owner' },
  { id: 'user-ben', name: 'Ben Park', email: 'ben@acme.test', kind: 'human', role: 'member' },
  { id: 'user-bot', name: 'Release Bot', email: null, kind: 'agent', role: 'member' },
];

const LEGACY_PROFILE: AgentAccessProfile = {
  preset: 'workspace',
  owner_user_id: 'user-ana',
  allowed_user_ids: [],
  allowed_team_ids: [],
  pickup_mode: 'listener',
  legacy_broad_project_access: true,
  last_verified_at: '2026-12-18T10:00:00Z',
  invoke_summary: 'Any active workspace member',
  resource_summary: 'All workspace projects (legacy broad access); joined spaces only',
};

const SCOPED_PRIVATE_PROFILE: AgentAccessProfile = {
  preset: 'private',
  owner_user_id: 'user-ana',
  allowed_user_ids: [],
  allowed_team_ids: [],
  pickup_mode: 'manual_pickup',
  legacy_broad_project_access: false,
  last_verified_at: '2026-12-18T10:00:00Z',
  invoke_summary: 'Owner only (private)',
  resource_summary: '2 scoped projects; 1 listed space',
};

test('buildAccessPresetRequest constructs exact payloads for private, team, and workspace presets with dry_run true and false', () => {
  const privateDryRun = buildAccessPresetRequest({
    preset: 'private',
    allowedTeamIds: ['team-eng'],
    allowedUserIds: [' user-ben ', 'user-ben'],
    dryRun: true,
  });
  assert.deepEqual(privateDryRun, {
    preset: 'private',
    allowed_user_ids: ['user-ben'],
    allowed_team_ids: [],
    dry_run: true,
  });
  assert.equal('project_ids' in privateDryRun, false, 'omits project_ids so preset changes never widen projects');

  const privateSave = buildAccessPresetRequest({
    preset: 'private',
    dryRun: false,
  });
  assert.deepEqual(privateSave, {
    preset: 'private',
    allowed_user_ids: [],
    allowed_team_ids: [],
    dry_run: false,
  });

  const teamDryRun = buildAccessPresetRequest({
    preset: 'team',
    allowedTeamIds: [' team-eng ', 'team-ops', 'team-eng', ''],
    allowedUserIds: new Set(['user-ben', ' user-ana ', '']),
    dryRun: true,
  });
  assert.deepEqual(teamDryRun, {
    preset: 'team',
    allowed_team_ids: ['team-eng', 'team-ops'],
    allowed_user_ids: ['user-ben', 'user-ana'],
    dry_run: true,
  });

  const teamSave = buildAccessPresetRequest({
    preset: 'team',
    allowedTeamIds: ['team-eng'],
    allowedUserIds: [],
    dryRun: false,
  });
  assert.deepEqual(teamSave, {
    preset: 'team',
    allowed_team_ids: ['team-eng'],
    allowed_user_ids: [],
    dry_run: false,
  });

  const workspaceDryRun = buildAccessPresetRequest({
    preset: 'workspace',
    allowedTeamIds: ['team-eng'],
    allowedUserIds: ['user-ben'],
    dryRun: true,
  });
  assert.deepEqual(workspaceDryRun, {
    preset: 'workspace',
    allowed_user_ids: [],
    allowed_team_ids: [],
    dry_run: true,
  });

  const workspaceSave = buildAccessPresetRequest({
    preset: 'workspace',
    dryRun: false,
  });
  assert.deepEqual(workspaceSave, {
    preset: 'workspace',
    allowed_user_ids: [],
    allowed_team_ids: [],
    dry_run: false,
  });
});

test('hasLegacyBroadAccess distinguishes legacy default workspace and broad project access from explicit scoped policies', () => {
  assert.deepEqual(hasLegacyBroadAccess(LEGACY_PROFILE, null), {
    legacyDefaultWorkspace: true,
    legacyBroadProjectAccess: true,
    hasAnyLegacyBroadAccess: true,
  });

  assert.deepEqual(
    hasLegacyBroadAccess(LEGACY_PROFILE, { access_policy: { preset: 'workspace', allowed_team_ids: [], allowed_user_ids: [] } }),
    {
      legacyDefaultWorkspace: false,
      legacyBroadProjectAccess: true,
      hasAnyLegacyBroadAccess: true,
    },
  );

  assert.deepEqual(
    hasLegacyBroadAccess(SCOPED_PRIVATE_PROFILE, { access_policy: { preset: 'private', allowed_team_ids: [], allowed_user_ids: [] } }),
    {
      legacyDefaultWorkspace: false,
      legacyBroadProjectAccess: false,
      hasAnyLegacyBroadAccess: false,
    },
  );
});

test('summarizeAccessPresetPreview identifies widening vs narrowing transitions accurately', () => {
  const wideningPreview: AccessPresetTransitionPreview = {
    current: {
      preset: 'private',
      allowed_user_ids: [],
      allowed_team_ids: [],
      project_ids: ['proj-1'],
      space_ids: ['space-1'],
      legacy_broad_project_access: false,
    },
    proposed: {
      preset: 'workspace',
      allowed_user_ids: [],
      allowed_team_ids: [],
      project_ids: ['proj-1'],
      space_ids: ['space-1'],
      legacy_broad_project_access: false,
    },
    warnings: ['Switching from private to workspace allows any active workspace member to invoke this agent.'],
    changes_broad_project_access: false,
  };
  const wideningSummary = summarizeAccessPresetPreview(wideningPreview);
  assert.equal(wideningSummary.widensAccess, true);
  assert.equal(wideningSummary.narrowsAccess, false);
  assert.equal(wideningSummary.hasChanges, true);

  const narrowingPreview: AccessPresetTransitionPreview = {
    current: {
      preset: 'workspace',
      allowed_user_ids: [],
      allowed_team_ids: [],
      project_ids: null,
      space_ids: null,
      legacy_broad_project_access: true,
    },
    proposed: {
      preset: 'team',
      allowed_user_ids: ['user-ben'],
      allowed_team_ids: ['team-eng'],
      project_ids: null,
      space_ids: null,
      legacy_broad_project_access: true,
    },
    warnings: [
      'Agent has legacy broad project access (no project_ids scope); pass explicit project_ids to narrow project access.',
    ],
    changes_broad_project_access: false,
  };
  const mixed = summarizeAccessPresetPreview({
    ...narrowingPreview,
    current: narrowingPreview.proposed,
    proposed: { ...narrowingPreview.proposed, preset: 'private', allowed_team_ids: [], allowed_user_ids: ['outside'] },
  });
  assert.equal(mixed.widensAccess, true);
  assert.equal(mixed.narrowsAccess, true);
  assert.deepEqual(mixed.addedUserIds, ['outside']);
  const narrowingSummary = summarizeAccessPresetPreview(narrowingPreview);
  assert.equal(narrowingSummary.widensAccess, false);
  assert.equal(narrowingSummary.narrowsAccess, true);
  assert.equal(narrowingSummary.hasChanges, true);
  assert.deepEqual(narrowingSummary.addedTeamIds, ['team-eng']);
  assert.deepEqual(narrowingSummary.addedUserIds, ['user-ben']);
});

test('AccessPresetSection SSR renders all three presets, team audience pickers, legacy broad-access warning, and widening dry-run diff preview', () => {
  const wideningPreview: AccessPresetTransitionPreview = {
    current: {
      preset: 'private',
      allowed_user_ids: [],
      allowed_team_ids: [],
      project_ids: ['proj-1'],
      space_ids: ['space-1'],
      legacy_broad_project_access: false,
    },
    proposed: {
      preset: 'team',
      allowed_user_ids: ['user-ben'],
      allowed_team_ids: ['team-eng'],
      project_ids: ['proj-1'],
      space_ids: ['space-1'],
      legacy_broad_project_access: false,
    },
    warnings: ['Switching from private to team allows members of the selected teams to invoke this agent.'],
    changes_broad_project_access: false,
  };

  const teamHtml = renderToStaticMarkup(
    createElement(AccessPresetSection, {
      employeeName: 'Ops Helper',
      canManage: true,
      accessProfile: LEGACY_PROFILE,
      legacyDefaultWorkspace: true,
      preset: 'team',
      selectedTeamIds: new Set(['team-eng']),
      selectedUserIds: new Set(['user-ben']),
      teams: TEAMS,
      members: MEMBERS,
      preview: wideningPreview,
    }),
  );

  // Three preset choices
  assert.match(teamHtml, /Who can use this agent/);
  assert.match(teamHtml, /data-preset-option="private"/);
  assert.match(teamHtml, /Only the owner and individually selected people can invoke this agent\./);
  assert.match(teamHtml, /data-preset-option="team"/);
  assert.match(teamHtml, /Team \(selected teams &amp; people\)/);
  assert.match(teamHtml, /data-preset-option="workspace"/);
  assert.match(teamHtml, /Workspace \(everyone\)/);

  // Team & human member pickers (agent member excluded)
  assert.match(teamHtml, /data-team-audience-picker="true"/);
  assert.match(teamHtml, /Engineering/);
  assert.match(teamHtml, /Operations/);
  assert.match(teamHtml, /Ana Ortiz/);
  assert.match(teamHtml, /Ben Park/);
  assert.doesNotMatch(teamHtml, /Release Bot/);

  // Legacy broad-access warning notice
  assert.match(teamHtml, /data-legacy-broad-access-warning="true"/);
  assert.match(teamHtml, /Legacy broad workspace access is active/);

  // Dry-run diff preview with widening warning & resolved names
  assert.match(teamHtml, /data-access-preset-preview="true"/);
  assert.match(teamHtml, /data-widens-access="true"/);
  assert.match(teamHtml, /Widens access/);
  assert.match(teamHtml, /Dry-run access diff preview/);
  assert.match(teamHtml, /Teams added:.*Engineering/);
  assert.match(teamHtml, /People added:.*Ben Park/);
  assert.match(teamHtml, /Switching from private to team allows members of the selected teams to invoke this agent\./);

  // Action buttons
  assert.match(teamHtml, /Preview changes/);
  assert.match(teamHtml, /Save sharing preset/);

  // Editable Private agent exposes individually allowed people so existing grants are never silently stripped
  const privateEditableHtml = renderToStaticMarkup(
    createElement(AccessPresetSection, {
      employeeName: 'Personal Assistant',
      canManage: true,
      accessProfile: { ...SCOPED_PRIVATE_PROFILE, allowed_user_ids: ['user-ben'] },
      legacyDefaultWorkspace: false,
      preset: 'private',
      selectedTeamIds: new Set<string>(),
      selectedUserIds: new Set<string>(['user-ben']),
      teams: TEAMS,
      members: MEMBERS,
      preview: null,
    }),
  );
  assert.match(privateEditableHtml, /data-private-audience-picker="true"/);
  assert.match(privateEditableHtml, /Individually allowed people \(1\)/);
  assert.match(privateEditableHtml, /Ben Park/);

  // Scoped private agent without legacy broad access omits the legacy warning and renders read-only for non-managers
  const readOnlyScopedHtml = renderToStaticMarkup(
    createElement(AccessPresetSection, {
      employeeName: 'Personal Assistant',
      canManage: false,
      accessProfile: SCOPED_PRIVATE_PROFILE,
      legacyDefaultWorkspace: false,
      preset: 'private',
      selectedTeamIds: new Set<string>(),
      selectedUserIds: new Set<string>(),
      teams: TEAMS,
      members: MEMBERS,
      preview: null,
    }),
  );
  assert.doesNotMatch(readOnlyScopedHtml, /data-legacy-broad-access-warning="true"/);
  assert.doesNotMatch(readOnlyScopedHtml, /Save sharing preset/);
  assert.match(readOnlyScopedHtml, /Only workspace owners and admins can change who can use this agent\./);
});

const accessSectionPath = resolve(here, '..', 'components', 'agent-access-preset-section.tsx');

test('static hygiene: access page and preset section use zero raw Tailwind colors, zero hex literals, zero browser dialogs, and wire /access-preset', () => {
  const pageSource = readFileSync(accessPagePath, 'utf8');
  const sectionSource = readFileSync(accessSectionPath, 'utf8');
  const combinedSource = `${pageSource}\n${sectionSource}`;

  const rawTailwindColorRe =
    /\b(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|shadow|decoration|accent|caret|divide|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)\b/;
  const hexColorRe = /#[0-9a-fA-F]{3,8}\b/;
  const browserDialogRe = /\b(?:window|globalThis)\.(?:confirm|alert|prompt)\s*\(/;

  assert.equal(rawTailwindColorRe.test(combinedSource), false, 'must not use raw Tailwind palette color classes');
  assert.equal(hexColorRe.test(combinedSource), false, 'must not use #hex color literals');
  assert.equal(browserDialogRe.test(combinedSource), false, 'must not call window.confirm/alert/prompt');
  assert.equal(/\bexport\s+(?:function|const|type|interface|class)\b/.test(pageSource), false, 'Next.js App Router page.tsx must only export default');
  assert.deepEqual(
    countUiDebt(pageSource, 'app/(app)/settings/agent-employees/[id]/access/page.tsx'),
    { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 },
    'zero UI debt in access/page.tsx',
  );
  assert.deepEqual(
    countUiDebt(sectionSource, 'components/agent-access-preset-section.tsx'),
    { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 },
    'zero UI debt in agent-access-preset-section.tsx',
  );

  // Verify API wiring for preset preview/save and team/member loading
  assert.match(pageSource, /\/api\/agent-employees\/\$\{employeeId\}\/access-preset/);
  assert.match(pageSource, /\/api\/teams/);
  assert.match(pageSource, /\/api\/members/);
  assert.match(combinedSource, /allowed_team_ids/);
  assert.match(combinedSource, /allowed_user_ids/);
  assert.match(combinedSource, /dry_run/);
});
