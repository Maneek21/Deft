'use client';

import Link from 'next/link';

/** Stands in for a settings page of an agent that somebody has removed. */
export function AgentRemoved() {
  return (
    <div className="mx-auto w-full max-w-4xl p-6">
      <Link href="/settings/agent-employees" className="deft-btn deft-btn-ghost deft-btn-sm">← Back to agents</Link>
      <p role="status" className="deft-soft-card mt-4 p-5 text-sm text-[var(--on-surface)]">This agent was removed from Deft.</p>
    </div>
  );
}
