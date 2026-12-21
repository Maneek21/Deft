'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Bot, Check, ChevronDown, Code2, Copy, Globe2, KeyRound, Plug, Wrench } from 'lucide-react';
import { api } from '@/lib/api';
import { appAccess, guestAppLabel, narrowerChoices } from '@/lib/oauth-access-preset';
import { useSetPageContext } from '@/components/app-header-context';
import { SettingsSteps } from '@/components/settings-steps';
import styles from './page.module.css';

type McpToken = {
  id: string;
  name: string;
  token_prefix: string;
  scopes: string[];
  last_used_at: string | null;
  created_at: string;
  recent_actions?: OAuthAuditAction[];
};

const READ_SCOPES = ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar', 'read:modules'];
const WRITE_SCOPES = [
  'write:tasks',
  'write:messages',
  'write:wiki',
  'write:calendar',
  'write:modules',
  'write:workspace',
];
const COLLABORATE_SCOPES = [...READ_SCOPES, 'write:tasks', 'write:messages', 'write:wiki', 'write:modules'];
const ALL_SCOPES = [...READ_SCOPES, ...WRITE_SCOPES];
const APP_SCOPES = ['read:apps', 'invoke:apps', 'read:app-runs'];
const APP_WORK_SCOPES = ['read:modules', 'write:modules', 'read:tasks', 'write:tasks', ...APP_SCOPES];
const AVAILABLE_SCOPES = [...ALL_SCOPES, 'approve:actions', ...APP_SCOPES, 'read:app-private-resources'];

type ClientId =
  | 'claude-desktop'
  | 'claude-code'
  | 'remote-web'
  | 'chatgpt-desktop'
  | 'codex'
  | 'cursor-grok-editor'
  | 'grok-terminal'
  | 't3-code'
  | 'headless'
  | 'custom';
type AccessPreset = 'read' | 'work' | 'apps' | 'operate' | 'custom';
type ClientCategoryId = 'claude' | 'chatgpt' | 'coding-ide-cli' | 'custom-mcp';

type ClientOption = {
  id: ClientId;
  category: ClientCategoryId;
  name: string;
  fit: string;
  detail: string;
  setupKind: 'token' | 'oauth' | 'advanced';
  defaultPreset: AccessPreset;
  tokenName: string;
};

type ClientCategory = {
  id: ClientCategoryId;
  title: string;
  summary: string;
  featured?: boolean;
};

const CLIENT_CATEGORIES: ClientCategory[] = [
  {
    id: 'claude',
    title: 'Claude',
    summary: 'Connect Claude Desktop or Claude Code with your own Claude plan.',
    featured: true,
  },
  {
    id: 'chatgpt',
    title: 'ChatGPT',
    summary: 'Connect ChatGPT web, ChatGPT desktop, or Codex CLI with your own OpenAI plan.',
    featured: true,
  },
  {
    id: 'coding-ide-cli',
    title: 'Coding IDE & CLI',
    summary: 'Wire Deft directly into your editor or terminal coding environment.',
  },
  {
    id: 'custom-mcp',
    title: 'Custom MCP Client',
    summary: 'Connect scripts, automations, or any Streamable HTTP MCP client.',
  },
];

const CLIENT_OPTIONS: ClientOption[] = [
  {
    id: 'claude-desktop',
    category: 'claude',
    name: 'Claude Desktop (Remote custom connector)',
    fit: 'Remote OAuth connector',
    detail:
      'Add Deft as a custom connector in your Claude account settings. Remote connectors connect from Anthropic infrastructure, so Deft must be reachable over HTTPS.',
    setupKind: 'oauth',
    defaultPreset: 'read',
    tokenName: 'Claude Desktop',
  },
  {
    id: 'claude-code',
    category: 'claude',
    name: 'Claude Code',
    fit: 'CLI · Personal token',
    detail: 'Connect Claude Code over Streamable HTTP with a personal token. Choose only the permissions you need.',
    setupKind: 'token',
    defaultPreset: 'work',
    tokenName: 'Claude Code',
  },
  {
    id: 'remote-web',
    category: 'chatgpt',
    name: 'ChatGPT web (Hosted connector)',
    fit: 'OAuth connector · Plan-dependent',
    detail:
      'Connect Deft in ChatGPT Plugins / Custom MCP when your account and workspace policy permit it. Some plans only allow search and read.',
    setupKind: 'oauth',
    defaultPreset: 'read',
    tokenName: 'ChatGPT web',
  },
  {
    id: 'chatgpt-desktop',
    category: 'chatgpt',
    name: 'ChatGPT desktop (Codex host)',
    fit: 'Streamable HTTP · Desktop host',
    detail:
      'Add Deft under Settings -> MCP servers -> Add server -> Streamable HTTP on the Codex host. Qualifying this surface does not qualify ordinary ChatGPT chat.',
    setupKind: 'token',
    defaultPreset: 'work',
    tokenName: 'ChatGPT desktop (Codex host)',
  },
  {
    id: 'codex',
    category: 'chatgpt',
    name: 'Codex CLI',
    fit: 'CLI · Personal token',
    detail:
      'Review messages and tasks. With write access, update wiki pages and post replies as yourself.',
    setupKind: 'token',
    defaultPreset: 'work',
    tokenName: 'Codex',
  },
  {
    id: 'cursor-grok-editor',
    category: 'coding-ide-cli',
    name: 'Cursor / Grok Build editor',
    fit: 'Streamable HTTP · Editor',
    detail:
      'Add Deft as a URL-based Streamable HTTP MCP server in editor settings or user-level mcp.json. Keep credentials out of checked-in project files.',
    setupKind: 'token',
    defaultPreset: 'work',
    tokenName: 'Cursor / Grok Build editor',
  },
  {
    id: 'grok-terminal',
    category: 'coding-ide-cli',
    name: 'Grok Build terminal',
    fit: 'Streamable HTTP · CLI',
    detail:
      'Configure Deft as an HTTP MCP server in the Grok Build terminal CLI using its protected credential store. Kept separate from editor settings.',
    setupKind: 'token',
    defaultPreset: 'work',
    tokenName: 'Grok Build terminal',
  },
  {
    id: 't3-code',
    category: 'coding-ide-cli',
    name: 'T3 Code',
    fit: 'Settings -> Tools',
    detail:
      'Configure Deft in T3 Code Settings -> Tools for the target environment and provider. Verify both MCP gateway on and off per provider.',
    setupKind: 'token',
    defaultPreset: 'work',
    tokenName: 'T3 Code',
  },
  {
    id: 'headless',
    category: 'custom-mcp',
    name: 'Headless / Script',
    fit: 'Workspace actions',
    detail:
      'For scripts that check your inbox, manage projects or update calendar events. Some actions still need Deft.',
    setupKind: 'token',
    defaultPreset: 'operate',
    tokenName: 'Headless operator',
  },
  {
    id: 'custom',
    category: 'custom-mcp',
    name: 'Custom MCP client (Streamable HTTP)',
    fit: 'Advanced',
    detail: 'For engineers wiring their own streamable HTTP MCP client, bearer token, or OAuth connector.',
    setupKind: 'advanced',
    defaultPreset: 'custom',
    tokenName: 'Custom MCP client',
  },
];

const PRESETS: Array<{ id: AccessPreset; title: string; detail: string; scopes: string[] }> = [
  {
    id: 'read',
    title: 'Read and answer',
    detail: 'Read Drive documents you can open, including your private documents, and answer questions about your workspace, tasks, chats, calendar, wiki, personal memory and App records.',
    scopes: READ_SCOPES,
  },
  {
    id: 'work',
    title: 'Collaborate in work',
    detail: 'Read the same data as Read and answer, including private Drive documents and personal memory. Create and update tasks and App records, post messages and edit the wiki as you. Bulk record creation needs approval in Deft.',
    scopes: COLLABORATE_SCOPES,
  },
  {
    id: 'apps',
    title: 'Work with installed Apps',
    detail: 'Read, create, comment on and update accessible tasks, including bulk updates and unlinked tasks. Manage App records, run configured actions under App approval policies and read results. Bulk record creation needs approval in Deft. For private App context, choose permissions individually and review access for this token separately.',
    scopes: APP_WORK_SCOPES,
  },
  {
    id: 'operate',
    title: 'Operate the workspace',
    detail: 'Read private Drive documents and personal memory. Create and update tasks and App records, post messages and edit the wiki as you. Create, trash and edit Drive documents. Edits may become suggestions. Manage calendar events, inbox, approvals, projects and agents. Bulk record creation needs approval in Deft.',
    scopes: ALL_SCOPES,
  },
  {
    id: 'custom',
    title: 'Choose individually',
    detail: 'Switching to this option from the menu keeps only the selected standard read permissions. Choosing an area keeps its checked permissions, including writes. Changing apps resets your choices.',
    scopes: READ_SCOPES,
  },
];

const CONTEXT_PACKET_CARDS = [
  {
    title: 'Company memory',
    detail: 'Org-wide wiki knowledge the AI app can use across projects and channels.',
  },
  {
    title: 'Channel memory',
    detail: 'Knowledge created in, cited from, or scoped to the space where the work is happening.',
  },
  {
    title: 'Personal memory',
    detail: 'Your personal wiki memory uses read:wiki. Private notes are Drive documents and use read:workspace.',
  },
];

const READ_TEST_PROMPTS = [
  'Check my unread messages and tell me what needs my attention.',
  'List my open tasks, find blockers, and suggest the next action.',
  'Search wiki for launch blockers, then summarize what changed recently.',
  'Show me which Deft capabilities and tools this connection can use.',
  'Discover the installed CRM, inspect its schema, and summarize records and follow-ups I can access. Do not change anything.',
];

