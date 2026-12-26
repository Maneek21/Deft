'use client';
import { useState, useEffect, useMemo, useRef, useLayoutEffect, type MouseEvent, type RefObject } from 'react';
import { api } from '@/lib/api';
import { tryChatWrite } from '@/lib/chat-write';
import { formatShortDate } from '@/lib/time';
import { Pin, ChevronDown } from 'lucide-react';
import { barContent, linkWords, listContent, pinnedParts, type PinnedLink } from '@/lib/pinned-content';
import type { PinnedMessage } from '@/hooks/use-pins';
import { NativeReferenceChip, NativeReferenceName } from './native-reference-chip';
import { useOverlayDismiss } from './overlay-primitives';

type Props = {
  spaceId: string;
  pins: PinnedMessage[];
  /** Called once the server has unpinned a message. */
  onUnpinned: (messageId: string) => void;
  /** Shows a pinned message where it was written. */
  onGoTo: (pin: PinnedMessage) => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /** The count in the header, which opens and closes the same list. */
  toggleRef: RefObject<HTMLButtonElement | null>;
};

/** Covers the row it is in, so a press anywhere on the row that is not on a link or a button is a press on this. */
const WHOLE_ROW = "after:absolute after:inset-0 after:content-['']";

/** The same height for a finger as the links beside it have, without a taller line. */
const REF_REACH = "[&_a]:relative [&_a]:after:absolute [&_a]:after:inset-x-0 [&_a]:after:-inset-y-1.5 [&_a]:after:content-[''] md:not-pointer-coarse:[&_a]:after:hidden";

const LINK_LOOK = { color: 'var(--primary)' };

/** A link as chat draws it. Its real address shows on hover and is part of its name. */
function MessageLink({ link, className, children, onFollow }: { link: PinnedLink; className: string; children: React.ReactNode; onFollow: () => void }) {
  const web = !link.href.startsWith('/');
  return (
    <a
      href={link.href}
      {...(link.newTab ? { target: '_blank', rel: 'noopener noreferrer' } : { onClick: onFollow })}
      title={web ? link.href : undefined}
      aria-label={web ? `${linkWords(link)}, ${link.href}` : undefined}
      className={className}
      style={LINK_LOOK}
    >
      {children}
    </a>
  );
}

