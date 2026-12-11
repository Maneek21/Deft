'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, GitBranch } from 'lucide-react';
import { taskBranchName } from '@deft/shared/task-refs';

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * "Copy branch name" in the task header: copies `PREFIX-N-short-slug`. When a PR from that branch is merged, the
 * GitHub sync reads the key back from the branch and closes the task (apps/api/src/workers/github-sync.ts).
 * A copy the browser refuses says so and shows the name, so it can still be copied by hand.
 */
export function CopyBranchNameButton({ prefix, number, title }: { prefix: string; number: number; title: string }) {
  const name = taskBranchName(prefix, number, title);
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  const show = (next: Exclude<CopyState, 'idle'>) => {
    setState(next);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), next === 'copied' ? 2000 : 8000);
  };
  const copy = () => {
    let write: Promise<void>;
    try {
      write = navigator.clipboard.writeText(name);
    } catch (error) {
      write = Promise.reject(error); // no clipboard here (an insecure page, an old browser)
    }
    void write.then(() => show('copied'), () => show('failed'));
  };

  return (
    <span className="relative inline-flex">
      <button
        type="button"
        onClick={copy}
        aria-label="Copy branch name"
        title={`Copy branch name: ${name}`}
        className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-md p-1.5"
        style={{ color: state === 'copied' ? 'var(--primary)' : 'var(--muted)' }}
      >
        {state === 'copied' ? <Check size={14} /> : <GitBranch size={14} />}
      </button>
      <span
        role="status"
        aria-live="polite"
        className={state === 'failed' ? 'absolute right-0 top-full z-20 mt-1 w-64 rounded-lg px-3 py-2 text-[12px]' : 'sr-only'}
        style={state === 'failed'
          ? { background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-md)', color: 'var(--foreground)', fontFamily: 'var(--font-body)' }
          : undefined}
      >
        {state === 'copied' && 'Branch name copied'}
        {state === 'failed' && <>Couldn&apos;t copy. Branch name: <span className="select-all break-all font-mono">{name}</span></>}
      </span>
    </span>
  );
}
