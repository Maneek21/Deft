'use client';

import { useEffect, useState } from 'react';
import { ModelRouteSchema, type ModelRoute } from '@deft/shared';
import { api } from '@/lib/api';
import { loadAiConfig } from '@/lib/ai-config-load';
import { useAuth } from '@/lib/auth-context';
import { SettingsSectionNav } from '@/components/settings-section-nav';
import { Database, Eye, EyeOff, KeyRound, Loader2, Mic, RotateCcw, Save, Server, Sparkles, Trash2 } from 'lucide-react';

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
  const [section, setSection] = useState<'providers' | 'models' | 'search' | 'voice'>('providers');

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
          <h2
            className="text-[18px] font-semibold mb-3"
            style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}
          >
            AI configuration
          </h2>
          <div
            className="p-4 rounded-lg text-sm leading-relaxed"
            style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', color: 'var(--foreground-secondary)' }}
          >
            Only owners and admins can configure AI providers for this workspace.
          </div>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="h-full grid place-items-center">
        <Loader2 size={20} className="animate-spin" style={{ color: 'var(--muted)' }} />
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
          className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-md"
          style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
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
            className="text-2xl font-semibold tracking-tight"
            style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}
          >
            AI configuration for {org?.name ?? 'your workspace'}
          </h1>
          <p className="text-sm mt-2 leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            Bring your own provider. Deft can use {cfg.hosted ? 'Anthropic, OpenAI or OpenRouter keys' : 'managed keys or local Ollama'}, and the core workspace keeps
            working when no AI provider is configured. Keys are encrypted at rest and only used for this workspace.
          </p>
          {!cfg.has_provider && (
            <div
              className="mt-3 p-3 rounded-lg text-sm leading-relaxed"
              style={{ background: 'rgba(245,158,11,0.10)', border: '1px solid rgba(245,158,11,0.25)', color: 'var(--foreground-secondary)' }}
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
                className="mt-3 p-3 rounded-lg text-sm leading-relaxed"
                style={{ background: 'rgba(245,158,11,0.10)', border: '1px solid rgba(245,158,11,0.25)', color: 'var(--foreground-secondary)' }}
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
              className="inline-flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-md"
              style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
            >
              <RotateCcw size={12} />
              Retry
            </button>
          </div>
        )}

        <SettingsSectionNav
          label="AI configuration sections"
          sections={[{ id: 'providers', label: 'Providers' }, { id: 'models', label: 'Model routing' }, { id: 'search', label: 'Search' }, { id: 'voice', label: 'Voice' }]}
          value={section}
          onChange={setSection}
        />
        <section hidden={section !== 'providers'} className="mb-8">
          <h3
            className="text-sm font-semibold mb-3"
            style={{ color: 'var(--muted)', fontFamily: 'var(--font-heading)' }}
          >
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
      className="p-4 rounded-lg"
      style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
    >
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          {isOllama ? <Server size={14} /> : <KeyRound size={14} />}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>{label}</p>
            {refused ? (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded"
                style={{ background: 'color-mix(in srgb, var(--error) 15%, transparent)', color: 'var(--error)' }}
              >
                Key refused
              </span>
            ) : configured ? (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded"
                style={{ background: 'rgba(34,197,94,0.15)', color: 'var(--success, #22c55e)' }}
              >
                Configured
              </span>
            ) : envFallback && !isOllama ? (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
              >
                env provider available
              </span>
            ) : (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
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
            className="text-sm font-medium px-3 py-1.5 rounded-md flex-shrink-0"
            style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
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
              className="mb-2 px-3 py-2 text-sm rounded"
              style={{ background: 'var(--danger-subtle)', color: 'var(--error)' }}
            >
              {err}
            </div>
          )}
          <div className="flex gap-2">
            <div className="relative flex-1">
              <input
                type={reveal || isOllama ? 'text' : 'password'}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={placeholder}
                autoFocus
                className="w-full h-9 px-3 pr-9 text-sm rounded-md outline-none font-mono"
                style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
              />
              {!isOllama && (
                <button
                  type="button"
                  onClick={() => setReveal((r) => !r)}
                  aria-label={reveal ? 'Hide' : 'Reveal'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1"
                  style={{ color: 'var(--muted)' }}
                >
                  {reveal ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              )}
            </div>
            <button
              onClick={save}
              disabled={saving || !value.trim()}
              className="h-9 px-3 flex items-center gap-1.5 text-sm font-medium rounded-md disabled:opacity-50"
              style={{ background: 'var(--settings-action)', color: 'white' }}
            >
              <Save size={12} />
              {saving ? '...' : 'Save'}
            </button>
            <button
              onClick={() => { setEditing(false); setValue(''); setErr(''); }}
              className="h-9 px-3 text-sm font-medium rounded-md"
              style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
            >
              Cancel
            </button>
            {configured && (
              <button
                onClick={clear}
                disabled={saving}
                title="Clear stored value"
                className="h-9 px-3 flex items-center gap-1.5 text-sm font-medium rounded-md disabled:opacity-50"
                style={{ background: 'var(--surface)', color: 'var(--error)', border: '1px solid var(--border)' }}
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
      className="p-4 rounded-lg"
      style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
    >
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <Sparkles size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>{label}</p>
          <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
            {description}
          </p>
          <p className="text-[11px] mt-1 font-mono break-words" style={{ color: current ? 'var(--foreground-secondary)' : 'var(--muted)' }}>
            {current ? `${current.provider} · ${current.model}${current.reasoning_effort ? ` · ${current.reasoning_effort} reasoning` : ''}${current.baseUrl ? ` · ${current.baseUrl}` : ''}` : task === 'reason' && cfg.reason_provider ? `Default · ${cfg.reason_provider.provider} · ${cfg.reason_provider.model}${cfg.reason_provider.ready ? '' : ' · unavailable'}` : 'Default — uses the first configured provider'}
          </p>
          {task === 'reason' && cfg.reason_provider && !cfg.reason_provider.ready && cfg.reason_provider.reason ? (
            <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--warning, #f59e0b)' }}>
              {onPageReasonText(cfg.reason_provider.reason)}
            </p>
          ) : !cfg.hosted && current && isCustomRouteAddress(current.provider, current.baseUrl) && !cfg.api_keys[current.provider]?.configured ? (
            <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--warning, #f59e0b)' }}>
              This {PROVIDER_LABELS[current.provider]} route uses a custom address, so it needs a workspace API key. Add one under Providers.
            </p>
          ) : null}
        </div>
        {!editing && (
          <div className="flex gap-2 flex-shrink-0">
            <button
              onClick={() => { setEditing(true); setProvider(current?.provider ?? effectiveReason?.provider ?? 'anthropic'); setModel(current?.model ?? effectiveReason?.model ?? ''); setReasoningEffort(current?.reasoning_effort ?? ''); setBaseUrl(current?.baseUrl ?? ''); setErr(''); }}
              className="text-sm font-medium px-3 py-1.5 rounded-md"
              style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
            >
              {current ? 'Edit' : 'Set'}
            </button>
            {current && (
              <button
                onClick={reset}
                disabled={saving}
                title="Reset to default"
                className="text-sm font-medium px-2 py-1.5 rounded-md disabled:opacity-50"
                style={{ background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}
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
              className="mb-2 px-3 py-2 text-sm rounded"
              style={{ background: 'var(--danger-subtle)', color: 'var(--error)' }}
            >
              {err}
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            <select
              value={provider}
              aria-label={`${label} provider`}
              onChange={(e) => setProvider(e.target.value as Provider)}
              className="h-9 px-2 text-sm rounded-md outline-none"
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
            >
              <option value="anthropic">anthropic</option>
              <option value="openai">openai</option>
              <option value="openrouter">openrouter</option>
              {!cfg.hosted && <option value="ollama">ollama</option>}
            </select>
            <input
              type="text"
              value={model}
              aria-label={`${label} model`}
              onChange={(e) => setModel(e.target.value)}
              placeholder="e.g. claude-sonnet-5-5"
              className="flex-1 min-w-[200px] h-9 px-3 text-sm rounded-md outline-none font-mono"
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
            />
            <button
              onClick={save}
              disabled={saving}
              className="h-9 px-3 text-sm font-medium rounded-md disabled:opacity-50"
              style={{ background: 'var(--settings-action)', color: 'white' }}
            >
              {saving ? '...' : 'Save'}
            </button>
            <button
              onClick={() => { setEditing(false); setErr(''); }}
              className="h-9 px-3 text-sm font-medium rounded-md"
              style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
            >
              Cancel
            </button>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
              Reasoning effort
              <input aria-label={`${label} reasoning effort`} value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value)} maxLength={32} placeholder="Provider default"
                className="mt-1 w-full min-w-0 h-9 px-3 rounded-md outline-none"
                style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }} />
              <span className="mt-1 block text-xs" style={{ color: 'var(--muted)' }}>Use a value supported by your model, such as medium. Leave blank for its default.</span>
            </label>
            {!cfg.hosted && (
            <label className="text-sm" style={{ color: 'var(--foreground-secondary)' }}>
              Custom endpoint
              <input aria-label={`${label} custom endpoint`} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="Provider default" className="mt-1 w-full min-w-0 h-9 px-3 rounded-md outline-none"
                style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }} />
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
    <div className="p-4 rounded-lg" style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <Database size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>Vector embeddings</p>
            {off ? (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
              >
                Disabled
              </span>
            ) : cfg.embed.has_key ? (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded inline-flex items-center gap-1"
                style={{ background: 'rgba(34,197,94,0.15)', color: 'var(--success, #22c55e)' }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--success, #22c55e)' }} />
                Embedding provider available
              </span>
            ) : (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded inline-flex items-center gap-1"
                style={{ background: 'rgba(245,158,11,0.15)', color: 'var(--warning, #f59e0b)' }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--warning, #f59e0b)' }} />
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
          <div className="px-3 py-2 text-sm rounded" style={{ background: 'var(--danger-subtle)', color: 'var(--error)' }}>
            {err}
          </div>
        )}

        <div>
          <label className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Provider
          </label>
          <div
            className="inline-flex gap-1 p-1 rounded-md"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
          >
            {(['openai', 'off'] as const).map((opt) => {
              const active = provider === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setProvider(opt)}
                  className="px-3 h-7 text-sm font-medium rounded transition-colors"
                  style={{
                    background: active ? 'var(--card-bg)' : 'transparent',
                    color: active ? 'var(--foreground)' : 'var(--muted)',
                    boxShadow: active ? '0 1px 2px rgba(0,0,0,0.2)' : 'none',
                  }}
                >
                  {opt === 'openai' ? 'OpenAI-compatible' : 'Off'}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Model
          </label>
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={DEFAULT_EMBED_MODEL}
            disabled={off}
            className="w-full h-9 px-3 text-sm rounded-md outline-none font-mono disabled:opacity-50"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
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
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={DEFAULT_EMBED_BASE_URL}
            disabled={off}
            className="w-full h-9 px-3 text-sm rounded-md outline-none font-mono disabled:opacity-50"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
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
            className="h-9 px-3 flex items-center gap-1.5 text-sm font-medium rounded-md disabled:opacity-50"
            style={{ background: 'var(--settings-action)', color: 'white' }}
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
    <div className="p-4 rounded-lg" style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <Mic size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>Transcription provider</p>
            <span
              className="text-[10px] px-1.5 py-0.5 rounded font-mono"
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
          <div className="px-3 py-2 text-sm rounded" style={{ background: 'var(--danger-subtle)', color: 'var(--error)' }}>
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
                  style={{ accentColor: 'var(--accent)' }}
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
            className="text-sm inline-flex items-center gap-1 disabled:opacity-50"
            style={{ color: 'var(--muted)' }}
          >
            <RotateCcw size={11} />
            Reset to env default
          </button>
          <button
            onClick={save}
            disabled={saving || !dirty}
            className="h-9 px-3 flex items-center gap-1.5 text-sm font-medium rounded-md disabled:opacity-50"
            style={{ background: 'var(--settings-action)', color: 'white' }}
          >
            <Save size={12} />
            {saving ? '...' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
