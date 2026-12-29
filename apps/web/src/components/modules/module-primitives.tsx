'use client';

import {
  BookOpen,
  Boxes,
  BriefcaseBusiness,
  CalendarDays,
  CircleAlert,
  ContactRound,
  Database,
  FolderKanban,
  Loader2,
  Package,
  RefreshCw,
  Settings2,
  TableProperties,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import { EmptyState } from '@/components/empty-state';
import { MODULE_SETTINGS_HREF } from '@/lib/module-navigation';
import type { ModuleActionFailure } from '@/lib/modules';

const MODULE_ICONS: Record<string, LucideIcon> = {
  book: BookOpen,
  briefcase: BriefcaseBusiness,
  calendar: CalendarDays,
  contacts: ContactRound,
  contact: ContactRound,
  database: Database,
  folder: FolderKanban,
  package: Package,
  table: TableProperties,
  users: UsersRound,
  boxes: Boxes,
};

export function ModuleIcon({ token, size = 18 }: { token?: string | null; size?: number }) {
  const Icon = token ? MODULE_ICONS[token.toLowerCase()] ?? Boxes : Boxes;
  return <Icon size={size} strokeWidth={1.6} aria-hidden />;
}

export function ModuleLoadingState({ label = 'Loading apps…' }: { label?: string }) {
  return (
    <div className="flex min-h-[240px] flex-col items-center justify-center gap-3" role="status">
      <Loader2 size={22} className="animate-spin" style={{ color: 'var(--primary)' }} />
      <span className="text-[0.8125rem]" style={{ color: 'var(--on-surface-variant)' }}>{label}</span>
    </div>
  );
}

export function ModuleOffState({ canManage }: { canManage: boolean }) {
  return (
    <EmptyState
      icon={<Settings2 size={20} style={{ color: 'var(--outline)' }} />}
      title="This app is off"
      description="Its records are kept. A workspace owner or admin can turn it back on in Settings → Apps."
      action={canManage ? { label: 'Open app settings', href: MODULE_SETTINGS_HREF } : undefined}
    />
  );
}

/** For the page of an app that was deleted while it was open, or that was never at this address. */
export function ModuleGoneState() {
  return (
    <div role="alert">
      <EmptyState
        icon={<Settings2 size={20} style={{ color: 'var(--outline)' }} />}
        title="This app is not there any more"
        description="An owner or admin may have deleted it. They can bring it back for 30 days in Settings → Apps."
        action={{ label: 'Go to Apps', href: MODULE_SETTINGS_HREF }}
      />
    </div>
  );
}

export function ModuleErrorState({
  isGuest,
  message,
  onRetry,
}: {
  isGuest: boolean;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 px-5 text-center" role="alert">
      <span className="flex h-10 w-10 items-center justify-center rounded-xl" style={{ background: 'var(--danger-subtle)', color: 'var(--error)' }}>
        <CircleAlert size={20} />
      </span>
      <div>
        <p className="text-[0.875rem] font-semibold" style={{ color: 'var(--on-surface)' }}>
          {isGuest ? 'Guests can’t open workspace apps' : 'Apps could not be loaded'}
        </p>
        <p className="mt-1 max-w-sm text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
          {isGuest ? 'Ask a workspace admin about becoming a member.' : message}
        </p>
      </div>
      {!isGuest && (
        <button
          type="button"
          onClick={onRetry}
          className="deft-btn deft-btn-secondary"
        >
          <RefreshCw size={14} /> Retry
        </button>
      )}
    </div>
  );
}

/** Why an action on a record failed. When the record on the page is out of date, a button loads it again. */
export function ModuleActionError({ failure, onRefresh, className = '' }: {
  failure: ModuleActionFailure;
  onRefresh: () => void;
  className?: string;
}) {
  return (
    <div role="alert" className={`rounded-lg px-3 py-2 text-[0.8125rem] ${className}`} style={{ color: 'var(--on-surface)', background: 'var(--danger-subtle)' }}>
      <p className="whitespace-pre-line break-words">{failure.message}</p>
      {failure.refresh && (
        <button type="button" onClick={onRefresh} className="deft-btn deft-btn-secondary mt-2">
          <RefreshCw size={14} aria-hidden /> Refresh
        </button>
      )}
    </div>
  );
}

export function ModuleStatusBadge({ enabled }: { enabled: boolean }) {
  return (
    <span
      className="rounded-full px-2 py-0.5 text-[0.6875rem] font-medium"
      style={{
        background: enabled ? 'var(--status-done-bg)' : 'var(--status-neutral-bg)',
        color: enabled ? 'var(--status-done-fg)' : 'var(--status-neutral-fg)',
      }}
    >
      {enabled ? 'On' : 'Off'}
    </span>
  );
}
