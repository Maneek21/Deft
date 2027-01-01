'use client';

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { api, hasStoredSessionChanged, readStoredAccessToken, readStoredRefreshToken } from '@/lib/api';
import { isComposingKey } from '@/lib/composing-key';
import { isEditableEventTarget } from '@/lib/global-shortcuts';
import { NativeReferenceName } from '@/components/native-reference-chip';
import {
  outsideImageSrc,
  placeTableRows,
  type InlineRun,
  type PlacedTableCell,
  type Slide,
  type SlideBlock,
  type SlideImageBlock,
  type SlideTableCellPart,
  type SlideTableRow,
} from '@/lib/document-slides';
import { protectedFilePath } from '@/lib/protected-file';
import {
  getActiveSessionCacheScope,
  getActiveSessionRole,
  onActiveSessionCacheScopeChange,
  onActiveSessionRoleChange,
} from '@/lib/session-cache';

const BACKDROP = 'bg-[var(--surface)] [.light_&]:bg-[color-mix(in_srgb,var(--on-surface)_42%,black)]';
const CTRL_BTN = 'inline-flex h-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-[var(--on-surface)] [.light_&]:text-[var(--surface-container-high)] hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35';
const LIST_SPACE = 'm-0 space-y-1.5 min-[728px]:space-y-2.5';
const SLIDE_IMAGE_CLASS = 'block max-h-[52cqh] max-w-full rounded-lg object-contain';
const SLIDE_TABLE_IMAGE_CLASS = 'block max-h-14 max-w-[120px] rounded object-contain min-[728px]:max-h-24 min-[728px]:max-w-[200px]';
const TABLE_CELL_BASE = 'border-b border-r border-[var(--outline-variant)] px-2.5 py-1.5 align-top [overflow-wrap:break-word] min-[728px]:px-3.5 min-[728px]:py-2';

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1_000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function SlideImageUnavailable({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className={compact
        ? 'rounded border border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-2 py-1 text-[12px] leading-[16px] text-[var(--on-surface-variant)] min-[728px]:px-2.5 min-[728px]:py-1.5 min-[728px]:text-[15px] min-[728px]:leading-[20px]'
        : 'rounded-lg border border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-3 py-2 text-[14px] leading-[20px] text-[var(--on-surface-variant)] min-[728px]:rounded-xl min-[728px]:px-4 min-[728px]:py-3 min-[728px]:text-[20px] min-[728px]:leading-[28px]'}
    >
      Image not available
    </div>
  );
}

type SlideFileImageState =
  | { forKey: string; kind: 'shown'; url: string }
  | { forKey: string; kind: 'unavailable' };

