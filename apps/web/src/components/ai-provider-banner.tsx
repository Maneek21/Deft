'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Sparkles, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { BottomNotice } from '@/components/bottom-notices';

export const AI_BANNER_DISMISS_KEY = 'deft-ai-banner-dismissed';

export type AIProviderBannerConfig = {
  has_provider?: boolean;
  has_reason_provider?: boolean;
  reason_provider?: { reason?: string } | null;
} | null;

export function bannerFromAiConfig(data: AIProviderBannerConfig): { title: string; body: string } | null {
  if (!data) return null;
  if (!data.has_provider) {
    return {
      title: 'AI features are off',
      body: 'Add a provider key to unlock Defty, summaries, classification, and more.',
    };
  }
  if (!data.has_reason_provider) {
    return {
      title: 'Defty needs a reasoning model',
      body: data.reason_provider?.reason || 'Configure a usable reasoning provider so Defty can answer and plan work.',
    };
  }
  return null;
}

export function AIProviderBanner({
  inline = false,
  initialConfig,
}: {
  inline?: boolean;
  initialConfig?: AIProviderBannerConfig;
} = {}) {
  const { user } = useAuth();
  const [dismissed, setDismissed] = useState(
    () => typeof window !== 'undefined' && sessionStorage.getItem(AI_BANNER_DISMISS_KEY) === '1',
  );
  const [fetchedBanner, setFetchedBanner] = useState<{ title: string; body: string } | null>(null);

  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const hasInitial = initialConfig !== undefined;

  useEffect(() => {
    if (hasInitial || !isAdmin || dismissed) return;
    let cancelled = false;
    api.get('/api/org/ai-config').then(async (r) => {
      if (cancelled) return;
      if (!r.ok) return;
      const data = await r.json();
      setFetchedBanner(bannerFromAiConfig(data));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [hasInitial, isAdmin, dismissed]);

  const banner = !isAdmin || dismissed
    ? null
    : hasInitial
      ? bannerFromAiConfig(initialConfig)
      : fetchedBanner;

  if (!banner) return null;

  const dismiss = () => {
    if (typeof window !== 'undefined') sessionStorage.setItem(AI_BANNER_DISMISS_KEY, '1');
    setDismissed(true);
    setFetchedBanner(null);
  };

  const card = (
    <div
      role="status"
      className={`flex items-center gap-3 px-4 py-3 rounded-lg ${inline ? 'mb-4' : 'shadow-lg'}`}
      style={{
        background: 'var(--surface-container-low)',
        border: '1px solid var(--outline-variant)',
      }}
    >
      <div
        className="w-7 h-7 rounded-md flex items-center justify-center flex-shrink-0"
        style={{ background: 'var(--accent-muted)', color: 'var(--accent)' }}
      >
        <Sparkles size={14} />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>
          {banner.title}
        </p>
        <p className="text-[12px] leading-snug" style={{ color: 'var(--on-surface-variant)' }}>
          {banner.body}
        </p>
      </div>
      <Link
        href="/settings/ai"
        className="text-[12px] font-medium px-3 py-1.5 rounded-md flex-shrink-0"
        style={{ background: 'var(--accent-fill)', color: 'white' }}
      >
        Configure
      </Link>
      <button
        onClick={dismiss}
        aria-label="Dismiss"
        className="p-1 rounded flex-shrink-0"
        style={{ color: 'var(--on-surface-variant)' }}
      >
        <X size={14} />
      </button>
    </div>
  );

  // When rendered standalone without preloaded config, stay in the shell's fixed
  // bottom notice column so a late /api/org/ai-config response never shifts the page (164 S2).
  return inline ? card : <BottomNotice>{card}</BottomNotice>;
}
