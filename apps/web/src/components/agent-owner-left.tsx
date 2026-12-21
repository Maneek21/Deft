'use client';

import { useState } from 'react';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import type { AgentManagement } from '@/lib/agent-management';

export const OWNER_LEFT_LABEL = 'Its owner has left';

type OwnedAgent = { id: string; name: string; is_active: boolean; owner_left?: boolean; management?: AgentManagement };

/**
 * An agent whose owner is no longer in the workspace says so, and offers to
 * take it over or pause it to someone who may manage it. Draws nothing for
 * any other agent. The API checks both again.
 */
export function AgentOwnerLeft({ agent, onChanged, className = '' }: {
  agent: OwnedAgent;
  onChanged: () => void | Promise<void>;
  className?: string;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { user } = useAuth();
  if (!agent.owner_left || (user?.role !== 'owner' && user?.role !== 'admin')) return null;

  const send = async (action: 'take-over' | 'pause', failed: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post(`/api/agent-employees/${agent.id}/${action}`);
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? failed);
      }
      setAsking(false);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : failed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-owner-left={agent.id}
      className={`min-w-0 rounded-xl px-3 py-2 text-[12px] [overflow-wrap:anywhere] ${className}`}
      style={{ background: 'var(--status-review-bg)', color: 'var(--on-surface)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{OWNER_LEFT_LABEL}</span>
        {agent.management?.can_manage && !asking && (
          <span className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => setAsking(true)} className="deft-btn deft-btn-secondary deft-btn-sm" aria-label={`Take over ${agent.name}`}>
              Take over
            </button>
            {agent.is_active && (
              <button type="button" disabled={busy} onClick={() => void send('pause', `Could not pause ${agent.name}.`)} className="deft-btn deft-btn-ghost deft-btn-sm" aria-label={`Pause ${agent.name} now`}>
                Pause
              </button>
            )}
          </span>
        )}
      </div>
      {agent.management?.owner_only && !agent.management.can_manage && (
        <p className="mt-1">Only the workspace owner can take it over.</p>
      )}
      {agent.management?.can_manage && agent.is_active && !asking && (
        <p className="mt-1">If you pause {agent.name}, it cannot resume until someone takes it over.</p>
      )}
      {asking && (
        <div role="group" aria-label={`Take over ${agent.name}?`} className="mt-1.5">
          <p>
            You become {agent.name}’s owner. It is paused, its keys stop working, and you’ll need a new key to use it again.
            It keeps its settings, puts its private notes away and keeps access only to files, drives, tasks and conversations you can open.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => void send('take-over', `Could not take over ${agent.name}.`)} className="deft-btn deft-btn-primary deft-btn-sm">
              {busy ? 'Taking over…' : `Take over ${agent.name}`}
            </button>
            <button type="button" disabled={busy} onClick={() => setAsking(false)} className="deft-btn deft-btn-secondary deft-btn-sm">Cancel</button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-1.5">{error}</p>}
    </div>
  );
}
