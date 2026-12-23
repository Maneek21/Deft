'use client';

// A Figma file, YouTube video or Loom video inside a document
// (@deft/doc-schema's embeds.ts). Nothing is asked of the other site until
// the viewer presses Load: until then this is a card with words only. Whether
// it is loaded is the viewer's own and is never written into the document.
// The frame is sandboxed with what its site needs and can be closed again. It
// sends no referrer, except to YouTube, whose player refuses to run without
// one: it gets the workspace's address, never the document's. On paper it is a plain link.

import { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, Pencil, Play, Shapes, X } from 'lucide-react';
import { EMBED_NAME_MAX, SITE_NAMES, embedFrame, embedLabel, embedLink, type Embed } from '@deft/doc-schema/embeds';

/** The editor opens a pressed link itself, beside the browser: this link is left to the browser alone. */
function leaveToBrowser(link: HTMLAnchorElement | null) {
  if (!link) return;
  const stop = (event: Event) => event.stopPropagation();
  link.addEventListener('mousedown', stop);
  return () => link.removeEventListener('mousedown', stop);
}

/** The plain link an embed is in history and on paper. */
export function EmbedLink({ embed, name }: { embed: Embed; name: string }) {
  return <a href={embedLink(embed)} target="_blank" rel="noopener noreferrer nofollow">{name || embedLabel(embed)}</a>;
}

export function EmbedBlock({ embed, name, selected = false, onRename }: {
  embed: Embed;
  /** The name the writer gave, '' for none. */
  name: string;
  selected?: boolean;
  /** Given only to someone who can edit the document. */
  onRename?: (name: string) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const loadRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const renameRef = useRef<HTMLButtonElement>(null);
  /** Moves the keyboard to the button that takes the pressed one's place. */
  const focusNext = useRef<'load' | 'close' | 'rename' | null>(null);
  const ids = useId();
  useEffect(() => {
    const target = focusNext.current === 'close' ? closeRef : focusNext.current === 'load' ? loadRef : focusNext.current === 'rename' ? renameRef : null;
    focusNext.current = null;
    target?.current?.focus();
  }, [loaded, draft]);
  const site = SITE_NAMES[embed.site];
  const label = embedLabel(embed);
  const title = name || label;
  // Losing the right to edit ends an unfinished name.
  if (!onRename && draft !== null) setDraft(null);
  const sendsAddress = embed.site === 'youtube';
  const frame = embedFrame(embed);
  const Icon = embed.site === 'figma' ? Shapes : Play;
  const show = (next: boolean) => {
    focusNext.current = next ? 'close' : 'load';
    setLoaded(next);
  };
  const rename = (save: boolean) => {
    if (draft === null) return;
    if (save && draft.trim() !== name) onRename?.(draft.trim());
    focusNext.current = 'rename';
    setDraft(null);
  };
  return (
    <div data-embed={embed.site} role="group" aria-label={name ? `${label}: ${name}` : label}
      className={`min-w-0 overflow-hidden rounded-lg border bg-[var(--surface-container)] print:hidden ${selected ? 'border-[var(--primary)]' : 'border-[var(--ghost-border)]'}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
        <Icon size={18} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--on-surface-variant)]" />
        <div className={`min-w-0 flex-1 ${draft === null ? 'basis-32' : 'basis-60'}`}>
          {draft !== null && onRename ? (
            <form className="flex min-w-0 items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); rename(true); }}>
              <label htmlFor={`${ids}-name`} className="sr-only">Name</label>
              <input id={`${ids}-name`} className="deft-input min-w-0 flex-1 px-2" value={draft} maxLength={EMBED_NAME_MAX} autoFocus placeholder={label}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return;
                  event.preventDefault();
                  event.stopPropagation();
                  rename(false);
                }} />
              <button type="submit" className="deft-btn deft-btn-sm deft-btn-secondary shrink-0">Save</button>
            </form>
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 truncate text-[13px] font-semibold leading-5 text-[var(--on-surface)]" title={title}>{title}</span>
              {onRename && (
                <button ref={renameRef} type="button" aria-label="Edit name" title="Edit name" className="deft-icon-button -my-1.5 shrink-0" onClick={() => setDraft(name)}>
                  <Pencil size={13} strokeWidth={1.75} aria-hidden />
                </button>
              )}
            </div>
          )}
          <p className={`m-0! ${draft === null ? '' : 'pt-1.5'} text-[12px]! leading-[18px]! text-[var(--on-surface-variant)]`}>
            {name ? `${label}. ` : ''}{loaded ? `Shown from ${site}.` : `${site} will see that you opened this${sendsAddress ? ', and the address of your workspace' : ''}.`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <a ref={leaveToBrowser} href={embedLink(embed)} target="_blank" rel="noopener noreferrer nofollow" aria-label={`Open in ${site}`} title={`Open in ${site}`} className="deft-icon-button text-[var(--on-surface-variant)]!">
            <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
          </a>
          {loaded ? (
            <button ref={closeRef} type="button" className="deft-btn deft-btn-sm deft-btn-secondary" aria-label={`Close ${title}`} onClick={() => show(false)}>
              <X size={14} strokeWidth={1.75} aria-hidden /> Close
            </button>
          ) : (
            <button ref={loadRef} type="button" className="deft-btn deft-btn-sm deft-btn-secondary" aria-label={`Load ${title}`} onClick={() => show(true)}>Load</button>
          )}
        </div>
      </div>
      {loaded && (
        <iframe title={`${title} (${site})`} src={frame.src} sandbox={frame.sandbox} referrerPolicy={sendsAddress ? 'strict-origin-when-cross-origin' : 'no-referrer'} allow="fullscreen"
          className="block aspect-video w-full border-0 border-t border-[var(--ghost-border)] bg-[var(--surface)]" />
      )}
    </div>
  );
}