function SlideFileImage({ fileId, alt, sessionScope, compact = false }: {
  fileId: string; alt: string; sessionScope?: string | null; compact?: boolean;
}) {
  const validFileId = fileId.trim().length > 0;
  const scopeActive = sessionScope !== null;
  const requestKey = `${sessionScope ?? ''}\u0000${fileId}`;
  const [loaded, setLoaded] = useState<SlideFileImageState | null>(null);
  const state = loaded?.forKey === requestKey ? loaded : null;
  const activeUrlRef = useRef<string | null>(null);
  const revokeActiveUrl = useCallback(() => {
    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!validFileId || !scopeActive) return;
    let cancelled = false;
    const controller = new AbortController();
    const sessionAnchor = readStoredAccessToken() ?? readStoredRefreshToken();
    const expectedScope = sessionScope ?? getActiveSessionCacheScope();
    const initialRole = getActiveSessionRole();

    const invalidateSession = () => {
      if (cancelled) return;
      cancelled = true;
      controller.abort();
      revokeActiveUrl();
      setLoaded({ forKey: requestKey, kind: 'unavailable' });
    };

    const checkStoredSession = () => {
      if (cancelled) return;
      if (!sessionAnchor || hasStoredSessionChanged(sessionAnchor)) {
        invalidateSession();
      }
    };

    const unsubscribeScope = onActiveSessionCacheScopeChange((nextScope) => {
      if (nextScope !== expectedScope) {
        invalidateSession();
      }
    });

    const unsubscribeRole = onActiveSessionRoleChange((nextRole, _prevRole, scope) => {
      if (nextRole !== initialRole || (scope !== null && scope !== expectedScope)) {
        invalidateSession();
      }
    });

    window.addEventListener('storage', checkStoredSession);
    window.addEventListener('focus', checkStoredSession);
    document.addEventListener('visibilitychange', checkStoredSession);

    void (async () => {
      try {
        if (!sessionAnchor) {
          setLoaded({ forKey: requestKey, kind: 'unavailable' });
          return;
        }
        const res = await api.fetch(protectedFilePath(fileId), { signal: controller.signal, cache: 'no-store' });
        if (cancelled || controller.signal.aborted) return;
        if (hasStoredSessionChanged(sessionAnchor)) {
          setLoaded({ forKey: requestKey, kind: 'unavailable' });
          return;
        }
        if (!res.ok) {
          setLoaded({ forKey: requestKey, kind: 'unavailable' });
          return;
        }
        const blob = await res.blob();
        if (cancelled || controller.signal.aborted) return;
        if (hasStoredSessionChanged(sessionAnchor)) {
          setLoaded({ forKey: requestKey, kind: 'unavailable' });
          return;
        }
        const objectUrl = URL.createObjectURL(blob);
        activeUrlRef.current = objectUrl;
        setLoaded({ forKey: requestKey, kind: 'shown', url: objectUrl });
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setLoaded({ forKey: requestKey, kind: 'unavailable' });
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubscribeScope();
      unsubscribeRole();
      window.removeEventListener('storage', checkStoredSession);
      window.removeEventListener('focus', checkStoredSession);
      document.removeEventListener('visibilitychange', checkStoredSession);
      controller.abort();
      revokeActiveUrl();
    };
  }, [fileId, requestKey, scopeActive, sessionScope, validFileId, revokeActiveUrl]);

  if (!validFileId || !scopeActive || state?.kind === 'unavailable') return <SlideImageUnavailable compact={compact} />;
  if (state?.kind === 'shown') {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- blob URL fetched with viewer authorization
      <img
        src={state.url}
        alt={alt}
        onError={() => {
          revokeActiveUrl();
          setLoaded({ forKey: requestKey, kind: 'unavailable' });
        }}
        className={compact ? SLIDE_TABLE_IMAGE_CLASS : SLIDE_IMAGE_CLASS}
      />
    );
  }
  return (
    <span
      role="img"
      aria-busy="true"
      aria-label="Loading image"
      className={compact
        ? 'flex h-12 w-20 max-w-full items-center justify-center rounded bg-[var(--surface-container-high)] text-[12px] text-[var(--on-surface-variant)] min-[728px]:h-16 min-[728px]:w-28'
        : 'flex h-20 w-36 max-w-full items-center justify-center rounded-lg bg-[var(--surface-container-high)] text-[14px] text-[var(--on-surface-variant)] min-[728px]:h-28 min-[728px]:w-48'}
    />
  );
}

function SlideExternalImage({ src, alt, compact = false }: {
  src: string; alt: string; compact?: boolean;
}) {
  const safeSrc = outsideImageSrc(src);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!safeSrc || failedSrc === safeSrc) return <SlideImageUnavailable compact={compact} />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- external https image matching the document image view
    <img
      src={safeSrc}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(safeSrc)}
      className={compact ? SLIDE_TABLE_IMAGE_CLASS : SLIDE_IMAGE_CLASS}
    />
  );
}

function SlideImage({ block, sessionScope, compact = false }: {
  block: SlideImageBlock; sessionScope?: string | null; compact?: boolean;
}) {
  if (block.fileId) return <SlideFileImage fileId={block.fileId} alt={block.alt} sessionScope={sessionScope} compact={compact} />;
  if (block.src) return <SlideExternalImage src={block.src} alt={block.alt} compact={compact} />;
  return <SlideImageUnavailable compact={compact} />;
}

function Runs({ runs }: { runs: readonly InlineRun[] }) {
  return (
    <>
      {runs.map((run, i) => (
        run.kind === 'break' ? <br key={i} />
          // By what it names, so that the next slide never shows the name of this one.
          : run.kind === 'mention' ? <NativeReferenceName key={`${i}:${run.of}:${run.id}`} kind={run.of} id={run.id} />
          : run.kind === 'code'
            ? <code key={i} className="rounded bg-[var(--surface-container-high)] px-1.5 py-0.5 text-[0.85em]" style={{ fontFamily: 'var(--font-mono)' }}>{run.text}</code>
            : <Fragment key={i}>{run.text}</Fragment>
      ))}
    </>
  );
}

