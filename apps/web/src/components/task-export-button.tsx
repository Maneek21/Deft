'use client';

import { useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { useToast } from '@/components/toast';
import { api } from '@/lib/api';
import { parseExportFilename, saveBlob } from '@/lib/document-export';
import { isSignedInStill } from '@/lib/session-writer';

const FAILED = 'The export did not finish. Try again.';

/**
 * Downloads every task that matches `params` (lib/task-table-query.ts) as a CSV file, or what else `path` answers with.
 * `body` is for a question that an address has no room for: it is sent with POST in place of `params`.
 */
export function TaskExportButton({ params, body, path = '/api/tasks/table/export', label = 'Export CSV', what = 'Tasks', className = 'deft-pill flex-shrink-0' }: {
  params?: () => URLSearchParams; body?: () => unknown; path?: string; label?: string; what?: string; className?: string;
}) {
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
      const res = await (body
        ? api.fetch(path, { method: 'POST', body: JSON.stringify(body()), once: true })
        : api.fetch(`${path}?${params?.() ?? ''}`, { once: true }));
      if (!res.ok) {
        const refusal = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
        const explained = (res.status < 500 || refusal?.code === 'EXPORT_BUSY') && typeof refusal?.error === 'string' ? refusal.error : FAILED;
        say(explained, refusal?.code === 'NOTHING_TO_EXPORT' ? undefined : 'error');
        return;
      }
      const file = await res.blob();
      // Not for the next person who signs in here.
      if (!isSignedInStill(session)) return;
      const name = parseExportFilename(res.headers.get('Content-Disposition'), what.toLowerCase(), 'csv');
      saveBlob(file, name);
      say(`${what} exported to ${name}`);
    } catch {
      say(FAILED, 'error');
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    // aria-disabled, not disabled: the keyboard keeps its place while the file is made.
    <button type="button" onClick={() => void run()} aria-disabled={busy || undefined} aria-busy={busy || undefined} className={className}>
      {/* While busy, the shared button style draws the spinner. */}
      {!busy && <Download size={13} aria-hidden="true" />}
      {busy ? 'Exporting...' : label}
    </button>
  );
}
