/**
 * Developer tab — BYOA credentials.
 *
 * Surfaces the MCP endpoint URL + bearer token state for a single agent-employee
 * so the user can wire up Claude Desktop, Claude Code, or a custom MCP
 * client. Raw tokens are shown once at creation or regeneration.
 */
'use client';
import { useState, useEffect, useCallback, useRef } from 'react';
import { HIDDEN_DETAILS_TEXT } from '@/lib/hidden-details';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import { AgentSchedules } from '@/components/agent-schedules';
import { AgentOwnerLeft } from '@/components/agent-owner-left';
import { canManageAgent, othersPersonalAgentNote, OWNER_ONLY_AGENT_NOTE, type AgentManagement } from '@/lib/agent-management';
import { bringIntoView } from '@/lib/settings-request';
import { CHANGE_RECORDS_LABEL, CHANGE_RECORDS_NOTE, CHANGE_RECORDS_SCOPE, DOCUMENT_ACCESS_LABELS, documentAccessFromScopes, toggleDocumentAccess, type DocumentAccess } from '@/lib/agent-document-access';
import { agentKeyUsed, newKeyConfirmation, newKeyLabel, type AgentKey } from '@/lib/agent-key-wording';
import { ownAgentKind } from '@/lib/agent-bridge-setup';
import { runtimeLabel } from '@/lib/agent-runtime-catalog';
import { AgentBridgeSetup } from '@/components/agent-bridge-setup';
import { AgentAccessEnded, AgentConnectionNote } from '@/components/agent-connection-note';
import { AgentRemoved } from '@/components/agent-removed';
import ConfirmDialog from '@/components/confirm-dialog';
import { Check, Copy, Loader2, Play, RefreshCw, RotateCcw, Terminal, X } from 'lucide-react';

type DeveloperPayload = {
  management?: AgentManagement;
  /** What the agent's live MCP tokens let it do with workspace documents (VID-Q5); `token` false when it has none. */
  document_access?: DocumentAccess & { token: boolean };
  /** Whether they let it change records in apps. */
  change_app_records?: boolean;
  employee: {
    id: string;
    slug: string;
    user_id?: string;
    name?: string;
    owner_left?: boolean;
    is_active: boolean;
    runtime_kind?: string | null;
    /** False for a member's own Claude or Codex. */
    can_have_schedules?: boolean;
    job_title?: string | null;
    wake_mode?: string | null;
    certification_status?: string | null;
    last_verified_at?: string | null;
    last_mcp_call_at?: string | null;
    last_work_outcome_at?: string | null;
    connection_notes?: string | null;
    last_heartbeat_at?: string | null;
    is_byoa?: boolean;
    byoa_model_info?: string | null;
  };
  certification: {
    id: string;
    status: string;
    nonce: string;
    required_tools: string[];
    failure_reason?: string | null;
    started_at: string;
    completed_at?: string | null;
    instructions: string;
    stages?: Array<{
      key: string;
      label: string;
      status: 'pass' | 'pending';
      detail: string;
    }>;
  } | null;
  runtime_setup: {
    runtime_kind: string;
    tool_server_name: string | null;
    channel_protocol_version: string;
    channel_capabilities: string[];
    integration_version: string | null;
    integration_bundle_url: string | null;
    integration_bundle_status: 'release_certified' | 'operator_provided' | 'unavailable' | null;
    integration_bundle_detail: string | null;
    mcp_endpoint_url: string;
    channel_endpoint_url: string;
    tool_name_style: 'bare' | 'server_prefixed';
    tool_call_names: string[];
    setup_steps: string[];
    commands: Array<{
      label: string;
      command: string;
      description: string;
    }>;
    config_snippet: string | null;
    bridge_script: string | null;
    certification_prompt: string;
    troubleshooting: string[];
  };
  onboarding_preflight: {
    ready: boolean;
    checked_at: string;
    checks: Array<{
      key: string;
      status: 'pass' | 'fail' | 'warning';
      detail: string;
      repair: string | null;
    }>;
  } | null;
  diagnostics: {
    recent_mcp_calls: Array<{
      id: string;
      tool_name: string;
      success: boolean;
      error?: string | null;
      has_error?: boolean;
      details_hidden?: boolean;
      created_at: string;
    }>;
    recent_cooperative_log: Array<{
      id: string;
      kind: string;
      /** Null when the record names no source, or one the viewer cannot read. */
      summary: string | null;
      /** A milestone's status code, kept when the summary is hidden. */
      status?: string | null;
      details_hidden?: boolean;
      created_at: string;
    }>;
    recent_channel_events: Array<{
      id: string;
      kind: string;
      status: string;
      source_kind?: string | null;
      source_id?: string | null;
      delivery_count: number;
      claim_owner?: string | null;
      lease_expires_at?: string | null;
      work_outcome?: string | null;
      outcome_detail?: string | null;
      details_hidden?: boolean;
      outcome_at?: string | null;
      error?: string | null;
      created_at: string;
      updated_at: string;
    }>;
    activity: Array<{
      id: string;
      kind: 'delivery' | 'action' | 'tool_call' | 'session' | 'record';
      label: string;
      subject?: string;
      status: 'queued' | 'running' | 'approval_pending' | 'completed' | 'failed' | 'cancelled';
      detail?: string | null;
      occurred_at: string;
      target_url?: string | null;
      error?: string | null;
      error_code?: string | null;
      details_hidden?: boolean;
    }>;
  };
  mcp_endpoint_url: string;
  mcp_token_masked: string | null;
  mcp_token: string | null;
  channel_endpoint_url: string;
  channel_token_masked: string | null;
  channel_token: string | null;
  viewer_can_use?: boolean;
  channel: {
    protocol_version: string;
    connection: {
      status: string;
      runtime_kind: string;
      protocol_version: string;
      last_seen_at?: string | null;
      last_event_id?: string | null;
      last_error?: string | null;
      metadata?: {
        worker_id?: string;
        restart_count?: number;
        last_restart_at?: string | null;
        runtime_attestation?: {
          ready?: boolean;
          hermes_version?: string | null;
          configured_model?: string | null;
          responses_api?: boolean;
          skills_api?: boolean;
          enabled_toolsets?: string[];
          checked_at?: string;
          error_code?: string;
        };
      };
    } | null;
    token: {
      token_prefix: string;
      last_used_at?: string | null;
      created_at: string;
    } | null;
    queue?: {
      pending: number;
      delivered: number;
      completed: number;
      failed: number;
      cancelled: number;
    };
    metrics?: {
      sample_count: number;
      delivery: { p50_ms: number | null; p95_ms: number | null };
      acknowledgement: { p50_ms: number | null; p95_ms: number | null };
      completion: { p50_ms: number | null; p95_ms: number | null };
      oldest_open_age_ms: number | null;
    };
    recovery: {
      state: string;
      title: string;
      detail: string;
      action: 'none' | 'regenerate_channel_token' | 'send_channel_test' | 'inspect_queue';
    };
  };
};

