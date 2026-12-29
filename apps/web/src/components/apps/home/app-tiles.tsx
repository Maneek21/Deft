'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { AppWindow, Bell, Bot, Download, FileUp, Loader2, OctagonMinus, Power, RefreshCw, RotateCcw, type LucideIcon } from 'lucide-react';
import { hasRemindersPage, remindersHref } from '@/lib/app-date-reminders';
import { ModuleIcon } from '@/components/modules/module-primitives';
import { statusVisual } from '@/lib/task-visuals';
import type { AppInstallation } from '@/lib/apps';
import type { BundledModule, ModuleInstallation } from '@/lib/modules';

export type AgentAccess = 'none' | 'read' | 'write';

type Tone = 'on' | 'off' | 'review' | 'failed';

const TONES: Record<Tone, { background: string; color: string }> = {
  on: { background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' },
  off: { background: 'var(--status-neutral-bg)', color: 'var(--status-neutral-fg)' },
  review: { background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' },
  failed: { background: 'var(--status-blocked-bg)', color: 'var(--status-blocked-fg)' },
};

/** Each state has a shape as well as its colour, the same shapes a task's status uses. */
export const STATE_SHAPES: Record<Tone, LucideIcon> = {
  on: statusVisual('done').icon,
  off: statusVisual('todo').icon,
  review: statusVisual('in_review').icon,
  failed: OctagonMinus,
};

export function StatusPill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Shape = STATE_SHAPES[tone];
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium" style={TONES[tone]}>
      <Shape size={12} aria-hidden />
      {children}
    </span>
  );
}

export function TileShell({ children }: { children: ReactNode }) {
  return (
    <article className="deft-soft-card flex min-w-0 flex-col p-4">
      {children}
    </article>
  );
}

export function TileHeading({ icon, name, status, meta }: { icon: ReactNode; name: string; status?: ReactNode; meta: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg" style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}>
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 text-[0.875rem] font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{name}</h3>
          {status}
        </div>
        <p className="mt-1 text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>{meta}</p>
      </div>
    </div>
  );
}

export function Description({ text }: { text: string | null }) {
  return (
    <p className="mt-3 line-clamp-2 text-[0.75rem] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
      {text ?? 'Records, fields and views for your workspace.'}
    </p>
  );
}

const quiet = 'deft-btn deft-btn-secondary';
const primary = 'deft-btn deft-btn-primary';

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

export function AgentAccessPicker({ module, label, disabled, onChange }: { module: ModuleInstallation; label: string; disabled: boolean; onChange: (value: AgentAccess) => void }) {
  const name = module.manifest.name || module.slug;
  return (
    <label className="flex min-h-11 flex-wrap items-center gap-x-2 rounded-[var(--radius-md)] border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-[0.75rem] focus-within:ring-2 focus-within:ring-[var(--primary-container)] md:min-h-9 md:pointer-coarse:min-h-11!" style={{ color: 'var(--on-surface-variant)' }}>
      {/* A long name wraps in full, and the selector then stands under it: two names may differ only at the end. */}
      <span className="flex min-w-0 flex-auto items-center gap-2 py-1.5">
        <Bot size={14} className="shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
      </span>
      <select
        data-boxed
        value={module.agentAccess}
        onChange={(event) => onChange(event.target.value as AgentAccess)}
        disabled={disabled}
        className="ml-auto min-w-0 max-w-full self-stretch bg-transparent text-right text-[0.75rem] font-medium outline-none disabled:opacity-60 max-[720px]:min-h-11 pointer-coarse:min-h-11"
        style={{ color: 'var(--on-surface)' }}
        aria-label={`What Defty and agents can do in ${name}`}
      >
        <option value="none">No access</option>
        <option value="read">Read</option>
        <option value="write">Read and write</option>
      </select>
    </label>
  );
}

/** To the reminders of an app whose records have a date, or had one. */
export function RemindersLink({ module, label = 'Reminders' }: { module: ModuleInstallation; label?: string }) {
  if (!hasRemindersPage(module)) return null;
  return (
    <Link href={remindersHref(module.slug)} className="mt-1.5 inline-flex min-h-11 items-center gap-2 self-start text-[0.75rem] font-medium [overflow-wrap:anywhere] md:min-h-8 md:pointer-coarse:min-h-11!" style={{ color: 'var(--primary)' }} aria-label={`Reminders for ${module.manifest.name || module.slug}`}>
      <Bell size={14} className="shrink-0" aria-hidden /> {label}
    </Link>
  );
}

export function moduleTileMeta(module: ModuleInstallation): string {
  if (module.owningAppInstallationId) return [`v${module.manifest.version ?? '—'}`, 'Part of an App Kit package'].join(' · ');
  const origin = module.source === 'sideloaded' ? 'Built in this workspace' : module.source === 'bundled' ? 'Comes with Deft' : 'Installed';
  return [`v${module.manifest.version ?? '—'}`, origin, plural(module.manifest.collections.length, 'record type')].join(' · ');
}

