/**
 * Stand-ins for the modules the "Agent access" page reads, for the mounted layout test
 * (test/agent-access-page-mounted.test.mjs). A made-up employee shared with a team and set to "Post messages only"
 * with two made-up channels, seen by an admin, so the page shows its whole form: who can use it with teams and
 * people, the choice, the channel list and Save.
 * Nothing here reaches a server.
 */
const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

const EMPLOYEE = {
  id: 'emp-1',
  name: 'Release notes helper',
  disabled_tools: ['deft:post-messages-only'],
  space_ids: ['space-1'],
  management: { owner_only: false, can_manage: true },
  access_profile: {
    preset: 'team', owner_user_id: 'user-1', owner_name: 'Sam Okafor', allowed_user_ids: ['user-2'], allowed_team_ids: ['team-1'],
    // As for every agent made today: a saved choice of who can use it, and no limit on projects.
    pickup_mode: 'listener', legacy_broad_project_access: true, last_verified_at: null,
    invoke_summary: 'The owner, 1 team and 1 other person', resource_summary: 'All projects and 1 chat',
  },
  heartbeat_overrides: { access_policy: { preset: 'team', allowed_user_ids: ['user-2'], allowed_team_ids: ['team-1'] } },
};
const snapshot = (preset: string, allowed_user_ids: string[], allowed_team_ids: string[]) =>
  ({ preset, allowed_user_ids, allowed_team_ids, project_ids: null, space_ids: ['space-1'], legacy_broad_project_access: true });
const PREVIEW = {
  current: snapshot('team', ['user-2'], ['team-1']), proposed: snapshot('workspace', [], []),
  warnings: ['Everyone in the workspace will be able to use this agent.'], changes_broad_project_access: false,
};
const TEAMS = [
  { id: 'team-1', name: 'Product and design', handle: 'product-and-design', member_count: 6 },
  { id: 'team-2', name: 'Launch operations', handle: 'launch-operations', member_count: 3 },
];
const MEMBERS = [
  { id: 'user-1', name: 'Sam Okafor', email: 'sam@example.com', kind: 'human', role: 'admin' },
  { id: 'user-2', name: 'Alexandria Montgomery-Fitzgerald', email: 'alexandria.montgomery-fitzgerald@example.com', kind: 'human', role: 'member' },
];
const SPACES = [
  { id: 'space-1', name: 'release-announcements', type: 'public' },
  { id: 'space-2', name: 'product-and-design-reviews', type: 'private' },
];

export const api = {
  fetch: async (path: string) => {
    if (path === '/api/agent-employees/emp-1') return json(EMPLOYEE);
    if (path === '/api/spaces') return json(SPACES);
    if (path === '/api/teams') return json(TEAMS);
    if (path === '/api/members') return json(MEMBERS);
    if (path.startsWith('/api/spaces/browse')) return json({ spaces: SPACES.filter((space) => space.type === 'public') });
    return json({}, 404);
  },
  put: async (path: string) => json(path.endsWith('/access-preset') ? { dry_run: true, preview: PREVIEW } : EMPLOYEE),
};

export function useAuth() {
  return { user: { id: 'user-1', role: 'admin' } };
}

const router = { push: () => undefined, replace: () => undefined, back: () => undefined, refresh: () => undefined, prefetch: () => undefined };
export function useRouter() { return router; }
export function useParams() { return { id: 'emp-1' }; }
export function usePathname() { return '/settings/agent-employees/emp-1/access'; }
export function useSearchParams() { return new URLSearchParams(); }
