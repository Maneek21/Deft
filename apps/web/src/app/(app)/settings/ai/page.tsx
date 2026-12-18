'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ModelRouteSchema, type ModelRoute } from '@deft/shared';
import { api } from '@/lib/api';
import { loadAiConfig } from '@/lib/ai-config-load';
import { useAuth } from '@/lib/auth-context';
import { SettingsSectionNav } from '@/components/settings-section-nav';
import { AtSign, Database, Eye, EyeOff, KeyRound, Loader2, Mic, Plus, RotateCcw, Save, Server, SlidersHorizontal, Trash2 } from 'lucide-react';

type Provider = 'anthropic' | 'openai' | 'openrouter' | 'ollama';
type Task = 'classify' | 'summarize' | 'reason' | 'extract';
type EmbedProvider = 'openai' | 'off';
type TranscriptionProvider = 'local' | 'openai' | 'deepgram';

type EmbedConfig = {
  provider: EmbedProvider;
  base_url: string;
  model: string;
  has_key: boolean;
};

type TranscriptionConfig = {
  provider: TranscriptionProvider;
  effective: TranscriptionProvider | 'none';
};

type AIConfig = {
  api_keys: Record<Provider, { configured: boolean; mask: string | null }>;
  ai_models: Partial<Record<Task, ModelRoute>>;
  handle_routes?: Record<string, ModelRoute>;
  ollama_url: string | null;
  env_fallback: Record<Provider, boolean>;
  has_provider: boolean;
  reason_provider?: { ready: boolean; provider: Provider; model: string; reason?: string };
  embed: EmbedConfig;
  transcription: TranscriptionConfig;
  /** Providers that refused the stored key when Defty last used it. */
  refused_keys?: Provider[];
  /** Hosted Deft refuses Ollama, custom AI addresses and local transcription. */
  hosted?: boolean;
};

const PROVIDERS: { id: Provider; label: string; placeholder: string; hint: string }[] = [
  { id: 'anthropic', label: 'Anthropic', placeholder: 'sk-ant-…', hint: 'Optional managed provider for Claude models.' },
  { id: 'openai', label: 'OpenAI', placeholder: 'sk-…', hint: 'Optional managed provider for GPT models and compatible APIs.' },
  { id: 'openrouter', label: 'OpenRouter', placeholder: 'sk-or-…', hint: 'Proxy to dozens of models through a single key.' },
  { id: 'ollama', label: 'Ollama', placeholder: 'http://localhost:11434', hint: 'Self-hosted local models. Provide the server URL instead of a key.' },
];

const TASKS: { id: Task; label: string; description: string }[] = [
  { id: 'classify', label: 'Classify', description: 'Fast, cheap calls — message intents, urgency, entity extraction.' },
  { id: 'summarize', label: 'Summarize', description: 'Thread digests, daily standups, briefings.' },
  { id: 'reason', label: 'Reason', description: 'Multi-step planning, agent execution, hard questions.' },
  { id: 'extract', label: 'Extract', description: 'Structured output — task fields, dates, citations.' },
];

const STANDARD_PROVIDER_URLS: Record<Exclude<Provider, 'ollama'>, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

const COMMON_HANDLES: {
  handle: string;
  description: string;
  defaultProvider: Provider;
  placeholderModel: string;
}[] = [
  {
    handle: 'claude',
    description: 'Route @claude mentions in chat through Defty using an Anthropic or compatible workspace model.',
    defaultProvider: 'anthropic',
    placeholderModel: 'e.g. claude-sonnet-4-6',
  },
  {
    handle: 'chatgpt',
    description: 'Route @chatgpt mentions in chat through Defty using an OpenAI or compatible workspace model.',
    defaultProvider: 'openai',
    placeholderModel: 'e.g. gpt-5.2',
  },
];

const RESERVED_HANDLES = new Set(['defty', 'deft', 'agent', 'here', 'all', 'everyone', 'channel']);
const HANDLE_ROUTE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function placeholderModelForProvider(provider: Provider): string {
  switch (provider) {
    case 'anthropic':
      return 'e.g. claude-sonnet-4-6';
    case 'openai':
      return 'e.g. gpt-5.2';
    case 'openrouter':
      return 'e.g. anthropic/claude-sonnet-5.5';
    case 'ollama':
      return 'e.g. llama3.1';
  }
}

function validateCustomHandle(raw: string): { ok: true; handle: string } | { ok: false; error: string } {
  const cleaned = raw.trim().replace(/^@+/, '');
  if (!cleaned) return { ok: false, error: 'Handle is required.' };
  if (!HANDLE_ROUTE_PATTERN.test(cleaned)) {
    return { ok: false, error: 'Use 1–40 lowercase letters, digits, hyphens, or underscores starting with a letter or digit.' };
  }
  if (RESERVED_HANDLES.has(cleaned)) {
    return { ok: false, error: `@${cleaned} is reserved and cannot be used as a handle route.` };
  }
  return { ok: true, handle: cleaned };
}

