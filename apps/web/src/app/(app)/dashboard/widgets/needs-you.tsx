'use client';
import { useEffect, useId, useRef, type FocusEvent } from 'react';
import Link from 'next/link';
import { Inbox } from 'lucide-react';
import { usePendingApprovals } from '@/hooks/use-pending-approvals';
import { useInboxCount } from '@/hooks/use-inbox-count';
import { PAUSED_READ_MESSAGE } from '@/lib/paused-notice';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import type { DashboardAttention } from '../lib/facade';
import { AttentionChips } from '../attention-chips';
import { laneWaitingText, waitingApprovalCount, withoutDecided } from '../lib/dashboard-helpers';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK } from '../lib/shared';
import { useKeptFocus } from '../lib/use-kept-focus';

/** What needs the person today, the recent decisions, and whether there is anything to show at all. */
function useNeedsYou() {
  const { core, coreError } = useDashboardData();
  const { count, ids, denied, isLoading, failed, retry } = usePendingApprovals();
  // Q17: what the Notifications lane of the same name holds. "Nothing" is said only when that lane is empty too.
  const lane = useInboxCount();
  const laneOpen = lane.open ?? 0;
  const data = coreError ? null : withoutDecided(core, ids);
  const attention = data?.attention ?? [];
  // A decision asks nothing of the person, so it stands under its own name.
  const items = attention.filter((item) => item.kind !== 'recent_decision').slice(0, 3);
  const decisions = attention.filter((item) => item.kind === 'recent_decision').slice(0, 3);
  const waiting = waitingApprovalCount(data, count);
  const listed = items.filter((item) => item.kind === 'agent_approval').length;
  // An approval older than the recent list, or one the three rows left out, still gets a row.
  const unlisted = waiting > 0 && listed === 0;
  const more = listed > 0 ? Math.max(0, waiting - listed) : 0;
  // The queue holds 50, so a full one is at least that many.
  const plus = count >= 50 ? '+' : '';
  // Rows of its own here, or else one row for the lane: never both an approvals row and a lane row saying the same.
  const ownRows = items.length > 0 || unlisted;
  return {
    core: data, coreFailed: Boolean(coreError) || !core, items, decisions, tasks: data?.overdue ?? [], unlisted, more,
    waiting, plus, failed, denied, loading: isLoading || (lane.open === null && !lane.openFailed), retry,
    // Not read, or read without its open count: said, with a way on, never taken for none.
    laneOpen, ownRows, laneFailed: lane.openFailed, lanePaused: Boolean(lane.paused), laneRetry: lane.retry,
    any: ownRows || failed || laneOpen > 0,
  };
}

const FOOT_LINK = 'block text-[13px] font-medium leading-4 text-[var(--on-surface-variant)] no-underline hover:text-[var(--on-surface)] max-md:flex max-md:min-h-11 max-md:items-center pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center';

/** The links on to the rest: "All N in Notifications" beside rows of its own, and "N more" approvals. */
function FooterLinks({ needs }: { needs: ReturnType<typeof useNeedsYou> }) {
  return (
    <>
      {needs.laneOpen > 0 && needs.ownRows && (
        <Link href="/inbox?tab=needs_you" className={FOOT_LINK}>
          {needs.laneOpen === 1 ? 'See it in Notifications' : `All ${needs.laneOpen} in Notifications`}
        </Link>
      )}
      {needs.more > 0 && (
        <Link href="/inbox?tab=approvals" aria-label={`${needs.more}${needs.plus} more approvals`} className={FOOT_LINK}>
          {`${needs.more}${needs.plus} more`}
        </Link>
      )}
    </>
  );
}

/**
 * The widget's footer. Its body scrolls (grid/widget-shell.tsx), so at the bottom of a short card the links were cut
 * in half by the scroll edge: they stay at the bottom of what shows, whole, on the card's own surface, and the rows
 * above scroll under them. Nothing when there is no link to show.
 */