type RemoteReadiness = {
  public_url: string;
  mcp_endpoint_url: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  protected_resource_metadata: string;
  authorization_server_metadata: string;
  https_ready: boolean;
  scopes: string[];
  profiles?: string[];
};

type AuditReceipt = {
  title: string;
  detail: string;
  href?: string;
  target_kind?: string;
  target_id?: string;
  preview?: string;
};

type OAuthAuditAction = {
  id: string;
  event: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
  receipt?: AuditReceipt;
};

type OAuthGrant = {
  id: string;
  client_id: string;
  app_name: string;
  connector_profile: string;
  scopes: string[];
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
  recent_actions: OAuthAuditAction[];
};

type RevokedMcpToken = McpToken & {
  revoked_at: string;
  recent_actions: OAuthAuditAction[];
};

type RevokedOAuthGrant = OAuthGrant & {
  revoked_at: string;
};

type McpAccessHistory = {
  revoked_tokens: RevokedMcpToken[];
  revoked_grants: RevokedOAuthGrant[];
};

type McpProfileCapability = {
  profile: string;
  label: string;
  summary: string;
  includes: string[];
  omits: string[];
};

type PersonalMcpDiagnostics = {
  canonical_mcp_url: string;
  focused_core_url: string;
  profile_urls?: {
    core: string;
    work: string;
    full: string;
  };
  profile_capabilities?: McpProfileCapability[];
  recovery_hints?: string[];
  protected_resource_metadata_url: string;
  path_protected_resource_metadata_url: string;
  active_token_count: number;
  active_oauth_grant_count: number;
  last_used_at: string | null;
  supported_profiles: string[];
};

function formatDate(value: string | null | undefined) {
  return value ? new Date(value).toLocaleString() : 'never';
}

function actionTitle(action: OAuthAuditAction) {
  if (action.receipt?.title) return action.receipt.title;
  const metadata = action.metadata ?? {};
  const toolName = typeof metadata.tool_name === 'string' ? metadata.tool_name : null;
  if (action.event === 'token_issued') return 'Token created';
  if (action.event === 'token_revoked') return 'Token revoked';
  if (action.event === 'grant_revoked') return 'App connection revoked';
  if (action.event === 'mcp_tool_call') return toolName ? `Called ${toolName}` : 'Tool call';
  if (action.event === 'mcp_idempotency_result') {
    if (toolName === 'task_create') return 'Created task';
    if (toolName === 'task_transition') return 'Changed task status';
    if (toolName === 'task_update') return 'Updated task';
    if (toolName === 'comment_on_task') return 'Commented on task';
    if (toolName === 'message_post' || toolName === 'send_message') return 'Sent message';
    if (toolName === 'memory_write' || toolName === 'wiki_upsert') return 'Saved knowledge';
    return toolName ? `${toolName} completed` : 'Write completed';
  }
  return action.event.replaceAll('_', ' ');
}

function actionResult(action: OAuthAuditAction): Record<string, unknown> | null {
  const metadata = action.metadata ?? {};
  const result = metadata.result;
  if (!result || typeof result !== 'object') return null;
  const content = (result as { content?: Array<{ text?: string }> }).content;
  const text = Array.isArray(content) ? content[0]?.text : null;
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function actionDetail(action: OAuthAuditAction) {
  if (action.receipt?.detail) return action.receipt.detail;
  const metadata = action.metadata ?? {};
  const toolName = typeof metadata.tool_name === 'string' ? metadata.tool_name : null;
  const result = actionResult(action);
  if (action.event === 'token_issued') {
    const scopes = Array.isArray(metadata.scopes) ? metadata.scopes.length : null;
    return scopes ? `${scopes} scopes granted` : 'ready to use';
  }
  if (action.event === 'token_revoked' || action.event === 'grant_revoked') return 'access removed';
  if (toolName === 'task_create' && result) {
    const number = result.number ? `#${result.number}` : 'task';
    return `${number}: ${String(result.title ?? '').slice(0, 80)}`;
  }
  if (toolName === 'task_transition' && result) {
    const transition = result.transition as { from?: string; to?: string } | undefined;
    const taskKey = result.task_key ?? result.number ?? 'task';
    return `${taskKey}: ${transition?.from ?? 'previous'} -> ${transition?.to ?? result.status ?? 'updated'}`;
  }
  if ((toolName === 'message_post' || toolName === 'send_message') && result) {
    return `message in ${String(result.space_id ?? 'space').slice(0, 8)}...`;
  }
  const pieces = [
    typeof metadata.surface === 'string' ? metadata.surface : null,
    typeof metadata.target_id === 'string' ? metadata.target_id : null,
    typeof metadata.success === 'boolean' ? (metadata.success ? 'ok' : 'failed') : null,
  ].filter(Boolean);
  return pieces.length > 0 ? pieces.join(' / ') : 'recorded';
}

function actionHref(action: OAuthAuditAction) {
  if (action.receipt?.href) return action.receipt.href;
  const toolName = typeof action.metadata?.tool_name === 'string' ? action.metadata.tool_name : null;
  const result = actionResult(action);
  if (!result) return null;
  if (
    (toolName === 'task_create' ||
      toolName === 'task_transition' ||
      toolName === 'task_update' ||
      toolName === 'comment_on_task') &&
    typeof result.id === 'string'
  ) {
    return `/tasks?task=${encodeURIComponent(result.id)}`;
  }
  if (
    (toolName === 'message_post' || toolName === 'send_message') &&
    typeof result.id === 'string' &&
    typeof result.space_id === 'string'
  ) {
    return `/chat?space=${encodeURIComponent(result.space_id)}&message=${encodeURIComponent(result.id)}`;
  }
  return null;
}

function clientById(id: ClientId) {
  return CLIENT_OPTIONS.find((client) => client.id === id) ?? CLIENT_OPTIONS[0]!;
}

function clientIcon(id: ClientId) {
  if (
    id === 'codex'
    || id === 'claude-code'
    || id === 'chatgpt-desktop'
    || id === 'cursor-grok-editor'
    || id === 'grok-terminal'
    || id === 't3-code'
  ) {
    return <Code2 size={16} />;
  }
  if (id === 'claude-desktop' || id === 'remote-web') return <Globe2 size={16} />;
  if (id === 'headless' || id === 'custom') return <Wrench size={16} />;
  return <Bot size={16} />;
}

function RecentActionList({ actions }: { actions?: OAuthAuditAction[] }) {
  if (!actions?.length) {
    return (
      <div className="mt-2 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
        No recent actions recorded.
      </div>
    );
  }
  return (
    <div className="mt-2 space-y-1.5">
      {actions.slice(0, 5).map((action) => {
        const href = actionHref(action);
        const content = (
          <>
            <span className="min-w-0 break-words" style={{ color: 'var(--text-secondary)' }}>
              {actionTitle(action)} <span style={{ color: 'var(--text-tertiary)' }}>({actionDetail(action)})</span>
            </span>
            <span className="shrink-0" style={{ color: 'var(--text-tertiary)' }}>
              {formatDate(action.created_at)}
            </span>
          </>
        );
        return href ? (
          <Link
            key={action.id}
            href={href}
            className="grid gap-1 text-xs sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-3 hover:underline"
          >
            {content}
          </Link>
        ) : (
          <div key={action.id} className="grid gap-1 text-xs sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-3">
            {content}
          </div>
        );
      })}
    </div>
  );
}

const pendingDetails: Record<Exclude<AccessPreset, 'custom'>, string> = {
  read: 'Requested access to read Drive documents you can open, including private documents, as well as your tasks, chats, calendar, wiki and personal memory. App records require a verified non-guest role.',
  work: 'Requested access to read private Drive documents and personal memory, update tasks, post messages and edit the wiki. App records require a verified non-guest role.',
  apps: 'Requested access to tasks and installed Apps. App records and actions depend on your workspace role.',
  operate: 'Requested access to read private Drive documents and personal memory, update tasks, post messages, edit the wiki and manage calendar events and inbox. The request includes permission to create, trash and edit Drive documents. Edits may become suggestions. App records, approvals, projects and agents depend on your workspace role.',
};

function permissionLabel(scope: string, guest: boolean | null) {
  if (guest === null && guestAppLabel(scope)) return 'App access depends on your verified workspace role.';
  const restriction = guest && guestAppLabel(scope);
  if (restriction) return restriction;
  const labels: Record<string, string> = {
    'read:workspace': 'Read Drive documents you can open, including your private Drive documents, plus people, inbox, projects, activity and visible calendar event details, including descriptions and links',
    'read:wiki': 'Read accessible wiki pages, including company, channel and personal memory',
    'read:tasks': 'Read tasks, comments and progress',
    'read:messages': 'Read accessible conversations and unread messages',
    'read:calendar': 'Read your calendar context',
    'read:modules': 'Read accessible app records',
    'write:tasks': 'Create, update and comment on tasks, including bulk updates',
    'write:messages': 'Post messages in conversations you can access',
    'write:wiki': 'Create and update wiki pages and save workspace memory. Guests cannot save workspace memory.',
    'write:calendar': 'Create, update and cancel your Deft events',
    'write:modules': 'Create, update and archive App records. Bulk record creation needs approval in Deft.',
    'write:workspace': 'Create, trash and edit Drive documents. Edits may become suggestions. Manage inbox, approvals, projects and agents.',
    'approve:actions': 'Approve or reject pending agent actions in Deft',
    'read:apps': 'List and inspect App actions. Inspecting actions for specific records also needs read:modules.',
    'invoke:apps': 'Run record actions with read:modules, propose batches for review with read:apps or cancel unsent work in your batches with read:app-runs.',
    'read:app-runs': 'Read authorized App runs, results and your own batch status.',
    'offline_access': 'Offline access request. The app can renew this connection even without this permission.',
    'read:app-private-resources': 'Read private App context only after separate approval for this token and source. Unavailable to guests.',
  };
  return labels[scope] ?? scope;
}

function accessSummary(selected: string[], guest: boolean | null, existing = false) {
  if (guest === null) return 'Verify your workspace role to see available actions.';
  const { effective, reads, writes, warning } = appAccess(selected, guest, existing ? 'existing' : 'confirmation');
  const scopes = effective.filter(scope => scope !== 'offline_access');
  if (!scopes.length) return warning || 'No permissions granted.';
  const summary = scopes.every(scope => scope.startsWith('read:'))
    ? 'Read-only access within its granted permissions.'
    : 'Can make changes within its granted permissions.';
  return [summary, ...reads, ...writes, warning].filter(Boolean).join(' ');
}

function PermissionDetails({ scopes, guest }: { scopes: string[]; guest: boolean | null }) {
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer font-medium">View {scopes.length} permissions</summary>
      <ul className="mt-3 space-y-3">
        {scopes.map((scope) => (
          <li key={scope}>
            <span className="block">{permissionLabel(scope, guest)}</span>
            <code className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
              {scope}
            </code>
          </li>
        ))}
      </ul>
    </details>
  );
}

