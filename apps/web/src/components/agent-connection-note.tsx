'use client';

import { useEffect, useState } from 'react';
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

/**
 * How a person's own @claude or @codex is doing, read again while the page is open: it says that the agent works as
 * soon as it does, and what to do next. Shown in the setup window and on the Developer page.
 */
export function AgentConnectionNote({ employeeId, known, className }: { employeeId: string; known?: AgentConnection; className?: string }) {
  const { openDmWith } = useChatContext();
  const [connection, setConnection] = useState<AgentConnection | null>(known ?? null);
  const [reads, setReads] = useState(0);
  const [hello, setHello] = useState<'opening' | 'failed' | null>(null);
  // The page has read it again itself: that is the newest.
  useEffect(() => { if (known) setConnection(known); }, [known]);

  const recovery = connection?.channel.recovery;
  const works = recovery?.state === 'ready';
  const wait = works ? CONNECTED_MS : connection || reads > 0 ? WAITING_MS : 0;
  useEffect(() => {
    let left = false;
    const timer = setTimeout(async () => {
      if (!document.hidden) {
        try {
          const res = await api.get(`/api/agent-employees/${employeeId}/developer`);
          if (res.ok) {
            const read = (await res.json()) as AgentConnection;
            if (!left) setConnection(read);
          }
        } catch {
          // What it said last stands until the next read.
        }
      }
      if (!left) setReads((count) => count + 1);
    }, wait);
    return () => { left = true; clearTimeout(timer); };
  }, [employeeId, reads, wait]);

  if (!recovery) return null;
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
      {works && agentUserId && connection.viewer_can_use !== false && (
        <button type="button" onClick={() => void sayHello()} disabled={hello === 'opening'} className="deft-btn deft-btn-secondary deft-btn-sm mt-2">
          Say hello
        </button>
      )}
      {hello === 'failed' && <p role="alert" className="mt-2 text-[var(--danger)]">Could not open the direct message. Try again.</p>}
    </div>
  );
}
