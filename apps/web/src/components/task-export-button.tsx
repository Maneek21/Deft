'use client';

import { useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { useToast } from '@/components/toast';
import { api, isSameWebSession } from '@/lib/api';
import { parseExportFilename, saveBlob } from '@/lib/document-export';

const FAILED = 'The export did not finish. Try again.';

/** Downloads every task that matches `params` (lib/task-table-query.ts) as a CSV file. */
export function TaskExportButton({ params }: { params: () => URLSearchParams }) {
  const toast = useToast();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    const session = api.getAccessToken();
    const say = (message: string, tone?: 'error') => toast({ message, tone, once: 'task-export' });
    try {
      const res = await api.fetch(`/api/tasks/table/export?${params()}`);
      if (!res.ok) {
        const refusal = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
        const explained = res.status < 500 && typeof refusal?.error === 'string' ? refusal.error : FAILED;
        say(explained, refusal?.code === 'NOTHING_TO_EXPORT' ? undefined : 'error');
        return;
      }
      const file = await res.blob();
      // Not for the next person who signs in here.
      if (!isSameWebSession(session, api.getAccessToken())) return;
      const disposition = res.headers.get('Content-Disposition');
      const name = disposition ? parseExportFilename(disposition, 'tasks', 'markdown') : 'tasks.csv';
      saveBlob(file, name);
      say(`Tasks exported to ${name}`);
    } catch {
      say(FAILED, 'error');
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    // aria-disabled, not disabled: the keyboard keeps its place while the file is made.
    <button type="button" onClick={() => void run()} aria-disabled={busy || undefined} aria-busy={busy || undefined} className="deft-pill flex-shrink-0">
      {/* While busy, the shared button style draws the spinner. */}
      {!busy && <Download size={13} aria-hidden="true" />}
      {busy ? 'Exporting...' : 'Export CSV'}
    </button>
  );
}
