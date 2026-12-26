'use client';

// Settings → Appearance, for everyone including guests: the mode and the accent colour, a named one or their own. A
// choice applies at once and saves by itself; the line under the preview says when it could not.

import { useCallback, useRef, useState, type ReactNode, type Ref } from 'react';
import { Check, Monitor, Moon, Plus, Sun } from 'lucide-react';
import { HIGHLIGHT_COLOURS, HIGHLIGHTS, isCustomHighlight, type Highlight, type NamedHighlight, type ThemeMode } from '@deft/shared/appearance';
import { StatusMark } from '@/components/status-mark';
import { useHighlight, useTheme } from '@/components/theme-provider';
import { keepTried, tryHighlight, useSaveAppearance, type SaveStatus } from '@/lib/appearance-sync';
import { customTones } from '@/lib/custom-highlight';
import { TASK_STATUS_VISUALS } from '@/lib/task-visuals';
import { ColourPicker } from './colour-picker';

const MODES: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'Match system', icon: Monitor },
];

const COLOUR_NAMES: Record<NamedHighlight, string> = {
  rose: 'Rose', orange: 'Orange', gold: 'Gold', moss: 'Moss', jade: 'Jade', teal: 'Teal', sky: 'Sky', blue: 'Blue',
  violet: 'Violet', plum: 'Plum', graphite: 'Graphite',
};

const SAVED: Record<SaveStatus, string> = {
  idle: 'Your choice saves to your account.',
  saving: 'Saving…',
  saved: 'Saved to your account.',
  unsaved: 'Not saved to your account yet. Deft will try again.',
  paused: 'This workspace is read-only right now, so your choice stays in this browser.',
};

/** A radio button drawn as a pill. The input stays, so arrow keys move and choose as in any radio group. */
function Choice({ name, value, chosen, onChoose, children }: {
  name: string; value: string; chosen: boolean; onChoose: () => void; children: ReactNode;
}) {
  return (
    <label className="group relative inline-flex cursor-pointer">
      <input type="radio" className="peer sr-only" name={name} value={value} checked={chosen} onChange={onChoose} />
      <span className="deft-slim flex min-h-11 items-center gap-2 rounded-full border border-[var(--input-border)] bg-[var(--surface-container)] px-4 text-[13px] font-medium group-hover:bg-[var(--bg-hover)] group-active:bg-[var(--bg-active)] forced-colors:peer-checked:border-[Highlight] forced-colors:peer-checked:underline peer-checked:border-2 peer-checked:border-[var(--primary-container)] peer-checked:bg-[var(--accent-subtle)] peer-checked:px-[15px] peer-checked:font-semibold peer-checked:text-[var(--accent)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]">
        {children}
      </span>
    </label>
  );
}

/**
 * A radio button drawn as a colour. Its name is on the button, and beside the preview once it is chosen. `onPress` comes
 * for the chosen one too, where a browser says nothing of a key.
 */
function Swatch({ value, label, colour, chosen, onChoose, onPress, inputRef, children }: {
  value: string; label: string; colour?: string; chosen: boolean; onChoose: () => void; onPress?: () => void;
  inputRef?: Ref<HTMLInputElement>; children: ReactNode;
}) {
  return (
    <label title={label} className="group relative flex min-h-11 cursor-pointer items-center justify-center">
      <input ref={inputRef} type="radio" className="peer sr-only" name="appearance-accent" value={value} aria-label={label} checked={chosen} onChange={onChoose}
        onClick={onPress} onKeyDown={(event) => { if (event.key === ' ' || event.key === 'Enter') onPress?.(); }} />
      <span aria-hidden="true" data-swatch={value} style={{ background: colour }}
        className={`${colour ? '' : 'deft-any-colour'} forced-color-adjust-none flex h-7 w-7 items-center justify-center rounded-full text-[var(--on-primary-container)] ring-1 ring-[var(--input-border)] transition-transform group-hover:scale-105 motion-reduce:transition-none outline-offset-3 outline-[var(--primary-container)] peer-checked:outline-2 forced-colors:peer-checked:outline-[Highlight] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-dashed peer-focus-visible:outline-[var(--on-surface)] forced-colors:peer-focus-visible:outline-[CanvasText]`}>
        {children}
      </span>
    </label>
  );
}