function Footer({ needs }: { needs: ReturnType<typeof useNeedsYou> }) {
  const shown = (needs.laneOpen > 0 && needs.ownRows) || needs.more > 0;
  const foot = useRef<HTMLDivElement>(null);
  // Its height, for the rows above (CLEAR_OF_FOOTER): a row that keyboard focus brings into view stops above it.
  useEffect(() => {
    const element = foot.current;
    const holder = element?.parentElement;
    if (!element || !holder) return;
    const write = () => holder.style.setProperty('--needs-you-foot', `${Math.ceil(element.getBoundingClientRect().height) + 4}px`);
    write();
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(write) : null;
    sizes?.observe(element);
    return () => { sizes?.disconnect(); holder.style.removeProperty('--needs-you-foot'); };
  }, [shown]);
  if (!shown) return null;
  return (
    // The links side by side, wrapping only where the card is too narrow: stacked, two 44 px links under a finger left a
    // short card no room for a whole row above them. It reaches down over the body's 4 px of padding (-bottom-1), on the
    // card's own surface with a hairline above, so a row scrolled under it is hidden whole: none of it shows below the
    // links, nor through them. Above the hairline a 10 px fade into the card's surface, so a row going under it fades
    // out instead of showing a cut-off sliver of its letters.
    <div ref={foot} data-needs-you-footer="" className="sticky -bottom-1 z-[1] -mx-1 flex flex-row flex-wrap items-center gap-x-4 gap-y-1 border-t px-1 pb-1.5 pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:-top-[11px] before:h-2.5 before:bg-[linear-gradient(to_bottom,transparent,var(--surface-container))]"
      style={{ background: 'var(--surface-container)', borderColor: 'var(--ghost-border)' }}>
      <FooterLinks needs={needs} />
    </div>
  );
}

/** Above the footer: a link or button that keyboard focus scrolls to stops clear of it, not under it. */
const CLEAR_OF_FOOTER = '[&_a]:[scroll-margin-bottom:var(--needs-you-foot,0px)] [&_button]:[scroll-margin-bottom:var(--needs-you-foot,0px)]';

/**
 * A row that focus lands on while partly under the footer is scrolled clear of it. The browser scrolls only to a row
 * outside the card (scroll-margin then keeps it above the footer); one already half in view it leaves where it is,
 * and in a short card under a tall footer (44 px links under a finger) that can be the first row.
 */
function clearOfFooter(event: FocusEvent<HTMLDivElement>) {
  const row = event.target;
  const foot = event.currentTarget.parentElement?.querySelector('[data-needs-you-footer]');
  if (!(row instanceof HTMLElement) || !foot) return;
  let scroller = row.parentElement;
  while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  if (!scroller) return;
  const under = row.getBoundingClientRect().bottom - foot.getBoundingClientRect().top;
  if (under > 0) scroller.scrollTop += Math.ceil(under) + 4;
}

/** `footer` false: the links are left to the widget's own footer (Footer), after everything else. */
function Rows({ needs, footer = true }: { needs: ReturnType<typeof useNeedsYou>; footer?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col">
      <AttentionChips items={needs.items} tasks={needs.tasks} activity={needs.core?.agent_activity} />
      {needs.unlisted && (
        <Link href="/inbox?tab=approvals" className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
          <Inbox size={15} aria-hidden="true" className="shrink-0 text-[var(--outline)]" />
          <span className="min-w-0 flex-1">
            {needs.waiting === 1 ? 'An approval is waiting in Notifications.' : `${needs.waiting}${needs.plus} approvals are waiting in Notifications.`}
          </span>
          <span className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Review</span>
        </Link>
      )}
      {needs.laneOpen > 0 && !needs.ownRows && (
        <Link href="/inbox?tab=needs_you" className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
          <Inbox size={15} aria-hidden="true" className="shrink-0 text-[var(--outline)]" />
          <span className="min-w-0 flex-1">
            {laneWaitingText(needs.laneOpen)}
          </span>
          <span className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Open</span>
        </Link>
      )}
      {footer && <FooterLinks needs={needs} />}
      {needs.failed && (
        <div role="alert" className={HOME_ROW}>
          <span className="min-w-0 flex-1">Couldn’t load approvals.</span>
          <button type="button" onClick={needs.retry} className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Retry</button>
        </div>
      )}
    </div>
  );
}

