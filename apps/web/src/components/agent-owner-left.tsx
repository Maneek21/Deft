'use client';

import { useState } from 'react';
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
  if (!agent.owner_left) return null;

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
      {asking && (
        <div role="group" aria-label={`Take over ${agent.name}?`} className="mt-1.5">
          <p>
            You become {agent.name}’s owner. It is paused, its keys stop working, and it leaves private rooms and direct messages you’re not in.
            To use it again, resume it and make a new key.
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