function CopyControl({
  label,
  value,
  copied,
  onCopy,
}: {
  label: string;
  value: string;
  copied: string | null;
  onCopy: (label: string, value: string) => Promise<void>;
}) {
  return (
    <button
      type="button"
      aria-label={`Copy ${label}`}
      onClick={() => void onCopy(label, value)}
      className="deft-btn deft-btn-secondary deft-btn-sm shrink-0"
    >
      {copied === label ? <Check size={14} /> : <Copy size={14} />}
      <span role="status">{copied === label ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

export default function McpAccessPage() {
  const permissionId = useId();
  useSetPageContext(<span className="text-sm font-semibold">Personal AI connections</span>, []);
  const [guest, setGuest] = useState<boolean | null>(null);
  const [tokens, setTokens] = useState<McpToken[]>([]);
  const [remote, setRemote] = useState<RemoteReadiness | null>(null);
  const [grants, setGrants] = useState<OAuthGrant[]>([]);
  const [history, setHistory] = useState<McpAccessHistory | null>(null);
  const [diagnostics, setDiagnostics] = useState<PersonalMcpDiagnostics | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selectedClient, setSelectedClient] = useState<ClientId>('claude-code');
  const [accessPreset, setAccessPreset] = useState<AccessPreset>('work');
  const [customScopes, setCustomScopes] = useState<string[]>(READ_SCOPES);
  const [tokenName, setTokenName] = useState('Claude Code');
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setupStep, setSetupStep] = useState(0);
  const [tokenSaved, setTokenSaved] = useState(false);
  const [issuedTokenId, setIssuedTokenId] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupStarted, setSetupStarted] = useState(false);
  const [connectionQuery, setConnectionQuery] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [selectedGrantId, setSelectedGrantId] = useState('');
  const [loadFailures, setLoadFailures] = useState<string[]>([]);
  const loadRequest = useRef(0);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const connectionsAction = useRef<HTMLButtonElement>(null);
  const revokeAction = useRef<HTMLButtonElement>(null);
  const revokeTriggers = useRef<Record<string, HTMLButtonElement | null>>({});
  const previousRevoke = useRef<string | null>(null);
  const focusStep = useRef(false);
  const setupSteps = ['Choose app', 'Review access', 'Connect', 'Verify'] as const;

  function moveStep(next: number) {
    focusStep.current = true;
    setSetupStep(next);
  }

  useLayoutEffect(() => {
    if (focusStep.current) {
      (setupOpen ? stepHeading.current : connectionsAction.current)?.focus();
      focusStep.current = false;
    }
  }, [setupStep, setupOpen]);

  useLayoutEffect(() => {
    if (confirmRevoke) revokeAction.current?.focus();
    else if (previousRevoke.current)
      (revokeTriggers.current[previousRevoke.current] ?? connectionsAction.current)?.focus();
    previousRevoke.current = confirmRevoke;
  }, [confirmRevoke]);

  const selectedClientOption = clientById(selectedClient);
  const selectedScopes = useMemo(() => {
    if (accessPreset === 'read') return READ_SCOPES;
    if (accessPreset === 'work') return COLLABORATE_SCOPES;
    if (accessPreset === 'apps') return APP_WORK_SCOPES;
    if (accessPreset === 'operate') return ALL_SCOPES;
    return customScopes;
  }, [accessPreset, customScopes]);

  const load = useCallback(async () => {
    const request = ++loadRequest.current;
    setLoading(true);
    setGuest(null);
    const resources = [
      ['Personal tokens', '/api/mcp-access/tokens'],
      ['Connector settings', '/api/oauth/readiness'],
      ['App authorizations', '/api/oauth/grants'],
      ['Connection history', '/api/mcp-access/history'],
    ] as const;
    const results = await Promise.allSettled(
      resources.map(async ([, path]) => {
        const response = await api.get(path);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      }),
    );
    if (request !== loadRequest.current) return;
    const [tokenResult, readinessResult, grantResult, historyResult] = results;
    if (tokenResult.status === 'fulfilled' && tokenResult.value) {
      const flag = tokenResult.value.is_guest;
      setGuest(typeof flag === 'boolean' ? flag : null);
      setTokens(tokenResult.value.tokens ?? []);
      setEndpoint(tokenResult.value.mcp_endpoint_url ?? '');
      setDiagnostics(tokenResult.value.diagnostics ?? null);
    }
    setRemote(readinessResult.status === 'fulfilled' ? readinessResult.value : null);
    if (grantResult.status === 'fulfilled') setGrants(grantResult.value.grants ?? []);
    if (historyResult.status === 'fulfilled')
      setHistory({
        revoked_tokens: historyResult.value.revoked_tokens ?? [],
        revoked_grants: historyResult.value.revoked_grants ?? [],
      });
    setLoadFailures(results.flatMap((result, index) => (result.status === 'rejected' ? [resources[index][0]] : [])));
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function chooseClient(id: ClientId) {
    if (busy || newToken || id === selectedClient) return;
    const client = clientById(id);
    setSelectedClient(id);
    setAccessPreset(client.defaultPreset);
    setTokenName(client.tokenName);
    setNewToken(null);
    setCustomScopes(READ_SCOPES);
  }

  function toggleCustomScope(scope: string) {
    setCustomScopes((current) =>
      current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope],
    );
  }

  async function copy(label: string, value: string) {
    setError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setError('Could not copy to the clipboard. Select and copy the text manually.');
    }
  }

  async function createToken() {
    if (busy || newToken || guest === null || !selectedScopes.length) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post('/api/mcp-access/tokens', {
        name: tokenName.trim() || selectedClientOption.tokenName,
        scopes: selectedScopes,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const body = await res.json();
      setNewToken(body.token);
      setIssuedTokenId(body.token_id ?? null);
      setTokenSaved(false);
      setEndpoint(body.mcp_endpoint_url ?? endpoint);
      await load();
      setConfirmRevoke(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.delete(`/api/mcp-access/tokens/${id}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
      setConfirmRevoke(null);
    } catch {
      setError('Could not confirm revocation. Refresh the connection list to check its status, then try again.');
    } finally {
      setBusy(false);
    }
  }

  async function revokeGrant(id: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.delete(`/api/oauth/grants/${id}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
      setConfirmRevoke(null);
    } catch {
      setError('Could not confirm revocation. Refresh the connection list to check its status, then try again.');
    } finally {
      setBusy(false);
    }
  }

  const endpointForConfig = diagnostics?.canonical_mcp_url || endpoint || '<deft-api-url>/api/mcp/v1';
  const coreEndpointForConfig =
    diagnostics?.focused_core_url ||
    diagnostics?.profile_urls?.core ||
    `${endpointForConfig}${endpointForConfig.includes('?') ? '&' : '?'}profile=core`;
  const fullEndpointForConfig =
    diagnostics?.profile_urls?.full ||
    `${endpointForConfig}${endpointForConfig.includes('?') ? '&' : '?'}profile=full`;
  const needsFullSetupProfile =
    accessPreset === 'apps' ||
    accessPreset === 'operate' ||
    selectedScopes.includes('read:apps') ||
    selectedScopes.includes('invoke:apps') ||
    selectedScopes.includes('approve:actions');
  const setupProfile: 'core' | 'full' = needsFullSetupProfile ? 'full' : 'core';
  const setupEndpointForConfig = setupProfile === 'full' ? fullEndpointForConfig : coreEndpointForConfig;
  const tokenForConfig = newToken ?? '<paste-token-here>';

  const selectedSnippet = useMemo(() => {
    const setupUrl = setupEndpointForConfig;
    const profileNote =
      setupProfile === 'full'
        ? 'Uses ?profile=full so Installed Apps, approvals, and Drive upload tools match your selected permissions.'
        : 'Uses compact ?profile=core by default; full and work URLs are in Connection diagnostics below.';
    if (selectedClient === 'chatgpt-desktop') {
      return {
        title: 'ChatGPT desktop (Codex host) Streamable HTTP',
        detail: `Open Settings -> MCP servers -> Add server -> Streamable HTTP on the Codex host, then restart after saving. ${profileNote}`,
        value: [
          `Name: Deft`,
          `Transport: Streamable HTTP`,
          `URL: ${setupUrl}`,
          `Header: Authorization: Bearer ${tokenForConfig}`,
        ].join('\n'),
      };
    }
    if (selectedClient === 'cursor-grok-editor') {
      return {
        title: 'Cursor / Grok Build user-level mcp.json',
        detail: `Add this to your user-level mcp.json (never commit credentials into a repository). ${profileNote}`,
        value: JSON.stringify(
          {
            mcpServers: {
              deft: {
                url: setupUrl,
                headers: {
                  Authorization: `Bearer ${tokenForConfig}`,
                },
              },
            },
          },
          null,
          2,
        ),
      };
    }
    if (selectedClient === 'grok-terminal') {
      return {
        title: 'Grok Build Terminal UI HTTP MCP config',
        detail: `Configure this in the Grok Build CLI user profile with its protected credential store rather than editor settings. ${profileNote}`,
        value: [
          `# Store token in your terminal environment or secret store, never in git`,
          `Server name: deft`,
          `Transport: streamable-http`,
          `URL: ${setupUrl}`,
          `Header: Authorization: Bearer ${tokenForConfig}`,
        ].join('\n'),
      };
    }
    if (selectedClient === 't3-code') {
      return {
        title: 'T3 Code Settings -> Tools entry',
        detail: `Add Deft under Settings -> Tools for your target environment. ${profileNote} Test a fresh session on your selected provider.`,
        value: [
          `Server name: deft`,
          `Transport: Streamable HTTP`,
          `URL: ${setupUrl}`,
          `Header: Authorization: Bearer ${tokenForConfig}`,
        ].join('\n'),
      };
    }
    if (selectedClient === 'codex') {
      return {
        title: 'Codex config',
        detail: `Paste this into your Codex MCP server config. ${profileNote}`,
        value: [
          '[mcp_servers.deft]',
          `url = "${setupUrl}"`,
          `http_headers = { Authorization = "Bearer ${tokenForConfig}" }`,
        ].join('\n'),
      };
    }
    if (selectedClient === 'claude-code') {
      return {
        title: 'Claude Code CLI',
        detail: `Run this in a terminal, then use /mcp in Claude Code to verify the connection. ${profileNote} Do not paste the token into a Claude chat.`,
        value: `claude mcp add --transport http --scope user --header "Authorization: Bearer ${tokenForConfig}" deft "${setupUrl}"`,
      };
    }
    return {
      title: setupProfile === 'full' ? 'Full MCP endpoint and bearer header' : 'Compact MCP endpoint and bearer header',
      detail: `Use this when your client asks for the MCP URL and authorization header separately. ${profileNote}`,
      value: [
        `MCP URL: ${setupUrl}`,
        `Authorization: Bearer ${tokenForConfig}`,
      ].join('\n'),
    };
  }, [selectedClient, setupEndpointForConfig, setupProfile, tokenForConfig]);

  const tokenSetupClient = selectedClientOption.setupKind === 'token' || selectedClientOption.setupKind === 'advanced';
  const resolvedProfileUrls = useMemo(() => {
    const baseUrl = diagnostics?.canonical_mcp_url || endpointForConfig;
    return {
      core: diagnostics?.profile_urls?.core ?? `${baseUrl}?profile=core`,
      work: diagnostics?.profile_urls?.work ?? `${baseUrl}?profile=work`,
      full: diagnostics?.profile_urls?.full ?? `${baseUrl}?profile=full`,
    };
  }, [diagnostics, endpointForConfig]);
  const supportDiagnosticsJson = useMemo(() => {
    if (!diagnostics) return null;
    const profileUrls = diagnostics.profile_urls ?? {
      core: diagnostics.focused_core_url,
      work: `${diagnostics.canonical_mcp_url}?profile=work`,
      full: `${diagnostics.canonical_mcp_url}?profile=full`,
    };
    return JSON.stringify(
      {
        canonical_mcp_url: diagnostics.canonical_mcp_url,
        focused_core_url: diagnostics.focused_core_url,
        profile_urls: profileUrls,
        profile_capabilities: diagnostics.profile_capabilities ?? [],
        recovery_hints: diagnostics.recovery_hints ?? [],
        protected_resource_metadata_url: diagnostics.protected_resource_metadata_url,
        path_protected_resource_metadata_url: diagnostics.path_protected_resource_metadata_url,
        active_token_count: diagnostics.active_token_count,
        active_oauth_grant_count: diagnostics.active_oauth_grant_count,
        last_used_at: diagnostics.last_used_at,
        supported_profiles: diagnostics.supported_profiles,
      },
      null,
      2,
    );
  }, [diagnostics]);
  const issuedConnection = tokens.find((token) => token.id === issuedTokenId);
  const historyCount = (history?.revoked_tokens.length ?? 0) + (history?.revoked_grants.length ?? 0);
  const remoteRows: Array<[string, string | undefined]> = [
    ['Connector URL', remote?.mcp_endpoint_url],
    ['Protected resource metadata', remote?.protected_resource_metadata],
    ['OAuth metadata', remote?.authorization_server_metadata],
    ['Authorization endpoint', remote?.authorization_endpoint],
    ['Token endpoint', remote?.token_endpoint],
    ['Registration endpoint', remote?.registration_endpoint],
  ];
  const isClaudeConnector = selectedClient === 'claude-desktop';
  const remoteSteps = isClaudeConnector
    ? [
        'In Claude, open Settings or Customize -> Connectors. Do not paste MCP JSON or tokens into a chat.',
        'Add a custom connector using the Connector URL below. Remote connectors connect from Anthropic infrastructure, so a local-only URL will not be reachable.',
        'Click Connect in Claude. Review the permissions in Deft: it starts read-only unless you also grant write permissions. A personal connector acts as you from Claude and does not create an inbound @claude listener inside Deft.',
        'Enable the connector in a Claude chat, verify a private read, and reconnect from Deft if you revoke or change scopes.',
      ]
    : [
        'In ChatGPT web, open Plugins (or custom MCP connectors where permitted by your account and workspace policy; older accounts may still show Developer Mode under Settings -> Apps -> Create). Never paste an access token into chat.',
        'Use the Connector URL below with OAuth authentication. Deft publishes RFC 9728 discovery metadata automatically.',
        'Run tool discovery and review permissions in Deft. If no write permissions are requested, Deft starts read-only. Enable only the approved tools your account policy supports.',
        'Start a new chat to test a read and, if permitted, a constrained write. A personal ChatGPT connector does not create an inbound @chatgpt listener inside Deft; test ChatGPT desktop Codex host separately.',
      ];
  const remoteSetupEndpointUrl = remote?.mcp_endpoint_url
    ? `${remote.mcp_endpoint_url}${remote.mcp_endpoint_url.includes('?') ? '&' : '?'}profile=${setupProfile}`
    : setupProfile === 'full'
      ? diagnostics?.profile_urls?.full
      : diagnostics?.focused_core_url;
  const claudeConnectorFields = [
    {
      label: 'Name',
      value: 'Deft',
      copyValue: 'Deft',
      help: 'This is the display name Claude will show in its connector list.',
    },
    {
      label: 'Remote MCP server URL',
      value: remoteSetupEndpointUrl ?? (loading ? 'Loading connector URL...' : 'Connector URL unavailable'),
      copyValue: remoteSetupEndpointUrl,
      help:
        setupProfile === 'full'
          ? "Paste this full (?profile=full) URL into Claude's required URL field so Installed Apps and approval tools are available."
          : "Paste this compact (?profile=core) URL into Claude's required URL field. Need ?profile=work or ?profile=full? Expand Connection diagnostics & advanced URLs below.",
    },
    {
      label: 'OAuth Client ID (optional)',
      value: 'Leave blank',
      help: 'Deft supports dynamic client registration, so Claude should create its own client during Connect.',
    },
    {
      label: 'OAuth Client Secret (optional)',
      value: 'Leave blank',
      help: 'Deft uses public-client OAuth with PKCE and token_endpoint_auth_method=none. No shared secret is needed.',
    },
  ];

  const connections = [
    ...tokens.map((token) => ({
      ...token,
      key: `token:${token.id}`,
      kind: 'token' as const,
      label: 'Personal token',
      displayName: token.name,
    })),
    ...grants.map((grant) => ({
      ...grant,
      key: `grant:${grant.id}`,
      kind: 'grant' as const,
      label: 'App authorization',
      displayName: grant.app_name,
    })),
  ];
  const filteredConnections = connections.filter((connection) =>
    `${connection.displayName} ${connection.label}`.toLowerCase().includes(connectionQuery.trim().toLowerCase()),
  );
  const inventoryFailures = loadFailures.filter((name) => name === 'Personal tokens' || name === 'App authorizations');
  const selectedPreset = PRESETS.find((preset) => preset.id === accessPreset)!;
  const choices = narrowerChoices(selectedScopes);
  const apps = guest === null ? null : appAccess(selectedScopes, guest);
  const verificationConnection = tokenSetupClient
    ? issuedConnection
    : grants.find((grant) => grant.id === selectedGrantId);
  const verificationUnavailable = loadFailures.includes(tokenSetupClient ? 'Personal tokens' : 'App authorizations');
  const promptScopes = verificationConnection?.scopes ?? (tokenSetupClient ? selectedScopes : []);
  const prompt = guest === false && promptScopes.includes('read:modules') && promptScopes.includes('read:apps') && promptScopes.includes('read:tasks')
    ? READ_TEST_PROMPTS[4]
    : promptScopes.includes('read:messages')
    ? READ_TEST_PROMPTS[0]
    : promptScopes.includes('read:tasks')
      ? READ_TEST_PROMPTS[1]
      : promptScopes.includes('read:wiki')
        ? READ_TEST_PROMPTS[2]
        : promptScopes.includes('read:workspace')
          ? READ_TEST_PROMPTS[3]
          : promptScopes.includes('read:calendar')
            ? 'List my calendar events for today.'
            : 'List the Deft tools available to this connection without making changes.';
  const border = { borderColor: 'var(--ghost-border)' };
  const muted = { color: 'var(--text-secondary)' };

  function openSetup() {
    focusStep.current = true;
    setSetupStarted(true);
    setSetupOpen(true);
    setError(null);
  }

  function closeSetup() {
    focusStep.current = true;
    setSetupOpen(false);
  }

  function resetSetup() {
    setCustomScopes(READ_SCOPES);
    setAccessPreset(selectedClientOption.defaultPreset);
    setTokenName(selectedClientOption.tokenName);
    setNewToken(null);
    setIssuedTokenId(null);
    setTokenSaved(false);
    setSelectedGrantId('');
    setError(null);
    moveStep(0);
  }

  function finishSetup() {
    closeSetup();
    setSetupStarted(false);
    resetSetup();
  }

  return (
    <div className={`${styles.page} flex h-full min-w-0 flex-col overflow-x-hidden overflow-y-auto`}>
      <div className="mx-auto w-full min-w-0 max-w-4xl space-y-6 px-4 pb-12 md:px-6">
        <header className="border-b pb-6 pt-7" style={border}>
          <h1 className="deft-page-title">Personal AI connections</h1>
          <p className="mt-2 text-sm leading-6" style={muted}>
            Connect Claude, ChatGPT, or your coding IDE to Deft. Uses your own AI plan and acts strictly as you — zero workspace API keys required.
          </p>
        </header>
        {error && !setupOpen && !confirmRevoke && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-lg bg-[var(--danger-subtle)] p-4 text-sm"
            style={{ color: 'var(--on-surface)' }}
          >
            <p>{error}</p>
            <button type="button" onClick={() => setError(null)} className="shrink-0 underline">
              Dismiss
            </button>
          </div>
        )}

        {!setupOpen ? (
          <>
            <section aria-labelledby="connections-heading">
              <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 id="connections-heading" className="deft-section-title">
                    Your connections
                  </h2>
                  <p className="mt-1 text-sm" style={muted}>
                    These apps act as you. Ask for updates each time. A read-only connection cannot make changes.
                    To request write access, reconnect with the permissions you need if your account allows it.
                    Document edits may become suggestions. Use Deft for chat corrections, uploads, meeting invitations
                    and room membership, or to change who can open an existing document.
                  </p>
                </div>
                <button
                  ref={connectionsAction}
                  type="button"
                  onClick={openSetup}
                  className="deft-btn deft-btn-primary"
                >
                  <Plug size={16} />
                  {setupStarted ? 'Resume setup' : 'Add connection'}
                </button>
              </div>
              {newToken && !tokenSaved && (
                <p role="status" className="mb-4 rounded-lg border p-3 text-sm" style={border}>
                  Your new token is still in setup. Resume to save it before refreshing or leaving this page.
                </p>
              )}
              <div className="mb-4 flex gap-3">
                <label className="min-w-0 flex-1">
                  <span className="sr-only">Search connections</span>
                  <input
                    type="search"
                    value={connectionQuery}
                    onChange={(event) => setConnectionQuery(event.target.value)}
                    placeholder="Search connections"
                    className="deft-input"
                  />
                </label>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void load()}
                  className="deft-btn deft-btn-secondary"
                >
                  {loading ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>
              {inventoryFailures.length > 0 && (
                <p role="alert" className="mb-4 text-sm" style={{ color: 'var(--danger)' }}>
                  Could not refresh {inventoryFailures.join(' and ').toLowerCase()}. The list may be incomplete or out
                  of date. Retry with Refresh.
                </p>
              )}
              {loading && connections.length === 0 ? (
                <p role="status" className="py-8 text-sm" style={muted}>
                  Loading your connections…
                </p>
              ) : filteredConnections.length === 0 ? (
                <div className="rounded-xl border border-dashed px-5 py-10 text-center" style={border}>
                  <h3 className="font-semibold">
                    {connectionQuery.trim()
                      ? 'No matching connections'
                      : inventoryFailures.length
                        ? 'Connections unavailable'
                        : 'Connect your first AI app'}
                  </h3>
                  <p className="mt-2 text-sm" style={muted}>
                    {connectionQuery.trim()
                      ? 'Try a different name or clear your search.'
                      : inventoryFailures.length
                        ? 'Refresh to try loading your connections again.'
                        : 'Ask for updates each time. With read:workspace, the app can read your private Drive documents. With read:wiki, it can read your personal memory.'}
                  </p>
                  {connectionQuery.trim() && (
                    <button type="button" onClick={() => setConnectionQuery('')} className="mt-3 text-sm underline">
                      Clear search
                    </button>
                  )}
                </div>
              ) : (
                <div className={`${styles.connectionList} deft-soft-card divide-y`}>
                  {filteredConnections.map((connection) => (
                    <details key={connection.key} className="group px-4 py-1" style={border}>
                      <summary className="flex cursor-pointer list-none items-center gap-3 py-4 focus-visible:outline-2">
                        <span
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg"
                          style={{ background: 'var(--bg-active)', color: 'var(--primary)' }}
                        >
                          {connection.kind === 'token' ? <KeyRound size={18} /> : <Globe2 size={18} />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-sm font-semibold">{connection.displayName}</span>
                          <span className="mt-1 block text-xs leading-5" style={muted}>
                            {connection.label} ·{' '}
                            {connection.last_used_at
                              ? `Last used ${formatDate(connection.last_used_at)}`
                              : 'Not used yet'}
                          </span>
                        </span>
                        <ChevronDown size={16} className="shrink-0 transition-transform group-open:rotate-180" />
                      </summary>
                      <div className="space-y-5 border-t pb-5 pt-4" style={border}>
                        <div>
                          <h3 className="text-sm font-semibold">Access</h3>
                          <p className="mt-1 text-sm" style={muted}>
                            {accessSummary(connection.scopes, guest, true)}
                            {connection.kind !== 'token' && ' The app can renew this connection even without offline_access. Revoke it here to stop access.'}
                          </p>
                          <PermissionDetails guest={guest} scopes={connection.scopes} />
                        </div>
                        <div>
                          <h3 className="text-sm font-semibold">Recent activity</h3>
                          <RecentActionList actions={connection.recent_actions} />
                        </div>
                        <p className="text-xs" style={muted}>
                          Added {formatDate(connection.created_at)}
                          {connection.kind === 'token'
                            ? ` · Token ${connection.token_prefix}…`
                            : ` · ${connection.connector_profile}`}
                        </p>
                        {connection.kind === 'token' && (
                          <p className="break-all text-xs" style={muted}>Credential ID (not its secret): {connection.id}</p>
                        )}
                        {confirmRevoke === connection.key ? (
                          <div className="rounded-lg border p-3" style={border}>
                            {error && (
                              <p role="alert" className="mb-3 text-sm" style={{ color: 'var(--danger)' }}>
                                {error}
                              </p>
                            )}
                            <p className="text-sm">
                              Revoke access for <strong>{connection.displayName}</strong>? It will stop accessing Deft.
                              To use it again, you will need to reconnect.
                            </p>
                            <div className="mt-3 flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void (connection.kind === 'token'
                                    ? revoke(connection.id)
                                    : revokeGrant(connection.id))
                                }
                                className="deft-btn deft-btn-danger"
                                ref={revokeAction}
                              >
                                {busy ? 'Revoking…' : 'Confirm revoke'}
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmRevoke(null)}
                                className="deft-btn deft-btn-secondary"
                              >
                                Keep connection
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            ref={(node) => {
                              revokeTriggers.current[connection.key] = node;
                            }}
                            onClick={() => {
                              setConfirmRevoke(connection.key);
                              setError(null);
                            }}
                            className="text-sm font-medium"
                            style={{ color: 'var(--danger)' }}
                          >
                            Revoke access
                          </button>
                        )}
                      </div>
                    </details>
                  ))}
                </div>
              )}
            </section>

            <section className="border-t pt-5" style={border}>
              <button
                type="button"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen(!historyOpen)}
                className="flex w-full items-center justify-between gap-3 py-2 text-left"
              >
                <span>
                  <span className="block text-sm font-semibold">Connection history</span>
                  <span className="mt-1 block text-xs" style={muted}>
                    Revoked connections and their last recorded activity.
                  </span>
                </span>
                <ChevronDown size={16} className={historyOpen ? 'rotate-180' : ''} />
              </button>
              {historyOpen && (
                <div className="mt-4 space-y-3">
                  {loadFailures.includes('Connection history') ? (
                    <p role="alert" className="text-sm">
                      History could not be refreshed. Use Refresh to retry.
                    </p>
                  ) : loading && !history ? (
                    <p role="status" className="text-sm">
                      Loading history…
                    </p>
                  ) : historyCount === 0 ? (
                    <p className="text-sm" style={muted}>
                      No revoked connections.
                    </p>
                  ) : (
                    [
                      ...(history?.revoked_tokens.map((token) => ({
                        ...token,
                        key: `token:${token.id}`,
                        displayName: token.name,
                        label: `Personal token ${token.token_prefix}…`,
                      })) ?? []),
                      ...(history?.revoked_grants.map((grant) => ({
                        ...grant,
                        key: `grant:${grant.id}`,
                        displayName: grant.app_name,
                        label: grant.connector_profile,
                      })) ?? []),
                    ].map((connection) => (
                      <details key={connection.key} className="rounded-lg border p-4" style={border}>
                        <summary className="cursor-pointer text-sm font-medium">
                          {connection.displayName}
                          <span className="mt-1 block text-xs font-normal" style={muted}>
                            Revoked {formatDate(connection.revoked_at)}
                          </span>
                        </summary>
                        <p className="mt-3 text-xs" style={muted}>
                          {connection.label} · Last used {formatDate(connection.last_used_at)}
                        </p>
                        <PermissionDetails guest={guest} scopes={connection.scopes} />
                        <RecentActionList actions={connection.recent_actions} />
                      </details>
                    ))
                  )}
                </div>
              )}
            </section>
          </>
        ) : (
          <section aria-labelledby="setup-heading" className={styles.setup}>
            <button
              type="button"
              onClick={closeSetup}
              className="mb-6 text-sm font-medium"
              style={{ color: 'var(--primary)' }}
            >
              ← Your connections
            </button>
            <SettingsSteps
              steps={setupSteps}
              current={setupStep}
            />
            <h2
              id="setup-heading"
              ref={stepHeading}
              tabIndex={-1}
              className="scroll-mt-32 text-xl font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-offset-4"
            >
              {setupStep === 0
                ? 'Which app would you like to connect?'
                : setupStep === 1
                  ? `Review access for ${selectedClientOption.name}`
                  : setupStep === 2
                    ? `Connect ${selectedClientOption.name}`
                    : 'Check your connection'}
            </h2>
            <p className="mb-7 mt-2 text-sm leading-6" style={muted}>
              {setupStep === 0
                ? 'Choose an app. Ask for updates each time. Deft does not push updates to the app.'
                : setupStep === 1
                  ? 'Choose the access this app needs. Reconnect to change permissions and refresh the tool list in your app.'
                  : setupStep === 2
                    ? 'Complete the setup in your app, then come back to check its activity.'
                    : 'Run a request from your app and check whether Deft receives it.'}
            </p>
            {setupStep < 2 && (
              <div className="mb-5 space-y-2 text-sm leading-6" style={muted}>
                <p><code>read:workspace</code> includes your private Drive documents, notes and visible calendar event details, even without read:calendar. <code>read:wiki</code> includes your personal memory.</p>
                <p>Guests cannot create projects or use App records. Only owners and admins can pause agents.</p>
              </div>
            )}
            {error && (
              <p
                role="alert"
                className="mb-5 rounded-lg border p-3 text-sm"
                style={{ color: 'var(--danger)', borderColor: 'var(--danger)' }}
              >
                {error}
              </p>
            )}
            {newToken && setupStep < 2 && (
              <p role="status" className="mb-5 rounded-lg border p-3 text-sm" style={border}>
                A token has already been issued with these permissions. Return to Connect to save it. Start another
                connection after finishing this setup to choose different access.
              </p>
            )}

            {setupStep === 0 && (
              <div className="space-y-5">
                <div
                  className="rounded-xl border px-4 py-3 text-sm leading-6"
                  style={{ ...border, background: 'var(--surface-container-low)' }}
                >
                  <p className="font-medium">
                    Uses your own AI plan and acts strictly as you — zero workspace API keys required.
                  </p>
                  <p className="mt-1 text-xs leading-5" style={muted}>
                    Quick setup uses Deft&apos;s compact <code>?profile=core</code> endpoint so your AI app loads fast without schema overload.
                  </p>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  {CLIENT_CATEGORIES.map((category) => {
                    const categoryClients = CLIENT_OPTIONS.filter((client) => client.category === category.id);
                    return (
                      <section
                        key={category.id}
                        aria-labelledby={`client-category-${category.id}`}
                        data-client-category={category.id}
                        className="flex flex-col rounded-xl border p-4"
                        style={{
                          ...border,
                          background: category.featured ? 'var(--surface-container-low)' : 'transparent',
                        }}
                      >
                        <div className="mb-3">
                          <div className="flex items-center justify-between gap-2">
                            <h3 id={`client-category-${category.id}`} className="text-sm font-semibold">
                              {category.title}
                            </h3>
                            {category.featured && (
                              <span
                                className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                                style={{ background: 'var(--bg-active)', color: 'var(--primary)' }}
                              >
                                Popular
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs leading-5" style={muted}>
                            {category.summary}
                          </p>
                        </div>
                        <div className="space-y-2">
                          {categoryClients.map((client) => (
                            <button
                              key={client.id}
                              type="button"
                              disabled={busy || !!newToken}
                              aria-pressed={selectedClient === client.id}
                              onClick={() => chooseClient(client.id)}
                              data-selected={selectedClient === client.id}
                              className={`${styles.clientChoice} deft-list-row flex w-full items-start gap-3 rounded-lg border p-3 text-left disabled:opacity-60`}
                              style={border}
                            >
                              <span className="mt-0.5 shrink-0" style={{ color: 'var(--primary)' }}>
                                {clientIcon(client.id)}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block text-sm font-semibold">{client.name}</span>
                                <span className="mt-0.5 block text-xs leading-5" style={muted}>
                                  {client.setupKind === 'oauth' ? client.detail : client.fit}
                                </span>
                              </span>
                              {selectedClient === client.id && (
                                <Check size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--primary)' }} />
                              )}
                            </button>
                          ))}
                        </div>
                      </section>
                    );
                  })}
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs leading-5"
                  style={border}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Bot size={16} className="shrink-0" style={{ color: 'var(--primary)' }} />
                    <span style={muted}>
                      Want an <code>@mention</code>-able agent that replies on its own in channels and tasks?
                    </span>
                  </div>
                  <Link href="/settings/agent-employees/create" className="font-medium underline shrink-0">
                    Connect an agent
                  </Link>
                </div>
              </div>
            )}

            {tokenSetupClient && !newToken && guest === null && (setupStep === 1 || setupStep === 2) && (
              <div role="status" className="mb-4 text-sm">
                {loading ? 'Checking your workspace role.' : (
                  <>
                    We could not verify your workspace role. Your choices are saved on this page.{' '}
                    <button type="button" className="underline" onClick={() => void load()}>Retry role check</button>
                  </>
                )}
              </div>
            )}
            {setupStep === 1 &&
              (tokenSetupClient ? (
                <fieldset disabled={busy || !!newToken} className="min-w-0 space-y-5">
                  <label className="block text-sm font-medium">
                    Access level
                    <select
                      value={accessPreset}
                      onChange={(event) => {
                        if (event.target.value === 'custom') setCustomScopes(selectedScopes.filter(scope => READ_SCOPES.includes(scope)));
                        setAccessPreset(event.target.value as AccessPreset);
                      }}
                      className="deft-input mt-2"
                    >
                      {PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.title}
                          {preset.id === selectedClientOption.defaultPreset ? ' (recommended)' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="rounded-lg p-4" style={{ background: 'var(--surface-container-low)' }}>
                    <h3 className="text-sm font-semibold">{selectedPreset.title}</h3>
                    <p className="mt-2 text-sm leading-6" style={muted}>
                      {guest === null && selectedPreset.id !== 'custom'
                        ? pendingDetails[selectedPreset.id]
                        : guest && selectedPreset.id !== 'custom'
                          ? selectedPreset.id === 'apps'
                            ? 'Read, create, comment on and update accessible tasks, including bulk updates and unlinked tasks.'
                            : 'Review the permissions below for the data and actions available to guests.'
                          : selectedPreset.detail}
                    </p>
                    <p className="mt-2 text-sm leading-6" style={muted}>
                      Your workspace role and the permissions on each item still apply.
                    </p>
                    {apps?.warning && <p role="status" className="mt-2 text-sm">{apps.warning}</p>}
                    {apps && [...apps.reads, ...apps.writes].map(detail => (
                      <p key={detail} className="mt-2 text-sm">{detail}</p>
                    ))}
                  </div>
                  {choices.length > 0 && (
                    <div>
                      <p className="text-sm">Keep only the selected permissions for one area</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {choices.map(({ area, scopes }) => (
                          <button key={area} type="button" className="deft-pill min-h-11" onClick={() => {
                            setCustomScopes(scopes);
                            setAccessPreset('custom');
                          }}>
                            {area}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {accessPreset === 'custom' ? (
                    <div className="divide-y" style={border}>
                      {AVAILABLE_SCOPES.map((scope) => (
                        <label key={scope} className="flex cursor-pointer items-start gap-3 py-3 text-sm leading-5">
                          <input
                            type="checkbox"
                            aria-labelledby={`${permissionId}-label-${scope}`}
                            aria-describedby={`${permissionId}-scope-${scope}`}
                            checked={customScopes.includes(scope)}
                            onChange={() => toggleCustomScope(scope)}
                            className="mt-1 shrink-0"
                          />
                          <span>
                            <span id={`${permissionId}-label-${scope}`}>{permissionLabel(scope, guest)}</span>
                            <code id={`${permissionId}-scope-${scope}`} className="block text-xs">{scope}</code>
                          </span>
                        </label>
                      ))}
                      {selectedScopes.length === 0 && (
                        <p role="status" className="pt-3 text-sm" style={{ color: 'var(--danger)' }}>
                          Select at least one permission to continue.
                        </p>
                      )}
                    </div>
                  ) : (
                    <PermissionDetails guest={guest} scopes={selectedScopes} />
                  )}
                </fieldset>
              ) : (
                <div className="space-y-4 text-sm leading-6" style={muted}>
                  <p>
                    Your app will open Deft’s authorization screen. Review the requested permissions there before allowing access.
                  </p>
                  <p>
                    The app can renew this connection even without offline_access. Revoke it from Your connections to stop access.
                  </p>
                </div>
              ))}

            {setupStep === 2 && tokenSetupClient && (
              <div className="space-y-6">
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void createToken();
                  }}
                  className="space-y-3"
                >
                  <label className="block text-sm font-medium">
                    Connection name
                    <input
                      value={tokenName}
                      disabled={busy || !!newToken}
                      onChange={(event) => setTokenName(event.target.value)}
                      className="deft-input mt-2"
                    />
                  </label>
                  <p className="text-xs" style={muted}>
                    {accessSummary(selectedScopes, guest)} Go back to review the permissions.
                  </p>
                  {!newToken && (
                    <button
                      type="submit"
                      disabled={busy || guest === null || !selectedScopes.length}
                      className="deft-btn deft-btn-primary"
                    >
                      {busy ? 'Generating…' : 'Generate token'}
                    </button>
                  )}
                </form>
                {newToken && (
                  <div className="space-y-3 rounded-xl border p-4" style={border}>
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-sm font-semibold">Save your token</h3>
                      <CopyControl label="token" value={newToken} copied={copied} onCopy={copy} />
                    </div>
                    <p className="text-sm leading-6" style={muted}>
                      It is shown only during this setup. Store it securely and never paste it into an AI chat.
                    </p>
                    <pre
                      tabIndex={0}
                      aria-label="New token"
                      className="max-w-full overflow-x-auto rounded-lg p-3 text-xs"
                      style={{ background: 'var(--surface-container-low)' }}
                    >
                      {newToken}
                    </pre>
                    <label className="deft-control deft-control-sm flex items-start gap-3 text-sm">
                      <input
                        type="checkbox"
                        checked={tokenSaved}
                        onChange={(event) => setTokenSaved(event.target.checked)}
                        className="mt-1 shrink-0"
                      />
                      <span>I have saved this token securely.</span>
                    </label>
                  </div>
                )}
                <div className="min-w-0 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-sm font-semibold">{selectedSnippet.title}</h3>
                    <CopyControl
                      label={selectedSnippet.title}
                      value={selectedSnippet.value}
                      copied={copied}
                      onCopy={copy}
                    />
                  </div>
                  <p className="text-sm leading-6" style={muted}>
                    {selectedSnippet.detail}
                  </p>
                  {!newToken && (
                    <p className="text-xs" style={muted}>
                      Preview only. Generate a token to fill in the authorization value.
                    </p>
                  )}
                  <pre
                    tabIndex={0}
                    aria-label={selectedSnippet.title}
                    className="max-h-64 max-w-full overflow-auto rounded-xl border p-4 text-xs leading-6"
                    style={{ ...border, background: 'var(--surface-container-low)' }}
                  >
                    {selectedSnippet.value}
                  </pre>
                  <p className="text-xs leading-5" style={muted}>
                    Quick setup defaults to the compact <code>?profile=core</code> catalog. Need{' '}
                    <code>?profile=work</code>, <code>?profile=full</code> (approvals or binary Drive uploads), or
                    RFC 9728 metadata? Open{' '}
                    <button
                      type="button"
                      className="underline font-medium"
                      style={{ color: 'var(--on-surface)' }}
                      onClick={() => setDiagnosticsOpen(true)}
                    >
                      Connection diagnostics &amp; advanced URLs
                    </button>{' '}
                    below.
                  </p>
                </div>
                {!tokenSaved && (
                  <p className="text-sm" style={muted}>
                    {newToken
                      ? 'Confirm that you saved the token before continuing.'
                      : 'Generate a token and save it to continue.'}
                  </p>
                )}
              </div>
            )}

            {setupStep === 2 && selectedClientOption.setupKind === 'oauth' && (
              <div className="space-y-6">
                {!remote ? (
                  <div role="alert" className="rounded-lg border p-4 text-sm" style={border}>
                    <p>
                      {loading
                        ? 'Loading connector settings…'
                        : 'Connector settings are unavailable. Retry before connecting your app.'}
                    </p>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void load()}
                      className="deft-btn deft-btn-secondary mt-3"
                    >
                      Retry connector settings
                    </button>
                  </div>
                ) : (
                  !remote.https_ready && (
                    <p role="status" className="rounded-lg border p-4 text-sm" style={border}>
                      Your Deft server needs a public HTTPS address before a hosted app can connect. Ask your workspace
                      administrator to configure it.
                    </p>
                  )
                )}
                <ol className="list-decimal space-y-3 pl-5 text-sm leading-6" style={muted}>
                  {remoteSteps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                {isClaudeConnector ? (
                  <div className="divide-y rounded-xl border px-4" style={border}>
                    {claudeConnectorFields.map((field) => (
                      <div key={field.label} className="py-4" style={border}>
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <h3 className="text-sm font-medium">{field.label}</h3>
                            <p className="mt-1 break-all text-sm" style={muted}>
                              {field.value}
                            </p>
                          </div>
                          {field.copyValue && (
                            <CopyControl label={field.label} value={field.copyValue} copied={copied} onCopy={copy} />
                          )}
                        </div>
                        <p className="mt-2 text-xs leading-5" style={muted}>
                          {field.help}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="min-w-0 rounded-xl border p-4" style={border}>
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-sm font-medium">
                        {setupProfile === 'full'
                          ? 'Connector URL (full profile for Installed Apps & approvals)'
                          : 'Connector URL (compact core profile)'}
                      </h3>
                      {remoteSetupEndpointUrl && (
                        <CopyControl
                          label="Connector URL"
                          value={remoteSetupEndpointUrl}
                          copied={copied}
                          onCopy={copy}
                        />
                      )}
                    </div>
                    <p className="mt-3 break-all text-sm" style={muted}>
                      {remoteSetupEndpointUrl ?? 'Unavailable'}
                    </p>
                    <p className="mt-2 text-xs leading-5" style={muted}>
                      {setupProfile === 'full' ? (
                        <>
                          Uses <code>?profile=full</code> so Installed Apps, approvals, and Drive upload tools match your
                          selected permissions. Compact <code>?profile=core</code> and <code>?profile=work</code> URLs are
                          in Connection diagnostics &amp; advanced URLs below.
                        </>
                      ) : (
                        <>
                          Uses <code>?profile=core</code> for a fast everyday tool catalog. Need <code>?profile=work</code>{' '}
                          or <code>?profile=full</code>? Expand Connection diagnostics &amp; advanced URLs below.
                        </>
                      )}
                    </p>
                  </div>
                )}
                <p className="text-sm leading-6" style={muted}>
                  Sign in through Deft’s authorization screen. Do not paste a personal token into a hosted AI chat.
                </p>
              </div>
            )}

            {setupStep === 3 && (
              <div className="space-y-6">
                {!tokenSetupClient && (
                  <label className="block text-sm font-medium">
                    Connection to check
                    <select
                      value={selectedGrantId}
                      onChange={(event) => setSelectedGrantId(event.target.value)}
                      className="deft-input mt-2"
                    >
                      <option value="">Choose an authorized app</option>
                      {grants.map((grant) => (
                        <option key={grant.id} value={grant.id}>
                          {grant.app_name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div role="status" className="rounded-xl border p-5" style={border}>
                  <h3 className="font-semibold">
                    {loading
                      ? 'Checking activity…'
                      : verificationUnavailable
                        ? 'Activity is unavailable'
                        : verificationConnection?.last_used_at
                          ? 'Deft received a request'
                          : !tokenSetupClient && !selectedGrantId
                            ? 'Choose your connection to verify'
                            : 'Waiting for the first request'}
                  </h3>
                  <p className="mt-2 text-sm leading-6" style={muted}>
                    {verificationUnavailable
                      ? 'We could not refresh the activity. Retry to check the latest status.'
                      : verificationConnection?.last_used_at
                        ? `Last used ${formatDate(verificationConnection.last_used_at)}. Review the recorded action to confirm it is the one you expected.`
                        : 'Completing setup does not confirm connectivity. Run the prompt below in your app, then check again.'}
                  </p>
                  {verificationConnection && <RecentActionList actions={verificationConnection.recent_actions} />}
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => void load()}
                    className="deft-btn deft-btn-secondary mt-4"
                  >
                    Check again
                  </button>
                </div>
                <div>
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-sm font-semibold">Try this in your app</h3>
                    <CopyControl label="test prompt" value={prompt} copied={copied} onCopy={copy} />
                  </div>
                  <p
                    className="mt-3 rounded-lg p-4 text-sm leading-6"
                    style={{ background: 'var(--surface-container-low)' }}
                  >
                    {prompt}
                  </p>
                </div>
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium">Still not connecting?</summary>
                  <ul className="mt-3 list-disc space-y-2 pl-5 leading-6" style={muted}>
                    <li>Check the server URL and your app’s connection status.</li>
                    <li>
                      {tokenSetupClient
                        ? 'Return to Connect and make sure the complete bearer token was copied into the configuration.'
                        : 'Finish authorization in your app, then refresh and select the new connection above.'}
                    </li>
                    <li>Check the permissions if the connection works but a specific action is denied.</li>
                  </ul>
                </details>
              </div>
            )}

            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t pt-5" style={border}>
              <button
                type="button"
                disabled={busy}
                onClick={() => (setupStep === 0 ? closeSetup() : moveStep(setupStep - 1))}
                className="deft-btn deft-btn-secondary"
              >
                {setupStep === 0 ? 'Cancel' : 'Back'}
              </button>
              {setupStep < 3 ? (
                <button
                  type="button"
                  disabled={
                    busy ||
                    (setupStep === 1 && tokenSetupClient && (!selectedScopes.length || (guest === null && !newToken))) ||
                    (setupStep === 2 && tokenSetupClient && (!newToken || !tokenSaved)) ||
                    (setupStep === 2 && selectedClientOption.setupKind === 'oauth' && (!remote || !remote.https_ready))
                  }
                  onClick={() => moveStep(setupStep + 1)}
                  className="deft-btn deft-btn-primary"
                >
                  {setupStep === 0 ? 'Review access' : setupStep === 1 ? 'Continue to connect' : 'Check connection'}
                </button>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={resetSetup}
                    className="deft-btn deft-btn-secondary"
                  >
                    Connect another app
                  </button>
                  <button type="button" onClick={finishSetup} className="deft-btn deft-btn-primary">
                    Your connections
                  </button>
                </div>
              )}
            </div>
          </section>
        )}

        <section className="border-t pt-5" style={border}>
          <button
            type="button"
            aria-expanded={diagnosticsOpen}
            onClick={() => setDiagnosticsOpen(!diagnosticsOpen)}
            className="flex w-full items-center justify-between gap-3 py-2 text-left"
          >
            <span>
              <span className="block text-sm font-semibold">Connection diagnostics &amp; advanced URLs</span>
              <span className="mt-1 block text-xs" style={muted}>
                Compact (?profile=core), collaboration (?profile=work), and full (?profile=full) URLs, RFC 9728 metadata, and credential-free summary for support.
              </span>
            </span>
            <ChevronDown size={16} className={diagnosticsOpen ? 'rotate-180' : ''} />
          </button>
          {diagnosticsOpen && (
            <div className="mt-4 space-y-4">
              {!diagnostics ? (
                <p role="status" className="text-sm" style={muted}>
                  {loading ? 'Loading diagnostics…' : 'Connection diagnostics are unavailable. Use Refresh to retry.'}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-xs leading-5" style={muted}>
                      Safe to share with support — contains no tokens, secrets, or authorization headers.
                    </p>
                    {supportDiagnosticsJson && (
                      <button
                        type="button"
                        aria-label="Copy diagnostics for support"
                        onClick={() => void copy('connection diagnostics', supportDiagnosticsJson)}
                        className="deft-btn deft-btn-secondary deft-btn-sm shrink-0"
                      >
                        {copied === 'connection diagnostics' ? <Check size={14} /> : <Copy size={14} />}
                        <span role="status">
                          {copied === 'connection diagnostics' ? 'Copied' : 'Copy for support'}
                        </span>
                      </button>
                    )}
                  </div>
                  <dl className="grid gap-3 rounded-xl border p-4 text-xs sm:grid-cols-2" style={{ ...border, background: 'var(--surface-container-low)' }}>
                    <div className="sm:col-span-2 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <dt className="font-medium">Focused core URL (default — everyday)</dt>
                        <dd className="mt-1 break-all font-mono" style={muted}>{resolvedProfileUrls.core}</dd>
                      </div>
                      <CopyControl label="Core profile URL" value={resolvedProfileUrls.core} copied={copied} onCopy={copy} />
                    </div>
                    <div className="sm:col-span-2 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <dt className="font-medium">Work profile URL (collaboration)</dt>
                        <dd className="mt-1 break-all font-mono" style={muted}>{resolvedProfileUrls.work}</dd>
                      </div>
                      <CopyControl label="Work profile URL" value={resolvedProfileUrls.work} copied={copied} onCopy={copy} />
                    </div>
                    <div className="sm:col-span-2 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <dt className="font-medium">Full profile URL (approvals, Drive uploads, all granted tools)</dt>
                        <dd className="mt-1 break-all font-mono" style={muted}>{resolvedProfileUrls.full}</dd>
                        <dd className="mt-1.5 space-y-1 text-xs" style={muted}>
                          <p>
                            Approval decisions (<code>approval_approve</code> / <code>approval_reject</code>) require{' '}
                            <code>?profile=full</code> and <code>approve:actions</code> (or legacy <code>write:workspace</code>).
                          </p>
                          <p>
                            Binary Drive uploads (<code>drive_upload_prepare</code> / <code>drive_upload_finalize</code>) require{' '}
                            <code>?profile=full</code> and <code>write:workspace</code>.
                          </p>
                        </dd>
                      </div>
                      <CopyControl label="Full profile URL" value={resolvedProfileUrls.full} copied={copied} onCopy={copy} />
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="font-medium">Canonical MCP URL</dt>
                      <dd className="mt-1 break-all font-mono" style={muted}>{diagnostics.canonical_mcp_url}</dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="font-medium">Protected resource metadata</dt>
                      <dd className="mt-1 break-all font-mono" style={muted}>{diagnostics.protected_resource_metadata_url}</dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="font-medium">Path-specific protected resource metadata</dt>
                      <dd className="mt-1 break-all font-mono" style={muted}>{diagnostics.path_protected_resource_metadata_url}</dd>
                    </div>
                    <div>
                      <dt className="font-medium">Active personal tokens</dt>
                      <dd className="mt-1" style={muted}>{diagnostics.active_token_count}</dd>
                    </div>
                    <div>
                      <dt className="font-medium">Active OAuth grants</dt>
                      <dd className="mt-1" style={muted}>{diagnostics.active_oauth_grant_count}</dd>
                    </div>
                    <div>
                      <dt className="font-medium">Last used</dt>
                      <dd className="mt-1" style={muted}>{formatDate(diagnostics.last_used_at)}</dd>
                    </div>
                    <div>
                      <dt className="font-medium">Supported profiles</dt>
                      <dd className="mt-1 font-mono" style={muted}>{diagnostics.supported_profiles.join(', ')}</dd>
                    </div>
                  </dl>
                  {diagnostics.profile_capabilities && diagnostics.profile_capabilities.length > 0 && (
                    <div
                      className="space-y-3 rounded-xl border p-4 text-xs"
                      style={{
                        borderColor: 'var(--outline-variant)',
                        background: 'var(--surface-container-low)',
                        color: 'var(--on-surface)',
                      }}
                    >
                      <div>
                        <h3 className="text-xs font-semibold">Profile toolsets</h3>
                        <p className="mt-1 leading-5" style={muted}>
                          Profiles narrow the tool list shown to your client without expanding permissions. Approval
                          decisions and binary Drive file uploads are available only on <code>?profile=full</code>.
                        </p>
                      </div>
                      <div className="grid gap-3 md:grid-cols-3">
                        {diagnostics.profile_capabilities.map((cap) => (
                          <div
                            key={cap.profile}
                            className="space-y-2 rounded-lg border p-3"
                            style={{ borderColor: 'var(--ghost-border)', background: 'var(--surface-container)' }}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold">{cap.label}</span>
                              <code className="text-[11px]" style={{ color: 'var(--primary)' }}>
                                ?profile={cap.profile}
                              </code>
                            </div>
                            <p className="leading-5" style={muted}>{cap.summary}</p>
                            <div>
                              <span className="font-medium">Includes</span>
                              <ul className="mt-1 list-disc space-y-1 pl-4 leading-5" style={muted}>
                                {cap.includes.map((item) => (
                                  <li key={item}>{item}</li>
                                ))}
                              </ul>
                            </div>
                            <div>
                              <span className="font-medium">Intentionally omits</span>
                              <ul className="mt-1 list-disc space-y-1 pl-4 leading-5" style={muted}>
                                {cap.omits.map((item) => (
                                  <li key={item}>{item}</li>
                                ))}
                              </ul>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {diagnostics.recovery_hints && diagnostics.recovery_hints.length > 0 && (
                    <div
                      className="space-y-2 rounded-xl border p-4 text-xs"
                      style={{
                        borderColor: 'var(--outline-variant)',
                        background: 'var(--surface-container-low)',
                        color: 'var(--on-surface)',
                      }}
                    >
                      <h3 className="text-xs font-semibold">Troubleshooting and recovery</h3>
                      <ul className="list-disc space-y-1.5 pl-4 leading-5" style={muted}>
                        {diagnostics.recovery_hints.map((hint) => (
                          <li key={hint}>{hint}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </section>

        <section className="border-t pt-5" style={border}>
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen(!advancedOpen)}
            className="flex w-full items-center justify-between gap-3 py-2 text-left"
          >
            <span>
              <span className="block text-sm font-semibold">Developer details</span>
              <span className="mt-1 block text-xs" style={muted}>
                Server endpoints, supported permissions and memory context.
              </span>
            </span>
            <ChevronDown size={16} className={advancedOpen ? 'rotate-180' : ''} />
          </button>
          {advancedOpen && (
            <div className="mt-4 space-y-5">
              {loadFailures.includes('Connector settings') && (
                <div role="alert" className="text-sm">
                  <p>Connector metadata is unavailable.</p>
                  <button type="button" disabled={loading} onClick={() => void load()} className="mt-2 underline">
                    Retry loading metadata
                  </button>
                </div>
              )}
              {[['MCP endpoint', endpoint || undefined], ...remoteRows].map(([label, value]) => (
                <div key={label} className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-xs font-medium">{label}</h3>
                    <code className="mt-1 block break-all text-xs" style={muted}>
                      {value ?? 'Unavailable'}
                    </code>
                  </div>
                  {value && <CopyControl label={label!} value={value} copied={copied} onCopy={copy} />}
                </div>
              ))}
              {remote?.scopes && <PermissionDetails guest={guest} scopes={remote.scopes} />}
              <details className="text-sm">
                <summary className="cursor-pointer font-medium">Memory context</summary>
                <dl className="mt-3 space-y-3">
                  {CONTEXT_PACKET_CARDS.map((card) => (
                    <div key={card.title}>
                      <dt className="font-medium">{card.title}</dt>
                      <dd className="mt-1 leading-6" style={muted}>
                        {card.detail}
                      </dd>
                    </div>
                  ))}
                </dl>
              </details>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