type RegeneratePayload = {
  api_key: string;
  mcp_token_id?: string;
  mcp_scopes?: string[];
  mcp_endpoint_url: string;
  employee: { id: string; slug: string; name?: string };
};

type RegenerateChannelPayload = {
  channel_key: string;
  channel_endpoint_url: string;
  channel_token_prefix: string;
  employee: { id: string; slug: string; name?: string };
};

export default function DeveloperPage() {
  const params = useParams();
  const router = useRouter();
  const employeeId = String(params?.id ?? '');
  const [data, setData] = useState<DeveloperPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [removed, setRemoved] = useState(false);
  const showRemoved = useCallback(() => setRemoved(true), []);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [newTokenId, setNewTokenId] = useState<string | null>(null);
  const [newChannelToken, setNewChannelToken] = useState<string | null>(null);
  const [accessEnded, setAccessEnded] = useState(false);
  const endAccess = useCallback(() => {
    setAccessEnded(true);
    setData(null);
    setNewToken(null);
    setNewTokenId(null);
    setNewChannelToken(null);
  }, []);
  // A save or a new key replaces the snapshot the read started with. Keep that newer result.
  const acceptStatus = useCallback((next: DeveloperPayload) => {
    setData(current => current === data ? next : current);
  }, [data]);
  const [regenerating, setRegenerating] = useState(false);
  const [regeneratingChannel, setRegeneratingChannel] = useState(false);
  const [copyHint, setCopyHint] = useState<string | null>(null);
  const [certBusy, setCertBusy] = useState(false);
  const [certResult, setCertResult] = useState<string | null>(null);
  const [channelTestBusy, setChannelTestBusy] = useState(false);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  // Workspace documents (VID-Q5): the boxes as ticked, saved with "Save access".
  const [documentDraft, setDocumentDraft] = useState<DocumentAccess | null>(null);
  const [recordsDraft, setRecordsDraft] = useState<boolean | null>(null);
  const [documentBusy, setDocumentBusy] = useState(false);
  // A key the agent has used is replaced only after the person says so: the one it has stops working at once.
  const [confirmKey, setConfirmKey] = useState<AgentKey | null>(null);
  const mcpKeyButton = useRef<HTMLButtonElement>(null);
  const channelKeyButton = useRef<HTMLButtonElement>(null);
  const mcpCopyButton = useRef<HTMLButtonElement>(null);
  const channelCopyButton = useRef<HTMLButtonElement>(null);
  const setupCodeButton = useRef<HTMLButtonElement>(null);
  const setupCopyButton = useRef<HTMLButtonElement>(null);
  // Keys made on this page during this visit: someone may hold one already, so making another asks first.
  const [issued, setIssued] = useState<ReadonlySet<AgentKey>>(() => new Set());
  // The button that asked for a new key (the key's own, or the recovery banner's): the question hands focus back to it.
  const keyInvoker = useRef<HTMLElement | null>(null);
  // After a confirmed new key: where focus goes once the request has settled (the question's button is gone by then).
  const [refocus, setRefocus] = useState<{ key: AgentKey; invoker: HTMLElement | null; made: boolean } | null>(null);

  /** Why Deft refused, in its own words. An agent that somebody removed meanwhile has no page any more. */
  const refusal = useCallback(async (res: Response): Promise<string> => {
    const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
    if (body?.code === 'AGENT_REMOVED') setRemoved(true);
    return body?.error || 'That did not work. Try again.';
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.fetch(`/api/agent-employees/${employeeId}/developer`, { signal });
      if (signal?.aborted) return;
      if (!res.ok) {
        setError(res.status === 403 ? 'Only workspace owners and admins can open this page.' : await refusal(res));
        return;
      }
      const next = await res.json();
      if (signal?.aborted) return;
      if (next.employee.owner_left) {
        setNewToken(null);
        setNewTokenId(null);
        setNewChannelToken(null);
        setConfirmKey(null);
        setDocumentDraft(null);
        setRecordsDraft(null);
        setIssued(new Set());
      }
      setData(next);
    } catch {
      if (!signal?.aborted) setError('Could not load this agent. Try again.');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [employeeId, refusal]);

  useEffect(() => {
    const request = new AbortController();
    void load(request.signal);
    return () => request.abort();
  }, [load]);

  const regenerateToken = async () => {
    setRegenerating(true);
    setError(null);
    try {
      // A new token keeps every right the agent has now as the server holds it (VID-Q5), never what this page
      // loaded: the server reads them under the issuance lock, so a change made elsewhere since is not undone.
      const res = await api.post(`/api/agent-employees/${employeeId}/regenerate-token`, { keep_access: true });
      if (!res.ok) throw new Error(await refusal(res));
      const payload = (await res.json()) as RegeneratePayload;
      setIssued((now) => new Set(now).add('mcp'));
      setNewToken(payload.api_key);
      setNewTokenId(typeof payload.mcp_token_id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(payload.mcp_token_id) ? payload.mcp_token_id : null);
      setData((current) => current
        ? {
          ...current,
          mcp_endpoint_url: payload.mcp_endpoint_url,
          mcp_token_masked: '********',
          // The agent now has a token: its document access is what the new token carries.
          document_access: { ...documentAccessFromScopes(payload.mcp_scopes ?? []), token: true },
          change_app_records: (payload.mcp_scopes ?? []).includes(CHANGE_RECORDS_SCOPE),
        }
        : current);
      setDocumentDraft(null);
      setRecordsDraft(null);
      setCopyHint('New token generated. Copy it now.');
      setTimeout(() => setCopyHint(null), 2500);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setRegenerating(false);
    }
  };

  const saveDocumentAccess = async () => {
    if (!data?.document_access || (!documentDraft && recordsDraft === null)) return;
    setDocumentBusy(true);
    setError(null);
    try {
      const res = await api.patch(`/api/agent-employees/${employeeId}/document-access`, {
        ...(documentDraft ?? { read: data.document_access.read, write: data.document_access.write }),
        ...(recordsDraft === null ? {} : { change_app_records: recordsDraft }),
      });
      if (!res.ok) {
        if (res.status === 404) setRemoved(true);
        else setError(await refusal(res));
        return;
      }
      const body = (await res.json()) as Pick<DeveloperPayload, 'document_access' | 'change_app_records'>;
      setData((current) => (current && body.document_access ? { ...current, ...body } : current));
      setDocumentDraft(null);
      setRecordsDraft(null);
      setCopyHint(recordsDraft === null ? 'Document access saved.' : 'Access saved.');
      setTimeout(() => setCopyHint(null), 2500);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDocumentBusy(false);
    }
  };

  const regenerateChannelToken = async () => {
    setRegeneratingChannel(true);
    setError(null);
    try {
      const res = await api.post(`/api/agent-employees/${employeeId}/regenerate-channel-token`);
      if (!res.ok) throw new Error(await refusal(res));
      const payload = (await res.json()) as RegenerateChannelPayload;
      setIssued((now) => new Set(now).add('channel'));
      setNewChannelToken(payload.channel_key);
      setData((current) => current
        ? {
            ...current,
            channel_endpoint_url: payload.channel_endpoint_url,
            channel_token_masked: `${payload.channel_token_prefix}********`,
          }
        : current);
      setCopyHint('New channel token generated. Copy it now.');
      setTimeout(() => setCopyHint(null), 2500);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setRegeneratingChannel(false);
    }
  };

  const certificationAction = async (action: 'start' | 'check' | 'reset') => {
    setCertBusy(true);
    setCertResult(null);
    setError(null);
    try {
      const res = await api.post(`/api/agent-employees/${employeeId}/certification/${action}`);
      if (!res.ok) {
        const failure = await res.json().catch(() => null);
        if (failure?.code === 'ONBOARDING_PREFLIGHT_FAILED') {
          const failed = failure.preflight?.checks
            ?.filter((check: { status: string }) => check.status === 'fail')
            .map((check: { detail: string; repair?: string | null }) => `${check.detail}${check.repair ? ` ${check.repair}` : ''}`)
            .join(' ');
          throw new Error(failed || failure.error);
        }
        throw new Error(failure?.error || 'That did not work. Try again.');
      }
      const payload = await res.json();
      if (action === 'check') {
        const missing = payload.missing_tools?.length ? ` Missing: ${payload.missing_tools.join(', ')}.` : '';
        const reason = payload.failure_reason ? ` ${payload.failure_reason}` : '';
        setCertResult(payload.completed ? 'Certification complete.' : `Still pending.${missing}${reason}`);
      } else if (action === 'start') {
        setCertResult('Certification challenge started.');
      } else {
        setCertResult('Certification reset.');
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCertBusy(false);
    }
  };

  const startChannelTest = async () => {
    setChannelTestBusy(true);
    setError(null);
    setCertResult(null);
    try {
      const res = await api.post(`/api/agent-employees/${employeeId}/channel-test/start`);
      if (!res.ok) throw new Error(await refusal(res));
      const payload = await res.json();
      setCertResult(`Channel test event queued. Nonce: ${payload.nonce}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChannelTestBusy(false);
    }
  };

  const controlDelivery = async (eventId: string, action: 'retry' | 'cancel') => {
    setQueueBusy(eventId);
    setError(null);
    try {
      const res = await api.post(`/api/agent-employees/${employeeId}/channel-events/${eventId}/${action}`);
      if (!res.ok) throw new Error(await refusal(res));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setQueueBusy(null);
    }
  };

  /** A setup code holds both keys, and Deft keeps neither: a new code means two new keys. */
  const makeKey = async (key: AgentKey) => {
    if (key === 'mcp') return regenerateToken();
    if (key === 'channel') return regenerateChannelToken();
    const made = (await regenerateToken()) && (await regenerateChannelToken());
    if (made) setCopyHint('Setup code made. Copy it now.');
    return made;
  };

  /**
   * Every way of making a key comes here (the key buttons, the recovery banner): a key never used is made at once;
   * one the agent has used, or one made earlier in this visit, is replaced only once the person confirms.
   */
  const askForKey = (key: AgentKey, invoker: HTMLElement) => {
    const made = key === 'setup' ? issued.size > 0 : issued.has(key);
    if (data && agentKeyUsed(key, data, made)) { keyInvoker.current = invoker; setConfirmKey(key); return; }
    void makeKey(key);
  };

  // A confirmed key, once the request has settled: made, focus goes to its Copy, the next thing to do; not made, back
  // to the button that asked. Only while focus is still where the question left it (on that button, or nowhere): if
  // the person has gone on to another control or dialog meanwhile, it stays with them.
  useEffect(() => {
    if (!refocus) return;
    setRefocus(null);
    const active = document.activeElement;
    if (active && active !== document.body && active !== refocus.invoker) return;
    const copyButton = { mcp: mcpCopyButton, channel: channelCopyButton, setup: setupCopyButton }[refocus.key].current;
    const keyButton = { mcp: mcpKeyButton, channel: channelKeyButton, setup: setupCodeButton }[refocus.key].current;
    // Not made: the reason has just been brought into view, and stays there.
    (refocus.made ? copyButton : refocus.invoker?.isConnected ? refocus.invoker : keyButton)?.focus({ preventScroll: !refocus.made });
  }, [refocus]);

  const copy = async (label: string, value: string | null | undefined) => {
    if (!value) return;
    if (!(await copyOrShow(value))) return;
    setCopyHint(`Copied ${label}`);
    setTimeout(() => setCopyHint(null), 1500);
  };

  if (accessEnded) return <AgentAccessEnded />;
  if (removed) return <AgentRemoved />;
  if (loading && !data) {
    return (
      <div className="mx-auto max-w-4xl p-6 text-sm text-[var(--on-surface-variant)]">
        <Loader2 className="inline-block mr-2 size-4 animate-spin" />
        Loading developer info…
      </div>
    );
  }
  if (error && !data) {
    return <div className="mx-auto max-w-4xl p-6 text-sm text-[var(--danger)]">{error}</div>;
  }
  if (!data) return null;
  const needsOwner = data.employee.owner_left === true;
  // An agent that is or was an owner or admin: the owner alone may use these controls.
  const locked = !canManageAgent(data.management);
  const personalNote = othersPersonalAgentNote({ ...data.employee, viewer_can_use: data.viewer_can_use });
  // Nobody but its owner makes a personal agent's keys, and an agent without an owner is taken over first.
  const offersKeys = !needsOwner && !personalNote;

  const tokenForConfig = newToken ?? '<bearer-token>';
  const channelTokenForConfig = newChannelToken ?? '<channel-token>';
  // The agent's runtime, as the MCP key's button reads it (lib/agent-key-wording.ts): a call over MCP. A heartbeat
  // window Deft claimed is Deft's own, and never makes this say the agent connected.
  const connectionLabel = data.employee.last_mcp_call_at
    ? `Last call ${new Date(data.employee.last_mcp_call_at).toLocaleString()}`
    : 'Never connected';
  const channelConnectionLabel = data.channel.connection?.last_seen_at
    ? `${data.channel.connection.status} - last seen ${new Date(data.channel.connection.last_seen_at).toLocaleString()}`
    : data.channel.token
      ? 'Token issued, not connected yet'
      : 'No channel token issued';
  const runtimeAttestation = data.channel.connection?.metadata?.runtime_attestation;
  const runtimeAttestationLabel = runtimeAttestation
    ? [
        runtimeAttestation.ready ? 'ready' : `failed${runtimeAttestation.error_code ? ` (${runtimeAttestation.error_code})` : ''}`,
        runtimeAttestation.hermes_version ? `Hermes ${runtimeAttestation.hermes_version}` : null,
        runtimeAttestation.configured_model ? `model ${runtimeAttestation.configured_model}` : null,
        runtimeAttestation.enabled_toolsets?.length ? `toolsets: ${runtimeAttestation.enabled_toolsets.join(', ')}` : null,
      ].filter(Boolean).join(' · ')
    : 'No runtime attestation received';

  const claudeDesktopConfig = JSON.stringify(
    {
      mcpServers: {
        deft: {
          url: data.mcp_endpoint_url,
          headers: {
            Authorization: `Bearer ${tokenForConfig}`,
          },
        },
      },
    },
    null,
    2,
  );
  const agentChannelQuickConfig = [
    `DEFT_CHANNEL_URL=${data.channel_endpoint_url}`,
    `DEFT_CHANNEL_TOKEN=${channelTokenForConfig}`,
    `DEFT_MCP_URL=${data.mcp_endpoint_url}`,
    `DEFT_MCP_TOKEN=${tokenForConfig}`,
    `DEFT_EMPLOYEE_SLUG=${data.employee.slug}`,
  ].join('\n');

  const ownAgent = ownAgentKind(data.employee.runtime_kind);
  // Show the optional check for Claude Code and Codex only if somebody started one.
  const showsCertification = !ownAgent || data.certification !== null || data.employee.certification_status === 'verified';
  const lastSeen = data.channel.connection?.last_seen_at;
  const agentName = data.employee.name || data.employee.slug;
  const confirmation = confirmKey ? newKeyConfirmation(confirmKey, agentName) : null;

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
    {confirmKey && confirmation && (
      <ConfirmDialog
        title={confirmation.title}
        message={confirmation.message}
        confirmLabel={confirmation.confirmLabel}
        danger
        returnFocusRef={keyInvoker}
        onCancel={() => setConfirmKey(null)}
        onConfirm={() => {
          const key = confirmKey;
          const invoker = keyInvoker.current;
          setConfirmKey(null);
          void makeKey(key).then((made) => setRefocus({ key, invoker, made }));
        }}
      />
    )}
    <div className="mx-auto max-w-4xl p-6">
      <div className="mb-4">
        <button
          type="button"
          onClick={() => router.push('/settings/agent-employees')}
          className="deft-btn deft-btn-ghost deft-btn-sm"
        >
          ← Back to agents
        </button>
        <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] mt-2 flex items-center gap-2">
          <Terminal className="size-5" /> Developer
        </h1>
        <p className="text-sm text-[var(--on-surface-variant)]">
          {ownAgent
            ? `How ${agentName} is doing, how to start it, and its keys. Treat its setup code and keys like a password.`
            : 'MCP credentials for connecting your agent runtime to Deft. Treat the bearer token like a password — it grants full read/write access via the MCP server.'}
        </p>
      </div>

      <AgentOwnerLeft agent={{ ...data.employee, name: agentName, management: data.management }} onChanged={load} className="mb-3" />
      {(locked || personalNote) && !needsOwner && (
        <div role="note" className="mb-3 rounded-xl border border-[var(--ghost-border)] px-3 py-2 text-xs">{locked ? OWNER_ONLY_AGENT_NOTE : personalNote}</div>
      )}
      {copyHint && (
        <div className="mb-3 rounded-[10px] bg-[var(--surface-container-high)] px-3 py-1.5 text-xs">{copyHint}</div>
      )}
      {certResult && (
        <div className="mb-3 rounded-[10px] bg-[var(--surface-container-high)] px-3 py-1.5 text-xs">{certResult}</div>
      )}
      {error && <div role="alert" ref={bringIntoView} className="mb-3 rounded-xl bg-[var(--danger-subtle)] px-3 py-2 text-xs text-[var(--on-surface)]">{error}</div>}

      {ownAgent && <AgentConnectionNote<DeveloperPayload> employeeId={employeeId} known={data} onRead={acceptStatus}
        onRemoved={showRemoved} onForbidden={endAccess} className="mb-4" />}
      {!ownAgent && <div className={`mb-4 rounded-xl px-3 py-2 text-xs text-[var(--on-surface)] ${data.channel.recovery.state === 'ready' ? 'bg-[var(--status-done-bg)]' : 'bg-[var(--status-review-bg)]'}`}>
        <div className="font-medium">{data.channel.recovery.title}</div>
        <div className="mt-0.5 text-[var(--on-surface-variant)]">{data.channel.recovery.detail}</div>
        {offersKeys && data.channel.recovery.action === 'regenerate_channel_token' && (
          <button type="button" onClick={(event) => askForKey('channel', event.currentTarget)} disabled={locked || regeneratingChannel} className="deft-btn deft-btn-secondary deft-btn-sm mt-2">Generate token</button>
        )}
        {offersKeys && data.channel.recovery.action === 'send_channel_test' && (
          <button type="button" onClick={startChannelTest} disabled={locked} className="deft-btn deft-btn-secondary deft-btn-sm mt-2">Send test event</button>
        )}
      </div>}

      {offersKeys && ownAgent && (
        <section className="deft-soft-card mb-6 p-5">
          <h2 className="deft-section-title mb-4 text-[var(--on-surface)] [overflow-wrap:anywhere]">Start {agentName} on your computer</h2>
          <AgentBridgeSetup
            agent={{ kind: ownAgent, name: agentName, slug: data.employee.slug, mcpUrl: data.mcp_endpoint_url, channelUrl: data.channel_endpoint_url }}
            keys={newToken && newChannelToken ? { mcp: newToken, channel: newChannelToken } : null}
            copyRef={setupCopyButton}
            makeCode={(
              <>
                <button
                  type="button"
                  ref={setupCodeButton}
                  onClick={(event) => askForKey('setup', event.currentTarget)}
                  disabled={locked || regenerating || regeneratingChannel}
                  className="deft-btn deft-btn-secondary"
                >
                  {regenerating || regeneratingChannel ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                  {newKeyLabel('setup', data, issued.size > 0)}
                </button>
                <span className="text-xs text-[var(--on-surface-variant)]">A new code stops the old one at once.</span>
              </>
            )}
          />
        </section>
      )}

      {!needsOwner && data.employee.can_have_schedules !== false && <div className="mb-6"><AgentSchedules agentId={employeeId} /></div>}

      <section className="space-y-3">
        <Field
          label="Employee slug"
          value={data.employee.slug}
          onCopy={() => copy('slug', data.employee.slug)}
        />
        {ownAgent ? (
          <Field label="Last seen" value={lastSeen ? new Date(lastSeen).toLocaleString() : 'Not started yet'} />
        ) : (
          <Field
            label="Last runtime signal"
            value={connectionLabel}
          />
        )}
        <Field
          label={ownAgent ? 'Program' : 'Runtime'}
          value={ownAgent ? runtimeLabel(ownAgent) : `${runtimeLabel(data.employee.runtime_kind)} / ${data.employee.wake_mode ?? 'manual'}`}
        />
        {!ownAgent && (
          <>
            <Field
              label="Runtime attestation"
              value={runtimeAttestationLabel}
            />
            <Field
              label="Adapter restart proof"
              value={`${data.channel.connection?.metadata?.restart_count ?? 0} reconnect${(data.channel.connection?.metadata?.restart_count ?? 0) === 1 ? '' : 's'} recorded`}
            />
          </>
        )}
        <Field
          label="Job title"
          value={data.employee.job_title ?? '(not set)'}
        />
        {showsCertification && (
          <Field
            label="Certification"
            value={`${data.employee.certification_status ?? 'token_issued'}${data.employee.last_verified_at ? ` at ${new Date(data.employee.last_verified_at).toLocaleString()}` : ''}`}
          />
        )}
        <Field
          label="MCP endpoint URL"
          value={data.mcp_endpoint_url}
          onCopy={() => copy('URL', data.mcp_endpoint_url)}
          mono
        />
        <Field
          label="Bearer token"
          value={newToken ?? (data.mcp_token_masked ?? '(no token yet)')}
          mono
          trailing={offersKeys && (
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                ref={mcpKeyButton}
                onClick={(event) => askForKey('mcp', event.currentTarget)}
                disabled={locked || regenerating}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                {regenerating ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                {newKeyLabel('mcp', data, issued.has('mcp'))}
              </button>
              {newToken && (
                <button
                  type="button"
                  ref={mcpCopyButton}
                  onClick={() => copy('token', newToken)}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  <Copy className="size-3" /> Copy
                </button>
              )}
            </div>
          )}
        />
        {newTokenId && <Field label="MCP credential ID (not its secret)" value={newTokenId} onCopy={() => copy('credential ID', newTokenId)} mono />}
        {data.document_access && (() => {
          const saved: DocumentAccess = { read: data.document_access.read, write: data.document_access.write };
          const shown = documentDraft ?? saved;
          const savedRecords = data.change_app_records === true;
          const shownRecords = recordsDraft ?? savedRecords;
          // A member's own Claude or Codex works with no app.
          const offersRecords = data.change_app_records !== undefined && data.employee.can_have_schedules !== false;
          const changed = shown.read !== saved.read || shown.write !== saved.write || shownRecords !== savedRecords;
          const disabled = locked || personalNote !== null || documentBusy || !data.document_access.token;
          return (
            <fieldset className="rounded-xl border border-[var(--ghost-border)] px-3 py-2">
              <legend className="px-1 text-xs font-medium">{offersRecords ? 'Documents and apps' : 'Workspace documents'}</legend>
              {(['read', 'write'] as const).map((box) => (
                <label key={box} className="deft-control deft-control-sm flex items-center gap-2 py-1 text-sm">
                  <input
                    type="checkbox"
                    checked={shown[box]}
                    disabled={disabled || (needsOwner && !saved[box])}
                    onChange={(e) => setDocumentDraft(toggleDocumentAccess(shown, box, e.target.checked))}
                  />
                  {DOCUMENT_ACCESS_LABELS[box]}
                </label>
              ))}
              {offersRecords && (
                <>
                  <label className="deft-control deft-control-sm flex items-center gap-2 py-1 text-sm">
                    <input
                      type="checkbox"
                      checked={shownRecords}
                      disabled={disabled || (needsOwner && !savedRecords)}
                      onChange={(e) => setRecordsDraft(e.target.checked)}
                      aria-describedby="agent-change-records-note"
                    />
                    {CHANGE_RECORDS_LABEL}
                  </label>
                  <p id="agent-change-records-note" className="text-xs text-[var(--on-surface-variant)]">{CHANGE_RECORDS_NOTE}</p>
                </>
              )}
              {!personalNote && (
                <div className="mt-1 flex flex-col items-start gap-2 sm:flex-row sm:items-center">
                  <button
                    type="button"
                    onClick={() => { void saveDocumentAccess(); }}
                    disabled={disabled || !changed}
                    className="deft-btn deft-btn-secondary deft-btn-sm shrink-0"
                  >
                    {documentBusy ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                    Save access
                  </button>
                  <span className="text-xs text-[var(--on-surface-variant)]">
                    {data.document_access.token
                      ? 'Applies to the current token right away. A new token keeps every right the agent has. It still sees only documents its own account can open.'
                      : needsOwner ? 'Take over the agent before making a new key.' : 'Generate a token first.'}
                  </span>
                </div>
              )}
            </fieldset>
          );
        })()}
        <Field
          label="Channel endpoint URL"
          value={data.channel_endpoint_url}
          onCopy={() => copy('channel URL', data.channel_endpoint_url)}
          mono
        />
        <Field
          label="Channel token"
          value={newChannelToken ?? (data.channel_token_masked ?? '(no channel token yet)')}
          mono
          trailing={offersKeys && (
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                ref={channelKeyButton}
                onClick={(event) => askForKey('channel', event.currentTarget)}
                disabled={locked || regeneratingChannel}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                {regeneratingChannel ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                {newKeyLabel('channel', data, issued.has('channel'))}
              </button>
              {newChannelToken && (
                <button
                  type="button"
                  ref={channelCopyButton}
                  onClick={() => copy('channel token', newChannelToken)}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  <Copy className="size-3" /> Copy
                </button>
              )}
            </div>
          )}
        />
        {data.channel.queue && (!ownAgent || data.viewer_can_use !== false) && <Field
          label={ownAgent ? 'Questions' : 'Channel transport'}
          value={ownAgent ? `${data.channel.queue.pending} waiting, ${data.channel.queue.failed} failed`
            : `${channelConnectionLabel} - pending ${data.channel.queue.pending} - failed ${data.channel.queue.failed}`}
        />}
        {data.channel.metrics && (!ownAgent || data.viewer_can_use !== false) && <Field
          label="Channel latency"
          value={`${data.channel.metrics.sample_count} samples - deliver ${formatMs(data.channel.metrics.delivery.p50_ms)}/${formatMs(data.channel.metrics.delivery.p95_ms)} p50/p95 - complete ${formatMs(data.channel.metrics.completion.p50_ms)}/${formatMs(data.channel.metrics.completion.p95_ms)}`}
        />}
        {offersKeys && !ownAgent && (
          <div className="grid grid-cols-12 gap-2 items-center">
            <div className="col-span-3 text-xs text-[var(--on-surface-variant)]">Channel test</div>
            <div className="col-span-9">
              <button
                type="button"
                onClick={startChannelTest}
                disabled={locked || channelTestBusy}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                {channelTestBusy ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                Send test event
              </button>
            </div>
          </div>
        )}
      </section>

      {data.onboarding_preflight && (
        <section className="mt-6">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-[var(--on-surface-variant)]">
              Onboarding readiness
            </div>
            <div className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${data.onboarding_preflight.ready ? 'bg-[var(--status-done-bg)] text-[var(--status-done-fg)]' : 'bg-[var(--status-review-bg)] text-[var(--status-review-fg)]'}`}>
              {data.onboarding_preflight.ready ? 'Ready to certify' : 'Needs repair'}
            </div>
          </div>
          <div className="space-y-2 rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3">
            {data.onboarding_preflight.checks.map((check) => (
              <div key={check.key} className="flex items-start gap-2 text-xs">
                <span className={`mt-0.5 font-semibold ${check.status === 'pass' ? 'text-[var(--status-done-fg)]' : check.status === 'fail' ? 'text-[var(--danger)]' : 'text-[var(--status-review-fg)]'}`}>
                  {check.status === 'pass' ? 'PASS' : check.status === 'fail' ? 'FIX' : 'REVIEW'}
                </span>
                <div>
                  <div>{check.detail}</div>
                  {check.repair && <div className="mt-0.5 text-[var(--on-surface-variant)]">{check.repair}</div>}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {showsCertification && <section className="mt-6">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-medium text-[var(--on-surface-variant)]">
            Certification
          </div>
          {offersKeys && (
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => certificationAction('start')}
                disabled={locked || certBusy}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                {certBusy ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                Start
              </button>
              <button
                type="button"
                onClick={() => certificationAction('check')}
                disabled={locked || certBusy}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                <Check className="size-3" />
                Check
              </button>
              <button
                type="button"
                onClick={() => certificationAction('reset')}
                disabled={locked || certBusy}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                <RotateCcw className="size-3" />
                Reset
              </button>
            </div>
          )}
        </div>
        {data.certification ? (
          <>
            <Field label="Challenge status" value={data.certification.status} />
            {data.certification.failure_reason && (
              <Field label="Current blocker" value={data.certification.failure_reason} />
            )}
            <Field label="Nonce" value={data.certification.nonce} onCopy={() => copy('nonce', data.certification?.nonce)} mono />
            {data.certification.stages && data.certification.stages.length > 0 && (
              <StageList stages={data.certification.stages} />
            )}
            <CodeBlock value={data.certification.instructions} onCopy={() => copy('instructions', data.certification?.instructions)} />
          </>
        ) : (
          <div className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-3 py-2 text-xs text-[var(--on-surface-variant)]">
            No challenge started yet.
          </div>
        )}
      </section>}

      <section className="mt-6">
        {!ownAgent && <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">
          Runtime setup
        </div>}
        {!ownAgent && <div className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-3 py-2">
          <div className="text-xs font-medium">
            {data.runtime_setup.runtime_kind}
            {data.runtime_setup.tool_server_name ? ` / ${data.runtime_setup.tool_server_name}` : ''}
          </div>
          <div className="mt-1 text-[11px] text-[var(--on-surface-variant)]">
            Tool names: {data.runtime_setup.tool_call_names.join(', ')}
          </div>
          <div className="mt-1 text-[11px] text-[var(--on-surface-variant)]">
            Agent Channel: {data.runtime_setup.channel_protocol_version}
          </div>
          {data.runtime_setup.integration_version && (
            <div className="mt-1 text-[11px] text-[var(--on-surface-variant)]">
              Hermes integration version: {data.runtime_setup.integration_version}
            </div>
          )}
          {data.runtime_setup.integration_bundle_detail && (
            <p role="status" className="mt-2 text-xs text-[var(--on-surface-variant)]">
              {data.runtime_setup.integration_bundle_detail}
            </p>
          )}
          <ol className="mt-3 list-decimal space-y-1 pl-4 text-xs">
            {data.runtime_setup.setup_steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>}
        {data.runtime_setup.config_snippet && (
          <div className="mt-3">
            <div className="mb-1 text-xs text-[var(--on-surface-variant)]">Runtime config snippet</div>
            <CodeBlock value={data.runtime_setup.config_snippet} onCopy={() => copy('runtime config', data.runtime_setup.config_snippet)} />
          </div>
        )}
        {data.runtime_setup.commands.length > 0 && (
          <div className="mt-3 space-y-3">
            {data.runtime_setup.commands.map((cmd) => (
              <div key={cmd.label}>
                <div className="mb-1 text-xs font-medium">{cmd.label}</div>
                <div className="mb-1 text-[11px] text-[var(--on-surface-variant)]">{cmd.description}</div>
                <CodeBlock value={cmd.command} onCopy={() => copy(cmd.label, cmd.command)} />
              </div>
            ))}
          </div>
        )}
        {showsCertification && data.runtime_setup.certification_prompt && (
          <div className="mt-3">
            <div className="mb-1 text-xs text-[var(--on-surface-variant)]">Certification prompt</div>
            <p className="mb-1 text-[11px] text-[var(--on-surface-variant)]">
              Deft sends this prompt through Agent Channel during certification. Paste it manually only when diagnosing the model loop.
            </p>
            <CodeBlock
              value={data.runtime_setup.certification_prompt}
              onCopy={() => copy('certification prompt', data.runtime_setup.certification_prompt)}
            />
          </div>
        )}
        {data.runtime_setup.bridge_script && (
          <div className="mt-3 rounded-xl bg-[var(--status-review-bg)] p-3 text-[var(--on-surface)]">
            <div className="mb-1 text-xs font-medium">Legacy Hermes MCP stdio shim</div>
            <p className="mb-2 text-[11px] text-[var(--on-surface-variant)]">
              Use this only with the matched legacy Agent Channel rollback. Stop and disable the native deft-platform adapter first; never run both delivery adapters for one employee.
            </p>
            <CodeBlock value={data.runtime_setup.bridge_script} onCopy={() => copy('legacy Hermes MCP shim', data.runtime_setup.bridge_script)} />
          </div>
        )}
        {data.runtime_setup.troubleshooting.length > 0 && (
          <div className="mt-3 rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-3 py-2">
            <div className="mb-1 text-xs font-medium">{ownAgent ? 'If something goes wrong' : 'Troubleshooting'}</div>
            <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--on-surface-variant)]">
              {data.runtime_setup.troubleshooting.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section className="mt-6">
        <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">
          Claude Desktop / Claude Code config
        </div>
        <CodeBlock value={claudeDesktopConfig} onCopy={() => copy('config', claudeDesktopConfig)} />
        <p className="mt-1 text-[11px] text-[var(--on-surface-variant)]">
          Drop this snippet into your MCP client config and restart the client.
          See the Deft docs for runtime-specific setup.
        </p>
      </section>

      <section className="mt-6">
        <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">
          Agent Channel quick config
        </div>
        <CodeBlock
          value={agentChannelQuickConfig}
          onCopy={() => copy('channel env', agentChannelQuickConfig)}
        />
        <p className="mt-1 text-[11px] text-[var(--on-surface-variant)]">
          MCP is the tool surface. Agent Channel is the live inbox for DMs,
          mentions, task assignments, task comments, and task status changes.
          {!ownAgent && ' For Hermes, the bundled native deft-platform adapter owns Agent Channel delivery and direct HTTP MCP; no sidecar bridge or Hermes API credential is required.'}
        </p>
      </section>

      <section className="mt-6 grid gap-4 md:grid-cols-2">
        <div className="md:col-span-2">
          <LogPanel
            title="Agent activity"
            empty="No employee activity recorded yet."
            rows={data.diagnostics.activity.map((row) => ({
              id: row.id,
              main: `${row.status.replaceAll('_', ' ')} · ${row.label}${row.subject ? `: ${row.subject}` : ''}`,
              sub: `${new Date(row.occurred_at).toLocaleString()}${row.error_code ? ` · ${row.error_code}` : ''}${row.detail ? ` · ${row.detail}` : ''}${row.error ? ` · ${row.error}` : ''}${row.details_hidden ? ` · ${HIDDEN_DETAILS_TEXT}` : ''}`,
            }))}
          />
        </div>
        <LogPanel
          title="Recent MCP calls"
          empty="No MCP calls recorded yet."
          rows={data.diagnostics.recent_mcp_calls.map((call) => ({
            id: call.id,
            main: `${call.success ? 'OK' : 'ERR'} ${call.tool_name}`,
            sub: `${new Date(call.created_at).toLocaleString()}${call.error ? ` - ${call.error}` : call.has_error ? ` - error. ${HIDDEN_DETAILS_TEXT}` : ''}`,
          }))}
        />
        <LogPanel
          title="Cooperative log"
          empty="No cooperative records yet."
          rows={data.diagnostics.recent_cooperative_log.map((row) => ({
            id: row.id,
            main: row.kind,
            sub: `${new Date(row.created_at).toLocaleString()}${row.status ? ` - ${row.status}` : ''} - ${row.summary ?? HIDDEN_DETAILS_TEXT}`,
          }))}
        />
        <LogPanel
          title="Channel events"
          empty="No channel events delivered yet."
          rows={data.diagnostics.recent_channel_events.map((row) => ({
            id: row.id,
            main: `${row.status}${row.work_outcome ? ` / ${row.work_outcome}` : ''} ${row.kind}`,
            sub: `${new Date(row.created_at).toLocaleString()} - delivery count ${row.delivery_count}${row.outcome_detail ? ` - ${row.outcome_detail}` : ''}${row.error ? ` - ${row.error}` : ''}${row.details_hidden ? ` - ${HIDDEN_DETAILS_TEXT}` : ''}`,
            actions: offersKeys && (row.status === 'failed' || row.status === 'cancelled') ? (
              <button type="button" onClick={() => controlDelivery(row.id, 'retry')} disabled={locked || queueBusy === row.id} className="deft-btn deft-btn-secondary deft-btn-sm">
                <RotateCcw className="size-3" /> Retry
              </button>
            ) : ['pending', 'delivered', 'acknowledged', 'running', 'approval_pending'].includes(row.status) ? (
              <button type="button" onClick={() => controlDelivery(row.id, 'cancel')} disabled={locked || queueBusy === row.id} className="deft-btn deft-btn-secondary deft-btn-sm">
                <X className="size-3" /> Cancel
              </button>
            ) : undefined,
          }))}
        />
      </section>
    </div>
    </div>
  );
}

function StageList({
  stages,
}: {
  stages: Array<{ key: string; label: string; status: 'pass' | 'pending'; detail: string }>;
}) {
  return (
    <div className="my-3 rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)]">
      {stages.map((stage) => (
        <div key={stage.key} className="grid grid-cols-12 gap-2 border-b border-[var(--ghost-border)] px-3 py-2 text-xs last:border-b-0">
          <div className="col-span-3 font-medium">{stage.label}</div>
          <div className={`col-span-2 ${stage.status === 'pass' ? 'text-[var(--status-done-fg)]' : 'text-[var(--status-review-fg)]'}`}>
            {stage.status === 'pass' ? 'Pass' : 'Pending'}
          </div>
          <div className="col-span-7 text-[var(--on-surface-variant)]">{stage.detail}</div>
        </div>
      ))}
    </div>
  );
}

function Field({
  label,
  value,
  onCopy,
  mono,
  trailing,
}: {
  label: string;
  value: string;
  onCopy?: () => void;
  mono?: boolean;
  trailing?: React.ReactNode;
}) {
  const valueClass = trailing ? 'sm:col-span-6' : onCopy ? 'sm:col-span-8' : 'sm:col-span-9';
  return (
    <div className="flex flex-wrap items-center gap-2 sm:grid sm:grid-cols-12">
      <div className="w-full text-xs text-[var(--on-surface-variant)] sm:col-span-3">{label}</div>
      <div className={`${valueClass} min-w-0 flex-1 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-2 py-1.5 text-xs ${mono ? 'font-mono' : ''} truncate`}>
        {value}
      </div>
      {trailing
        ? <div className="w-full sm:col-span-3 sm:w-auto">{trailing}</div>
        : onCopy ? (
          <div className="sm:col-span-1">
            <button
              type="button"
              onClick={onCopy}
              className="deft-icon-button"
              aria-label={`Copy ${label}`}
            >
              <Copy className="size-3" />
            </button>
          </div>
        ) : null}
    </div>
  );
}

function LogPanel({
  title,
  empty,
  rows,
}: {
  title: string;
  empty: string;
  rows: Array<{ id: string; main: string; sub: string; actions?: React.ReactNode }>;
}) {
  return (
    <div>
      <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">{title}</div>
      <div className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)]">
        {rows.length === 0 ? (
          <div className="px-3 py-2 text-xs text-[var(--on-surface-variant)]">{empty}</div>
        ) : rows.map((row) => (
          <div key={row.id} className="flex items-center justify-between gap-3 border-b border-[var(--ghost-border)] px-3 py-2 last:border-b-0">
            <div className="min-w-0">
              <div className="text-xs font-medium">{row.main}</div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--on-surface-variant)]">{row.sub}</div>
            </div>
            {row.actions}
          </div>
        ))}
      </div>
    </div>
  );
}

function CodeBlock({ value, onCopy }: { value: string; onCopy?: () => void }) {
  return (
    <div className={`relative min-h-[60px] rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3 font-mono text-[11px] overflow-x-auto ${onCopy ? 'pr-14' : ''}`}>
      <pre className="whitespace-pre-wrap break-all">{value}</pre>
      {onCopy && (
        <button
          type="button"
          onClick={onCopy}
          className="deft-icon-button absolute top-2 right-2"
          aria-label="Copy"
        >
          <Copy className="size-3" />
        </button>
      )}
    </div>
  );
}

function formatMs(value: number | null) {
  if (value === null) return '--';
  if (value < 1_000) return `${value}ms`;
  return `${(value / 1_000).toFixed(1)}s`;
}
