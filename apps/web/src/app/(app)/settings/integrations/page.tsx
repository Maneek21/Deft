'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '@/lib/api';
import { read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { dismissToastsAbout, useToast, withdrawToast } from '@/components/toast';
import Link from 'next/link';
import { Bot, CalendarDays, ChevronDown, ChevronRight, Globe, RefreshCw, Trash2, Zap, Plug, Users } from 'lucide-react';
import McpConnectionForm from '@/components/mcp-connection-form';


type McpTool = {
  name: string;
  originalName?: string;
  description?: string;
};

type ToolChoice = { is_disabled: boolean } | { tier: 'auto' | 'quick' | 'full' };

type McpToolOverride = {
  id: string;
  tool_name: string;
  trust_tier_override: 'auto' | 'quick' | 'full' | null;
  is_disabled: boolean;
};

type McpConnection = {
  id: string;
  name: string;
  transport: 'sse' | 'streamable-http' | 'stdio';
  server_url: string | null;
  stdio_command: string | null;
  stdio_args: string[] | null;
  auth_type: 'none' | 'api_key';
  has_credentials: boolean;
  credential_settings: {
    header_name: string;
    scheme: string | null;
    env_var: string;
  } | null;
  is_active: boolean;
  last_connected_at: string | null;
  connection_error: string | null;
  tools_cache: McpTool[] | null;
  tools_cached_at: string | null;
  default_trust_tier: 'auto' | 'quick' | 'full';
  enabled_tools: string[] | null;
  created_at: string;
  tool_overrides?: McpToolOverride[];
};

/** A server's tool settings come with its detail. Until they have, they are not "the defaults". */
type Detail = {
  overrides?: McpToolOverride[];
  failed?: { refused: boolean };
  /** The server has been written to since this was read: its switches wait for a read that works. */
  stale?: boolean;
};


const TRUST_TIER_OPTIONS = [
  { value: 'auto', label: 'Auto-execute' },
  { value: 'quick', label: 'Quick-approve' },
  { value: 'full', label: 'Full-review' },
] as const;

function getStatusInfo(conn: McpConnection): { color: string; label: string } {
  if (conn.connection_error) {
    return { color: 'var(--danger)', label: 'Error' };
  }
  if (conn.last_connected_at) {
    const ago = Date.now() - new Date(conn.last_connected_at).getTime();
    if (ago < 24 * 60 * 60 * 1000) {
      return { color: 'var(--status-done-fg)', label: 'Connected' };
    }
    return { color: 'var(--on-surface-variant)', label: 'Stale' };
  }
  return { color: 'var(--on-surface-variant)', label: 'Never connected' };
}

function transportLabel(t: string): string {
  if (t === 'sse') return 'SSE';
  if (t === 'streamable-http') return 'HTTP';
  if (t === 'stdio') return 'Stdio';
  return t;
}

function canonicalMcpToolName(toolName: string): string {
  if (!toolName.startsWith('mcp__')) return toolName;
  const separator = toolName.indexOf('__', 'mcp__'.length);
  return separator >= 0 ? toolName.slice(separator + 2) : toolName;
}

function isMcpToolAllowed(enabledTools: string[] | null | undefined, toolName: string): boolean {
  if (enabledTools === null || enabledTools === undefined) return true;
  return enabledTools.some((configuredName) => canonicalMcpToolName(configuredName) === toolName);
}

function originalToolName(tool: McpTool) {
  return typeof tool.originalName === 'string' && tool.originalName.trim() ? tool.originalName : undefined;
}

function choiceLabel(choice: ToolChoice) {
  if ('is_disabled' in choice) return choice.is_disabled ? 'Disable' : 'Enable';
  return TRUST_TIER_OPTIONS.find(option => option.value === choice.tier)?.label;
}

export default function IntegrationsPage() {

  // MCP state
  const [mcpConnections, setMcpConnections] = useState<McpConnection[]>([]);
  const [mcpLoading, setMcpLoading] = useState(true);
  const [mcpFailed, setMcpFailed] = useState<{ refused: boolean } | null>(null);
  const toast = useToast();
  const failed = (id: string, once: string, what: string, reason: string) => toast({ message: `${what} ${reason}`, tone: 'error', once, about: `connection:${id}` });
  const [showMcpForm, setShowMcpForm] = useState(false);
  const [editingMcp, setEditingMcp] = useState<McpConnection | null>(null);
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, Detail>>({});
  // Only the latest answer writes: one asked for before a later write, or a newer read, is dropped.
  const listRequest = useRef(0);
  const detailRequest = useRef<Record<string, number>>({});
  // A change on its way: the switches wait for it, whatever is read in the meantime.
  const [writing, setWriting] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<Record<string, { name: string; choice: ToolChoice } | undefined>>({});
  const expandedNow = useRef<string | null>(null);
  expandedNow.current = expandedMcp;
  const [mcpPrefill, setMcpPrefill] = useState<{
    name: string;
    transport: 'sse' | 'streamable-http' | 'stdio';
    server_url?: string;
    stdio_command?: string;
    stdio_args?: string[];
    auth_type?: 'none' | 'api_key';
    default_trust_tier?: 'auto' | 'quick' | 'full';
  } | null>(null);
  const [actionLoading, setActionLoading] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  useEffect(() => {
    loadMcpConnections();
  }, []);


  const loadMcpConnections = useCallback(async () => {
    const request = ++listRequest.current;
    const answer = await read<McpConnection[]>(api.get('/api/mcp-connections'));
    if (request !== listRequest.current) return;
    setMcpFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) setMcpConnections(answer.data);
    else if (answer.refused) setMcpConnections([]);
    setMcpLoading(false);
  }, []);

  const supersede = (id: string) => (detailRequest.current[id] = (detailRequest.current[id] ?? 0) + 1);

  /** Before anything that writes to a server: reads on their way are old, and what is on screen is unconfirmed. */
  const changing = (id: string) => {
    supersede(id);
    setDetails(prev => ({ ...prev, [id]: { ...prev[id], stale: true } }));
  };

  const loadMcpDetail = async (id: string) => {
    const request = supersede(id);
    const answer = await read<McpConnection>(api.get(`/api/mcp-connections/${id}`));
    if (request !== detailRequest.current[id]) return;
    if (answer.ok) {
      setMcpConnections(prev => prev.map(c => c.id === id ? answer.data : c));
      setDetails(prev => ({ ...prev, [id]: { overrides: answer.data.tool_overrides ?? [] } }));
    } else {
      // What was known stays, unless this person may no longer see it.
      setDetails(prev => ({ ...prev, [id]: { overrides: answer.refused ? undefined : prev[id]?.overrides, stale: prev[id]?.stale, failed: { refused: answer.refused } } }));
    }
  };

  const handleExpandMcp = (id: string) => {
    if (expandedMcp === id) {
      setExpandedMcp(null);
    } else {
      setExpandedMcp(id);
      loadMcpDetail(id);
    }
  };

  const busy = (id: string, what: string | null) => setActionLoading(prev => {
    const next = { ...prev };
    if (what) next[id] = what;
    else delete next[id];
    return next;
  });

  /** After a write. After a test or a refresh, a server that could not be reached has the reason saved on it. */
  const reloadServer = async (id: string) => {
    await loadMcpConnections();
    if (expandedNow.current === id) await loadMcpDetail(id);
  };

  const handleTestMcp = async (id: string) => {
    busy(id, 'testing');
    changing(id);
    const tested = await read<unknown>(api.post(`/api/mcp-connections/${id}/test`));
    if (!tested.ok) failed(id, `connection-test:${id}`, 'Could not test the connection.', tested.reason);
    else withdrawToast(`connection-test:${id}`);
    await reloadServer(id);
    busy(id, null);
  };

  const handleRefreshTools = async (id: string) => {
    busy(id, 'refreshing');
    changing(id);
    const refreshed = await send(api.post(`/api/mcp-connections/${id}/refresh-tools`));
    if (!refreshed.ok) failed(id, `connection-tools:${id}`, 'Could not refresh the tools.', refreshed.reason);
    else withdrawToast(`connection-tools:${id}`);
    await reloadServer(id);
    busy(id, null);
  };

  const handleDeleteMcp = async (id: string) => {
    const deleted = await send(api.delete(`/api/mcp-connections/${id}`));
    setConfirmDelete(null);
    if (!deleted.ok) return failed(id, `connection-delete:${id}`, 'Could not delete the connection.', deleted.reason);
    dismissToastsAbout(`connection:${id}`);
    setMcpConnections(prev => prev.filter(c => c.id !== id));
    if (expandedMcp === id) setExpandedMcp(null);
  };

  const handleToolOverride = async (conn: McpConnection, tool: McpTool, choice: ToolChoice) => {
    const connectionId = conn.id;
    if (writing[connectionId] || details[connectionId]?.stale) return;
    setWriting(prev => ({ ...prev, [connectionId]: true }));
    changing(connectionId);
    const original = originalToolName(tool);
    const toolName = original ?? tool.name;
    const update = 'tier' in choice
      ? { trust_tier_override: choice.tier === conn.default_trust_tier ? null : choice.tier }
      : choice;
    const body = original ? { ...update, name_is_original: true } : update;
    const saved = await send(api.fetch(`/api/mcp-connections/${connectionId}/tools/${encodeURIComponent(toolName)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }));
    const once = `connection-tool:${connectionId}:${tool.name}`;
    if (!saved.ok && saved.code === 'AMBIGUOUS_TOOL_NAME') {
      // The refreshed list may include a similarly named tool. Keep the
      // choice visible but never replay a write without confirmation.
      setPending(prev => ({ ...prev, [connectionId]: { name: tool.name, choice } }));
      await handleRefreshTools(connectionId);
      setWriting(prev => ({ ...prev, [connectionId]: false }));
      return;
    }
    if (saved.ok) setPending(prev => prev[connectionId]?.name === tool.name ? { ...prev, [connectionId]: undefined } : prev);
    if (!saved.ok) failed(connectionId, once, 'Could not change the tool.', saved.reason);
    else withdrawToast(once);
    // What was read while it was being saved is the old state.
    changing(connectionId);
    setWriting(prev => ({ ...prev, [connectionId]: false }));
    await loadMcpDetail(connectionId);
  };

  return (
    <div className="h-full overflow-y-auto">
    <div className="p-6 max-w-[640px]">
      <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] mb-1">
        Tool connections
      </h1>
      <p className="text-[0.8125rem] mb-6" style={{ color: 'var(--outline)' }}>
        Connect MCP-compatible tool servers that extend what agent employees can do. Personal AI apps and calendar feeds are managed in their own settings.
      </p>

      <div className="grid gap-3 md:grid-cols-3 mb-6">
        <IntegrationRoute icon={CalendarDays} title="Calendar connections" body="Subscribe to ICS calendars and publish your Deft task feed." href="/settings/calendar" />
        <IntegrationRoute icon={Bot} title="Personal AI connections" body="Connect Claude, Codex, and other MCP clients as yourself." href="/settings/mcp-access" />
        <IntegrationRoute icon={Users} title="Shared agents" body="Onboard agent employees for the whole workspace." href="/settings/agent-employees" />
      </div>

      {/* Calendar feeds */}
      <div className="deft-soft-card mb-6 p-4">
        <div className="flex flex-wrap items-start gap-4 sm:flex-nowrap">
          <div className="w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0"
            style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
            <CalendarDays size={18} />
          </div>
          <div className="min-w-[200px] flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[0.875rem] font-medium" style={{ color: 'var(--on-surface)' }}>
                Calendar feeds
              </span>
              <span className="text-[0.6875rem] px-2 py-0.5 rounded-full"
                style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}>
                Recommended
              </span>
            </div>
            <p className="text-[0.75rem] mt-0.5 leading-relaxed" style={{ color: 'var(--outline)' }}>
              Use ICS URLs to read external and shared calendars into Deft without granting provider account access. Deft also gives you a personal feed URL for tasks with due dates.
            </p>
          </div>
          <Link
            href="/settings/calendar"
            className="deft-btn deft-btn-secondary flex-shrink-0">
            Manage
          </Link>
        </div>
      </div>

      <div className="mt-10">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <h2 className="deft-section-title">
            Connected tool servers
          </h2>
          <button
            onClick={() => { setEditingMcp(null); setMcpPrefill(null); setShowMcpForm(true); }}
            className="deft-btn deft-btn-primary"
          >
            <Plug size={13} />
            Add tool server
          </button>
        </div>
        <p className="text-[0.8125rem] mb-4" style={{ color: 'var(--outline)' }}>
          Connect MCP-compatible tool servers (Zapier, n8n, custom) to extend agent capabilities.
        </p>

        {/* Quick-connect buttons */}
        <div className="flex flex-wrap gap-2 mb-4">
          <button
            onClick={() => {
              setEditingMcp(null);
              setMcpPrefill({ name: 'Zapier MCP', server_url: 'https://actions.zapier.com/mcp/sse', transport: 'sse' });
              setShowMcpForm(true);
            }}
            className="deft-btn deft-btn-secondary shrink-0"
          >
            <Zap size={13} />
            Connect Zapier
          </button>
          <button
            onClick={() => {
              setEditingMcp(null);
              setMcpPrefill({ name: 'n8n MCP', server_url: 'http://localhost:5678/mcp/sse', transport: 'sse' });
              setShowMcpForm(true);
            }}
            className="deft-btn deft-btn-secondary shrink-0"
          >
            <Plug size={13} />
            Connect n8n
          </button>
          <button
            onClick={() => {
              setEditingMcp(null);
              setMcpPrefill({
                name: 'Playwright Browser',
                transport: 'stdio',
                stdio_command: 'npx',
                stdio_args: ['-y', '@playwright/mcp@latest', '--headless'],
                auth_type: 'none',
                default_trust_tier: 'full',
              });
              setShowMcpForm(true);
            }}
            className="deft-btn deft-btn-secondary shrink-0"
          >
            <Globe size={13} />
            Connect Playwright
          </button>
        </div>

        {/* MCP Connection List */}
        {mcpLoading ? (
          <p className="text-[13px] py-4" style={{ color: 'var(--muted)' }}>Loading...</p>
        ) : mcpFailed && mcpConnections.length === 0 ? (
          <LoadFailed what="tool servers" refused={mcpFailed.refused} onRetry={() => { setMcpLoading(true); void loadMcpConnections(); }} />
        ) : mcpConnections.length === 0 ? (
          <div
            className="deft-soft-card p-6 text-center"
          >
            <p className="text-[13px]" style={{ color: 'var(--muted)' }}>
              No MCP connections yet. Add a server to extend agent tools.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {mcpFailed && (
              <LoadFailed what="tool servers" refused={mcpFailed.refused} onRetry={() => void loadMcpConnections()} />
            )}
            {mcpConnections.map(conn => {
              const status = getStatusInfo(conn);
              const isExpanded = expandedMcp === conn.id;
              const tools = conn.tools_cache || [];
              const loadingAction = actionLoading[conn.id];
              const detail = details[conn.id];
              const unsaved = pending[conn.id];
              const refreshed = unsaved && tools.find(tool =>
                tool.name === unsaved.name && originalToolName(tool) === canonicalMcpToolName(unsaved.name));

              return (
                <div
                  key={conn.id}
                  className="deft-soft-card overflow-hidden"
                >
                  {/* Card Header */}
                  <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-3">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => handleExpandMcp(conn.id)}
                      className="deft-control deft-control-sm flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                    {isExpanded ? <ChevronDown size={14} style={{ color: 'var(--muted)' }} /> : <ChevronRight size={14} style={{ color: 'var(--muted)' }} />}

                    {/* Status dot */}
                    <span
                      className="flex-shrink-0 rounded-full"
                      style={{ width: 8, height: 8, background: status.color }}
                    />

                    {/* Name */}
                    <span title={conn.name} className="text-[14px] font-medium flex-1 min-w-0 truncate" style={{ color: 'var(--foreground)' }}>
                      {conn.name}
                    </span>

                    {/* Transport badge */}
                    <span
                      className="text-[11px] font-medium px-1.5 py-0.5 rounded-full"
                      style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)', border: '1px solid var(--border)' }}
                    >
                      {transportLabel(conn.transport)}
                    </span>

                    {/* Tool count */}
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      {tools.length} tool{tools.length !== 1 ? 's' : ''}
                    </span>

                    </button>

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        onClick={() => handleTestMcp(conn.id)}
                        disabled={!!loadingAction}
                        className="deft-btn deft-btn-secondary deft-btn-sm"
                        title="Test connection"
                      >
                        {loadingAction === 'testing' ? '...' : 'Test'}
                      </button>
                      <button
                        onClick={() => handleRefreshTools(conn.id)}
                        disabled={!!loadingAction}
                        className="deft-icon-button"
                        title="Refresh tools"
                        aria-label="Refresh tools"
                      >
                        <RefreshCw size={13} className={loadingAction === 'refreshing' ? 'animate-spin' : ''} />
                      </button>
                      {confirmDelete === conn.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => handleDeleteMcp(conn.id)}
                            className="deft-btn deft-btn-danger deft-btn-sm"
                          >
                            Confirm
                          </button>
                          <button onClick={() => setConfirmDelete(null)} className="deft-btn deft-btn-ghost deft-btn-sm">
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setConfirmDelete(conn.id)}
                          className="deft-icon-button"
                          title="Delete connection"
                          aria-label={`Delete ${conn.name}`}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Connection error */}
                  {conn.connection_error && (
                    <div
                      className="mx-4 mb-2 px-3 py-2 text-[12px] rounded [overflow-wrap:anywhere]"
                      style={{ background: 'var(--danger-subtle)', color: 'var(--danger)' }}
                    >
                      {conn.connection_error}
                    </div>
                  )}

                  {/* Expanded: Tool list */}
                  {isExpanded && (
                    <div className="px-4 pb-3 pt-1" style={{ borderTop: '1px solid var(--border)' }}>
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                          Tools
                        </span>
                        <button
                          onClick={() => { setEditingMcp(conn); setMcpPrefill(null); setShowMcpForm(true); }}
                          className="deft-btn deft-btn-ghost deft-btn-sm"
                        >
                          Edit Connection
                        </button>
                      </div>

                      {detail?.failed && (
                        <LoadFailed
                          what="this server’s tools"
                          refused={detail.failed.refused}
                          onRetry={() => void loadMcpDetail(conn.id)}
                          className="mb-2"
                        />
                      )}

                      {unsaved && !detail?.failed?.refused && (
                        <div role="status" className="my-2 flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
                          <span>
                            Not saved. You chose {choiceLabel(unsaved.choice)} for {unsaved.name}.
                            {!refreshed && !writing[conn.id] && ' Refresh the list of tools and choose again.'}
                          </span>
                          {refreshed && !detail?.failed && !detail?.stale && !writing[conn.id] && (
                            <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm"
                              onClick={() => handleToolOverride(conn, refreshed, unsaved.choice)}>
                              Apply choice
                            </button>
                          )}
                          <button type="button" className="deft-btn deft-btn-ghost deft-btn-sm"
                            onClick={() => setPending(prev => ({ ...prev, [conn.id]: undefined }))}>
                            Dismiss
                          </button>
                        </div>
                      )}
                      {tools.length === 0 ? (
                        <p className="text-[12px] py-2" style={{ color: 'var(--muted)' }}>
                          No tools discovered yet. Click &quot;Refresh&quot; to discover tools.
                        </p>
                      ) : !detail?.overrides ? (
                        !detail?.failed && <p className="text-[12px] py-2" style={{ color: 'var(--muted)' }}>Loading...</p>
                      ) : (
                        <div className="space-y-1">
                          {tools.map((tool) => {
                            const matchName = originalToolName(tool) ?? canonicalMcpToolName(tool.name);
                            const override = detail.overrides?.find(
                              (item) => item.tool_name === matchName,
                            );
                            const isDisabled = !isMcpToolAllowed(conn.enabled_tools, matchName) || Boolean(override?.is_disabled);
                            const tierOverride = override?.trust_tier_override ?? null;

                            return (
                              <div
                                key={tool.name}
                                className="flex flex-wrap items-center gap-3 px-3 py-2 rounded"
                                style={{ background: 'var(--surface)' }}
                              >
                                {/* Enable/disable toggle */}
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={!isDisabled}
                                  disabled={!!detail.failed}
                                  aria-disabled={!!(detail.failed || detail.stale || writing[conn.id])}
                                  aria-label={tool.name}
                                  onClick={() => handleToolOverride(conn, tool, { is_disabled: !isDisabled })}
                                  className="deft-control deft-control-sm flex flex-shrink-0 items-center justify-center"
                                  title={isDisabled ? 'Enable tool' : 'Disable tool'}
                                >
                                  <span
                                    className="deft-switch relative block h-[18px] w-8 rounded-full border"
                                    style={{
                                      background: isDisabled ? 'var(--outline)' : 'var(--accent-fill)',
                                      borderColor: isDisabled ? 'var(--input-border)' : 'var(--primary-container)',
                                    }}
                                  >
                                    <span
                                      className="deft-switch-thumb absolute h-3.5 w-3.5 rounded-full"
                                      style={{ top: 1, left: 1, background: 'white', transform: isDisabled ? 'none' : 'translateX(14px)' }}
                                    />
                                  </span>
                                </button>

                                {/* Tool name and description */}
                                <div className="flex-1 min-w-0">
                                  <span title={tool.name} className="text-[12px] font-medium block truncate" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-mono)' }}>
                                    {tool.name}
                                  </span>
                                  {tool.description && (
                                    <span className="text-[11px] block truncate" style={{ color: 'var(--muted)' }}>
                                      {tool.description}
                                    </span>
                                  )}
                                </div>

                                {/* Trust tier dropdown */}
                                <select
                                  value={tierOverride || conn.default_trust_tier}
                                  onChange={(e) => {
                                    const val = e.target.value as 'auto' | 'quick' | 'full';
                                    handleToolOverride(conn, tool, { tier: val });
                                  }}
                                  aria-label={`Approval for ${tool.name}`}
                                  disabled={!!detail.failed}
                                  aria-disabled={!!(detail.failed || detail.stale || writing[conn.id])}
                                  className="deft-input w-full sm:w-auto"
                                >
                                  {TRUST_TIER_OPTIONS.map(t => (
                                    <option key={t.value} value={t.value}>{t.label}</option>
                                  ))}
                                </select>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* MCP Connection Form Modal */}
      {showMcpForm && (
        <McpConnectionForm
          connection={editingMcp}
          prefill={mcpPrefill}
          onClose={() => { setShowMcpForm(false); setEditingMcp(null); setMcpPrefill(null); }}
          onSaved={() => {
            const edited = editingMcp?.id;
            setShowMcpForm(false);
            setEditingMcp(null);
            setMcpPrefill(null);
            if (!edited) return void loadMcpConnections();
            changing(edited);
            void reloadServer(edited);
          }}
        />
      )}
    </div>
    </div>
  );
}

function IntegrationRoute({
  icon: Icon,
  title,
  body,
  href,
}: {
  icon: typeof CalendarDays;
  title: string;
  body: string;
  href: string;
}) {
  return (
    <Link
      href={href}
      className="deft-soft-card p-4"
    >
      <Icon size={16} strokeWidth={1.75} style={{ color: 'var(--primary)' }} />
      <p className="text-[13px] font-semibold mt-3" style={{ color: 'var(--foreground)' }}>{title}</p>
      <p className="text-[12px] leading-relaxed mt-1" style={{ color: 'var(--muted)' }}>{body}</p>
    </Link>
  );
}
