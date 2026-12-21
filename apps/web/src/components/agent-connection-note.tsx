'use client';

import { useCallback, useState } from 'react';
import { useAgentStatusPoll } from '@/hooks/use-agent-status-poll';
import { api } from '@/lib/api';
import { useChatContext } from '@/lib/chat-context';

/** The part of GET /api/agent-employees/:id/developer that says how the agent is doing, in the server's words. */
export type AgentConnection = {
  employee: { user_id?: string; name?: string };
  /** False when the agent does not answer the person reading this. */
  viewer_can_use?: boolean;
  channel: { recovery: { state: string; title: string; detail: string } };
};

const WAITING_MS = 5_000;
const CONNECTED_MS = 15_000;

export function AgentAccessEnded() {
  return <p role="alert" className="deft-soft-card m-5 p-4 text-sm">Your access has ended. Ask a workspace owner or admin for help.</p>;
}

/**
 * How a person's own @claude or @codex is doing, read again while the page is open: it says that the agent works as
 * soon as it does, and what to do next. Shown in the setup window and on the Developer page.
 */
export function AgentConnectionNote<T extends AgentConnection = AgentConnection>({
  employeeId, known, onRead, onRemoved, onForbidden, className,
}: {
  employeeId: string;
  known?: T;
  onRead?: (data: T) => void;
  onRemoved: () => void;
  onForbidden: () => void;
  className?: string;
}) {
  const { openDmWith } = useChatContext();
  const [latest, setLatest] = useState<T | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [hello, setHello] = useState<'opening' | 'failed' | null>(null);
  const connection = known ?? latest;
  const recovery = connection?.channel.recovery;
  const works = !unavailable && recovery?.state === 'ready' && connection?.viewer_can_use !== false;
  const check = useCallback(async (signal: AbortSignal) => {
    try {
      const res = await api.fetch(`/api/agent-employees/${employeeId}/developer`, { signal, requestTimeoutMs: 15_000 });
      if (signal.aborted) return;
      if (res.status === 403) return onForbidden();
      if (res.status === 404) {
        const body = await res.json();
        if (!signal.aborted && body?.code === 'AGENT_REMOVED') return onRemoved();
      } else if (res.ok) {
        const data = (await res.json()) as T;
        if (!signal.aborted) {
          setUnavailable(false);
          (onRead ?? setLatest)(data);
        }
        return;
      }
    } catch {
      // Retry without offering a direct message on the strength of an old reading.
    }
    if (!signal.aborted) setUnavailable(true);
  }, [employeeId, onRead, onRemoved, onForbidden]);
  useAgentStatusPoll(check, works ? CONNECTED_MS : WAITING_MS, !connection);

  if (unavailable) return <p role="status" className={className}>Could not check this agent. Trying again…</p>;
  if (!connection || !recovery) return null;
  const agentUserId = connection.employee.user_id;
  const sayHello = async () => {
    if (!agentUserId) return;
    setHello('opening');
    setHello((await openDmWith(agentUserId, connection.employee.name)) ? null : 'failed');
  };

  return (
    <div
      role="status"
      className={`rounded-xl px-3 py-2 text-xs text-[var(--on-surface)] ${works ? 'bg-[var(--status-done-bg)]' : 'bg-[var(--status-review-bg)]'} ${className ?? ''}`}
    >
      <div className="font-medium">{recovery.title}</div>
      <div className="mt-0.5 text-[var(--on-surface-variant)]">{recovery.detail}</div>
      {works && agentUserId && (
        <button type="button" onClick={() => void sayHello()} disabled={hello === 'opening'} className="deft-btn deft-btn-secondary deft-btn-sm mt-2">
          Say hello
        </button>
      )}
      {hello === 'failed' && <p role="alert" className="mt-2 text-[var(--danger)]">Could not open the direct message. Try again.</p>}
    </div>
  );
}