function SlideTableCellParts({ parts, sessionScope }: {
  parts: readonly SlideTableCellPart[]; sessionScope?: string | null;
}) {
  if (parts.length === 0) return null;
  if (parts.length === 1 && parts[0]!.kind === 'runs') {
    return <Runs runs={parts[0]!.runs} />;
  }
  return (
    <div className="space-y-1.5 min-[728px]:space-y-2">
      {parts.map((part, idx) => {
        if (part.kind === 'runs') {
          return <div key={idx}><Runs runs={part.runs} /></div>;
        }
        if (part.kind === 'code') {
          return (
            <pre
              key={idx}
              className="m-0 overflow-x-auto whitespace-pre-wrap break-words rounded bg-[var(--surface-container-high)] px-2 py-1.5 text-[12px] leading-[17px] text-[var(--on-surface)] min-[728px]:rounded-md min-[728px]:px-2.5 min-[728px]:py-2 min-[728px]:text-[16px] min-[728px]:leading-[22px]"
              style={{ fontFamily: 'var(--font-mono)' }}
            >
              <code>{part.text}</code>
            </pre>
          );
        }
        if (part.kind === 'image') {
          return <SlideImage key={`${idx}:${part.fileId ?? part.src ?? ''}`} block={part} sessionScope={sessionScope} compact />;
        }
        if (part.kind === 'toggle') {
          const showBody = part.open && Boolean(part.parts && part.parts.length > 0);
          return (
            <div key={idx} className="space-y-1 min-[728px]:space-y-1.5">
              <div className="flex items-start gap-1.5 font-medium min-[728px]:gap-2">
                <span aria-hidden="true" className="shrink-0 text-[var(--on-surface-variant)]">{part.open ? '\u25BE' : '\u25B8'}</span>
                <span className="min-w-0 flex-1"><Runs runs={part.runs} /></span>
                <span className="sr-only">{part.open ? ' Expanded' : ' Collapsed'}</span>
              </div>
              {showBody && (
                <div className="ml-1.5 border-l border-[var(--outline-variant)] pl-2.5 min-[728px]:ml-2 min-[728px]:pl-3">
                  <SlideTableCellParts parts={part.parts!} sessionScope={sessionScope} />
                </div>
              )}
            </div>
          );
        }
        return (
          <ul key={idx} className="m-0 list-none space-y-1 pl-0 min-[728px]:space-y-1.5">
            {part.items.map((item, j) => (
              <li key={j} className="flex items-start gap-1.5 min-[728px]:gap-2">
                <span aria-hidden="true" className="shrink-0 text-[var(--on-surface-variant)]">{item.checked ? '\u2611' : '\u2610'}</span>
                <span className="sr-only">{item.checked ? 'Checked: ' : 'Unchecked: '}</span>
                <div className="min-w-0 flex-1"><SlideTableCellParts parts={item.parts} sessionScope={sessionScope} /></div>
              </li>
            ))}
          </ul>
        );
      })}
    </div>
  );
}

function SlideTable({ rows, truncated, sessionScope }: {
  rows: readonly SlideTableRow[]; truncated?: boolean; sessionScope?: string | null;
}) {
  const tableId = useId().replace(/[^a-zA-Z0-9_-]/g, '') || '0';
  const { placed, totalCols, headRowCount } = placeTableRows(rows, tableId);
  const headRows = placed.slice(0, headRowCount);
  const bodyRows = placed.slice(headRowCount);

  const renderRowCells = (row: readonly PlacedTableCell[]) => row.map((item, c) => {
    const { cell, colSpan, rowSpan, colEnd, rowEnd, scope, id, headers } = item;
    const borderBottom = rowEnd >= rows.length ? ' border-b-0' : '';
    const borderRight = colEnd >= totalCols ? ' border-r-0' : '';
    const headersAttr = headers && headers.length > 0 ? headers.join(' ') : undefined;
    const spanProps = {
      colSpan: colSpan > 1 ? colSpan : undefined,
      rowSpan: rowSpan > 1 ? rowSpan : undefined,
    };
    return cell.header ? (
      <th
        key={c}
        id={id}
        scope={scope}
        headers={headersAttr}
        {...spanProps}
        className={`${TABLE_CELL_BASE}${borderBottom}${borderRight} bg-[var(--surface-container-low)] font-semibold text-[var(--on-surface)]`}
      >
        <SlideTableCellParts parts={cell.parts} sessionScope={sessionScope} />
      </th>
    ) : (
      <td
        key={c}
        headers={headersAttr}
        {...spanProps}
        className={`${TABLE_CELL_BASE}${borderBottom}${borderRight} text-[var(--on-surface)]`}
      >
        <SlideTableCellParts parts={cell.parts} sessionScope={sessionScope} />
      </td>
    );
  });

  return (
    <div className="w-full overflow-hidden rounded-lg border border-[var(--outline-variant)]">
      <div
        tabIndex={0}
        role="region"
        aria-label="Table"
        data-slide-table-scroll=""
        className="w-full overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--primary-container)]"
      >
        <table className="w-full border-collapse text-left text-[13px] leading-[18px] min-[728px]:text-[20px] min-[728px]:leading-[28px]">
          {headRows.length > 0 && (
            <thead>
              {headRows.map((row, r) => (
                <tr key={r}>{renderRowCells(row)}</tr>
              ))}
            </thead>
          )}
          {bodyRows.length > 0 && (
            <tbody>
              {bodyRows.map((row, r) => (
                <tr key={r}>{renderRowCells(row)}</tr>
              ))}
            </tbody>
          )}
        </table>
      </div>
      {truncated && (
        <p className="m-0 border-t border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-2.5 py-1.5 text-[12px] leading-[16px] text-[var(--on-surface-variant)] min-[728px]:px-3.5 min-[728px]:py-2 min-[728px]:text-[16px] min-[728px]:leading-[22px]">
          Part of this table is hidden to fit the slide. Exit to view the full table.
        </p>
      )}
    </div>
  );
}

