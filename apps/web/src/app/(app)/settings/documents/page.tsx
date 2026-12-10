'use client';

// Settings → Documents (plan U11, design 3.10), for every role: how agents
// edit documents the person asks about. The setting moved here from Profile →
// Availability & notifications; the review panel's "Change" link (3.8) and
// Profile's pointer open it at #agent-edits.

import { useEffect } from 'react';
import { useAuth } from '@/lib/auth-context';
import { AgentEditSetting } from '@/components/documents/agent-edit-setting';

export default function SettingsDocumentsPage() {
  const { sessionCacheScope } = useAuth();

  useEffect(() => {
    if (window.location.hash !== '#agent-edits') return;
    document.getElementById('agent-edits')?.scrollIntoView({ block: 'start' });
  }, []);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b pb-6" style={{ borderColor: 'var(--border)' }}>
          <h1 className="text-2xl font-semibold tracking-tight" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}>
            Documents
          </h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            How agents edit documents you ask about.
          </p>
        </div>
        <div className="rounded-xl p-5" style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
          <AgentEditSetting scope={sessionCacheScope} />
        </div>
      </div>
    </div>
  );
}
