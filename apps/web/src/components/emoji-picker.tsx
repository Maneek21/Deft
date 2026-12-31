'use client';

import { useEffect, useRef, useState, useLayoutEffect, useMemo, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  emojiCategories,
  firstFilledCategory,
  getLoadedEmojiSearchIndex,
  loadEmojiSearchIndex,
  searchEmoji,
  type EmojiSearchIndex,
} from '@/lib/emoji-data';
import { PICKER_WIDTH, pickerHeight, placePicker, type PickerPlace } from '@/lib/emoji-picker-place';
import { useOverlayDismiss } from './overlay-primitives';

const FREQUENT_KEY = 'deft-frequent-emoji';
const MAX_FREQUENT = 16;

function getFrequentEmoji(): string[] {
  try {
    const data = JSON.parse(localStorage.getItem(FREQUENT_KEY) || '{}');
    return Object.entries(data)
      .sort(([, a], [, b]) => (b as number) - (a as number))
      .slice(0, MAX_FREQUENT)
      .map(([emoji]) => emoji);
  } catch { return []; }
}

function recordEmojiUse(emoji: string) {
  try {
    const data = JSON.parse(localStorage.getItem(FREQUENT_KEY) || '{}');
    data[emoji] = (data[emoji] || 0) + 1;
    localStorage.setItem(FREQUENT_KEY, JSON.stringify(data));
  } catch {}
}

type Props = {
  onSelect: (emoji: string) => void;
  onClose: () => void;
  anchorRef?: React.RefObject<HTMLElement | null>;
};

export function EmojiPicker({ onSelect, onClose, anchorRef }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  // The button that opened it, or the place that holds both.
  const placeRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<PickerPlace | null>(null);
  const [height, setHeight] = useState(() => (typeof window === 'undefined' ? 400 : pickerHeight(window.innerHeight)));
  // Where it sits in the tree, so the button's own wrapper is found even though the picker draws on the page.
  const markerRef = useRef<HTMLSpanElement>(null);
  const [search, setSearch] = useState('');

  // What this person used most; read once, when the picker opens.
  const [frequent] = useState<string[]>(getFrequentEmoji);
  const categories = useMemo(() => emojiCategories(frequent), [frequent]);
  const categoryNames = Object.keys(categories);
  // Open on the first category that has emoji: Frequent is empty until something has been picked.
  const [activeCategory, setActiveCategory] = useState(() => firstFilledCategory(categories));
  const [searchIndex, setSearchIndex] = useState<EmojiSearchIndex | null>(() => getLoadedEmojiSearchIndex());

  // Load the public English CLDR search index lazily when the picker opens.
  useEffect(() => {
    if (searchIndex) return;
    const controller = new AbortController();
    void loadEmojiSearchIndex({ signal: controller.signal }).then((loaded) => {
      if (!controller.signal.aborted && loaded) {
        setSearchIndex(loaded);
      }
    });
    return () => {
      controller.abort();
    };
  }, [searchIndex]);

  // Search results: each symbol once, even if it sits in two categories.
  const searchResults = useMemo(
    () => (search.trim() ? searchEmoji(search, categories, 50, searchIndex) : null),
    [search, categories, searchIndex],
  );

  // Position: against its button, from a height that never changes, again when the window or a scroller moves it.
  useLayoutEffect(() => {
    const anchor = anchorRef?.current || markerRef.current?.parentElement;
    placeRef.current = anchor ?? null;
    if (!anchor) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      setHeight(pickerHeight(window.innerHeight));
      const next = placePicker(rect, { width: window.innerWidth, height: window.innerHeight });
      // The same place is the same object: nothing is drawn again.
      setPos((now) => (now && now.top === next.top && now.left === next.left && now.above === next.above ? now : next));
    };
    // What scrolls inside the picker (its own list) does not move the button.
    const onScroll = (event: Event) => { if (!(event.target instanceof Node && ref.current?.contains(event.target))) place(); };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchorRef]);

  // Auto-focus search
  useEffect(() => { setTimeout(() => searchRef.current?.focus(), 50); }, []);

  // Escape, or a press outside, closes the picker and nothing under it.
  const close = () => {
    const place = placeRef.current;
    // Back to the button that opened it.
    if (ref.current?.contains(document.activeElement)) (place?.matches('button') ? place : place?.querySelector('button'))?.focus();
    onClose();
  };
  useOverlayDismiss({ open: true, onClose: close, refs: [ref, placeRef] });

  const handleSelect = (emoji: string) => {
    recordEmojiUse(emoji);
    onSelect(emoji);
  };

  const displayEmoji = searchResults || categories[activeCategory]?.emoji || [];
  const showFrequentTab = frequent.length > 0;

  // It draws on the page itself, not inside the message toolbar or composer: a clipped, transformed or
  // scrolling parent would otherwise move or cut it.
  const picker = (
    <div ref={ref}
      role="dialog"
      aria-label="Emoji"
      className="deft-menu-surface fixed z-[110] flex flex-col"
      style={{
        borderRadius: 'var(--radius-lg)',
        width: `min(${PICKER_WIDTH}px, calc(100vw - 1rem))`,
        height: `${height}px`,
        // Opening upwards, it grows from the button's corner (a pop-in scales about this point).
        '--motion-origin': pos?.above ? 'bottom left' : 'top left',
        top: pos ? `${pos.top}px` : '-9999px',
        left: pos ? `${pos.left}px` : '-9999px',
        visibility: pos ? 'visible' : 'hidden',
      } as CSSProperties}
    >
      {/* Search input */}
      <div className="flex-shrink-0 px-2 pt-2">
        <input ref={searchRef}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search emoji…"
          aria-label="Search emoji"
          className="deft-input"
        />
      </div>

      {/* Category tabs (hidden during search) */}
      {!searchResults && (
        <div className="no-scrollbar flex flex-shrink-0 items-center gap-0.5 overflow-x-auto px-2 py-1.5"
          style={{ borderBottom: '1px solid var(--ghost-border)' }}>
          {categoryNames.map((cat) => {
            if (cat === 'Frequent' && !showFrequentTab) return null;
            return (
              <button key={cat}
                type="button"
                onClick={(e) => { e.stopPropagation(); setActiveCategory(cat); }}
                className="deft-icon-button flex-shrink-0 text-[16px]"
                style={activeCategory === cat ? { background: 'var(--bg-active)', borderRadius: 'var(--radius-sm)' } : undefined}
                aria-pressed={activeCategory === cat}
                aria-label={cat}
                title={cat}
              >
                {categories[cat]?.icon}
              </button>
            );
          })}
        </div>
      )}

      {/* Emoji grid */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {searchResults && searchResults.length === 0 && (
          <div className="py-4 text-center text-[13px]" style={{ color: 'var(--outline)' }}>No emoji found</div>
        )}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(32px,1fr))] gap-0.5 max-[720px]:grid-cols-[repeat(auto-fill,minmax(44px,1fr))] pointer-coarse:grid-cols-[repeat(auto-fill,minmax(44px,1fr))]">
          {displayEmoji.map((emoji, i) => (
            <button key={`${emoji}-${i}`}
              type="button"
              onClick={(e) => { e.stopPropagation(); handleSelect(emoji); }}
              className="deft-control flex h-8 items-center justify-center rounded-[var(--radius-sm)] text-[18px] transition-colors hover:bg-[var(--bg-hover)]"
            >
              {emoji}
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  return (
    <>
      <span ref={markerRef} hidden />
      {typeof document === 'undefined' ? picker : createPortal(picker, document.body)}
    </>
  );
}