export function ModuleAppTile({
  module,
  bundled,
  canManage,
  busy,
  locked = false,
  onToggle,
  onAgentAccess,
  onUploadVersion,
  onBundledUpdate,
  extraActions,
}: {
  module: ModuleInstallation;
  bundled: BundledModule | null;
  canManage: boolean;
  busy: boolean;
  /** True while any action on the page runs: every control waits. */
  locked?: boolean;
  onToggle: () => void;
  onAgentAccess: (value: AgentAccess) => void;
  onUploadVersion: () => void;
  onBundledUpdate: () => void;
  extraActions?: ReactNode;
}) {
  const name = module.manifest.name || module.slug;
  const owned = Boolean(module.owningAppInstallationId);
  const disabled = busy || locked;
  return (
    <TileShell>
      <TileHeading
        icon={<ModuleIcon token={module.manifest.icon} size={20} />}
        name={name}
        status={<StatusPill tone={module.enabled ? 'on' : 'off'}>{module.enabled ? 'On' : 'Off'}</StatusPill>}
        meta={moduleTileMeta(module)}
      />
      <Description text={module.manifest.description} />
      {canManage && <div className="mt-3"><AgentAccessPicker module={module} label="Defty and agents" disabled={disabled} onChange={onAgentAccess} /></div>}
      {canManage && <RemindersLink module={module} />}
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-4">
        {module.enabled ? (
          <Link href={`/modules/${encodeURIComponent(module.slug)}`} className={`${quiet} flex-1`}>
            Open
          </Link>
        ) : (
          <span className="flex-1 text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>Off. Its records are kept.</span>
        )}
        {canManage && !owned && (
          <button
            type="button"
            onClick={onToggle}
            disabled={disabled}
            className={module.enabled ? quiet : primary}
            aria-label={`${module.enabled ? 'Turn off' : 'Turn on'} ${name}`}
          >
            {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Power size={14} aria-hidden />}
            {module.enabled ? 'Turn off' : 'Turn on'}
          </button>
        )}
      </div>
      {canManage && !owned && (module.source === 'sideloaded' || bundled?.updateAvailable || extraActions) && (
        <div className="mt-2 flex flex-wrap gap-2 border-t pt-3" style={{ borderColor: 'var(--ghost-border)' }}>
          {module.source === 'sideloaded' && (
            <button type="button" onClick={onUploadVersion} disabled={disabled} className={quiet} aria-label={`Upload a new version of ${name}`}>
              <FileUp size={14} aria-hidden /> Upload new version
            </button>
          )}
          {module.source === 'bundled' && bundled?.updateAvailable && (
            <button type="button" onClick={onBundledUpdate} disabled={disabled} className={primary}>
              <RefreshCw size={14} aria-hidden /> Update to v{bundled.version ?? 'latest'}
            </button>
          )}
          {extraActions}
        </div>
      )}
    </TileShell>
  );
}

const PACKAGE_STATES: Record<AppInstallation['state'], { tone: Tone; label: string }> = {
  active: { tone: 'on', label: 'On' },
  disabled: { tone: 'off', label: 'Off' },
  staged: { tone: 'review', label: 'Needs review' },
  failed: { tone: 'failed', label: 'Setup failed' },
};

export function PackageAppTile({ app, canManage, parts = [], locked = false, onAgentAccess }: {
  app: AppInstallation;
  canManage: boolean;
  /** The installed apps this package brought, each with its own agent access. */
  parts?: ModuleInstallation[];
  locked?: boolean;
  onAgentAccess?: (module: ModuleInstallation, value: AgentAccess) => void;
}) {
  const state = PACKAGE_STATES[app.state];
  const href = `/settings/apps/${encodeURIComponent(app.id)}`;
  const meta = `v${app.version} · App Kit package`;
  return (
    <TileShell>
      <TileHeading icon={<AppWindow size={20} aria-hidden />} name={app.name} status={<StatusPill tone={state.tone}>{state.label}</StatusPill>} meta={meta} />
      <Description text={app.manifest.description ?? null} />
      {canManage && onAgentAccess && parts.length > 0 && (
        <div className="mt-3 space-y-1.5" role="group" aria-label={`What Defty and agents can do in ${app.name}`}>
          {parts.map((part) => <AgentAccessPicker key={part.id} module={part} label={part.manifest.name || part.slug} disabled={locked} onChange={(value) => onAgentAccess(part, value)} />)}
        </div>
      )}
      <div className="mt-auto flex items-center gap-2 pt-4">
        <Link href={href} className={`${app.state === 'staged' && canManage ? primary : quiet} flex-1`}>
          {app.state === 'staged' && canManage ? 'Review and turn on' : canManage ? 'Manage' : 'Details'}
        </Link>
      </div>
    </TileShell>
  );
}

export function AvailableAppTile({
  module,
  canManage,
  busy,
  locked = false,
  onInstall,
  onRestore,
}: {
  module: BundledModule;
  canManage: boolean;
  busy: boolean;
  locked?: boolean;
  onInstall: () => void;
  /** Brings the deleted copy back, by its id. */
  onRestore: (id: string) => void;
}) {
  const deletedId = canManage ? module.recentlyDeletedId : undefined;
  return (
    <TileShell>
      <TileHeading icon={<ModuleIcon token={module.icon} size={20} />} name={module.name} status={deletedId && <StatusPill tone="off">Recently deleted</StatusPill>} meta={`v${module.version ?? '—'} · Comes with Deft`} />
      <Description text={module.description} />
      <div className="mt-auto pt-4">
        {deletedId ? (
          <button type="button" onClick={() => onRestore(deletedId)} disabled={busy || locked} className={`${quiet} w-full whitespace-normal`} aria-label={`Bring back ${module.name}`}>
            {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <RotateCcw size={14} aria-hidden />} Bring back
          </button>
        ) : <button
          type="button"
          onClick={onInstall}
          disabled={!canManage || busy || locked}
          className={`${canManage ? primary : quiet} w-full whitespace-normal`}
          aria-label={canManage ? `Install ${module.name}` : `Only owners and admins can install ${module.name}`}
        >
          {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Download size={14} aria-hidden />}
          {canManage ? 'Install' : 'Owners and admins install apps'}
        </button>}
      </div>
    </TileShell>
  );
}
