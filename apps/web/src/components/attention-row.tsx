'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  AtSign,
  Bell,
  BookOpen,
  CalendarClock,
  CheckSquare,
  CircleHelp,
  Clock3,
  FileText,
  Lock,
  MessageSquare,
  Mail,
  X,
} from 'lucide-react';
import { BrandSlash } from '@/components/brand/brand-slash';
import { formatRelative } from '@/lib/time';
import { attentionPreview } from '@/lib/attention-preview';
import type { AttentionItem } from '@/hooks/use-attention';

const ICONS: Record<string, typeof Bell> = {
  mention: AtSign,
  message: MessageSquare,
  task_assigned: CheckSquare,
  task_updated: CheckSquare,
  task: CheckSquare,
  blocked: AlertTriangle,
  reminder: CalendarClock,
  wiki_update: BookOpen,
  email_new_message: Mail,
  // A request for access to a document (B3).
  document_access_request: Lock,
  // A document or drive shared with the reader (B4).
  document_shared: FileText,
  // An event the reader is on, and the answers to their own.
  event_invite: CalendarClock,
  event_replies: CalendarClock,
};

/** Kinds that come from an agent: they carry the agents' square and slash. */
const FROM_AGENT = new Set(['agent_suggestion', 'approval']);

export type RowAction = 'own' | 'later' | 'clear' | 'not_for_me' | 'not_urgent';

/** The row's buttons, and what each one does: written from its route (apps/api/src/routes/attention.ts). */
export const ROW_ACTIONS: Record<RowAction, { label: string; does: string }> = {
  own: { label: 'Own this', does: 'Marks it as yours. It stays in this list, and nobody else is told.' },
  later: { label: 'Later', does: 'Hides it for about an hour, then shows it again as new.' },
  clear: { label: 'Clear', does: 'Moves it to Activity. The task or message itself does not change.' },
  not_for_me: { label: 'Not for me', does: 'Moves it to Activity and notes that it was not for you.' },
  not_urgent: { label: 'Not urgent', does: 'Lowers it to normal priority. It stays in this list.' },
};
const ORDER = Object.keys(ROW_ACTIONS) as RowAction[];
/** On the quiet buttons of a narrow row, where nothing else says they are buttons. "Own this" has its outline. */
const ACTION_ICONS: Partial<Record<RowAction, typeof Bell>> = { later: Clock3, clear: X };
/** The server changes open rows only: on a closed one, in Activity, these buttons would do nothing. */
const CLOSED = new Set<AttentionItem['state']>(['resolved', 'expired', 'superseded']);

function actionsOf(item: AttentionItem, takesFeedback: boolean): RowAction[] {
  if (CLOSED.has(item.state)) return [];
  const feedback = takesFeedback && item.metadata.classification_source === 'bounded_ai';
  const has: Record<RowAction, boolean> = {
    own: item.lane === 'needs_you' && item.state !== 'acknowledged',
    later: true,
    clear: true,
    not_for_me: feedback,
    not_urgent: feedback && item.priority === 'high',
  };
  return ORDER.filter((action) => has[action]);
}

/** The buttons on screen in a list of `items`, each once. An approval is a card with buttons of its own. */
export function rowActionsOf(items: readonly AttentionItem[], takesFeedback: boolean): RowAction[] {
  const shown = new Set(items.filter((item) => !(item.kind === 'approval' && item.approval)).flatMap((item) => actionsOf(item, takesFeedback)));
  return ORDER.filter((action) => shown.has(action));
}

/** Opens and closes `RowActionHelp`, for people without a mouse to rest on a button. */
export function RowActionHelpButton({ id, open, onToggle }: { id: string; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="deft-icon-button" aria-label="What the buttons do" title="What the buttons do"
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={onToggle}>
      <CircleHelp size={16} strokeWidth={1.6} aria-hidden="true" />
    </button>
  );
}

