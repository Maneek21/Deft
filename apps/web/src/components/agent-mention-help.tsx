'use client';

import { useContext } from 'react';
import Link from 'next/link';
import { AuthContext } from '@/lib/auth-context';
import { AI_APPS, type AiHandle, type MentionIdentity } from '@/lib/mention-suggestions';

const linkClass = 'block rounded-md border border-[var(--ghost-border)] px-2 py-1.5 no-underline transition-colors hover:bg-[var(--surface-container-high)]';

function whomToAsk(members: readonly MentionIdentity[]) {
  const names = members.filter(person => person.kind === 'human' && (person.role === 'owner' || person.role === 'admin'))
    .sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner'))
    .slice(0, 3).map(person => person.name);
  return names.length ? new Intl.ListFormat('en', { type: 'disjunction' }).format(names) : 'a workspace owner or admin';
}

export function AgentMentionHelp({ handle, members, onClose }: {
  handle: AiHandle;
  members: readonly MentionIdentity[];
  onClose?: () => void;
}) {
  const role = useContext(AuthContext)?.user?.role;
  const canCreate = role === 'owner' || role === 'admin';
  return (
    <div data-unbound-ai-guidance={handle} onMouseDown={event => event.preventDefault()}
      className="mx-1 my-1 space-y-1.5 rounded-md bg-[var(--surface-container)] p-2 text-[12px] leading-snug text-[var(--on-surface-variant)]">
      <p className="font-medium text-[var(--on-surface)]">@{handle} isn&apos;t connected as a workspace agent yet.</p>
      <div className="space-y-1">
        {role && <Link href="/settings/mcp-access" onClick={onClose} className={linkClass}>
          <span className="block font-medium text-[var(--primary)]">Use Deft inside {AI_APPS[handle]}</span>
          <span className="block text-[11px] leading-4 text-[var(--on-surface-variant)]">Ask about your work from your own account.</span>
        </Link>}
        {canCreate ? (
          <Link href="/settings/agent-employees/create" onClick={onClose} className={linkClass}>
            <span className="block font-medium text-[var(--primary)]">Connect a workspace agent</span>
            <span className="block text-[11px] leading-4 text-[var(--on-surface-variant)]">Get replies in Deft chats and tasks.</span>
          </Link>
        ) : <p>Ask {whomToAsk(members)} to connect a workspace agent.</p>}
      </div>
    </div>
  );
}
