'use client';

import type { ReactNode } from 'react';
import type { AgentAccessProfile } from '@/components/agent-access-preset-section';
import { ownAgentAnswersOnly, ownAgentKind, ownAgentSharedNote } from '@/lib/agent-bridge-setup';

/**
 * Who can use someone's own Claude or Codex: only they can, so there is no choice to make. An agent that was shared
 * before keeps the choice (`children`), with a line on what our program does. Every other agent has just the choice.
 */
export function OwnAgentAccess({ runtimeKind, profile, viewerId, children }: {
  runtimeKind: string | null | undefined;
  profile: AgentAccessProfile | null;
  viewerId: string | null;
  children: ReactNode;
}) {
  const kind = ownAgentKind(runtimeKind);
  if (!kind || !profile) return <>{children}</>;
  const owner = profile.owner_user_id !== null && profile.owner_user_id === viewerId ? null : profile.owner_name ?? 'its owner';
  if (profile.preset !== 'private' || (profile.allowed_user_ids?.length ?? 0) > 0) {
    return (
      <>
        <p role="note" className="deft-soft-card p-4 text-sm text-[var(--on-surface)]">{ownAgentSharedNote(kind, owner)}</p>
        {children}
      </>
    );
  }
  return (
    <section className="deft-soft-card min-w-0 p-5 text-sm" aria-label="Who can use this agent">
      <h2 className="text-base font-semibold text-[var(--on-surface)]">Who can use this agent</h2>
      <p className="mt-1 text-[var(--on-surface-variant)]">{ownAgentAnswersOnly(kind, owner)}</p>
    </section>
  );
}
