'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowRight, Loader2 } from 'lucide-react';
import { AuthAlert, AuthCard, AuthScreen, RevealButton } from '@/components/auth-screen';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';

type Provider = 'anthropic' | 'openai' | 'openrouter' | 'ollama';

const TABS: { id: Provider; label: string; placeholder: string; blurb: string; isUrl?: boolean }[] = [
  { id: 'ollama', label: 'Ollama', placeholder: 'http://localhost:11434', blurb: 'Run open-source models on your own machine.', isUrl: true },
  { id: 'openrouter', label: 'OpenRouter', placeholder: 'sk-or-...', blurb: 'Use a managed router when you want access to several hosted model families.' },
  { id: 'anthropic', label: 'Anthropic', placeholder: 'sk-ant-...', blurb: 'Use Claude models with a workspace-owned Anthropic key.' },
  { id: 'openai', label: 'OpenAI', placeholder: 'sk-...', blurb: 'Use OpenAI models with a workspace-owned OpenAI key.' },
];

export default function SetupAIPage() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const [tab, setTab] = useState<Provider>('ollama');
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  // The key was saved, but its provider could not be asked about it yet.
  const [savedNotice, setSavedNotice] = useState('');
  const [bootstrapped, setBootstrapped] = useState(false);
  const [hasEnvFallback, setHasEnvFallback] = useState(false);
  // Hosted Deft refuses Ollama (a server address), so it is not offered there.
  const [hosted, setHosted] = useState(false);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      router.replace('/login');
      return;
    }
    api.get('/api/org/ai-config').then(async (r) => {
      if (!r.ok) { setBootstrapped(true); return; }
      const data = await r.json();
      // Only owners and admins can add a key; anyone else has nothing to do here.
      if (data.can_manage === false) {
        router.replace('/dashboard');
        return;
      }
      // Org-configured provider already exists — no reason to be here.
      const hasOrgKey = Object.values(data.api_keys ?? {}).some((k: any) => k?.configured);
      if (hasOrgKey) {
        router.replace('/dashboard');
        return;
      }
      setHasEnvFallback(Boolean(data.has_provider));
      if (data.hosted === true) {
        setHosted(true);
        setTab('anthropic');
      }
      setBootstrapped(true);
    }).catch(() => setBootstrapped(true));
  }, [authLoading, user, router]);

  const active = TABS.find((t) => t.id === tab)!;

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!value.trim()) {
      setErr('Enter a value to continue, or pick "Skip for now".');
      return;
    }
    setSaving(true);
    try {
      const body = active.isUrl ? { ollama_url: value.trim() } : { api_keys: { [tab]: value.trim() } };
      const r = await api.put('/api/org/ai-config', body);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Save failed');
      if (typeof j.key_notice === 'string' && j.key_notice) {
        setValue('');
        setSavedNotice(j.key_notice);
        return;
      }
      router.push('/dashboard');
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (authLoading || !bootstrapped) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--surface-lowest)]">
        <Loader2 size={20} className="animate-spin text-[var(--on-surface-variant)]" />
      </div>
    );
  }

  return (
    <AuthScreen width="lg">
      <AuthCard>
        <div className="flex flex-col gap-1.5">
          <h1 className="deft-page-title text-[var(--on-surface)]">
            {savedNotice ? 'Key saved' : hasEnvFallback ? 'AI is already on' : 'Choose your AI provider'}
          </h1>
          <p role={savedNotice ? 'status' : undefined} className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
            {savedNotice ? savedNotice : hasEnvFallback
              ? 'This Deft instance has a shared AI key configured at the server level, so the agent and AI features will work out of the box. You can still add a per-workspace key from Settings to override it.'
              : hosted
                ? 'Add a workspace-owned Anthropic, OpenAI or OpenRouter key. The core workspace keeps working without one.'
                : 'Deft can run with a local Ollama server or a workspace-owned managed provider key. Choose the model route that fits your self-hosting, data, and billing needs.'}
          </p>
        </div>

        {hasEnvFallback || savedNotice ? (
          <div className="mt-2 flex justify-end">
            <button onClick={() => router.push('/dashboard')} className="deft-btn deft-btn-primary">
              Continue <ArrowRight size={14} />
            </button>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="flex flex-col gap-4">
            <div role="group" aria-label="AI provider" className="flex flex-wrap gap-2">
              {TABS.filter((t) => !(hosted && t.isUrl)).map((t) => {
                const isActive = t.id === tab;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => { setTab(t.id); setValue(''); setErr(''); }}
                    className="deft-pill"
                    data-active={isActive}
                    aria-pressed={isActive}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>

            <p className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">
              {active.blurb}
            </p>

            {err && <AuthAlert role="alert">{err}</AuthAlert>}

            <div className="flex flex-col gap-1.5">
              <label htmlFor="setup-ai-value" className="deft-label">
                {active.isUrl ? 'Server URL' : 'API key'}
              </label>
              <div className="relative">
                <input
                  id="setup-ai-value"
                  type={reveal || active.isUrl ? 'text' : 'password'}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder={active.placeholder}
                  autoFocus
                  className="deft-input pr-12 font-mono"
                />
                {!active.isUrl && (
                  <RevealButton shown={reveal} onToggle={() => setReveal((r) => !r)} showLabel="Reveal" hideLabel="Hide" />
                )}
              </div>
              <p className="text-[12px] leading-relaxed text-[var(--on-surface-variant)]">
                Stored encrypted in this workspace only. We never log keys, and only send model requests to the provider you configure.
              </p>
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <Link href="/dashboard" className="deft-btn deft-btn-ghost -ml-4">
                Skip for now
              </Link>
              <button type="submit" disabled={saving} aria-busy={saving} className="deft-btn deft-btn-primary ml-auto">
                {saving ? (active.isUrl ? 'Saving…' : 'Checking the key…') : <>Save and continue <ArrowRight size={14} /></>}
              </button>
            </div>

            <p className="text-[12px] leading-relaxed text-[var(--on-surface-variant)]">
              You can add or change this later from Settings / AI.
            </p>
          </form>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