function Blocks({ blocks, sessionScope }: { blocks: readonly SlideBlock[]; sessionScope?: string | null }) {
  return (
    <>
      {blocks.map((block, i) => {
        if (block.kind === 'paragraph') return <p key={i} className="m-0"><Runs runs={block.runs} /></p>;
        if (block.kind === 'subheading') return <h2 key={i} className="m-0 text-[18px] font-semibold leading-[24px] min-[728px]:text-[32px] min-[728px]:leading-[40px]"><Runs runs={block.runs} /></h2>;
        if (block.kind === 'toggle') {
          const showBody = block.open && Boolean(block.blocks && block.blocks.length > 0);
          return (
            <div key={i} className="space-y-1.5 min-[728px]:space-y-2.5">
              <p className="m-0 flex items-start gap-2 font-medium">
                <span aria-hidden="true" className="shrink-0 text-[var(--on-surface-variant)]">{block.open ? '\u25BE' : '\u25B8'}</span>
                <span className="min-w-0 flex-1"><Runs runs={block.runs} /></span>
                <span className="sr-only">{block.open ? ' Expanded' : ' Collapsed'}</span>
              </p>
              {showBody && (
                <div className="ml-2 space-y-2 border-l border-[var(--outline-variant)] pl-3.5 min-[728px]:ml-3 min-[728px]:space-y-3 min-[728px]:pl-5">
                  <Blocks blocks={block.blocks!} sessionScope={sessionScope} />
                </div>
              )}
            </div>
          );
        }
        if (block.kind === 'quote') return <blockquote key={i} className="m-0 space-y-2 rounded-lg bg-[var(--quote-bg)] px-3.5 py-2.5 text-[var(--on-surface-variant)] min-[728px]:space-y-3 min-[728px]:rounded-xl min-[728px]:px-5 min-[728px]:py-4"><Blocks blocks={block.blocks} sessionScope={sessionScope} /></blockquote>;
        if (block.kind === 'code') return <pre key={i} className="m-0 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-container-high)] p-3 text-[14px] leading-[20px] min-[728px]:rounded-xl min-[728px]:p-4 min-[728px]:text-[22px] min-[728px]:leading-[30px]" style={{ fontFamily: 'var(--font-mono)' }}><code>{block.text}</code></pre>;
        if (block.kind === 'image') return <SlideImage key={`${i}:${block.fileId ?? block.src ?? ''}`} block={block} sessionScope={sessionScope} />;
        if (block.kind === 'table') return <SlideTable key={i} rows={block.rows} truncated={block.truncated} sessionScope={sessionScope} />;
        if (block.kind === 'placeholder') return (
          <div key={i} className="rounded-lg border border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-3 py-2.5 min-[728px]:rounded-xl min-[728px]:px-5 min-[728px]:py-4">
            <div className="font-medium text-[var(--on-surface)]">{block.label}</div>
            {block.note && <p className="mt-1 text-[14px] leading-[20px] text-[var(--on-surface-variant)] min-[728px]:text-[20px] min-[728px]:leading-[28px]">{block.note}</p>}
          </div>
        );
        if (block.style === 'task') return (
          <ul key={i} className={`${LIST_SPACE} list-none pl-0`}>
            {block.items.map((item, j) => (
              <li key={j} className="flex items-start gap-2 min-[728px]:gap-3">
                <span aria-hidden="true" className="shrink-0 text-[var(--on-surface-variant)]">{item.checked ? '\u2611' : '\u2610'}</span>
                <span className="sr-only">{item.checked ? 'Checked: ' : 'Unchecked: '}</span>
                <div className="min-w-0 flex-1 space-y-1.5 min-[728px]:space-y-2.5"><Blocks blocks={item.blocks} sessionScope={sessionScope} /></div>
              </li>
            ))}
          </ul>
        );
        const renderItems = (ordered: boolean) => block.items.map((item, j) => (
          <li key={j} value={ordered ? item.value : undefined} className="space-y-1.5 min-[728px]:space-y-2.5"><Blocks blocks={item.blocks} sessionScope={sessionScope} /></li>
        ));
        return block.style === 'ordered'
          ? <ol key={i} start={block.start} className={`${LIST_SPACE} list-decimal pl-6 min-[728px]:pl-9`}>{renderItems(true)}</ol>
          : <ul key={i} className={`${LIST_SPACE} list-disc pl-6 min-[728px]:pl-9`}>{renderItems(false)}</ul>;
      })}
    </>
  );
}