export function PinnedBar({ spaceId, pins, onUnpinned, onGoTo, expanded, onExpandedChange, toggleRef }: Props) {
  const [unpinFailed, setUnpinFailed] = useState(false);
  const [dropdownPos, setDropdownPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  /** The button of the bar the list was opened with; none when it was the one in the header. */
  const openedWith = useRef<HTMLButtonElement | null>(null);

  useEffect(() => { setUnpinFailed(false); }, [spaceId, expanded]);
  useEffect(() => { if (!expanded) openedWith.current = null; }, [expanded]);

  useLayoutEffect(() => {
    if (expanded && barRef.current) {
      const rect = barRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom, left: rect.left, width: rect.width });
    }
    // An edited message can change the height of the bar.
  }, [expanded, pins]);

  useOverlayDismiss({
    open: expanded,
    onClose: () => {
      // The focus goes back to the button that opened the list when it was in there; to the arrow when that button is gone.
      if (dropdownRef.current?.contains(document.activeElement)) {
        const opener = openedWith.current ?? toggleRef.current;
        (opener?.isConnected ? opener : barRef.current?.querySelector<HTMLElement>('button[aria-expanded]'))?.focus();
      }
      onExpandedChange(false);
    },
    refs: [barRef, dropdownRef, toggleRef],
  });

  const handleUnpin = async (messageId: string) => {
    const { done } = await tryChatWrite(() => api.delete(`/api/spaces/${spaceId}/pins/${messageId}`));
    setUnpinFailed(!done);
    if (!done) return;
    onUnpinned(messageId);
    if (pins.length <= 1) onExpandedChange(false);
  };

  const latest = pins[0];
  const bar = useMemo(() => barContent(pinnedParts(latest?.content ?? '')), [latest?.content]);
  const items = useMemo(() => (expanded ? pins.map((pin) => ({ pin, parts: listContent(pinnedParts(pin.content)) })) : []), [expanded, pins]);

  if (!latest) return null;

  const close = () => onExpandedChange(false);
  const addressOf = (pin: PinnedMessage) => `/chat?${new URLSearchParams({ space: spaceId, message: pin.message_id, ...(pin.parent_id ? { thread: pin.parent_id } : {}) })}`;
  const goTo = (event: MouseEvent, pin: PinnedMessage) => {
    // As any link: with a key held it opens in a new tab or window.
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    close();
    onGoTo(pin);
  };

  return (
    <>
      {/* Pinned bar — one step up from chat bg, minimal and clean. On a phone its links have a line of their own. */}
      <div ref={barRef} className="pinned-bar relative flex flex-shrink-0 flex-wrap items-center gap-x-2 px-3 md:flex-nowrap md:px-5">
        <Pin size={14} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--primary)' }} />
        <a
          href={addressOf(latest)}
          onClick={(event) => goTo(event, latest)}
          className={`min-w-0 flex-1 truncate text-[13px] leading-[21px] md:flex-initial ${WHOLE_ROW}`}
          style={{ color: 'var(--on-surface-variant)' }}
        >
          <span className="sr-only">Go to the pinned message: </span>
          <span className="font-medium" style={{ color: 'var(--on-surface)' }}>{latest.author_name}</span>
          {bar.text.length > 0 && <span className="mx-1" style={{ color: 'var(--outline)' }}>·</span>}
          {bar.text.map((part, index) => (part.kind === 'text' ? part.text : <NativeReferenceName key={index} kind={part.quoted ?? 'person'} id={part.id} quoted={Boolean(part.quoted)} />))}
        </a>
        {/* Where there is little room an address is cut before words are; a site a link names in brackets never is: such links go on a second line. */}
        {bar.links.length > 0 && (
          <div data-pinned-links="" className={`order-last flex min-w-0 basis-full items-center gap-x-3 pl-[22px] text-[13px] md:order-none md:max-w-[65%] md:flex-shrink-0 md:basis-auto md:pl-1 ${bar.links.some((link) => link.kind === 'link' && link.site) ? 'flex-wrap' : ''}`}>
            {bar.links.map((link, index) => (link.kind === 'link' ? (
              <MessageLink key={index} link={link} onFollow={close} className={`relative inline-flex min-h-9 min-w-0 max-w-[16rem] items-center max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${link.bare ? 'shrink-[99999]' : ''}`}>
                <span className="truncate underline">{link.label}</span>
                {link.site && <span className="flex-shrink-0 pl-1">({link.site})</span>}
              </MessageLink>
            ) : (
              <span key={index} className="relative min-w-0 max-w-[16rem] truncate max-md:[&_a]:min-h-11 max-md:[&_a]:min-w-11 pointer-coarse:[&_a]:min-h-11 pointer-coarse:[&_a]:min-w-11">
                <NativeReferenceChip kind={link.refKind} id={link.id} />
              </span>
            )))}
            {bar.more > 0 && (
              <button type="button" onClick={(event) => { openedWith.current = event.currentTarget; onExpandedChange(true); }} className="deft-control relative min-h-9 flex-shrink-0 px-1" style={{ color: 'var(--on-surface-variant)' }}>
                +{bar.more} more
              </button>
            )}
          </div>
        )}
        <button
          type="button"
          onClick={(event) => { openedWith.current = event.currentTarget; onExpandedChange(!expanded); }}
          aria-expanded={expanded}
          aria-label={pins.length > 1 ? `All pinned messages, +${pins.length - 1}` : 'All pinned messages'}
          className="deft-control relative -mr-2 ml-auto flex min-h-9 flex-shrink-0 items-center justify-center gap-2 px-2"
        >
          {pins.length > 1 && (
            <span className="deft-num text-[12px]" style={{ color: 'var(--outline)' }}>
              +{pins.length - 1}
            </span>
          )}
          <ChevronDown
            size={14} strokeWidth={1.5} aria-hidden="true"
            className={`flex-shrink-0 transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`}
            style={{ color: 'var(--outline)' }}
          />
        </button>
      </div>

      {/* Dropdown — same tone as the bar, feels like it expands from it */}
      {expanded && dropdownPos && (
        <div
          ref={dropdownRef}
          className="pinned-dropdown fixed z-50 max-h-[320px] overflow-y-auto rounded-b-[var(--radius-md)]"
          style={{
            top: dropdownPos.top,
            left: dropdownPos.left,
            width: dropdownPos.width,
            boxShadow: 'var(--shadow-pop)',
          }}
        >
          {unpinFailed && (
            <div role="alert" className="px-3 pt-3 text-[13px] md:px-5" style={{ color: 'var(--danger)' }}>
              Couldn&apos;t unpin the message. Try again.
            </div>
          )}
          {items.map(({ pin, parts }) => (
              <div
                key={pin.id}
                className="pinned-dropdown-item relative flex gap-3 px-3 py-3 md:px-5"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <a
                      href={addressOf(pin)}
                      onClick={(event) => goTo(event, pin)}
                      className={`truncate text-[13px] font-semibold ${WHOLE_ROW}`}
                      style={{ color: 'var(--on-surface)' }}
                    >
                      <span className="sr-only">Go to the message from </span>
                      {pin.author_name}
                    </a>
                    <span className="deft-num flex-shrink-0 text-[12px]" style={{ color: 'var(--outline)' }}>
                      {formatShortDate(pin.created_at)}
                    </span>
                  </div>
                  <p className={`text-[14px] leading-[21px] [overflow-wrap:anywhere] ${parts.some((part) => part.kind === 'link' || part.kind === 'ref') ? 'max-md:leading-[28px] pointer-coarse:leading-[28px]' : ''}`} style={{ color: 'var(--on-surface-variant)' }}>
                    {parts.map((part, index) => {
                      if (part.kind === 'text') return part.text;
                      if (part.kind === 'person') return <NativeReferenceName key={index} kind={part.quoted ?? 'person'} id={part.id} quoted={Boolean(part.quoted)} />;
                      if (part.kind === 'ref') return <span key={index} className={`relative ${REF_REACH}`}><NativeReferenceChip kind={part.refKind} id={part.id} /></span>;
                      // The space above and below is for a finger; it moves no line, and the taller lines keep one link off the next.
                      return <MessageLink key={index} link={part} onFollow={close} className="relative underline max-md:py-3 pointer-coarse:py-3">{linkWords(part)}</MessageLink>;
                    })}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { void handleUnpin(pin.message_id); }}
                  className="deft-btn deft-btn-sm deft-btn-ghost relative flex-shrink-0 self-start"
                >
                  Unpin
                </button>
              </div>
          ))}
        </div>
      )}
    </>
  );
}
