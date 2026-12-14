'use client';

// What an approval will do, drawn whole (lib/approval-content.ts): text with
// its own line breaks, each field by name and value, and every row of a list.
// The compact card shows a first part of it in a box of a fixed height and
// asks the browser whether that was everything; the full card has no box to
// scroll inside.

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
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

function Block({ block }: { block: ReviewBlock }) {
  if (block.kind === 'text') {
    return (
      <div className={WRAP} data-approval-block={block.name}>
        {block.label && <p className="text-[12px]" style={muted}>{block.label}</p>}
        <p className={`whitespace-pre-wrap ${block.lead ? 'font-semibold' : ''}`}>{block.text}</p>
      </div>
    );
  }
  if (block.kind === 'field') {
    return (
      <p className={`${WRAP} whitespace-pre-wrap`} data-approval-block={block.name}>
        <span style={muted}>{block.label} </span>
        {block.before !== undefined && <><s style={muted}><span className="sr-only">was </span>{block.before}</s><span className="sr-only">, now</span>{' '}</>}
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
  onFits: (fits: boolean) => void;
  /** Opens the whole card, when this one shows only a first part. */
  onShowAll?: () => void;
  /** Words the card reads on its own, such as a document comment. */
  children?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useBeforePaint(() => {
    const [outside, inside] = [box.current, inner.current];
    if (!compact || !outside || !inside) return;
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