/** One line for each button on screen. */
export function RowActionHelp({ id, actions }: { id: string; actions: readonly RowAction[] }) {
  return (
    <dl id={id} className="grid gap-2 rounded-[var(--radius-md)] p-3 text-[13px] leading-[18px]" style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)' }}>
      {actions.map((action) => (
        <div key={action}>
          <dt className="font-semibold" style={{ color: 'var(--on-surface)' }}>{ROW_ACTIONS[action].label}</dt>
          <dd>{ROW_ACTIONS[action].does}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A row that needs an answer. The link holds what it says; the buttons sit under it, so one press does one thing. */
export function AttentionRow({
  item,
  onSeen,
  onAcknowledge,
  onResolve,
  onSnooze,
  onFeedback,
  actions,
  display,
}: {
  item: AttentionItem;
  /** Each answers with its request, so that the row can say when it failed. */
  onSeen: () => unknown;
  onAcknowledge: () => unknown;
  onResolve: () => unknown;
  onSnooze: () => unknown;
  onFeedback?: (feedback: 'not_for_me' | 'not_urgent') => unknown;
  /** Controls under the body (B3: an access request's Grant and Decline). */
  actions?: ReactNode;
  /** The row as composed for this reader, over the stored title and body (B3). `cta` shows after the body (B4): it is part of the row's link. */
  display?: { title: string; body?: string | null; cta?: string };
}) {
  const Icon = ICONS[item.kind] ?? Bell;
  const fromAgent = FROM_AGENT.has(item.kind);
  const unseen = item.state === 'open_unseen';
  const retiredSource = item.source_type === 'email';
  const href = retiredSource ? null : item.link;
  const title = display ? display.title : item.title;
  const body = display && display.body !== undefined ? display.body : item.body;
  const cta = href ? display?.cta : undefined;
  // A message that was planned and not sent (api lib/scheduled-work-notice.ts): its words are nowhere else, so all of them are here.
  const unsentWords = !href && typeof item.metadata.scheduled_message_id === 'string' ? body : null;
  const urgency = item.priority === 'critical' ? 'Urgent' : item.priority === 'high' ? 'High' : null;
  const colours = item.priority === 'critical' ? { color: 'var(--status-blocked-fg)', background: 'var(--status-blocked-bg)' }
    : item.priority === 'high' ? { color: 'var(--status-review-fg)', background: 'var(--status-review-bg)' }
      : fromAgent ? { color: 'var(--agent-square-fg)', background: 'var(--agent-square-bg)' }
        : { color: 'var(--on-surface-variant)', background: 'var(--surface-container-high)' };
  const press: Record<RowAction, () => unknown> = {
    own: onAcknowledge,
    later: onSnooze,
    clear: onResolve,
    not_for_me: () => onFeedback?.('not_for_me'),
    not_urgent: () => onFeedback?.('not_urgent'),
  };
  const shown = actionsOf(item, Boolean(onFeedback));
  // Said here and not above the list: the row that was pressed is the one on screen.
  const [failed, setFailed] = useState(false);
  const failedRef = useRef<HTMLParagraphElement>(null);
  const run = (change: () => unknown) => {
    setFailed(false);
    Promise.resolve(change()).catch(() => setFailed(true));
  };
  useEffect(() => { if (failed) failedRef.current?.scrollIntoView({ block: 'nearest' }); }, [failed]);

  const content = (
    <>
      <span className={`flex h-8 w-8 shrink-0 items-center justify-center ${fromAgent ? 'rounded-[10px] text-[14px]' : 'rounded-full'}`} style={colours}>
        {fromAgent ? <BrandSlash /> : <Icon size={15} strokeWidth={1.75} aria-hidden="true" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-start gap-2">
          {unseen && (
            <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--primary)' }}>
              <span className="sr-only">New</span>
            </span>
          )}
          <p className={`min-w-0 text-[14px] leading-5 [overflow-wrap:anywhere] ${unseen ? 'font-semibold' : 'font-medium'}`} style={{ color: 'var(--on-surface)' }}>
            {retiredSource ? 'Historical Email notification' : attentionPreview(title)}
          </p>
          {item.event_count > 1 && (
            <span className="deft-count mt-px" title={`${item.event_count - 1} more`}>
              <span aria-hidden="true">+{item.event_count - 1}</span>
              <span className="sr-only">{item.event_count - 1} more</span>
            </span>
          )}
        </div>
        {!retiredSource && unsentWords && (
          <div role="group" aria-label="Your message" tabIndex={0} className="mt-0.5 max-h-60 select-text overflow-y-auto whitespace-pre-wrap text-[13px] leading-[18px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {unsentWords}
          </div>
        )}
        {!retiredSource && !unsentWords && (body || cta) && (
          <p className="mt-0.5 line-clamp-2 text-[13px] leading-[18px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {body && attentionPreview(body)}
            {cta && <span className="ml-2 font-medium" style={{ color: 'var(--primary)' }}>{cta}</span>}
          </p>
        )}
        <p className="mt-px flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
          <span className="deft-num font-medium">{formatRelative(item.last_event_at)}</span>
          {urgency && <span className="deft-chip" style={{ ...colours, borderColor: 'transparent' }}>{urgency}</span>}
          {item.state === 'acknowledged' && <span className="deft-chip">Yours</span>}
        </p>
      </div>
    </>
  );
  const box = 'flex min-h-11 min-w-0 items-start gap-3 rounded-[var(--radius-md)] px-1 py-1 max-[720px]:pb-0 pointer-coarse:pb-0 md:pointer-fine:min-h-0';

  // The buttons stand at the right of a wide row, and under its words in a narrow one: on a phone, and in the bell.
  return (
    <div data-notification={item.id} className="@container min-w-0 border-b py-2 last:border-b-0" style={{ borderColor: 'var(--ghost-border)' }}>
      <div className="flex min-w-0 flex-col @xl:flex-row @xl:items-center @xl:gap-4">
        <div className="min-w-0 @xl:flex-1">
          {href
            ? <Link href={href} onClick={unseen ? () => run(onSeen) : undefined} className={`${box} hover:bg-[var(--bg-hover)]`}>{content}</Link>
            : <div data-row-words="" tabIndex={-1} onClick={unseen ? () => run(onSeen) : undefined} className={box}>{content}</div>}
          {!retiredSource && actions && <div className="min-w-0 pl-12">{actions}</div>}
        </div>
        {shown.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 pl-12 @max-xl:max-[720px]:pt-1.5 @max-xl:pointer-coarse:pt-1.5 @xl:max-w-72 @xl:shrink-0 @xl:justify-end @xl:pl-0">
            {shown.map((action) => {
              const ActionIcon = ACTION_ICONS[action];
              return (
                <button key={action} type="button" data-row-action={action} title={ROW_ACTIONS[action].does} onClick={() => run(press[action])}
                  className={`deft-btn deft-btn-sm gap-1 px-2.5 text-[12px] @xl:min-h-8 @xl:px-3.5 @xl:text-[13px] ${action === 'own' ? 'deft-btn-secondary' : 'deft-btn-ghost'}`}>
                  {ActionIcon && <ActionIcon size={13} strokeWidth={1.8} className="@xl:hidden" aria-hidden="true" />}
                  {ROW_ACTIONS[action].label}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {failed && (
        <p ref={failedRef} role="alert" className="pb-1 pl-12 pt-1 text-[12px] leading-4 @xl:pl-0 @xl:text-right" style={{ color: 'var(--error)' }}>
          That did not go through. Try again.
        </p>
      )}
    </div>
  );
}