export function DocumentPresentation({ slides, startedAt, sessionScope, returnFocusRef, onClose }: {
  slides: readonly Slide[]; startedAt: number; sessionScope?: string | null; returnFocusRef?: RefObject<HTMLButtonElement | null>; onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [now, setNow] = useState(startedAt);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const ownedFullscreenRef = useRef(false);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  const total = Math.max(1, slides.length);
  const safeIndex = Math.min(Math.max(0, index), total - 1);
  const slide = slides[safeIndex] ?? { title: 'Untitled', blocks: [] };
  const title = slide.titleRuns ? <Runs runs={slide.titleRuns} /> : slide.title;
  const go = useCallback((next: number) => setIndex(Math.min(Math.max(0, next), total - 1)), [total]);
  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    ownedFullscreenRef.current = false;
    onCloseRef.current();
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const shell = shellRef.current;
    if (!dialog) return;
    let active = true;
    if (!dialog.open) { try { dialog.showModal(); } catch { /* already open */ } }
    dialog.focus();
    const onCancel = (event: Event) => { event.preventDefault(); close(); };
    const onFullscreenChange = () => {
      if (shell && document.fullscreenElement === shell) { ownedFullscreenRef.current = true; return; }
      if (ownedFullscreenRef.current) { ownedFullscreenRef.current = false; close(); }
    };
    dialog.addEventListener('cancel', onCancel);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    if (shell && typeof shell.requestFullscreen === 'function') {
      try {
        const pending = shell.requestFullscreen();
        if (document.fullscreenElement === shell) ownedFullscreenRef.current = true;
        if (pending && typeof pending.then === 'function') {
          void pending.then(() => { if (active && document.fullscreenElement === shell) ownedFullscreenRef.current = true; }, () => {});
        }
      } catch { /* denial keeps viewport overlay */ }
    }
    return () => {
      active = false;
      dialog.removeEventListener('cancel', onCancel);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      const target = returnFocusRef?.current ?? null;
      const hadFocus = !document.activeElement || document.activeElement === document.body || dialog.contains(document.activeElement);
      const restore = () => { if (target?.isConnected && (!document.activeElement || document.activeElement === document.body)) target.focus(); };
      if (dialog.open) dialog.close();
      if (hadFocus && target?.isConnected) target.focus();
      if (shell && document.fullscreenElement === shell) {
        try { const p = document.exitFullscreen?.(); if (hadFocus && p && typeof p.finally === 'function') void p.catch(() => {}).finally(restore); } catch { /* ignore */ }
      }
    };
  }, [close, returnFocusRef]);

  useEffect(() => {
    if (stageRef.current) {
      stageRef.current.scrollTop = 0;
    }
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (dialog?.open && (!dialog.contains(active) || (active instanceof HTMLButtonElement && active.disabled))) {
      dialog.focus();
    }
  }, [safeIndex]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (event.defaultPrevented || isComposingKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key === ' ' || event.code === 'Space') {
      if (event.target instanceof Element && event.target.closest('button, a, input, textarea, select, [role="button"]')) return;
      event.preventDefault(); go(safeIndex + 1); return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (isEditableEventTarget(event.target)) return;
      const stage = stageRef.current;
      if (!stage || stage.scrollHeight <= stage.clientHeight) return;
      event.preventDefault();
      const step = Math.max(48, Math.round(stage.clientHeight * 0.25));
      stage.scrollTop += event.key === 'ArrowDown' ? step : -step;
      return;
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const tableScroller = event.target instanceof Element ? event.target.closest('[data-slide-table-scroll]') : null;
      if (tableScroller && tableScroller.scrollWidth > tableScroller.clientWidth) return;
      event.preventDefault();
      go(event.key === 'ArrowRight' ? safeIndex + 1 : safeIndex - 1);
      return;
    }
    if (event.key === 'PageDown') { event.preventDefault(); go(safeIndex + 1); }
    else if (event.key === 'PageUp') { event.preventDefault(); go(safeIndex - 1); }
    else if (event.key === 'Home') { event.preventDefault(); go(0); }
    else if (event.key === 'End') { event.preventDefault(); go(total - 1); }
  };

  return (
    <dialog ref={dialogRef} tabIndex={-1} aria-modal="true" aria-label="Presentation" data-print-hide=""
      onKeyDown={onKeyDown}
      className={`fixed inset-0 m-0 h-dvh w-full max-h-none max-w-none overflow-hidden border-0 p-0 outline-none print:hidden ${BACKDROP} backdrop:bg-transparent`}>
      <div ref={shellRef} className={`flex h-full w-full flex-col text-[var(--on-surface)] [.light_&]:text-[var(--surface-container-high)] ${BACKDROP}`}
        style={{ padding: 'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)' }}>
        <div className="flex min-h-0 w-full flex-1 px-2 py-2 min-[728px]:px-6 min-[728px]:py-4">
          <div className="flex h-full w-full items-center justify-center [container-type:size]">
            <div
              className="[container-type:size]"
              style={{
                width: 'min(1200px, 100cqw, calc(100cqh * 16 / 9))',
                height: 'min(675px, 100cqh, calc(100cqw * 9 / 16))',
              }}
            >
              <section ref={stageRef} aria-label={`Slide ${safeIndex + 1} of ${total}`}
                className="light h-full w-full overflow-y-auto overflow-x-hidden rounded-lg bg-[var(--surface)] text-[var(--on-surface)] [overflow-wrap:anywhere] min-[728px]:rounded-xl">
                <div key={safeIndex} className={`flex min-h-full w-full flex-col p-4 min-[728px]:p-[6%] ${slide.blocks.length === 0 ? 'justify-center' : 'justify-start'}`}>
                  <h1 className="m-0 font-normal text-[22px] leading-[26px] text-[var(--on-surface)] min-[728px]:text-[48px] min-[728px]:leading-[56px]" style={{ fontFamily: 'var(--font-display)', fontOpticalSizing: 'auto' }}>{title}</h1>
                  {slide.blocks.length > 0 && (
                    <div className="mt-3 space-y-2.5 text-[16px] leading-[22px] text-[var(--on-surface)] min-[728px]:mt-6 min-[728px]:space-y-4 min-[728px]:text-[28px] min-[728px]:leading-[38px]"><Blocks blocks={slide.blocks} sessionScope={sessionScope} /></div>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>
        <div className="mx-auto grid h-12 w-full max-w-[1248px] shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 px-2 min-[728px]:px-6">
          <time className="deft-num justify-self-start pl-2 text-[14px] leading-5 text-[var(--on-surface-variant)] [.light_&]:text-[var(--surface-container-high)] [.light_&]:opacity-75">{formatElapsed(now - startedAt)}</time>
          <div className="flex items-center gap-1 justify-self-center">
            <button type="button" aria-label="Previous slide" disabled={safeIndex <= 0} onClick={() => go(safeIndex - 1)} className={CTRL_BTN}><ChevronLeft size={18} aria-hidden="true" /></button>
            <span className="deft-num min-w-[44px] text-center text-[14px] leading-5">{`${safeIndex + 1} / ${total}`}</span>
            <button type="button" aria-label="Next slide" disabled={safeIndex >= total - 1} onClick={() => go(safeIndex + 1)} className={CTRL_BTN}><ChevronRight size={18} aria-hidden="true" /></button>
          </div>
          <button type="button" onClick={close} className={`${CTRL_BTN} justify-self-end gap-1.5 px-3 text-[14px] leading-5`}><span>Exit</span><X size={16} aria-hidden="true" /></button>
        </div>
        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{`Slide ${safeIndex + 1} of ${total}: `}{title}</div>
      </div>
    </dialog>
  );
}