function isHandleProviderReady(cfg: AIConfig, route: ModelRoute): boolean {
  if (route.provider === 'ollama') {
    if (cfg.hosted) return false;
    return Boolean(cfg.ollama_url?.trim() || cfg.env_fallback.ollama || route.baseUrl?.trim());
  }
  if (isCustomRouteAddress(route.provider, route.baseUrl)) {
    return !cfg.hosted && Boolean(cfg.api_keys[route.provider]?.configured);
  }
  return Boolean(cfg.api_keys[route.provider]?.configured || cfg.env_fallback[route.provider]);
}

function onPageReasonText(reason: string): string {
  return reason.replace(/Add one in Settings → AI\.$/, 'Add one under Providers.');
}

function isCustomRouteAddress(provider: Provider, baseUrl?: string | null): boolean {
  if (provider === 'ollama') return false;
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/u, '').toLowerCase() : '';
  if (!trimmed) return false;
  return trimmed !== STANDARD_PROVIDER_URLS[provider];
}

export default function AISettingsPage() {
  const { user, org } = useAuth();
  const [cfg, setCfg] = useState<AIConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>('');
  const [section, setSection] = useState<'providers' | 'models' | 'handles' | 'search' | 'voice'>('providers');

  const isAdmin = user?.role === 'owner' || user?.role === 'admin';

  const refresh = async () => {
    const result = await loadAiConfig<AIConfig>((path) => api.get(path));
    if (result.ok) {
      setCfg(result.cfg);
      setError('');
    } else {
      setError(result.error);
    }
    setLoading(false);
  };

  const retry = () => {
    setLoading(true);
    setError('');
    void refresh();
  };

  useEffect(() => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    refresh();
  }, [isAdmin]);

  if (!isAdmin) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="p-6 max-w-[600px]">
          <h2 className="deft-section-title mb-3">
            AI configuration
          </h2>
          <div
            className="deft-soft-card p-4 text-sm leading-relaxed"
            style={{ color: 'var(--foreground-secondary)' }}
          >
            Only owners and admins can configure AI providers for this workspace.
          </div>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      // A busy cue in words too: under reduced motion the spinner stands still (170 retest).
      <div role="status" aria-busy="true" className="h-full grid place-items-center">
        <span className="inline-flex items-center gap-2 text-[13px]" style={{ color: 'var(--muted)' }}>
          <Loader2 size={20} aria-hidden="true" className="animate-spin" />
          Loading AI settings…
        </span>
      </div>
    );
  }

  if (!cfg) {
    return (
      <div className="h-full overflow-y-auto p-6">
        <div className="text-sm" role="alert" style={{ color: 'var(--error)' }}>{error || 'Failed to load.'}</div>
        <button
          type="button"
          onClick={retry}
          className="deft-btn deft-btn-secondary mt-3"
        >
          <RotateCcw size={12} />
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full min-w-0 max-w-4xl px-4 py-7 md:px-6">
        <div className="mb-6 border-b pb-6" style={{ borderColor: 'var(--border)' }}>
          <h1
            className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]"
          >
            AI configuration for {org?.name ?? 'your workspace'}
          </h1>
          <p className="text-sm mt-2 leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            Bring your own provider. Deft can use {cfg.hosted ? 'Anthropic, OpenAI or OpenRouter keys' : 'managed keys or local Ollama'}, and the core workspace keeps
            working when no AI provider is configured. Keys are encrypted at rest and only used for this workspace.
          </p>
          {!cfg.has_provider && (
            <div
              className="mt-3 rounded-xl bg-[var(--status-review-bg)] p-3 text-sm leading-relaxed text-[var(--on-surface)]"
            >
              AI is currently off. Chat, tasks, wiki, calendar, and approvals still work; Defty and AI-assisted
              features wake up after you configure any supported provider.
            </div>
          )}
          {cfg.has_provider && (() => {
            const reasonIssue = cfg.reason_provider && !cfg.reason_provider.ready && cfg.reason_provider.reason
              ? onPageReasonText(cfg.reason_provider.reason)
              : undefined;
            const customKeyMissing = !cfg.hosted ? TASKS.find((t) => {
              const r = cfg.ai_models[t.id];
              return r && isCustomRouteAddress(r.provider, r.baseUrl) && !cfg.api_keys[r.provider]?.configured;
            }) : undefined;
            const notice = reasonIssue ?? (customKeyMissing
              ? `This ${PROVIDER_LABELS[cfg.ai_models[customKeyMissing.id]!.provider]} route uses a custom address, so it needs a workspace API key. Add one under Providers.`
              : undefined);
            if (!notice) return null;
            return (
              <div
                role="status"
                className="mt-3 rounded-xl bg-[var(--status-review-bg)] p-3 text-sm leading-relaxed text-[var(--on-surface)]"
              >
                {notice}
              </div>
            );
          })()}
        </div>

        {error && (
          <div className="mb-4 flex flex-wrap items-center gap-3 text-sm" role="alert" style={{ color: 'var(--error)' }}>
            <span>{error} The values shown may be out of date.</span>
            <button
              type="button"
              onClick={retry}
              className="deft-btn deft-btn-secondary"
            >
              <RotateCcw size={12} />
              Retry
            </button>
          </div>
        )}

        <SettingsSectionNav
          label="AI configuration sections"
          sections={[
            { id: 'providers', label: 'Providers' },
            { id: 'models', label: 'Model routing' },
            { id: 'handles', label: 'Handle routes' },
            { id: 'search', label: 'Search' },
            { id: 'voice', label: 'Voice' },
          ]}
          value={section}
          onChange={setSection}
        />
        <section hidden={section !== 'providers'} className="mb-8">
          <h3 className="deft-section-title mb-3 text-[var(--on-surface)]">
            Provider keys
          </h3>
          <div className="space-y-2">
            {PROVIDERS.filter((p) => !(cfg.hosted && p.id === 'ollama')).map((p) => (
              <ProviderCard
                key={p.id}
                provider={p.id}
                label={p.label}
                placeholder={p.placeholder}
                hint={p.hint}
                cfg={cfg}
                onSaved={refresh}
              />
            ))}
          </div>
        </section>

        <section hidden={section !== 'models'} className="mb-8">
          <h3
            className="text-sm font-semibold mb-1"
            style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
          >
            Model routing
          </h3>
          <p className="text-sm mb-3 leading-relaxed" style={{ color: 'var(--muted)' }}>
            Override which provider and model handle each kind of work. Leave a row at default to use Deft's tuned defaults.
          </p>
          <div className="space-y-2">
            {TASKS.map((t) => (
              <ModelRouteCard key={t.id} task={t.id} label={t.label} description={t.description} cfg={cfg} onSaved={refresh} />
            ))}
          </div>
        </section>

        <section hidden={section !== 'handles'} className="mb-8">
          <h3
            className="text-sm font-semibold mb-1"
            style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
          >
            Workspace @handle routes
          </h3>
          <p className="text-sm mb-3 leading-relaxed" style={{ color: 'var(--muted)' }}>
            Configure explicit chat handles like @claude or @chatgpt to answer through a selected workspace model.
          </p>
          <HandleRoutesSection cfg={cfg} onSaved={refresh} />
        </section>

        <section hidden={section !== 'search'} className="mb-8">
          <h3
            className="text-sm font-semibold mb-1"
            style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
          >
            Embeddings
          </h3>
          <p className="text-sm mb-3 leading-relaxed" style={{ color: 'var(--muted)' }}>
            Powers semantic search across the wiki, tasks, and decisions. Falls back to keyword search when off.
          </p>
          <EmbedSection cfg={cfg} onSaved={refresh} />
        </section>

        <section hidden={section !== 'voice'}>
          <h3
            className="text-sm font-semibold mb-1"
            style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
          >
            Voice transcription
          </h3>
          <p className="text-sm mb-3 leading-relaxed" style={{ color: 'var(--muted)' }}>
            {cfg.hosted
              ? 'Transcribes voice clips posted in chat with OpenAI or Deepgram, when the server has a key for it.'
              : "Transcribes voice clips posted in chat. The default 'local' provider calls a self-hosted Whisper container — no audio leaves your infrastructure."}
          </p>
          <TranscriptionSection cfg={cfg} onSaved={refresh} />
        </section>
      </div>
    </div>
  );
}

