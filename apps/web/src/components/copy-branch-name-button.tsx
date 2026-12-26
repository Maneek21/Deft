'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { Check, GitBranch, X } from 'lucide-react';
import { copyText } from '@/lib/copy-text';
import { taskBranchName } from '@deft/shared/task-refs';

type CopyState = 'idle' | 'copied' | 'failed';

/** The key a task's branch name uses: the task's own project key, else the page's. */
export function branchNameKey(taskPrefix: string | null | undefined, pagePrefix: string | null | undefined): string {
  return taskPrefix || pagePrefix || '';
}

/**
 * "Copy branch name" in the task header: copies `PREFIX-N-short-slug`. When a PR from that branch is merged, the
 * GitHub sync reads the key back from the branch and closes the task (apps/api/src/workers/github-sync.ts).
 * Shown only when the sync would read the name back as exactly this task (see taskBranchName).
 * A copy the browser refuses says so and shows the name, which stays until it is closed, so it can be copied by hand.
 */
export function CopyBranchNameButton({ prefix, number, title }: { prefix: string; number: number; title: string }) {
  const name = taskBranchName(prefix, number, title);
  const [state, setState] = useState<CopyState>('idle');
  // Another task in the same panel starts clean in its very first render: a copy's result is reset here, during
  // render, not in an effect after it, which would show the other task's result for one render.
  const [stateFor, setStateFor] = useState(name);
  if (stateFor !== name) {
    setStateFor(name);
    setState('idle');
  }
  const timer = useRef<number | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Counts copies and task changes: a copy shows its result only while it is still the latest of both, so a copy
  // that settles after a later copy, another task (even back to this one) or the panel closing shows nothing.
  const latest = useRef(0);

  const clearTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  // A layout effect, so the count moves in the same step that shows the other task: a copy that settles right after
  // can't land there (a plain effect runs a moment later, after the page paints).
  useLayoutEffect(() => {
    latest.current += 1;
    return () => { latest.current += 1; clearTimer(); };
  }, [name]);

  // Also selected, to copy by hand.
  const shown = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (state === 'failed' && shown.current) window.getSelection()?.selectAllChildren(shown.current);
  }, [state]);

  if (!name) return null;

  const show = (copy: number, next: Exclude<CopyState, 'idle'>) => {
    if (latest.current !== copy) return;
    clearTimer();
    setState(next);
    if (next === 'copied') timer.current = window.setTimeout(() => setState('idle'), 2000);
  };
  const close = () => {
    setState('idle');
    button.current?.focus();
  };
  const copy = () => {
    latest.current += 1;
    const mine = latest.current;
    void copyText(name).then((copied) => show(mine, copied ? 'copied' : 'failed'));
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
          {state === 'failed' && <>Couldn&apos;t copy. Branch name: <span ref={shown} className="select-all break-all font-mono">{name}</span></>}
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
