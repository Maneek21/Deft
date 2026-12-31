'use client';

// The receipt of what an agent did (170): one line that stays where the action
// was asked for, in chat, a thread, the bell, Notifications and Home. It says
// who did what and where, who approved it and when, and who undid it. Undo is
// there only while the server would take it. A proposal that was dismissed
// leaves a line of the same kind: what was wanted, and who dismissed it.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import { CheckCircle2, ExternalLink, Undo2, XCircle } from 'lucide-react';
import type { AgentAction } from '@/components/agent-action-card';
import { agentActionDismissed, agentActionDone } from '@/lib/agent-action-presentation';
import { cannotUndo, undoAgentAction, undoneHere, watchUndone } from '@/lib/agent-action-undo';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { ApprovalTime } from './approval-content-view';

/** A finished, failed or running action on one line, in the colour of how it went. */
const LINE_TONES = {
  finished: { background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' },
  error: { background: 'var(--status-blocked-bg)', color: 'var(--status-blocked-fg)' },
  wait: { background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' },
  quiet: { background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' },
} as const;

// ── Where the focus goes ──
// A pressed button goes away with its card. The line that comes in its place
// takes the focus, and when a card leaves its list, the next one does.

let pressed: { id: string; until: number } | null = null;
/** A button of this action's card was pressed, so its line may take the focus. */
export function pressedAction(id: string): void { pressed = { id, until: Date.now() + 60_000 }; }
const focusIsLost = () => document.activeElement === null || document.activeElement === document.body;
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Gives the focus on when the card or line in `ref` goes while it holds it: to the next card of the list, the one before, or the panel they were in. */
export function usePassFocusOn(ref: { current: HTMLElement | null }): void {
  useBeforePaint(() => {
    const own = ref.current;
    return () => {
      if (!own || !own.contains(document.activeElement)) return;
      const cards = [...document.querySelectorAll<HTMLElement>('[data-approval-card]')].filter((card) => card !== own);
      const panel = own.parentElement?.closest<HTMLElement>('[role="dialog"][tabindex]');
      const next = cards.find((card) => own.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) ?? cards.at(-1) ?? panel;
      // The bell's list may have caught the focus itself by then (use-keep-focus-in.ts): the next card still takes it.
      setTimeout(() => { if ((focusIsLost() || document.activeElement === panel) && next?.isConnected) next.focus({ preventScroll: false }); }, 0);
    };
  }, [ref]);
}

/** `focusFor`: the action whose card this line stands in place of. */
export function ActionLine({ tone, icon, children, className = 'mt-2.5', focusFor, lineRef }: {
  tone: keyof typeof LINE_TONES; icon: ReactNode; children: ReactNode; className?: string; focusFor?: string; lineRef?: { current: HTMLDivElement | null };
}) {
  const own = useRef<HTMLDivElement>(null);
  const ref = lineRef ?? own;
  // Before the paint, and so before the card that went gives the focus to the next one.
  useBeforePaint(() => {
    if (focusFor && pressed?.id === focusFor && pressed.until > Date.now() && focusIsLost()) ref.current?.focus({ preventScroll: true });
  }, [focusFor, ref]);
  usePassFocusOn(ref);
  return (
    <div ref={ref} role="status" tabIndex={-1} className={`flex min-h-12 w-full min-w-0 max-w-[540px] flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[var(--radius-xl)] py-2 pl-3.5 pr-2 text-[13px] leading-[18px] ${className}`}
      style={{ background: LINE_TONES[tone].background, color: 'var(--on-surface)' }}>
      <span aria-hidden="true" className="flex shrink-0" style={{ color: LINE_TONES[tone].color }}>{icon}</span>
      {children}
    </div>
  );
}

export const LINE_LINK = 'inline-flex min-h-8 items-center gap-1 underline underline-offset-2 pointer-coarse:min-h-11';

/** What the button takes back, by the action's own name. */
const UNDO_LABELS: Record<string, string> = {
  post_message: 'Undo post', create_task: 'Undo task', assign_task: 'Undo assignment',
  update_task_status: 'Undo status change', close_task: 'Undo close', reopen_task: 'Undo reopen',
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === 'string' && value ? value : null;

/** Where the thing it made or changed is, when the answer says. */
function linkOf(action: AgentAction): { href: string; label: string } | null {
  const outer = record(action.result);
  const result = Object.keys(record(outer.result)).length > 0 ? record(outer.result) : outer;
  const task = text(result.task_id) ?? (action.action.includes('task') ? text(result.id) : null);
  if (task) return { href: `/tasks?task=${encodeURIComponent(task)}`, label: 'Open task' };
  if (text(result.slug)) return { href: `/knowledge?slug=${encodeURIComponent(text(result.slug)!)}`, label: 'Open knowledge' };
  const page = text(result.wiki_id) ?? text(result.knowledge_id) ?? (action.action.startsWith('wiki_') ? text(result.page_id) : null);
  if (page) return { href: `/knowledge?id=${encodeURIComponent(page)}`, label: 'Open knowledge' };
  const [post, room] = [text(result.message_id), text(result.space_id) ?? (action.target?.kind === 'space' ? action.target.id : null)];
  return post && room ? { href: `/chat?space=${encodeURIComponent(room)}&message=${encodeURIComponent(post)}`, label: 'Open post' } : null;
}

/**
 * `label` is said when the server sent no receipt with the action, as an older
 * one does not; `said` always stands in place of who did what (how much of a
 * suggested edit was accepted). `children` are links of the surface's own.
 */
export function ActionReceipt({ action, label, said, note, children, className }: {
  action: AgentAction; label?: string; said?: string; /** Who was first, when it was not the press here. */ note?: string | null; children?: ReactNode; className?: string;
}) {
  const { user } = useAuth();
  const chat = useChatContext();
  const receipt = action.receipt ?? null;
  const undoneNow = useSyncExternalStore(watchUndone, () => undoneHere(action.id), () => null);
  const refusedForGood = useSyncExternalStore(watchUndone, () => cannotUndo(action.id), () => false);
  const lineRef = useRef<HTMLDivElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  const hadFocus = useRef(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const until = receipt?.can_undo && receipt.undo_until ? Date.parse(receipt.undo_until) : 0;
  const [inTime, setInTime] = useState(() => until > Date.now());
  useEffect(() => {
    const left = until - Date.now();
    setInTime(left > 0);
    if (left <= 0) return;
    const timer = setTimeout(() => {
      if (document.activeElement === undoRef.current) hadFocus.current = true;
      setInTime(false);
    }, left);
    return () => clearTimeout(timer);
  }, [until]);

  const undoneAt = receipt?.undone_at ?? undoneNow?.at;
  const undoneBy = receipt?.undone_at ? receipt.undone_by_name : undoneNow?.mine ? user?.name?.trim() || null : undoneNow?.by;
  const undoLabel = Object.hasOwn(UNDO_LABELS, action.action) ? UNDO_LABELS[action.action] : null;
  const dismissedAt = receipt?.dismissed_at;
  const link = dismissedAt || undoneAt && (action.action === 'create_task' || action.action === 'post_message') ? null : linkOf(action);

  const canUndo = Boolean(receipt?.can_undo && undoLabel && !undoneAt && inTime && !refusedForGood);
  // Undo goes with the press, or with its time: the line keeps the place.
  useEffect(() => {
    if (canUndo || !hadFocus.current) return;
    hadFocus.current = false;
    if (focusIsLost()) lineRef.current?.focus({ preventScroll: true });
  }, [canUndo]);

  const undo = async () => {
    if (busy) return;
    hadFocus.current = true;
    setBusy(true);
    setRefusal(null);
    const answer = await undoAgentAction(action.id);
    setBusy(false);
    if (!answer.ok) setRefusal(answer.message);
  };

  return (
    <ActionLine tone={undoneAt || dismissedAt ? 'quiet' : 'finished'} className={className} focusFor={action.id} lineRef={lineRef}
      icon={dismissedAt ? <XCircle size={16} strokeWidth={1.8} /> : undoneAt ? <Undo2 size={16} strokeWidth={1.8} /> : <CheckCircle2 size={16} strokeWidth={1.8} />}>
      <div className="min-w-40 flex-1 break-words [overflow-wrap:anywhere]" data-action-receipt="">
        <p>
          <span className="font-medium">{receipt || !(said ?? label) ? `${said ?? (dismissedAt ? agentActionDismissed : agentActionDone)(action, chat)}.` : said ?? label}</span>
          {receipt?.ran_without_approval ? <> Ran without approval, as this workspace allows{receipt.executed_at && <>, <ApprovalTime at={receipt.executed_at} /></>}.</>
            : receipt?.executed_at && <> {receipt.approved_by_name ? `${receipt.approved_by_name} approved` : 'Approved'}, <ApprovalTime at={receipt.executed_at} />.</>}
          {receipt?.handed_to_name && ` Handed to ${receipt.handed_to_name}.`}
          {dismissedAt && <> Dismissed{receipt?.dismissed_by_name ? ` by ${receipt.dismissed_by_name}` : ''}, <ApprovalTime at={dismissedAt} />.</>}
          {undoneAt && <> Undone{undoneBy ? ` by ${undoneBy}` : ''}, <ApprovalTime at={undoneAt} />.</>}
          {note && ` ${note}`}
        </p>
        {refusal && <p role="alert" className="mt-0.5" style={{ color: 'var(--error)' }}>{refusal}</p>}
      </div>
      {link && (
        <Link href={link.href} className={LINE_LINK}>
          <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
          {link.label}
        </Link>
      )}
      {children}
      {canUndo && (
        <button type="button" ref={undoRef} onClick={() => { void undo(); }} disabled={busy} aria-busy={busy || undefined} className="deft-btn deft-btn-secondary">
          {undoLabel}
        </button>
      )}
    </ActionLine>
  );
}