function Group({ id, title, row, children }: { id: string; title: string; row: string; children: ReactNode }) {
  return (
    <section>
      <h2 id={id} className="deft-section-title mb-2.5">{title}</h2>
      <div role="radiogroup" aria-labelledby={id} className={row}>{children}</div>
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
  const { mode, theme, setMode, setHighlight } = useTheme();
  const highlight = useHighlight();
  // The picker is there with a colour of one's own, until it is closed. A press on Custom opens it again.
  const own = isCustomHighlight(highlight) ? highlight : null;
  const [open, setOpen] = useState(true);
  const customButton = useRef<HTMLInputElement>(null);
  const fill = own && customTones(own)[`--own-${theme}-fill`];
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

  const choose = (next: Highlight) => {
    setTried(false);
    setHighlight(next);
  };

  return (
    // The end of the page stands clear of the notice column (lib/bottom-dock.ts).
    <div className="h-full overflow-y-auto pb-[var(--bottom-clear,0px)]">
      <div className="@container grid max-w-[560px] gap-[22px] px-4 py-6 md:max-w-[672px] md:px-6 md:py-8">
        <header>
          <h1 className="deft-page-title">Appearance</h1>
          <p className="mt-1 text-[var(--on-surface-variant)]">Choose how Deft looks to you. Nobody else sees your choice.</p>
        </header>

        <Group id="appearance-mode" title="Mode" row="flex flex-wrap gap-2">
          {MODES.map(({ value, label, icon: Icon }) => (
            <Choice key={value} name="appearance-mode" value={value} chosen={mode === value} onChoose={() => { setTried(false); setMode(value); }}>
              <Icon size={16} aria-hidden="true" />
              {label}
            </Choice>
          ))}
        </Group>

        {/* Twelve in a row where each still has 44 px to itself, else two rows of six. */}
        <Group id="appearance-accent" title="Accent colour" row="grid grid-cols-6 gap-y-1 @[528px]:grid-cols-12">
          {HIGHLIGHTS.map((value) => (
            <Swatch key={value} value={value} label={COLOUR_NAMES[value]} colour={HIGHLIGHT_COLOURS[value]} chosen={highlight === value} onChoose={() => choose(value)}>
              {/* Always there, grown in on the chosen colour (motion 170). */}
              <Check size={15} strokeWidth={3} className="deft-check-mark" data-on={highlight === value ? 'true' : 'false'} />
            </Swatch>
          ))}
          <Swatch value="custom" label="Custom" chosen={!!own} inputRef={customButton} onPress={() => setOpen(true)}
            onChoose={() => {
              setOpen(true);
              if (!isCustomHighlight(highlight)) choose(HIGHLIGHT_COLOURS[highlight]);
            }}>
            <span className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-[var(--surface-container)] text-[var(--on-surface)]">
              {own ? <Check size={12} strokeWidth={3} /> : <Plus size={12} strokeWidth={3} />}
            </span>
          </Swatch>
        </Group>

        <section>
          <div className={`grid gap-3.5 ${own && open ? '@[528px]:grid-cols-[minmax(0,1.14fr)_minmax(0,1fr)]' : ''}`}>
            {own && open && (
              <ColourPicker colour={own} noteId="appearance-note" onTry={(next) => { setTried(false); tryHighlight(next); }} onKeep={keepTried}
                onClose={() => { setOpen(false); customButton.current?.focus(); }} />
            )}
            <div className="min-w-0 rounded-[18px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3.5">
              <div className="mb-3 flex h-5 items-center justify-between gap-3">
                <h2 className="text-[14px] font-semibold">Preview</h2>
                <span data-accent-name className="deft-label">{isCustomHighlight(highlight) ? highlight : COLOUR_NAMES[highlight]}</span>
              </div>
              {/* A picture of the controls: nothing in it can be pressed. */}
              <div data-preview className="flex flex-wrap items-center gap-x-4 gap-y-3">
                <span className="deft-btn deft-btn-primary">New task</span>
                <span className="text-[13px] text-[var(--accent)] underline underline-offset-2">A link</span>
                <span className="flex items-center gap-2.5 rounded-[10px] bg-[var(--raised-bg)] px-3 py-1.5 text-[13px] font-semibold shadow-[var(--shadow-card)]">
                  Selected row
                  <span className="deft-count" style={{ background: 'var(--accent-fill)', color: 'var(--on-primary-container)' }}>3</span>
                </span>
                <StatusChip status="in_progress" />
                <StatusChip status="done" />
              </div>
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-3">
            <p ref={line} tabIndex={-1} role="status" aria-live="polite" className="deft-label">{SAVED[status]}</p>
            {/* Outside the status line, so it is not read again with every save. */}
            {fill && fill !== own
              ? <p id="appearance-note" className="deft-label">Button colour adjusted to {fill} for readability.</p>
              : status !== 'unsaved' && status !== 'paused' && <p id="appearance-note" className="deft-label">Status colours stay the same.</p>}
            {(status === 'unsaved' || (tried && status === 'saving')) && (
              <button ref={retryButton} type="button" onClick={tryNow} aria-busy={status === 'saving'} className="deft-btn deft-btn-secondary deft-btn-sm">Try now</button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
