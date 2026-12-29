'use client';

// What an approval will do, drawn whole (lib/approval-content.ts): text with
// its own line breaks, each field by name and value, and every row of a list.
// The compact card shows a first part of it in a box of a fixed height and
// asks the browser whether that was everything; the full card has no box to
// scroll inside.

import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { AppDialog } from './overlay-primitives';
import type { ReviewBlock, ReviewRow } from '@/lib/approval-content';
import { dateKeyInUserTimezone, formatDateTime, formatMessageTime } from '@/lib/time';

const WRAP = 'min-w-0 break-words [overflow-wrap:anywhere]';
const muted = { color: 'var(--on-surface-variant)' } as const;
// The server has no layout to measure.
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function Row({ row }: { row: ReviewRow }) {
  return (
    <li className={`${WRAP} border-t pt-1.5 first:border-t-0 first:pt-0`} style={{ borderColor: 'var(--ghost-border)' }}>
      {row.title && <p className="whitespace-pre-wrap font-medium">{row.title}</p>}
      {row.cells.map((cell, index) => (
        <p key={index} className="whitespace-pre-wrap">
          {cell.label && <span style={muted}>{cell.label} </span>}{cell.value}
        </p>
      ))}
    </li>
  );
}

/** The field's own name in a connected tool, as it is sent, and the words for it where they help. */
function Named({ code, label }: { code?: string; label?: string }) {
  return <>{code && <code className="font-mono text-[13px] font-medium">{code}</code>}{code && label ? ' ' : ''}{label && <span style={muted}>{label}</span>}</>;
}

/** The old value, struck through. */
function Before({ value }: { value: string }) {
  return <><s style={muted}><span className="sr-only">was </span>{value}</s><span className="sr-only">, now</span></>;
}

function Block({ block }: { block: ReviewBlock }) {
  if (block.kind === 'text') {
    return (
      <div className={WRAP} data-approval-block={block.name}>
        {(block.code || block.label) && <p className="text-[12px]"><Named code={block.code} label={block.label} /></p>}
        {block.before !== undefined && <p className="whitespace-pre-wrap"><Before value={block.before} /></p>}
        <p className={`whitespace-pre-wrap ${block.lead ? 'font-semibold' : ''}`}>{block.text}</p>
      </div>
    );
  }
  if (block.kind === 'field') {
    return (
      <p className={`${WRAP} whitespace-pre-wrap`} data-approval-block={block.name}>
        <Named code={block.code} label={block.label} />{' '}
        {block.before !== undefined && <><Before value={block.before} />{' '}</>}
        {block.value}
      </p>
    );
  }
  return (
    <div className={WRAP} data-approval-block={block.name}>
      <p className="text-[12px]" style={muted}>{block.label}</p>
      <ol className="mt-1 grid gap-1.5">{block.rows.map((row, index) => <Row key={index} row={row} />)}</ol>
    </div>
  );
}

/** A press this soon after the whole card opened was meant for the button that opened it. */
export const OPENED_GUARD_MS = 600;

/** When it was asked: the hour today, the day and hour before that. */
export function ApprovalTime({ at }: { at: string }) {
  return (
    <time dateTime={at} title={formatDateTime(at)}>
      {dateKeyInUserTimezone(at) === dateKeyInUserTimezone(new Date()) ? formatMessageTime(at) : formatDateTime(at)}
    </time>
  );
}

export function ApprovalContentView({ blocks, compact, onFits, onShowAll, children }: {
  blocks: ReviewBlock[];
  compact: boolean;
  /** Only for the compact card: whether the browser shows all of it. Not called before it knows. */
  onFits?: (fits: boolean) => void;
  /** Opens the whole card, when this one shows only a first part. */
  onShowAll?: () => void;
  /** Words the card reads on its own, such as a document comment. */
  children?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useBeforePaint(() => {
    const [outside, inside] = [box.current, inner.current];
    if (!compact || !onFits || !outside || !inside) return;
    const measure = () => onFits(inside.scrollHeight <= outside.clientHeight + 1 && inside.scrollWidth <= outside.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(outside);
    observer.observe(inside);
    return () => observer.disconnect();
  }, [compact, blocks, onFits]);

  return (
    <div className="min-w-0 rounded-[var(--radius-md)] px-3 py-2.5 text-[14px] leading-5"
      style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface)' }} data-approval-content="">
      <div ref={box} className={compact ? 'max-h-40 overflow-hidden' : undefined}>
        <div ref={inner} className="grid min-w-0 gap-1.5">
          {blocks.map((block, index) => <Block key={`${block.name}-${index}`} block={block} />)}
          {children}
        </div>
      </div>
      {onShowAll && <button type="button" onClick={onShowAll} className="mt-1 inline-flex min-h-8 items-center text-[13px] underline underline-offset-2 pointer-coarse:min-h-11">Show all</button>}
    </div>
  );
}

/**
 * The box that asks once more before a connected tool runs. Deft cannot tell
 * which of the tool's fields matter, so the box holds all of them, whole: what
 * it holds scrolls, and its buttons stay in view.
 */
export function ConnectedToolConfirm({ title, message, blocks, confirmLabel, danger, returnFocusRef, onCancel, onConfirm }: {
  title: string; message: string; blocks: ReviewBlock[]; confirmLabel: string; danger: boolean;
  returnFocusRef: RefObject<HTMLElement | null>; onCancel: () => void; onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AppDialog open onClose={onCancel} title={title} description={message} danger={danger} width={460} initialFocusRef={cancelRef} returnFocusRef={returnFocusRef}
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancelRef} type="button" onClick={onCancel} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="button" onClick={onConfirm} className={`deft-btn ${danger ? 'deft-btn-danger' : 'deft-btn-primary'}`}>{confirmLabel}</button>
        </div>
      )}>
      {blocks.length > 0 ? (
        <div role="region" aria-label="Everything that is sent" tabIndex={0}>
          <ApprovalContentView blocks={blocks} compact={false} />
        </div>
      ) : <p className="text-[13px]" style={muted}>Nothing more was sent with this.</p>}
    </AppDialog>
  );
}
