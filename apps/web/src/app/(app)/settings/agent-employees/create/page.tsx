'use client';

import { useState, useEffect, useId, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { AGENT_RUNTIMES, type AgentRuntimeId, getRuntimeById } from '@/lib/agent-runtime-catalog';
import { ownAgentAnswersOnly, ownAgentKind, setupCodeNote } from '@/lib/agent-bridge-setup';
import {
  CHANGE_RECORDS_LABEL, CHANGE_RECORDS_NOTE, CHANGE_RECORDS_SCOPE, DOCUMENT_ACCESS_LABELS, DOCUMENT_COMMENT_NOTE, documentAccessScopes, NO_DOCUMENT_ACCESS, toggleDocumentAccess, type DocumentAccess,
} from '@/lib/agent-document-access';
import { accessCreateFields, fetchChannelChoices, type ChannelChoice } from '@/lib/agent-posting-only';
import { AgentBridgeSetup } from '@/components/agent-bridge-setup';
import { AgentAccessEnded, AgentConnectionNote } from '@/components/agent-connection-note';
import { AgentRemoved } from '@/components/agent-removed';
import { PostingChannelList } from '@/components/agent-employee-access-form';
import { AppDialog } from '@/components/overlay-primitives';
import { PersonAvatar } from '@/components/person-avatar';
import { ArrowLeft, ArrowRight, Check, ChevronDown, X, Copy, Bot } from 'lucide-react';

const ROLES = [
  { value: 'project_manager', label: 'Project Manager' },
  { value: 'engineering_lead', label: 'Engineering Lead' },
  { value: 'executive_assistant', label: 'Executive Assistant' },
  { value: 'product_designer', label: 'Product Designer' },
  { value: 'qa_engineer', label: 'QA Engineer' },
  { value: 'customer_success', label: 'Customer Success' },
  { value: 'community_manager', label: 'Community Manager' },
  { value: 'cfo', label: 'CFO' },
  { value: 'superintendent', label: 'Superintendent' },
  { value: 'custom', label: 'Custom' },
];

const TRUST_LEVELS = [
  {
    value: 'conservative',
    label: 'Conservative',
    desc: 'Its chat messages post without approval. Most other actions require approval first.',
  },
  {
    value: 'standard',
    label: 'Standard',
    desc: 'Its chat messages and low-risk actions run without approval; higher-risk actions require approval.',
  },
  {
    value: 'autonomous',
    label: 'Autonomous',
    desc: 'Most actions auto-execute. Only destructive actions need approval.',
  },
];

type Template = {
  id: string;
  /** Saved in this workspace, not built in. */
  saved: boolean;
  /** Only for owners and admins, and only of a saved one. */
  trust_level?: string;
  role: string;
  name: string;
  system_prompt: string;
  expertise_description: string;
  heartbeat_config?: string;
};

export default function CreateAgentEmployeePage() {
  const { user } = useAuth();
  return user?.role === 'owner' || user?.role === 'admin' ? <CreateAgentForm /> : <WhomToAsk />;
}

/** In place of the form for someone Deft would refuse at the end of it. */
function WhomToAsk() {
  const [names, setNames] = useState<string[] | null>(null);
  useEffect(() => {
    api.get('/api/members').then(async (res) => {
      const people = (res.ok ? await res.json() : []) as Array<{ name: string; kind: string; role: string }>;
      setNames(people.filter((person) => person.kind === 'human' && (person.role === 'owner' || person.role === 'admin'))
        .sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner'))
        .slice(0, 3).map((person) => person.name));
    }).catch(() => setNames([]));
  }, []);
  if (names === null) return null;
  const ask = names.length > 0 ? new Intl.ListFormat('en', { type: 'disjunction' }).format(names) : 'one of them';
  return (
    <div className="p-6 max-w-[520px]">
      <h1 className="deft-page-title text-[var(--on-surface)] mb-2">Connect an agent</h1>
      <p role="status" className="deft-soft-card p-5 text-[13px] text-[var(--on-surface)]">
        Only owners and admins can connect an agent. Ask {ask}.
      </p>
    </div>
  );
}

function CreateAgentForm() {
  const router = useRouter();
  const { refreshOrgMembers } = useChatContext();

  // Single-step BYOA wizard. We collect identity + trust level on one page,
  // POST to /api/agent-employees, then surface the API key + endpoint URL.
  const [templates, setTemplates] = useState<Template[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // Identity
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<AgentRuntimeId>('claude_code');
  const [advancedRuntimesOpen, setAdvancedRuntimesOpen] = useState(false);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  // Chosen by hand: another program does not undo it.
  const [roleByHand, setRoleByHand] = useState(false);
  const [jobTitle, setJobTitle] = useState('');
  const [wakeMode, setWakeMode] = useState<'manual' | 'polling' | 'webhook' | 'external_chat'>('polling');
  const fieldId = useId();
  const [expertiseDescription, setExpertiseDescription] = useState('');
  const [connectionNotes, setConnectionNotes] = useState('');

  // Trust + cap
  const [trustLevel, setTrustLevel] = useState('conservative');
  const [maxDailyActions, setMaxDailyActions] = useState(50);
  // Workspace documents (VID-Q5): off unless chosen; edit implies read.
  const [documentAccess, setDocumentAccess] = useState<DocumentAccess>(NO_DOCUMENT_ACCESS);
  const [changeRecords, setChangeRecords] = useState(false);
  // "Post messages only" (167 HOOKS H2): off unless chosen.
  const [postOnly, setPostOnly] = useState(false);
  const [postChannels, setPostChannels] = useState<ChannelChoice[] | null>(null);
  const [postSelected, setPostSelected] = useState<Set<string>>(new Set());
  const [postChannelsError, setPostChannelsError] = useState<string | null>(null);

  // Success modal
  const [mcpModal, setMcpModal] = useState<{ apiKey: string; channelKey: string | null; employeeId: string; name: string; slug: string; mcpUrl: string; channelUrl: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedChannelKey, setCopiedChannelKey] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedChannelUrl, setCopiedChannelUrl] = useState(false);
  const [copiedConfig, setCopiedConfig] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [accessEnded, setAccessEnded] = useState(false);
  const endAccess = useCallback(() => {
    setMcpModal(null);
    setAccessEnded(true);
  }, []);
  const showRemoved = useCallback(() => {
    setMcpModal(null);
    setRemoved(true);
  }, []);

  useEffect(() => {
    const runtime = getRuntimeById(selectedRuntimeId);
    setName((current) => current || runtime.defaultName);
    setRole((current) => current || runtime.defaultRole);
    setJobTitle((current) => current || runtime.defaultJobTitle);
    setWakeMode(runtime.defaultWakeMode);
    setExpertiseDescription((current) => current || runtime.defaultExpertise);
  }, [selectedRuntimeId]);

  useEffect(() => {
    api.get('/api/agent-employees/templates').then(async (res) => {
      if (res.ok) {
        setTemplates(await res.json());
      }
    });
  }, []);

  const savedTemplates = templates.filter((template) => template.saved);
  // What the runtime and the chosen template fill in. The template's own words win over the runtime's, whichever came first.
  const fillIn = (runtime: ReturnType<typeof getRuntimeById>, template: Template | undefined) => {
    setRole(template?.role ?? runtime.defaultRole);
    setExpertiseDescription(template?.expertise_description ?? runtime.defaultExpertise);
  };
  const chooseTemplate = (id: string) => {
    const template = savedTemplates.find((saved) => saved.id === id);
    setTemplateId(id);
    setRoleByHand(false);
    fillIn(getRuntimeById(selectedRuntimeId), template);
    setTrustLevel(template?.trust_level ?? 'conservative');
  };
  const chooseRuntime = (runtime: ReturnType<typeof getRuntimeById>) => {
    setSelectedRuntimeId(runtime.id);
    setName(runtime.defaultName);
    setJobTitle(runtime.defaultJobTitle);
    setWakeMode(runtime.defaultWakeMode);
    if (!roleByHand) return fillIn(runtime, savedTemplates.find((saved) => saved.id === templateId));
    // Only the words of the program before give way.
    const before = getRuntimeById(selectedRuntimeId).defaultExpertise;
    setExpertiseDescription((current) => (current === before ? runtime.defaultExpertise : current));
  };

  const handleRoleChange = (newRole: string) => {
    setRole(newRole);
    setRoleByHand(true);
    const template = templates.find((t) => t.role === newRole);
    if (template) {
      setExpertiseDescription(template.expertise_description || '');
    } else if (newRole === 'custom') {
      setExpertiseDescription('');
    }
  };

  const selectedRuntime = getRuntimeById(selectedRuntimeId);
  const primaryRuntimes = AGENT_RUNTIMES.filter((runtime) => !runtime.advanced);
  const advancedRuntimes = AGENT_RUNTIMES.filter((runtime) => runtime.advanced);
  const showAdvancedRuntimes = advancedRuntimesOpen || Boolean(selectedRuntime.advanced);
  const canSubmit = name.trim().length > 0 && role.length > 0;

  useEffect(() => {
    if (!postOnly || postChannels !== null) return;
    let cancelled = false;
    fetchChannelChoices((path) => api.fetch(path)).then((choices) => {
      if (!cancelled) { setPostChannels(choices); setPostChannelsError(null); }
    }).catch((e: unknown) => {
      if (!cancelled) { setPostChannels([]); setPostChannelsError((e as Error).message); }
    });
    return () => { cancelled = true; };
  }, [postOnly, postChannels]);

  const togglePostChannel = (id: string) => setPostSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const handleSubmit = async () => {
    setError('');
    setSubmitting(true);
    try {
      const res = await api.post('/api/agent-employees', {
        name: name.trim(),
        role,
        runtime_kind: selectedRuntimeId,
        job_title: jobTitle.trim() || undefined,
        wake_mode: wakeMode,
        // BYOA agents own their full system prompt in their own runtime;
        // Deft only needs a placeholder for surfaces that show "what does
        // this agent do".
        system_prompt: `${name.trim()} connects to Deft via MCP.`,
        expertise_description: expertiseDescription.trim() || undefined,
        connection_notes: connectionNotes.trim() || undefined,
        trust_level: trustLevel,
        max_daily_actions: maxDailyActions,
        access_preset: 'private',
        mcp_resource_scopes: [...documentAccessScopes(documentAccess), ...(changeRecords ? [CHANGE_RECORDS_SCOPE] : [])],
        ...accessCreateFields(postOnly, [...postSelected]),
        byoa_model_info: JSON.stringify({
          runtime: selectedRuntimeId,
          runtime_name: getRuntimeById(selectedRuntimeId).name,
          owns_identity: getRuntimeById(selectedRuntimeId).ownsIdentity,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to create agent employee');
      }

      refreshOrgMembers?.();
      const data = await res.json();

      if (data.api_key) {
        setMcpModal({
          apiKey: data.api_key,
          channelKey: data.channel_key ?? null,
          employeeId: data.employee.id,
          name: data.employee.name,
          slug: data.employee.slug,
          mcpUrl: data.canonical_mcp_url || data.mcp_endpoint_url || '<deft-api-url>/api/mcp/v1',
          channelUrl: data.channel_endpoint_url || '<deft-api-url>/api/agent-channel/v1',
        });
      } else {
        // Fallback — shouldn't happen now that every employee is BYOA.
        router.push('/settings/agent-employees');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create agent employee');
    } finally {
      setSubmitting(false);
    }
  };

  if (accessEnded) return <AgentAccessEnded />;
  if (removed) return <AgentRemoved />;

  const closeConnected = () => {
    if (!mcpModal) return;
    setMcpModal(null);
    router.push(`/settings/agent-employees/${mcpModal.employeeId}/developer`);
  };

  const handleCopyMcpKey = async () => {
    if (mcpModal) {
      if (!(await copyOrShow(mcpModal.apiKey))) return;
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    }
  };

  const handleCopyMcpUrl = async () => {
    if (!mcpModal) return;
    if (!(await copyOrShow(mcpModal.mcpUrl))) return;
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  const handleCopyChannelKey = async () => {
    if (mcpModal?.channelKey) {
      if (!(await copyOrShow(mcpModal.channelKey))) return;
      setCopiedChannelKey(true);
      setTimeout(() => setCopiedChannelKey(false), 2000);
    }
  };

  const handleCopyChannelUrl = async () => {
    if (!mcpModal) return;
    if (!(await copyOrShow(mcpModal.channelUrl))) return;
    setCopiedChannelUrl(true);
    setTimeout(() => setCopiedChannelUrl(false), 2000);
  };

  const mcpConfig = mcpModal
    ? JSON.stringify(
        {
          mcpServers: {
            deft: {
              url: mcpModal.mcpUrl,
              headers: {
                Authorization: `Bearer ${mcpModal.apiKey}`,
              },
            },
          },
        },
        null,
        2,
      )
    : '';

  const channelEnv = mcpModal
    ? [
        `DEFT_CHANNEL_URL=${mcpModal.channelUrl}`,
        `DEFT_CHANNEL_TOKEN=${mcpModal.channelKey ?? '<channel-token>'}`,
        `DEFT_MCP_URL=${mcpModal.mcpUrl}`,
        `DEFT_MCP_TOKEN=${mcpModal.apiKey}`,
      ].join('\n')
    : '';

  // @claude and @codex are started with one command and a setup code; the separate keys below it are for anything else.
  const ownAgent = ownAgentKind(selectedRuntimeId);

  const handleCopyMcpConfig = async () => {
    if (!mcpConfig) return;
    if (!(await copyOrShow(mcpConfig))) return;
    setCopiedConfig(true);
    setTimeout(() => setCopiedConfig(false), 2000);
  };

  const handleCopyChannelEnv = async () => {
    if (!channelEnv) return;
    if (!(await copyOrShow(channelEnv))) return;
    setCopiedConfig(true);
    setTimeout(() => setCopiedConfig(false), 2000);
  };


  return (
    <div className="h-full overflow-y-auto">
    <div className="p-6 max-w-[520px]">
      {/* Header */}
      <button
        onClick={() => router.push('/settings/agent-employees')}
        className="deft-btn deft-btn-ghost deft-btn-sm mb-4"
      >
        <ArrowLeft size={13} />
        Back to Agent employees
      </button>

      <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] mb-2">
        Connect an agent
      </h1>
      <p className="text-[12px] mb-6" style={{ color: 'var(--on-surface-variant)' }}>
        Put Claude, Codex, or a team agent on call in Deft. Each agent runs on your own runtime and replies as itself.
      </p>

      {error && (
        <div role="alert" className="mb-4 rounded-xl bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)]">
          {error}
        </div>
      )}

      {savedTemplates.length > 0 && (
        <div className="deft-soft-card p-5 mb-4">
          <label htmlFor={`${fieldId}-template`} className="deft-section-title mb-1 block text-[var(--on-surface)]">Saved template</label>
          <p id={`${fieldId}-template-note`} className="mb-3 text-[11px] text-[var(--on-surface-variant)]">
            Fills in the role, the expertise and the trust level. You can still change them below.
          </p>
          <select
            id={`${fieldId}-template`}
            aria-describedby={`${fieldId}-template-note`}
            value={templateId}
            onChange={(e) => chooseTemplate(e.target.value)}
            className="deft-input w-full"
          >
            <option value="">No template</option>
            {savedTemplates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </select>
        </div>
      )}

      {/* Runtime */}
      <div className="deft-soft-card p-5 mb-4">
        <h3 className="deft-section-title mb-4 text-[var(--on-surface)]">
          Runtime
        </h3>
        <div className="grid grid-cols-1 gap-2">
          {primaryRuntimes.map((runtime) => {
            const selected = selectedRuntimeId === runtime.id;
            return (
              <button
                key={runtime.id}
                type="button"
                aria-pressed={selected}
                onClick={() => chooseRuntime(runtime)}
                className={`flex items-start gap-3 rounded-xl border p-3 text-left ${selected
                  ? 'border-[var(--primary-container)] bg-[var(--bg-active)]'
                  : 'border-[var(--outline-variant)] hover:bg-[var(--bg-hover)]'}`}
              >
                <Bot size={15} className="mt-0.5 shrink-0 text-[var(--on-surface-variant)]" />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-[var(--on-surface)]">
                    <span>{runtime.name}</span>
                  </span>
                  <span className="block text-[11px] mt-0.5 text-[var(--on-surface-variant)]">
                    {runtime.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        {advancedRuntimes.length > 0 && (
          <div className="mt-3 border-t border-[var(--ghost-border)] pt-3">
            <button
              type="button"
              aria-expanded={showAdvancedRuntimes}
              onClick={() => setAdvancedRuntimesOpen((open) => !open)}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-1 py-1.5 text-left text-[12px] font-medium text-[var(--on-surface-variant)] hover:text-[var(--on-surface)]"
            >
              <span>Existing external runtimes (OpenClaw, Hermes)</span>
              <ChevronDown
                size={14}
                className={`shrink-0 transition-transform ${showAdvancedRuntimes ? 'rotate-180' : ''}`}
              />
            </button>
            {showAdvancedRuntimes && (
              <div className="mt-2 grid grid-cols-1 gap-2">
                {advancedRuntimes.map((runtime) => {
                  const selected = selectedRuntimeId === runtime.id;
                  return (
                    <button
                      key={runtime.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => chooseRuntime(runtime)}
                      className={`flex items-start gap-3 rounded-xl border p-3 text-left ${selected
                        ? 'border-[var(--primary-container)] bg-[var(--bg-active)]'
                        : 'border-[var(--outline-variant)] hover:bg-[var(--bg-hover)]'}`}
                    >
                      <Bot size={15} className="mt-0.5 shrink-0 text-[var(--on-surface-variant)]" />
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-[var(--on-surface)]">
                          <span>{runtime.name}</span>
                        </span>
                        <span className="block text-[11px] mt-0.5 text-[var(--on-surface-variant)]">
                          {runtime.description}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
        <div className="mt-4 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3">
          <div className="text-[11px] font-medium mb-2" style={{ color: 'var(--on-surface-variant)' }}>
            Setup notes
          </div>
          <ul className="space-y-1">
            {getRuntimeById(selectedRuntimeId).setupNotes.map((note) => (
              <li key={note} className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* Identity */}
      <div className="deft-soft-card p-5 mb-4">
        <h3 className="deft-section-title mb-4 text-[var(--on-surface)]">
          Identity
        </h3>
        {getRuntimeById(selectedRuntimeId).ownsIdentity && (
          <p className="text-[11px] mb-4" style={{ color: 'var(--on-surface-variant)' }}>
            This runtime brings its own system prompt and name. Deft only stores the employee
            record, trust policy, and MCP credentials.
          </p>
        )}

        {/* Name */}
        <label
          htmlFor={`${fieldId}-name`}
          className="deft-label block mb-1"
        >
          Name
        </label>
        <input
          id={`${fieldId}-name`}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Sprint Bot, Alex PM"
          className="deft-input w-full mb-4"
        />

        {/* Role */}
        <label
          htmlFor={`${fieldId}-role`}
          className="deft-label block mb-1"
        >
          Role
        </label>
        <select
          id={`${fieldId}-role`}
          value={role}
          onChange={(e) => handleRoleChange(e.target.value)}
          className="deft-input w-full mb-4"
        >
          <option value="" disabled>
            Select a role...
          </option>
          {ROLES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>

        <label
          htmlFor={`${fieldId}-job`}
          className="deft-label block mb-1"
        >
          Job title
        </label>
        <input
          id={`${fieldId}-job`}
          type="text"
          value={jobTitle}
          onChange={(e) => setJobTitle(e.target.value)}
          placeholder="e.g. Marketing Agent, QA Engineer"
          className="deft-input w-full mb-4"
        />

        <label
          htmlFor={`${fieldId}-wake`}
          className="deft-label block mb-1"
        >
          Wake mode
        </label>
        <select
          id={`${fieldId}-wake`}
          value={wakeMode}
          onChange={(e) => setWakeMode(e.target.value as typeof wakeMode)}
          className="deft-input w-full mb-4"
        >
          <option value="manual">Manual / human prompted</option>
          <option value="polling">Runtime polls or heartbeats</option>
          <option value="webhook">Webhook triggered</option>
          <option value="external_chat">External chat surface</option>
        </select>
        {ownAgent && <p className="-mt-2 mb-4 text-[11px] text-[var(--on-surface-variant)]">{setupCodeNote({ runtime_kind: ownAgent })}</p>}

        <p className="deft-label block mb-2">Avatar</p>
        <div className="mb-4">
          <PersonAvatar name={name.trim() || '?'} kind="agent" size={40} />
        </div>

        {/* Expertise */}
        <label
          htmlFor={`${fieldId}-expertise`}
          className="deft-label block mb-1"
        >
          Expertise (optional)
        </label>
        <input
          id={`${fieldId}-expertise`}
          type="text"
          value={expertiseDescription}
          onChange={(e) => setExpertiseDescription(e.target.value)}
          placeholder="e.g. Sprint tracking, blocker detection"
          className="deft-input w-full mb-4"
        />

        <label
          htmlFor={`${fieldId}-notes`}
          className="deft-label block mb-1"
        >
          Connection notes (optional)
        </label>
        <textarea
          id={`${fieldId}-notes`}
          value={connectionNotes}
          onChange={(e) => setConnectionNotes(e.target.value)}
          placeholder="Runtime already running, config path, operator notes, or restart requirement"
          className="deft-input w-full min-h-[76px] resize-y"
        />
      </div>

      {/* Trust + cap */}
      <div className="deft-soft-card p-5">
        <h3 className="deft-section-title mb-4 text-[var(--on-surface)]">
          Trust &amp; Limits
        </h3>

        <p
          id={`${fieldId}-trust`}
          className="deft-label block mb-2"
        >
          Trust Level
        </p>
        <div role="radiogroup" aria-labelledby={`${fieldId}-trust`} className="space-y-2 mb-5">
          {TRUST_LEVELS.map((tl) => (
            <label
              key={tl.value}
              className="flex items-start gap-3 p-3 rounded-lg cursor-pointer transition-colors"
              style={{
                background: trustLevel === tl.value ? 'var(--surface)' : 'transparent',
                border: `1px solid ${trustLevel === tl.value ? 'var(--accent)' : 'var(--border)'}`,
                borderRadius: 8,
              }}
            >
              <input
                type="radio"
                name="trust_level"
                value={tl.value}
                checked={trustLevel === tl.value}
                onChange={() => setTrustLevel(tl.value)}
                className="mt-0.5 accent-current"
                style={{ accentColor: 'var(--accent-fill)' }}
              />
              <div>
                <p
                  className="text-[13px] font-medium"
                  style={{ color: 'var(--on-surface)' }}
                >
                  {tl.label}
                </p>
                <p className="text-[11px] mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
                  {tl.desc}
                </p>
              </div>
            </label>
          ))}
        </div>

        <label
          htmlFor={`${fieldId}-limit`}
          className="deft-label block mb-1"
        >
          Max Daily Actions
        </label>
        <input
          id={`${fieldId}-limit`}
          type="number"
          value={maxDailyActions}
          onChange={(e) => setMaxDailyActions(Math.max(1, parseInt(e.target.value) || 1))}
          min={1}
          className="deft-input w-32"
        />

        <div className="mt-5 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3">
          <p className="text-[12px] font-medium text-[var(--on-surface)]">
            {ownAgent ? 'Private' : 'Default sharing: Private'}
          </p>
          <p className="mt-1 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
            {ownAgent
              ? ownAgentAnswersOnly(ownAgent)
              : 'New connected agents start Private, so only you can use them. You can share with a team or the whole workspace later on the agent’s Access page.'}
          </p>
        </div>

        <fieldset className="mt-5">
          <legend
            className="deft-label block mb-2"
          >
            Workspace documents
          </legend>
          {(['read', 'write'] as const).map((box) => (
            <label key={box} className="deft-control deft-control-sm flex items-center gap-2 py-1 text-[13px] cursor-pointer" style={{ color: 'var(--on-surface)' }}>
              <input
                type="checkbox"
                checked={documentAccess[box]}
                onChange={(e) => setDocumentAccess((current) => toggleDocumentAccess(current, box, e.target.checked))}
                style={{ accentColor: 'var(--accent-fill)' }}
              />
              {DOCUMENT_ACCESS_LABELS[box]}
            </label>
          ))}
          <p className="text-[11px] mt-1" style={{ color: 'var(--on-surface-variant)' }}>
            Off by default. The agent still sees only documents its own account can open. {DOCUMENT_COMMENT_NOTE}
          </p>
        </fieldset>

        <fieldset className="mt-5">
          <legend className="deft-label block mb-2">Apps</legend>
          <label className="deft-control deft-control-sm flex items-center gap-2 py-1 text-[13px] cursor-pointer" style={{ color: 'var(--on-surface)' }}>
            <input
              type="checkbox"
              checked={changeRecords}
              onChange={(e) => setChangeRecords(e.target.checked)}
              aria-describedby={`${fieldId}-records-note`}
              style={{ accentColor: 'var(--accent-fill)' }}
            />
            {CHANGE_RECORDS_LABEL}
          </label>
          <p id={`${fieldId}-records-note`} className="text-[11px] mt-1" style={{ color: 'var(--on-surface-variant)' }}>
            {CHANGE_RECORDS_NOTE}
          </p>
        </fieldset>

        <fieldset className="mt-5">
          <legend
            className="deft-label block mb-2"
          >
            What it can do
          </legend>
          <label className="deft-control deft-control-sm flex items-start gap-2 py-1 text-[13px] cursor-pointer" style={{ color: 'var(--on-surface)' }}>
            <input
              type="checkbox"
              checked={postOnly}
              onChange={(e) => setPostOnly(e.target.checked)}
              className="mt-0.5"
              style={{ accentColor: 'var(--accent-fill)' }}
            />
            <span>
              Post messages only
              <span className="block text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                It can post only in the channels you tick. It can&apos;t read messages, see people or change tasks.
              </span>
            </span>
          </label>
          {postOnly && (postChannels === null ? (
            <p className="text-[11px] mt-1" style={{ color: 'var(--on-surface-variant)' }}>Loading channels…</p>
          ) : (
            <PostingChannelList channels={postChannels} selected={postSelected} onToggleChannel={togglePostChannel} />
          ))}
          {postOnly && postChannelsError && (
            <p className="text-[11px] mt-1" style={{ color: 'var(--on-surface-variant)' }}>
              {postChannelsError} You can also pick its channels later, on its &ldquo;What it can do&rdquo; page.
            </p>
          )}
        </fieldset>
      </div>

      {/* Actions */}
      <div className="flex items-center justify-end mt-5">
        <button
          onClick={handleSubmit}
          disabled={submitting || !canSubmit}
          className="deft-btn deft-btn-primary"
        >
          {submitting ? 'Creating...' : 'Create'}
          {!submitting && (
            <>
              <Check size={13} />
              <ArrowRight size={13} />
            </>
          )}
        </button>
      </div>

      {/* MCP Success Modal */}
      {mcpModal && (
        <AppDialog
          title={ownAgent ? `Start ${mcpModal.name}` : 'Agent created'}
          width={448}
          // The token is shown once: a stray click outside or Escape never takes it away.
          onClose={() => {}}
          headerActions={
            <button type="button" onClick={closeConnected} className="deft-icon-button" aria-label="Close">
              <X size={16} />
            </button>
          }
          footer={
            <button type="button" onClick={closeConnected} className="deft-btn deft-btn-primary w-full">
              Done
            </button>
          }
        >
            {ownAgent && (
              <>
                <AgentConnectionNote employeeId={mcpModal.employeeId} onRemoved={showRemoved} onForbidden={endAccess} className="mb-4" />
                <AgentBridgeSetup
                  agent={{ kind: ownAgent, name: mcpModal.name, slug: mcpModal.slug, mcpUrl: mcpModal.mcpUrl, channelUrl: mcpModal.channelUrl }}
                  keys={mcpModal.channelKey ? { mcp: mcpModal.apiKey, channel: mcpModal.channelKey } : null}
                />
              </>
            )}
            <details open={!ownAgent} className={ownAgent ? 'mt-5' : undefined}>
            <summary className={ownAgent ? 'deft-control mb-4 cursor-pointer text-[12px]' : 'hidden'}>Keys and addresses for other programs</summary>
            <p className="text-[12px] mb-4" style={{ color: 'var(--on-surface-variant)' }}>
              Paste these credentials into your MCP client config. The bearer token is shown
              once — copy it now.
            </p>

            {/* MCP Endpoint URL */}
            <p
              className="deft-label block mb-1"
            >
              MCP Endpoint URL
            </p>
            <div
              className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono mb-4"
            >
              <code className="text-[12px] flex-1 break-all" style={{ color: 'var(--on-surface)' }}>
                {mcpModal.mcpUrl}
              </code>
              <button
                type="button"
                onClick={handleCopyMcpUrl}
                className="deft-icon-button flex-shrink-0"
                title="Copy endpoint URL" aria-label="Copy endpoint URL"
              >
                {copiedUrl ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>

            {/* Agent Channel Endpoint URL */}
            <p
              className="deft-label block mb-1"
            >
              Agent Channel Endpoint URL
            </p>
            <div
              className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono mb-4"
            >
              <code className="text-[12px] flex-1 break-all" style={{ color: 'var(--on-surface)' }}>
                {mcpModal.channelUrl}
              </code>
              <button
                type="button"
                onClick={handleCopyChannelUrl}
                className="deft-icon-button flex-shrink-0"
                title="Copy channel endpoint URL" aria-label="Copy channel endpoint URL"
              >
                {copiedChannelUrl ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>

            {/* Bearer Token */}
            <p
              className="deft-label block mb-1"
            >
              Bearer Token
            </p>
            <div
              className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono mb-5"
            >
              <code className="text-[12px] flex-1 break-all" style={{ color: 'var(--on-surface)' }}>
                {mcpModal.apiKey}
              </code>
              <button
                type="button"
                onClick={handleCopyMcpKey}
                className="deft-icon-button flex-shrink-0"
                title="Copy bearer token" aria-label="Copy bearer token"
              >
                {copiedKey ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>

            {/* Channel Token */}
            <p
              className="deft-label block mb-1"
            >
              Agent Channel Token
            </p>
            <div
              className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono mb-5"
            >
              <code className="text-[12px] flex-1 break-all" style={{ color: 'var(--on-surface)' }}>
                {mcpModal.channelKey ?? 'Open Developer tab to generate a channel token'}
              </code>
              {mcpModal.channelKey && (
                <button
                  type="button"
                  onClick={handleCopyChannelKey}
                  className="deft-icon-button flex-shrink-0"
                  title="Copy channel token" aria-label="Copy channel token"
                >
                  {copiedChannelKey ? <Check size={14} /> : <Copy size={14} />}
                </button>
              )}
            </div>

            <p
              className="deft-label block mb-1"
            >
              MCP Client Config
            </p>
            <div
              className="relative px-3 py-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono mb-5"
            >
              <pre className="text-[11px] whitespace-pre-wrap break-all pr-8" style={{ color: 'var(--on-surface)' }}>
                {mcpConfig}
              </pre>
              <button
                type="button"
                onClick={handleCopyMcpConfig}
                className="deft-icon-button absolute right-2 top-2"
                title="Copy MCP client config" aria-label="Copy MCP client config"
              >
                {copiedConfig ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>

            <p
              className="deft-label block mb-1"
            >
              MCP + Agent Channel Environment
            </p>
            <div
              className="relative px-3 py-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono mb-5"
            >
              <pre className="text-[11px] whitespace-pre-wrap break-all pr-8" style={{ color: 'var(--on-surface)' }}>
                {channelEnv}
              </pre>
              <button
                type="button"
                onClick={handleCopyChannelEnv}
                className="deft-icon-button absolute right-2 top-2"
                title="Copy channel env" aria-label="Copy channel env"
              >
                {copiedConfig ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>

            <p className="text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
              Run <code style={{ fontFamily: 'monospace' }}>@deft/agent-bridge</code> with the Agent Channel
              environment above, or set <code style={{ fontFamily: 'monospace' }}>url</code> and{' '}
              <code style={{ fontFamily: 'monospace' }}>Authorization: Bearer &lt;token&gt;</code> in your MCP
              runtime. Open the Developer tab for certification and runtime examples.
            </p>
            </details>
        </AppDialog>
      )}
    </div>
    </div>
  );
}
