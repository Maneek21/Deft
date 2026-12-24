'use client';

import { useState } from 'react';
import { useAvatarPhoto } from '@/lib/avatar-photos';
import { Logo } from './brand/logo';

/**
 * The workspace's own logo, whole, in a square. While it is on its way, or
 * cannot be read, the square has the first letter of the name.
 */
export function WorkspaceLogoTile({ picture, name, size, alt = '', onBroken }: {
  picture: string | null;
  name: string;
  size: number;
  /** Only where the name is not written beside it. */
  alt?: string;
  onBroken?: () => void;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const radius = size < 32 ? 'rounded-[6px]' : 'rounded-[10px]';
  if (picture && picture !== broken) {
    return (
      <img src={picture} alt={alt} data-workspace-logo="" onError={() => { setBroken(picture); onBroken?.(); }}
        className={`${radius} flex-shrink-0 object-contain`} style={{ width: size, height: size }} />
    );
  }
  return (
    <span role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true} data-workspace-logo="letter"
      className={`${radius} flex flex-shrink-0 items-center justify-center bg-[var(--surface-container-high)] font-semibold text-[var(--on-surface-variant)]`}
      style={{ width: size, height: size, fontSize: Math.max(12, Math.round(size * 0.42)) }}>
      {Array.from(name.trim())[0]?.toUpperCase()}
    </span>
  );
}

/** The logo of the signed-in workspace, by its address. */
export function WorkspaceLogo({ logoUrl, ...tile }: { logoUrl: string; name: string; size: number; alt?: string }) {
  return <WorkspaceLogoTile picture={useAvatarPhoto(logoUrl)} {...tile} />;
}

/** The top of the side menu: the workspace's logo and name, or Deft's logo over the name while it has none. */
export function WorkspaceBrand({ org }: { org: { name: string; logo_url?: string | null } | null }) {
  if (org?.logo_url) {
    return (
      <span className="flex min-w-0 items-center gap-2">
        <WorkspaceLogo name={org.name} logoUrl={org.logo_url} size={28} />
        <span data-workspace-name="" title={org.name} className="min-w-0 truncate text-[14px] font-semibold text-[var(--on-surface)]">{org.name}</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col items-start">
      <Logo variant="wordmark" className={`${org ? 'h-6' : 'h-7'} w-auto flex-shrink-0`} priority />
      {org && <span data-workspace-name="" title={org.name} className="max-w-full truncate text-[12px] leading-4 text-[var(--on-surface-variant)]">{org.name}</span>}
    </span>
  );
}
