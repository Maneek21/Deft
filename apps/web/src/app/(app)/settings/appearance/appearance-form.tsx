'use client';

// Settings → Appearance, for everyone including guests: the mode and the highlight colour. A choice applies at once
// and saves by itself; the line under the preview says when it could not.

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { HIGHLIGHTS, type NamedHighlight, type ThemeMode } from '@deft/shared';
import { StatusMark } from '@/components/status-mark';
import { useHighlight, useTheme } from '@/components/theme-provider';
import { useSaveAppearance, type SaveStatus } from '@/lib/appearance-sync';
import { TASK_STATUS_VISUALS } from '@/lib/task-visuals';

const MODES: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'Match system', icon: Monitor },
];

const COLOUR_NAMES: Record<NamedHighlight, string> = {
  rose: 'Rose', orange: 'Orange', gold: 'Gold', moss: 'Moss', jade: 'Jade', teal: 'Teal', sky: 'Sky', blue: 'Blue',
  violet: 'Violet', plum: 'Plum', graphite: 'Graphite',
};

const STATUS_NOTE = 'Status colours stay the same with every highlight.';

// The six highlights take one line from 768 px up, where the side menu leaves little room until 1024 px.
const SIX_IN_A_ROW = 'md:flex-nowrap md:gap-1 lg:gap-2';
const NARROW_PILL = 'md:gap-1 md:px-2 md:peer-checked:px-[7px] lg:gap-2 lg:px-4 lg:peer-checked:px-[15px]';

const SAVED: Record<SaveStatus, string> = {
  idle: 'Your choice saves to your account.',
  saving: 'Saving…',
  saved: 'Saved to your account.',
  unsaved: 'Not saved to your account yet. Deft will try again.',
  paused: 'This workspace is read-only right now, so your choice stays in this browser.',
};

/** A radio button drawn as a pill. The input stays, so arrow keys move and choose as in any radio group. */
function Choice({ name, value, chosen, onChoose, fit = '', children }: {
  name: string; value: string; chosen: boolean; onChoose: () => void; fit?: string; children: ReactNode;
}) {
  return (
    <label className="group relative inline-flex cursor-pointer">
      <input type="radio" className="peer sr-only" name={name} value={value} checked={chosen} onChange={onChoose} />
      <span className={`${fit} deft-slim flex min-h-11 items-center gap-2 rounded-full border border-[var(--input-border)] bg-[var(--surface-container)] px-4 text-[13px] font-medium group-hover:bg-[var(--bg-hover)] group-active:bg-[var(--bg-active)] forced-colors:peer-checked:border-[Highlight] forced-colors:peer-checked:underline peer-checked:border-2 peer-checked:border-[var(--primary-container)] peer-checked:bg-[var(--accent-subtle)] peer-checked:px-[15px] peer-checked:font-semibold peer-checked:text-[var(--accent)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]`}>
        {children}
      </span>
    </label>
  );
}

function Group({ id, title, row = '', children }: { id: string; title: string; row?: string; children: ReactNode }) {
  return (
    <section>
      <h2 id={id} className="deft-section-title mb-2.5">{title}</h2>
      <div role="radiogroup" aria-labelledby={id} className={`${row} flex flex-wrap gap-2`}>{children}</div>
    </section>
  );
}

function StatusChip({ status }: { status: 'in_progress' | 'done' }) {
  return (
    <span className="deft-chip" style={{ background: TASK_STATUS_VISUALS[status].bg, borderColor: 'transparent' }}>
      <StatusMark status={status} label />
    </span>
  );
}

export function AppearanceForm() {
  const { mode, setMode, setHighlight } = useTheme();
  const highlight = useHighlight();
  const { status, retry } = useSaveAppearance();
  // "Try now" stays while the try it started is out, so the keyboard does not lose its place.
  const [tried, setTried] = useState(false);
  const line = useRef<HTMLParagraphElement>(null);
  // A button that goes while it holds the keyboard hands it to the line. Someone who has moved on is left alone.
  const retryButton = useCallback((button: HTMLButtonElement | null) => () => {
    if (button && document.activeElement === button) line.current?.focus();
  }, []);
  const tryNow = () => {
    setTried(true);
    retry();
  };

  return (
    // The end of the page stands clear of the notice column (lib/bottom-dock.ts).
    <div className="h-full overflow-y-auto pb-[var(--bottom-clear,0px)]">
      <div className="grid max-w-[560px] gap-[22px] px-4 py-6 md:max-w-[672px] md:px-6 md:py-8">
        <header>
          <h1 className="deft-page-title">Appearance</h1>
          <p className="mt-1 text-[var(--on-surface-variant)]">Choose how Deft looks to you. Nobody else sees your choice.</p>
        </header>

        <Group id="appearance-mode" title="Mode">
          {MODES.map(({ value, label, icon: Icon }) => (
            <Choice key={value} name="appearance-mode" value={value} chosen={mode === value} onChoose={() => { setTried(false); setMode(value); }}>
              <Icon size={16} aria-hidden="true" />
              {label}
            </Choice>
          ))}
        </Group>

        <Group id="appearance-highlight" title="Highlight" row={SIX_IN_A_ROW}>
          {HIGHLIGHTS.map((value) => (
            <Choice key={value} name="appearance-highlight" value={value} fit={NARROW_PILL} chosen={highlight === value} onChoose={() => { setTried(false); setHighlight(value); }}>
              {/* `light` with its own data-accent takes that colour's light values from globals.css, in either mode. */}
              <span aria-hidden="true" data-swatch={value} data-accent={value}
                className="light forced-color-adjust-none flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--hl-fill)] text-[var(--on-primary-container)] ring-1 ring-[var(--input-border)]">
                {/* Always there, grown in on the chosen colour (motion 170). */}
                <Check size={11} strokeWidth={4} className="deft-check-mark" data-on={highlight === value ? 'true' : 'false'} />
              </span>
              {COLOUR_NAMES[value]}
            </Choice>
          ))}
        </Group>

        <section>
          <h2 className="deft-section-title mb-2.5">Preview</h2>
          {/* A picture of the controls: nothing in it can be pressed. */}
          <div data-preview className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[18px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3.5">
            <span className="deft-btn deft-btn-primary">New task</span>
            <span className="text-[13px] text-[var(--accent)] underline underline-offset-2">A link</span>
            <span className="flex items-center gap-2.5 rounded-[10px] bg-[var(--raised-bg)] px-3 py-1.5 text-[13px] font-semibold shadow-[var(--shadow-card)]">
              Selected row
              <span className="deft-count" style={{ background: 'var(--accent-fill)', color: 'var(--on-primary-container)' }}>3</span>
            </span>
            <StatusChip status="in_progress" />
            <StatusChip status="done" />
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-3">
            <p ref={line} tabIndex={-1} role="status" aria-live="polite" className="deft-label">{SAVED[status]}</p>
            {/* Outside the status line, so it is not read again with every save. */}
            {status !== 'unsaved' && status !== 'paused' && <p className="deft-label">{STATUS_NOTE}</p>}
            {(status === 'unsaved' || (tried && status === 'saving')) && (
              <button ref={retryButton} type="button" onClick={tryNow} aria-busy={status === 'saving'} className="deft-btn deft-btn-secondary deft-btn-sm">Try now</button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
