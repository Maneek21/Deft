'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, GitBranch, X } from 'lucide-react';
import { taskBranchName } from '@deft/shared/task-refs';

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * "Copy branch name" in the task header: copies `PREFIX-N-short-slug`. When a PR from that branch is merged, the
 * GitHub sync reads the key back from the branch and closes the task (apps/api/src/workers/github-sync.ts).
 * Shown only when the sync would read the name back as exactly this task (see taskBranchName).
 * A copy the browser refuses says so and shows the name, which stays until it is closed, so it can be copied by hand.
 */
export function CopyBranchNameButton({ prefix, number, title }: { prefix: string; number: number; title: string }) {
  const name = taskBranchName(prefix, number, title);
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<number | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  // The name a copy was started for; a copy that settles after the task changed or the panel closed shows nothing.
  const current = useRef<string | null>(name);

  const clearTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => {
    current.current = name;
    setState('idle');
    return () => { current.current = null; clearTimer(); };
  }, [name]);

  if (!name) return null;

  const show = (copied: string, next: Exclude<CopyState, 'idle'>) => {
    if (current.current !== copied) return;
    clearTimer();
    setState(next);
    if (next === 'copied') timer.current = window.setTimeout(() => setState('idle'), 2000);
  };
  const close = () => {
    setState('idle');
    button.current?.focus();
  };
  const copy = () => {
    let write: Promise<void>;
    try {
      write = navigator.clipboard.writeText(name);
    } catch (error) {
      write = Promise.reject(error); // no clipboard here (an insecure page, an old browser)
    }
    void write.then(() => show(name, 'copied'), () => show(name, 'failed'));
  };

  return (
    <span
      className="relative inline-flex"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || state !== 'failed') return;
        event.stopPropagation(); // closes the message, not the panel around it
        close();
      }}
    >
      <button
        ref={button}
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
        className={state === 'failed' ? 'absolute right-0 top-full z-20 mt-1 flex w-64 items-start gap-2 rounded-lg px-3 py-2 text-[12px]' : 'sr-only'}
        style={state === 'failed'
          ? { background: 'var(--card-bg)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-md)', color: 'var(--foreground)', fontFamily: 'var(--font-body)' }
          : undefined}
      >
        <span role="status" aria-live="polite" className="min-w-0 flex-1">
          {state === 'copied' && 'Branch name copied'}
          {state === 'failed' && <>Couldn&apos;t copy. Branch name: <span className="select-all break-all font-mono">{name}</span></>}
        </span>
        {state === 'failed' && (
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded-md"
            style={{ color: 'var(--muted)' }}
          >
            <X size={14} />
          </button>
        )}
      </span>
    </span>
  );
}
