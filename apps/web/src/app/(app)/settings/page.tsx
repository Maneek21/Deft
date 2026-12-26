'use client';

import { useEffect, useMemo, useState } from 'react';
import { PersonAvatar } from '@/components/person-avatar';
import { ConfirmEmailLine } from '@/components/confirm-email';
import Link from 'next/link';
import { useTheme } from '@/components/theme-provider';
import { useAuth } from '@/lib/auth-context';
import { getSettingsNavGroups } from '@/lib/settings-navigation';
import {
  Bot,
  Boxes,
  Building2,
  CalendarDays,
  ChevronRight,
  Moon,
  Search,
  Settings2,
  Sun,
  UserRound,
  Users,
  Workflow,
} from 'lucide-react';

const overviewLinks = [
  { href: '/settings/profile', icon: UserRound },
  { href: '/settings/workspace', icon: Building2 },
  { href: '/settings/members', icon: Users },
  { href: '/settings/teams', icon: Users },
  { href: '/settings/apps', icon: Boxes },
  { href: '/settings/calendar', icon: CalendarDays },
  { href: '/settings/mcp-access', icon: Workflow },
  { href: '/settings/agent-employees', icon: Bot },
] as const;

export default function SettingsPage() {
  const { theme, setMode } = useTheme();
  const { user, org } = useAuth();
  const [query, setQuery] = useState('');
  // Set when an admin-only page sent the reader here (settings/members/admin-only-route.tsx).
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    setUnavailable(new URLSearchParams(window.location.search).get('unavailable') === '1');
  }, []);
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const groups = getSettingsNavGroups(user?.role ?? 'member');
  const availableItems = groups.flatMap((group) => group.items);
  const overviewCards = overviewLinks.flatMap(({ href, icon }) => {
    const item = availableItems.find((candidate) => candidate.href === href);
    return item ? [{ title: item.name, body: item.description, href, icon }] : [];
  });
  const results = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return [];
    return availableItems.filter((item) => `${item.name} ${item.description}`.toLowerCase().includes(normalized));
  }, [availableItems, query]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-5 py-8 md:px-8 md:py-10">
        <header className="mb-6">
          <div className="mb-3 inline-flex items-center gap-2 rounded-full px-3 py-1 text-[11px] font-semibold" style={{ background: 'var(--surface-container-low)', color: 'var(--text-secondary)' }}>
            <Settings2 size={13} /> Workspace controls
          </div>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Settings</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6" style={{ color: 'var(--text-secondary)' }}>
            Manage your account and the parts of the workspace you are responsible for.
          </p>
        </header>

        {unavailable && (
          <p role="status" data-testid="settings-page-not-available" className="mb-4 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
            That page is not available.
          </p>
        )}

        <ConfirmEmailLine />

        <div className="relative mb-6">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-tertiary)' }} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a setting..."
            className="deft-input w-full pl-10"
          />
          {query.trim() && (
            <div className="absolute left-0 right-0 top-full z-20 mt-2 overflow-hidden rounded-2xl border border-[var(--ghost-border)] bg-[var(--surface-container)] shadow-[var(--shadow-pop)]">
              {results.length === 0 ? (
                <p className="px-4 py-5 text-[13px]" style={{ color: 'var(--text-secondary)' }}>No settings match “{query}”.</p>
              ) : results.map((item) => (
                <Link key={item.href} href={item.href} className="flex items-center justify-between gap-4 border-b px-4 py-3 last:border-b-0" style={{ borderColor: 'var(--border-default)' }}>
                  <span className="min-w-0"><span className="block text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>{item.name}</span><span className="block truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{item.description}</span></span>
                  <ChevronRight size={15} style={{ color: 'var(--accent)' }} />
                </Link>
              ))}
            </div>
          )}
        </div>

        <section className="mb-6 grid gap-3 md:grid-cols-[minmax(0,1fr)_auto]">
          <Link href="/settings/profile" className="deft-soft-card flex min-w-0 items-center gap-3 p-4">
            <PersonAvatar name={user?.name} avatarUrl={user?.avatar_url} size={44} />
            <div className="min-w-0 flex-1"><div className="truncate text-[14px] font-semibold" style={{ color: 'var(--foreground)' }}>{user?.name || 'Unknown user'}</div><div className="truncate text-[12px]" style={{ color: 'var(--text-tertiary)' }}>{org?.name || user?.email || 'Workspace'}</div></div>
            <ChevronRight size={16} style={{ color: 'var(--accent)' }} />
          </Link>
          <div className="deft-soft-card flex flex-wrap items-center gap-1 p-1.5" aria-label="Theme">
            <button type="button" onClick={() => setMode('light')} className="deft-pill" data-active={theme === 'light'} style={{ background: theme === 'light' ? 'var(--accent-subtle)' : 'transparent', color: theme === 'light' ? 'var(--accent)' : 'var(--text-secondary)' }}><Sun size={15} /> Light</button>
            <button type="button" onClick={() => setMode('dark')} className="deft-pill" data-active={theme === 'dark'} style={{ background: theme === 'dark' ? 'var(--accent-subtle)' : 'transparent', color: theme === 'dark' ? 'var(--accent)' : 'var(--text-secondary)' }}><Moon size={15} /> Dark</button>
            <Link href="/settings/appearance" className="deft-pill" style={{ color: 'var(--accent)' }}>Appearance <ChevronRight size={13} /></Link>
          </div>
        </section>

        <section>
          <h2 className="deft-section-title mb-3 text-[var(--on-surface)]">Common settings</h2>
          <div className="grid gap-3 md:grid-cols-2">
            {overviewCards.map(({ title, body, href, icon: Icon }) => (
              <Link key={href} href={href} className="deft-soft-card group flex items-start gap-3 p-4">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-container-low)] text-[var(--primary)]"><Icon size={17} /></div>
                <div className="min-w-0 flex-1"><h3 className="text-[14px] font-semibold" style={{ color: 'var(--foreground)' }}>{title}</h3><p className="mt-1 text-[12px] leading-5" style={{ color: 'var(--text-secondary)' }}>{body}</p></div>
                <ChevronRight size={15} className="mt-1 transition-transform group-hover:translate-x-0.5" style={{ color: 'var(--accent)' }} />
              </Link>
            ))}
          </div>
        </section>

        {isAdmin && (
          <section className="mt-6 border-t pt-5" style={{ borderColor: 'var(--border-default)' }}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div><h2 className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>Developer & operator</h2><p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>Service credentials and the license and source code are in Developer & operator. Task rules and recovery are in Work management.</p></div>
              <Link href="/settings/api-access" className="deft-btn deft-btn-secondary">Service API access <ChevronRight size={13} /></Link>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
