'use client';

// The panel for a colour of one's own: a square for saturation and brightness, a slider for the hue, and the HEX.
// Every movement goes to `onTry`, which shows it on the whole app. `onKeep` says the person has let go, pressed Enter or
// left a control, so that a drag is saved once (lib/appearance-sync.ts, which also saves when they pause).

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { X } from 'lucide-react';
import type { CustomHighlight } from '@deft/shared/appearance';
import { fromHsv, toHsv, typedColour, type Hsv } from '@/lib/custom-highlight';

const within = (value: number, most: number) => Math.min(most, Math.max(0, value));
const percent = (share: number) => Math.round(share * 100);
/** Which way each arrow moves the spot: right is more saturation, up is more brightness. */
const ARROWS: Record<string, [number, number]> = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

export function ColourPicker({ colour, onTry, onKeep, onClose, noteId }: {
  colour: CustomHighlight; onTry: (colour: CustomHighlight) => void; onKeep: () => void; onClose: () => void; noteId: string;
}) {
  // The handles have a place of their own: grey has no hue, and black no saturation, to read back from the HEX.
  const [hsv, setHsv] = useState(() => toHsv(colour));
  // What is in the field when it is not simply the colour in use, and whether the person has finished typing it.
  const [typed, setTyped] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);
  const latest = useRef(colour);

  // Chosen somewhere else, such as in another tab: the handles follow.
  useEffect(() => {
    if (colour === latest.current) return;
    latest.current = colour;
    setHsv((now) => toHsv(colour, now));
    setTyped(null);
  }, [colour]);

  const show = (next: CustomHighlight) => {
    if (next === latest.current) return;
    latest.current = next;
    onTry(next);
  };
  const move = (part: Partial<Hsv>) => {
    const next = { ...hsv, ...part };
    setHsv(next);
    setTyped(null);
    show(fromHsv(next));
  };

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    move({ s: within((event.clientX - box.left) / box.width, 1), v: 1 - within((event.clientY - box.top) / box.height, 1) });
  };
  const hold = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    point(event);
  };
  const arrowOnSquare = (event: KeyboardEvent) => {
    const way = ARROWS[event.key];
    if (!way) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.1 : 0.01;
    move({ s: within(hsv.s + way[0] * step, 1), v: within(hsv.v + way[1] * step, 1) });
  };
  // The browser moves the slider by one degree; Shift takes ten.
  const arrowOnHue = (event: KeyboardEvent) => {
    const way = ARROWS[event.key];
    if (!way || !event.shiftKey) return;
    event.preventDefault();
    move({ h: within(hsv.h + (way[0] + way[1]) * 10, 360) });
  };

  const type = (text: string) => {
    setTyped(text);
    setFinished(false);
    const next = typedColour(text);
    if (!next) return;
    setHsv((now) => toHsv(next, now));
    show(next);
  };
  const finish = () => {
    if (typed !== null && typedColour(typed)) setTyped(null);
    setFinished(true);
    onKeep();
  };
  // Someone part of the way through is not told off, unless what they typed can never become a colour.
  const wrong = typed !== null && !typedColour(typed) && (finished || !/^\s*#?[0-9a-f]{0,6}\s*$/i.test(typed));

  const close = () => {
    onKeep();
    onClose();
  };

  return (
    <div data-picker role="group" aria-labelledby="own-colour" style={{ '--hue': hsv.h } as CSSProperties}
      onKeyDown={(event) => { if (event.key === 'Escape') close(); }}
      className="min-w-0 rounded-[18px] border border-[var(--ghost-border)] bg-[var(--raised-bg)] p-3.5 shadow-[var(--shadow-card)]">
      <div className="mb-3 flex h-5 items-center justify-between">
        <h3 id="own-colour" className="text-[14px] font-semibold">Custom colour</h3>
        <button type="button" onClick={close} aria-label="Close custom colour" className="deft-icon-button -mr-1.5"><X size={16} aria-hidden="true" /></button>
      </div>
      <div role="slider" tabIndex={0} aria-label="Saturation and brightness" className="deft-colour-square"
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent(hsv.s)} aria-valuetext={`Saturation ${percent(hsv.s)}%, brightness ${percent(hsv.v)}%`}
        onPointerDown={hold} onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) point(event); }}
        onPointerUp={onKeep} onPointerCancel={onKeep} onKeyDown={arrowOnSquare} onBlur={onKeep}>
        <span className="deft-colour-spot" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: colour }} />
      </div>
      <input type="range" min={0} max={360} aria-label="Hue" className="deft-hue my-1.5" value={Math.round(hsv.h)}
        onChange={(event) => move({ h: Number(event.target.value) })}
        onKeyDown={arrowOnHue} onPointerUp={onKeep} onPointerCancel={onKeep} onBlur={onKeep} />
      <label className="flex items-center gap-2.5">
        <span aria-hidden="true" className="forced-color-adjust-none h-6 w-6 shrink-0 rounded-md ring-1 ring-[var(--input-border)]" style={{ background: colour }} />
        <span className="deft-label">HEX</span>
        <input type="text" className="deft-input font-mono" value={typed ?? colour} spellCheck={false} autoComplete="off" autoCapitalize="characters"
          aria-invalid={wrong || undefined} aria-describedby={`own-colour-message ${noteId}`}
          onChange={(event) => type(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') finish(); }} onBlur={finish} />
      </label>
      {/* Always on the page, so that a screen reader hears the words when they come. */}
      <p id="own-colour-message" role="alert" className="mt-1.5 text-[12px] text-[var(--error)] empty:hidden">
        {wrong && <>Use six digits, for example #DC4D21.</>}
      </p>
    </div>
  );
}