function ProviderCard({
  provider,
  label,
  placeholder,
  hint,
  cfg,
  onSaved,
}: {
  provider: Provider;
  label: string;
  placeholder: string;
  hint: string;
  cfg: AIConfig;
  onSaved: () => Promise<void>;
}) {
  const isOllama = provider === 'ollama';
  const meta = cfg.api_keys[provider];
  const envFallback = cfg.env_fallback[provider];
  const ollamaUrl = cfg.ollama_url;

  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  // A key can be saved before its provider could be asked about it.
  const [notice, setNotice] = useState('');

  const configured = isOllama ? Boolean(ollamaUrl) : meta.configured;
  const refused = configured && Boolean(cfg.refused_keys?.includes(provider));
  const display = isOllama ? ollamaUrl : meta.mask;

  const save = async () => {
    setSaving(true);
    setErr('');
    setNotice('');
    try {
      const body = isOllama
        ? { ollama_url: value }
        : { api_keys: { [provider]: value } };
      const r = await api.put('/api/org/ai-config', body);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Save failed');
      setNotice(typeof j.key_notice === 'string' ? j.key_notice : '');
      setValue('');
      setEditing(false);
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    setErr('');
    setNotice('');
    try {
      const body = isOllama ? { ollama_url: null } : { api_keys: { [provider]: '' } };
      const r = await api.put('/api/org/ai-config', body);
      if (!r.ok) throw new Error('Clear failed');
      setValue('');
      setEditing(false);
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="deft-soft-card p-4"
    >
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-[10px] flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          {isOllama ? <Server size={14} /> : <KeyRound size={14} />}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>{label}</p>
            {refused ? (
              <span
                className="deft-chip"
                style={{ background: 'var(--status-blocked-bg)', color: 'var(--status-blocked-fg)' }}
              >
                Key refused
              </span>
            ) : configured ? (
              <span
                className="deft-chip"
                style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}
              >
                Configured
              </span>
            ) : envFallback && !isOllama ? (
              <span
                className="deft-chip"
              >
                env provider available
              </span>
            ) : (
              <span
                className="deft-chip"
              >
                Not configured
              </span>
            )}
          </div>
          <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
            {hint}
          </p>
          {configured && display && (
            <p className="text-[11px] mt-1 font-mono" style={{ color: 'var(--foreground-secondary)' }}>
              {display}
            </p>
          )}
          {refused && (
            <p className="text-sm mt-1 leading-snug" style={{ color: 'var(--error)' }}>
              {label} refused this key the last time Defty used it. Replace it with a working one.
            </p>
          )}
          {notice && (
            <p role="status" className="text-sm mt-1 leading-snug" style={{ color: 'var(--foreground-secondary)' }}>
              {notice}
            </p>
          )}
        </div>
        {!editing && (
          <button
            onClick={() => { setEditing(true); setErr(''); setValue(''); }}
            className="deft-btn deft-btn-secondary flex-shrink-0"
          >
            {configured ? 'Replace' : 'Add'}
          </button>
        )}
      </div>

      {editing && (
        <div className="mt-3">
          {err && (
            <div
              role="alert"
              className="mb-2 rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]"
            >
              {err}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <div className="relative min-w-[200px] flex-1">
              <input
                aria-label={placeholder}
                type={reveal || isOllama ? 'text' : 'password'}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={placeholder}
                autoFocus
                className="deft-input w-full pr-9 font-mono"
              />
              {!isOllama && (
                <button
                  type="button"
                  onClick={() => setReveal((r) => !r)}
                  aria-label={reveal ? 'Hide' : 'Reveal'}
                  className="deft-icon-button absolute right-2 top-1/2 -translate-y-1/2"
                >
                  {reveal ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              )}
            </div>
            <button
              onClick={save}
              disabled={saving || !value.trim()}
              className="deft-btn deft-btn-primary"
            >
              <Save size={12} />
              {saving ? '...' : 'Save'}
            </button>
            <button
              onClick={() => { setEditing(false); setValue(''); setErr(''); }}
              className="deft-btn deft-btn-secondary"
            >
              Cancel
            </button>
            {configured && (
              <button
                onClick={clear}
                disabled={saving}
                title="Clear stored value"
                className="deft-btn deft-btn-ghost text-[var(--danger)] hover:!text-[var(--danger)]"
              >
                <Trash2 size={12} />
                Clear
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ModelRouteCard({
  task,
  label,
  description,
  cfg,
  onSaved,
}: {
  task: Task;
  label: string;
  description: string;
  cfg: AIConfig;
  onSaved: () => Promise<void>;
}) {
  const current = cfg.ai_models[task];
  const effectiveReason = task === 'reason' ? cfg.reason_provider : undefined;
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<Provider>(current?.provider ?? effectiveReason?.provider ?? 'anthropic');
  const [model, setModel] = useState<string>(current?.model ?? effectiveReason?.model ?? '');
  const [reasoningEffort, setReasoningEffort] = useState(current?.reasoning_effort ?? '');
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const save = async () => {
    if (!model.trim()) {
      setErr('Model name required');
      return;
    }
    const route = ModelRouteSchema.safeParse({
      provider, model: model.trim(),
      ...(!cfg.hosted && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      ...(reasoningEffort.trim() ? { reasoning_effort: reasoningEffort.trim() } : {}),
    });
    if (!route.success) {
      setErr(route.error.issues[0]?.message ?? 'Invalid model route.');
      return;
    }
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', {
        ai_models: { [task]: route.data },
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'Save failed');
      }
      setEditing(false);
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', { ai_models: { [task]: null } });
      if (!r.ok) throw new Error('Reset failed');
      setEditing(false);
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="deft-soft-card p-4"
    >
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-[10px] flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <SlidersHorizontal size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>{label}</p>
          <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
            {description}
          </p>
          <p className="text-[11px] mt-1 font-mono break-words" style={{ color: current ? 'var(--foreground-secondary)' : 'var(--muted)' }}>
            {current ? `${PROVIDER_LABELS[current.provider]} · ${current.model}${current.reasoning_effort ? ` · ${current.reasoning_effort} reasoning` : ''}${current.baseUrl ? ` · ${current.baseUrl}` : ''}` : task === 'reason' && cfg.reason_provider ? `Default · ${PROVIDER_LABELS[cfg.reason_provider.provider as Provider] ?? cfg.reason_provider.provider} · ${cfg.reason_provider.model}${cfg.reason_provider.ready ? '' : ' · unavailable'}` : 'Default — uses the first configured provider'}
          </p>
          {task === 'reason' && cfg.reason_provider && !cfg.reason_provider.ready && cfg.reason_provider.reason ? (
            <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--status-review-fg)' }}>
              {onPageReasonText(cfg.reason_provider.reason)}
            </p>
          ) : !cfg.hosted && current && isCustomRouteAddress(current.provider, current.baseUrl) && !cfg.api_keys[current.provider]?.configured ? (
            <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--status-review-fg)' }}>
              This {PROVIDER_LABELS[current.provider]} route uses a custom address, so it needs a workspace API key. Add one under Providers.
            </p>
          ) : null}
        </div>
        {!editing && (
          <div className="flex gap-2 flex-shrink-0">
            <button
              onClick={() => { setEditing(true); setProvider(current?.provider ?? effectiveReason?.provider ?? 'anthropic'); setModel(current?.model ?? effectiveReason?.model ?? ''); setReasoningEffort(current?.reasoning_effort ?? ''); setBaseUrl(current?.baseUrl ?? ''); setErr(''); }}
              className="deft-btn deft-btn-secondary"
            >
              {current ? 'Edit' : 'Set'}
            </button>
            {current && (
              <button
                onClick={reset}
                disabled={saving}
                title="Reset to default"
                aria-label="Reset to default"
                className="deft-icon-button"
              >
                <RotateCcw size={12} />
              </button>
            )}
          </div>
        )}
      </div>

      {editing && (
        <div className="mt-3">
          {err && (
            <div
              className="mb-2 rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]"
            >
              {err}
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            <select
              value={provider}
              aria-label={`${label} provider`}
              onChange={(e) => setProvider(e.target.value as Provider)}
              className="deft-input w-auto"
            >
              <option value="anthropic">{PROVIDER_LABELS.anthropic}</option>
              <option value="openai">{PROVIDER_LABELS.openai}</option>
              <option value="openrouter">{PROVIDER_LABELS.openrouter}</option>
              {!cfg.hosted && <option value="ollama">{PROVIDER_LABELS.ollama}</option>}
            </select>
            <input
              type="text"
              value={model}
              aria-label={`${label} model`}
              onChange={(e) => setModel(e.target.value)}
              placeholder="e.g. claude-sonnet-5-5"
              className="deft-input flex-1 min-w-[200px] font-mono"
            />
            <button
              onClick={save}
              disabled={saving}
              className="deft-btn deft-btn-primary"
            >
              {saving ? '...' : 'Save'}
            </button>
            <button
              onClick={() => { setEditing(false); setErr(''); }}
              className="deft-btn deft-btn-secondary"
            >
              Cancel
            </button>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
              Reasoning effort
              <input aria-label={`${label} reasoning effort`} value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value)} maxLength={32} placeholder="Provider default"
                className="deft-input mt-1 w-full min-w-0" />
              <span className="mt-1 block text-xs" style={{ color: 'var(--muted)' }}>Use a value supported by your model, such as medium. Leave blank for its default.</span>
            </label>
            {!cfg.hosted && (
            <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
              Custom endpoint
              <input aria-label={`${label} custom endpoint`} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="Provider default" className="deft-input mt-1 w-full min-w-0" />
            </label>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const DEFAULT_EMBED_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_EMBED_MODEL = 'text-embedding-3-small';

function EmbedSection({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => Promise<void> }) {
  const [provider, setProvider] = useState<EmbedProvider>(cfg.embed.provider);
  const [model, setModel] = useState<string>(cfg.embed.model || DEFAULT_EMBED_MODEL);
  const [baseUrl, setBaseUrl] = useState<string>(cfg.embed.base_url || DEFAULT_EMBED_BASE_URL);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const off = provider === 'off';

  const dirty =
    provider !== cfg.embed.provider ||
    model.trim() !== cfg.embed.model ||
    baseUrl.trim() !== cfg.embed.base_url;

  const save = async () => {
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', {
        embed: {
          provider,
          model: model.trim() || null,
          // Hosted: no custom address; clearing restores the standard one.
          base_url: cfg.hosted ? null : baseUrl.trim() || null,
        },
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'Save failed');
      }
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="deft-soft-card p-4">
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-[10px] flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <Database size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>Vector embeddings</p>
            {off ? (
              <span
                className="deft-chip"
              >
                Disabled
              </span>
            ) : cfg.embed.has_key ? (
              <span
                className="deft-chip"
                style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--status-done-fg)' }} />
                Embedding provider available
              </span>
            ) : (
              <span
                className="deft-chip"
                style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--status-review-fg)' }} />
                No embedding provider configured
              </span>
            )}
          </div>
          <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
            Vectors are pinned to 1536 dimensions. Self-hosters can run an OpenAI-compatible server (LM Studio, vllm, llama.cpp) that emits matching dims.
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {err && (
          <div role="alert" className="rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]">
            {err}
          </div>
        )}

        <div>
          <span className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Provider
          </span>
          <div role="group" aria-label="Embeddings provider" className="flex flex-wrap gap-1">
            {([['openai', 'OpenAI-compatible'], ['off', 'Off']] as const).map(([id, name]) => (
              <button key={id} type="button" onClick={() => setProvider(id)} className="deft-pill" data-active={provider === id} aria-pressed={provider === id}>
                {name}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Model
          </label>
          <input
            type="text"
            value={model}
            aria-label="Embeddings model"
            onChange={(e) => setModel(e.target.value)}
            placeholder={DEFAULT_EMBED_MODEL}
            disabled={off}
            className="deft-input w-full font-mono"
          />
        </div>

        {!cfg.hosted && (
        <div>
          <label className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Base URL
          </label>
          <input
            type="text"
            value={baseUrl}
            aria-label="Embeddings base URL"
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={DEFAULT_EMBED_BASE_URL}
            disabled={off}
            className="deft-input w-full font-mono"
          />
          <p className="text-[11px] mt-1 leading-snug" style={{ color: 'var(--muted)' }}>
            Point at any OpenAI-compatible server (LM Studio, vllm, llama.cpp server) for fully local embeddings. Custom addresses use the workspace OpenAI key from Providers (or no key when your server needs none).
          </p>
        </div>
        )}

        {off && (
          <p className="text-[11px] leading-snug" style={{ color: 'var(--muted)' }}>
            Vector search disabled - using keyword fallback for wiki, tasks, and decisions.
          </p>
        )}

        <div className="flex justify-end">
          <button
            onClick={save}
            disabled={saving || !dirty}
            className="deft-btn deft-btn-primary"
          >
            <Save size={12} />
            {saving ? '...' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

const TRANSCRIPTION_OPTIONS: { id: TranscriptionProvider; label: string; helper: string }[] = [
  {
    id: 'local',
    label: 'Local (Whisper container)',
    helper: 'Sends audio to the Whisper container at WHISPER_URL (default http://localhost:9000). No external API calls.',
  },
  {
    id: 'openai',
    label: 'OpenAI Whisper',
    helper: "Uses OpenAI's Whisper API. Requires OPENAI_API_KEY at the env level (not org-scoped today).",
  },
  {
    id: 'deepgram',
    label: 'Deepgram',
    helper: 'Uses Deepgram nova-2. Requires DEEPGRAM_API_KEY at the env level.',
  },
];

function TranscriptionSection({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => Promise<void> }) {
  const [provider, setProvider] = useState<TranscriptionProvider>(cfg.transcription.provider);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const dirty = provider !== cfg.transcription.provider;

  const save = async () => {
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', { transcription: { provider } });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'Save failed');
      }
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', { transcription: { provider: null } });
      if (!r.ok) throw new Error('Reset failed');
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="deft-soft-card p-4">
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-[10px] flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <Mic size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>Transcription provider</p>
            <span
              className="text-[11px] px-1.5 py-0.5 rounded font-mono"
              style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
            >
              currently: {cfg.transcription.effective}
            </span>
          </div>
          <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
            Pick the engine used for voice clips in chat. The org override wins; clear it to fall back to the env default.
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-2">
        {err && (
          <div role="alert" className="rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]">
            {err}
          </div>
        )}

        <div className="space-y-1.5">
          {TRANSCRIPTION_OPTIONS.filter((opt) => !(cfg.hosted && opt.id === 'local')).map((opt) => {
            const active = provider === opt.id;
            return (
              <label
                key={opt.id}
                className="flex items-start gap-3 p-3 rounded-md cursor-pointer"
                style={{
                  background: active ? 'var(--surface)' : 'transparent',
                  border: '1px solid',
                  borderColor: active ? 'var(--accent)' : 'var(--border)',
                }}
              >
                <input
                  type="radio"
                  name="transcription-provider"
                  checked={active}
                  onChange={() => setProvider(opt.id)}
                  className="mt-0.5"
                  style={{ accentColor: 'var(--accent-fill)' }}
                />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>{opt.label}</p>
                  <p className="text-[11px] mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>{opt.helper}</p>
                </div>
              </label>
            );
          })}
        </div>

        <div className="flex justify-between items-center pt-1">
          <button
            type="button"
            onClick={reset}
            disabled={saving}
            className="deft-btn deft-btn-ghost deft-btn-sm"
          >
            <RotateCcw size={11} />
            Reset to env default
          </button>
          <button
            onClick={save}
            disabled={saving || !dirty}
            className="deft-btn deft-btn-primary"
          >
            <Save size={12} />
            {saving ? '...' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

function HandleRoutesSection({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => Promise<void> }) {
  const handleRoutes = cfg.handle_routes ?? {};
  const commonSet = new Set(COMMON_HANDLES.map((item) => item.handle));
  const customHandles = Object.entries(handleRoutes)
    .filter(([handle, route]) => !commonSet.has(handle) && Boolean(route))
    .sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="space-y-3">
      <div
        className="deft-soft-card p-4 text-sm leading-relaxed space-y-2"
        style={{ color: 'var(--foreground-secondary)' }}
      >
        <p>
          Workspace handle routes answer through Defty using the selected model and workspace provider key. They do not
          connect to a person&apos;s ChatGPT or Claude subscription, history, or connectors.
        </p>
        <p>
          If a team member or connected agent employee already owns a handle, Deft never commandeers it — active agents
          take priority and human name collisions ask the sender to choose.
        </p>
        <p>
          To use Deft from your own external AI app without workspace keys, use{' '}
          <Link href="/settings/mcp-access" className="underline font-medium" style={{ color: 'var(--accent)' }}>
            Personal AI connections (MCP)
          </Link>
          .
        </p>
      </div>

      <div className="space-y-2">
        {COMMON_HANDLES.map((item) => (
          <HandleRouteCard
            key={item.handle}
            handle={item.handle}
            description={item.description}
            defaultProvider={item.defaultProvider}
            placeholderModel={item.placeholderModel}
            current={handleRoutes[item.handle]}
            cfg={cfg}
            onSaved={onSaved}
          />
        ))}
        {customHandles.map(([handle, route]) => (
          <HandleRouteCard
            key={handle}
            handle={handle}
            description="Custom workspace handle route."
            defaultProvider={route.provider}
            placeholderModel={placeholderModelForProvider(route.provider)}
            current={route}
            cfg={cfg}
            onSaved={onSaved}
          />
        ))}
      </div>

      <AddCustomHandleCard cfg={cfg} onSaved={onSaved} />
    </div>
  );
}

function HandleRouteCard({
  handle,
  description,
  defaultProvider,
  placeholderModel,
  current,
  cfg,
  onSaved,
}: {
  handle: string;
  description: string;
  defaultProvider: Provider;
  placeholderModel: string;
  current?: ModelRoute;
  cfg: AIConfig;
  onSaved: () => Promise<void>;
}) {
  const safeInitialProvider = (): Provider => {
    const candidate = current?.provider ?? defaultProvider;
    return cfg.hosted && candidate === 'ollama' ? 'anthropic' : candidate;
  };

  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<Provider>(safeInitialProvider);
  const [model, setModel] = useState<string>(current?.model ?? '');
  const [baseUrl, setBaseUrl] = useState<string>(current?.baseUrl ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const save = async () => {
    if (!model.trim()) {
      setErr('Model name required');
      return;
    }
    const route = ModelRouteSchema.safeParse({
      provider,
      model: model.trim(),
      ...(!cfg.hosted && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
    });
    if (!route.success) {
      setErr(route.error.issues[0]?.message ?? 'Invalid model route.');
      return;
    }
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', {
        handle_routes: { [handle]: route.data },
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'Save failed');
      }
      setEditing(false);
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', {
        handle_routes: { [handle]: null },
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'Clear failed');
      }
      setEditing(false);
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  const customKeyMissing = Boolean(
    !cfg.hosted &&
    current &&
    isCustomRouteAddress(current.provider, current.baseUrl) &&
    !cfg.api_keys[current.provider]?.configured,
  );
  const providerMissing = Boolean(current && !customKeyMissing && !isHandleProviderReady(cfg, current));

  return (
    <div className="deft-soft-card p-4">
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-[10px] flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <AtSign size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium font-mono" style={{ color: 'var(--foreground)' }}>
              @{handle}
            </p>
            {current ? (
              <span
                className="deft-chip"
                style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}
              >
                Configured
              </span>
            ) : (
              <span className="deft-chip">Not configured</span>
            )}
          </div>
          <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
            {description}
          </p>
          <p
            className="text-[11px] mt-1 font-mono break-words"
            style={{ color: current ? 'var(--foreground-secondary)' : 'var(--muted)' }}
          >
            {current
              ? `${PROVIDER_LABELS[current.provider] ?? current.provider} · ${current.model}${current.baseUrl ? ` · ${current.baseUrl}` : ''}`
              : `Not routed — @${handle} will not trigger a workspace model`}
          </p>
          {customKeyMissing && current ? (
            <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--status-review-fg)' }}>
              This {PROVIDER_LABELS[current.provider]} route uses a custom address, so it needs a workspace API key. Add one under Providers.
            </p>
          ) : providerMissing && current ? (
            <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--status-review-fg)' }}>
              {current.provider === 'ollama' && cfg.hosted
                ? 'Ollama is not available on hosted Deft. Choose Anthropic, OpenAI, or OpenRouter.'
                : `No ${PROVIDER_LABELS[current.provider]} ${current.provider === 'ollama' ? 'server URL' : 'API key'} is configured yet. Add one under Providers so @${handle} can answer.`}
            </p>
          ) : null}
          {!editing && err && (
            <div
              role="alert"
              className="mt-2 rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]"
            >
              {err}
            </div>
          )}
        </div>
        {!editing && (
          <div className="flex gap-2 flex-shrink-0">
            <button
              type="button"
              onClick={() => {
                setEditing(true);
                setProvider(safeInitialProvider());
                setModel(current?.model ?? '');
                setBaseUrl(current?.baseUrl ?? '');
                setErr('');
              }}
              className="deft-btn deft-btn-secondary"
            >
              {current ? 'Edit' : 'Set'}
            </button>
            {current && (
              <button
                type="button"
                onClick={clear}
                disabled={saving}
                title={`Clear @${handle} route`}
                aria-label={`Clear @${handle} route`}
                className="deft-icon-button"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        )}
      </div>

      {editing && (
        <div className="mt-3">
          {err && (
            <div
              role="alert"
              className="mb-2 rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]"
            >
              {err}
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            <select
              value={provider}
              aria-label={`@${handle} provider`}
              onChange={(e) => setProvider(e.target.value as Provider)}
              className="deft-input w-auto"
            >
              <option value="anthropic">{PROVIDER_LABELS.anthropic}</option>
              <option value="openai">{PROVIDER_LABELS.openai}</option>
              <option value="openrouter">{PROVIDER_LABELS.openrouter}</option>
              {!cfg.hosted && <option value="ollama">{PROVIDER_LABELS.ollama}</option>}
            </select>
            <input
              type="text"
              value={model}
              aria-label={`@${handle} model`}
              onChange={(e) => setModel(e.target.value)}
              placeholder={provider === defaultProvider ? placeholderModel : placeholderModelForProvider(provider)}
              className="deft-input flex-1 min-w-[200px] font-mono"
            />
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="deft-btn deft-btn-primary"
            >
              <Save size={12} />
              {saving ? '...' : 'Save'}
            </button>
            <button
              type="button"
              onClick={() => { setEditing(false); setErr(''); }}
              className="deft-btn deft-btn-secondary"
            >
              Cancel
            </button>
            {current && (
              <button
                type="button"
                onClick={clear}
                disabled={saving}
                className="deft-btn deft-btn-ghost text-[var(--danger)] hover:!text-[var(--danger)]"
              >
                <Trash2 size={12} />
                Clear
              </button>
            )}
          </div>
          {!cfg.hosted && (
            <div className="mt-3">
              <label className="text-sm block" style={{ color: 'var(--foreground-secondary)' }}>
                Custom endpoint
                <input
                  aria-label={`@${handle} custom endpoint`}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="Provider default"
                  className="deft-input mt-1 w-full min-w-0 font-mono"
                />
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AddCustomHandleCard({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [rawHandle, setRawHandle] = useState('');
  const [provider, setProvider] = useState<Provider>('anthropic');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const resetForm = () => {
    setRawHandle('');
    setProvider('anthropic');
    setModel('');
    setBaseUrl('');
    setErr('');
    setOpen(false);
  };

  const save = async () => {
    const validatedHandle = validateCustomHandle(rawHandle);
    if (!validatedHandle.ok) {
      setErr(validatedHandle.error);
      return;
    }
    if (!model.trim()) {
      setErr('Model name required');
      return;
    }
    const route = ModelRouteSchema.safeParse({
      provider,
      model: model.trim(),
      ...(!cfg.hosted && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
    });
    if (!route.success) {
      setErr(route.error.issues[0]?.message ?? 'Invalid model route.');
      return;
    }
    setSaving(true);
    setErr('');
    try {
      const r = await api.put('/api/org/ai-config', {
        handle_routes: { [validatedHandle.handle]: route.data },
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'Save failed');
      }
      resetForm();
      await onSaved();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <div>
        <button
          type="button"
          onClick={() => { setOpen(true); setErr(''); }}
          className="deft-btn deft-btn-secondary"
        >
          <Plus size={13} />
          Add custom handle
        </button>
      </div>
    );
  }

  return (
    <div className="deft-soft-card p-4 space-y-3">
      <div>
        <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>
          Add custom handle route
        </p>
        <p className="text-xs mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
          1–40 lowercase letters, digits, hyphens, or underscores starting with a letter or digit. Reserved handles (@defty, @deft, @agent, @here, @all, @everyone, @channel) cannot be routed.
        </p>
      </div>

      {err && (
        <div
          role="alert"
          className="rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]"
        >
          {err}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
          Handle
          <div className="relative mt-1">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm font-mono"
              style={{ color: 'var(--muted)' }}
            >
              @
            </span>
            <input
              type="text"
              aria-label="Custom handle"
              value={rawHandle}
              onChange={(e) => setRawHandle(e.target.value)}
              maxLength={41}
              placeholder="e.g. gemini"
              autoFocus
              className="deft-input w-full pl-7 font-mono"
            />
          </div>
        </label>

        <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
          Provider
          <select
            value={provider}
            aria-label="Custom handle provider"
            onChange={(e) => setProvider(e.target.value as Provider)}
            className="deft-input mt-1 w-full"
          >
            <option value="anthropic">{PROVIDER_LABELS.anthropic}</option>
            <option value="openai">{PROVIDER_LABELS.openai}</option>
            <option value="openrouter">{PROVIDER_LABELS.openrouter}</option>
            {!cfg.hosted && <option value="ollama">{PROVIDER_LABELS.ollama}</option>}
          </select>
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
          Model
          <input
            type="text"
            aria-label="Custom handle model"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={placeholderModelForProvider(provider)}
            className="deft-input mt-1 w-full font-mono"
          />
        </label>

        {!cfg.hosted && (
          <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
            Custom endpoint
            <input
              type="text"
              aria-label="Custom handle custom endpoint"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="Provider default"
              className="deft-input mt-1 w-full font-mono"
            />
          </label>
        )}
      </div>

      <div className="flex flex-wrap gap-2 justify-end pt-1">
        <button
          type="button"
          onClick={resetForm}
          className="deft-btn deft-btn-secondary"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="deft-btn deft-btn-primary"
        >
          <Save size={12} />
          {saving ? '...' : 'Save route'}
        </button>
      </div>
    </div>
  );
}