/** The three newest decisions, quietly. `titled` is false where the card around them already says what they are. */
function Decisions({ items, titled = true }: { items: DashboardAttention[]; titled?: boolean }) {
  const id = useId();
  if (items.length === 0) return null;
  return (
    <div>
      {titled && <p id={id} className="deft-label m-0 mt-1">Recent decisions</p>}
      <ul aria-labelledby={titled ? id : undefined} className="m-0 list-none p-0">
        {items.map((item) => (
          <li key={item.wiki_page_id ?? item.href}>
            <Link href={item.href ?? '/knowledge'} title={item.title}
              className="block truncate py-1 text-[13px] leading-4 text-[var(--on-surface)] no-underline hover:bg-[var(--bg-hover)] focus-visible:-outline-offset-2 max-md:min-h-11 max-md:content-center pointer-coarse:min-h-11 pointer-coarse:content-center">
              {/* In front: a long title is cut at its end. */}
              {item.is_reversed && <span className="text-[var(--on-surface-variant)]">Reversed: </span>}
              {item.title}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Could not load, or may not: said the same way in both cards. */
function Trouble({ needs }: { needs: ReturnType<typeof useNeedsYou> }) {
  return (
    <>
      {needs.coreFailed && <p role="alert" className={HOME_NOTE}>Couldn’t load what needs you.</p>}
      {needs.denied && <p className={HOME_NOTE}>You don’t have access to approvals.</p>}
      {needs.laneFailed && (
        <div role={needs.lanePaused ? 'status' : 'alert'} className={HOME_ROW}>
          <span className="min-w-0 flex-1">{needs.lanePaused ? PAUSED_READ_MESSAGE : 'Couldn’t check what waits in Notifications.'}</span>
          {!needs.lanePaused && (
            <>
              <button type="button" onClick={needs.laneRetry} className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Retry</button>
              <Link href="/inbox?tab=needs_you" className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Open</Link>
            </>
          )}
        </div>
      )}
    </>
  );
}

const LOADING = <p role="status" className={HOME_NOTE}>Loading…</p>;

function NeedsYouWidget(_props: WidgetProps) {
  const needs = useNeedsYou();
  const keptFocus = useKeptFocus();
  // "Nothing" is only said when it is known.
  const unknown = needs.coreFailed || needs.denied || needs.laneFailed;
  return (
    <div {...keptFocus}>
      <div className={CLEAR_OF_FOOTER} onFocus={clearOfFooter}>
        <Trouble needs={needs} />
        {needs.any ? <Rows needs={needs} footer={false} /> : !unknown && (needs.loading
          ? LOADING
          : <p className={HOME_NOTE}>Nothing needs you right now.</p>)}
        <Decisions items={needs.decisions} />
      </div>
      {needs.any && <Footer needs={needs} />}
    </div>
  );
}

/**
 * The same rows above the grid, for a saved layout that has no Needs you widget:
 * nobody loses what needs them because their Home was arranged before it existed.
 * Not there at all once it is known that there is nothing to show.
 */
export function NeedsYouCard() {
  const needs = useNeedsYou();
  const keptFocus = useKeptFocus();
  const state = needs.coreFailed || needs.denied || needs.laneFailed || needs.loading;
  const titled = needs.any || state;
  if (!titled && needs.decisions.length === 0) return null;
  return (
    <section {...keptFocus} aria-labelledby="home-needs-you" className="deft-soft-card mb-3 px-[18px] pb-4 pt-4">
      <h2 id="home-needs-you" className="deft-section-title m-0 mb-3.5 text-[var(--on-surface)]">{titled ? 'Needs you' : 'Recent decisions'}</h2>
      <Trouble needs={needs} />
      {needs.any ? <Rows needs={needs} /> : needs.loading && !needs.coreFailed && !needs.denied && !needs.laneFailed && LOADING}
      <Decisions items={needs.decisions} titled={titled} />
    </section>
  );
}

export const needsYouDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.needs-you',
  title: 'Needs you',
  description: 'Overdue tasks and approvals, with recent decisions.',
  icon: Inbox,
  category: 'work',
  defaultSize: { w: 6, h: 4 },
  minSize: { w: 4, h: 3 },
  fixed: true,
  Component: NeedsYouWidget,
};
