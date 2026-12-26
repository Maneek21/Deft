
export type SettingsRole = 'owner' | 'admin' | 'member' | 'guest';

export type SettingsNavItem = {
  name: string;
  href: string;
  description: string;
  roles?: SettingsRole[];
};

export type SettingsNavGroup = {
  label: string;
  description: string;
  advanced?: boolean;
  items: SettingsNavItem[];
};

const ADMIN_ROLES: SettingsRole[] = ['owner', 'admin'];

export const settingsNavGroups: SettingsNavGroup[] = [
  {
    label: 'Your account',
    description: 'Your identity, preferences and personal connections.',
    items: [
      { name: 'Overview', href: '/settings', description: 'Find settings and change your appearance.' },
      { name: 'Profile', href: '/settings/profile', description: 'Identity, status, notifications, and security.' },
      { name: 'Documents', href: '/settings/documents', description: 'How agents edit documents you ask about.' },
      { name: 'Appearance', href: '/settings/appearance', description: 'Light or dark, and your accent colour.' },
      { name: 'Personal AI connections', href: '/settings/mcp-access', description: 'Connect Codex, Claude or another AI client acting as you.' },
      { name: 'Calendar connections', href: '/settings/calendar', description: 'Manage your external calendar subscriptions and personal Deft feed.' },
      { name: 'Download your data', href: '/settings/your-data', description: 'A zip file with what you can see here.', roles: ['owner', 'admin', 'member'] },
    ],
  },
  {
    label: 'Workspace',
    description: 'People and tools shared by your workspace.',
    items: [
      { name: 'Workspace', href: '/settings/workspace', description: 'Workspace name, logo and time zone.', roles: ADMIN_ROLES },
      { name: 'People', href: '/settings/members', description: 'Invite people and manage workspace access.', roles: ADMIN_ROLES },
      { name: 'Drives', href: '/settings/drives', description: 'Private drives that need a manager.', roles: ADMIN_ROLES },
      { name: 'Storage', href: '/settings/storage', description: 'How much space files take, and what is left.', roles: ADMIN_ROLES },
      { name: 'Links outside', href: '/settings/links', description: 'Links that let people without an account download a file or read a copy of a doc.', roles: ADMIN_ROLES },
      { name: 'Teams', href: '/settings/teams', description: 'Manage team membership and linked work.', roles: ADMIN_ROLES },
      { name: 'Apps', href: '/settings/apps', description: 'Install apps, build your own, and choose what agents can use.', roles: ADMIN_ROLES },
      { name: 'Mention groups', href: '/settings/groups', description: 'Reusable @mention lists for chat; separate from team access.', roles: ADMIN_ROLES },
    ],
  },
  {
    label: 'Agents & AI',
    description: 'Shared agents, model configuration and workspace policy.',
    items: [
      { name: 'Agent employees', href: '/settings/agent-employees', description: 'Set up Claude, Codex and other agents, and choose who can use them.', roles: ADMIN_ROLES },
      { name: 'AI configuration', href: '/settings/ai', description: 'Configure model providers, search and voice features.', roles: ADMIN_ROLES },
      { name: 'Tool connections', href: '/settings/integrations', description: 'External MCP tool servers used by workspace agents and Apps.', roles: ADMIN_ROLES },
      { name: 'Policies & audit', href: '/settings/agent', description: 'Workspace trust defaults and action receipts.', roles: ADMIN_ROLES },
      { name: 'Usage', href: '/settings/usage', description: 'What agents did, and what Defty used.', roles: ADMIN_ROLES },
    ],
  },
  {
    label: 'Work management',
    description: 'Reusable work, task rules and recovery.',
    items: [
      { name: 'Task templates', href: '/settings/library', description: 'Reusable task sets for projects.', roles: ['owner', 'admin', 'member'] },
      { name: 'Task rules', href: '/settings/workflows', description: 'Steps Deft takes when a task is created, assigned or moved. App schedules live in Apps.', roles: ADMIN_ROLES },
      { name: 'Tags', href: '/settings/tags', description: 'Workspace labels and usage counts.', roles: ADMIN_ROLES },
      { name: 'Project recovery', href: '/settings/projects', description: 'Restore archived and recently deleted projects.', roles: ['owner', 'admin', 'member'] },
    ],
  },
  {
    label: 'Developer & operator',
    description: 'Service credentials, license and source code.',
    advanced: true,
    items: [
      { name: 'Service API access', href: '/settings/api-access', description: 'API keys for scripts and service runtimes.', roles: ADMIN_ROLES },
      { name: 'License & source', href: '/license', description: 'AGPL license and Corresponding Source.' },
    ],
  },
];

export function getSettingsNavGroups(role?: SettingsRole | null): SettingsNavGroup[] {
  return settingsNavGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => !item.roles || !role || item.roles.includes(role)),
    }))
    .filter((group) => group.items.length > 0);
}

export const settingsNavItems = settingsNavGroups.flatMap((group) => group.items);

export function isSettingsItemActive(pathname: string, href: string) {
  if (href === '/settings') return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}
