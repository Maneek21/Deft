'use client';

import { useEffect, useRef, useState, useLayoutEffect, useMemo, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Building } from 'lucide-react';
import {
  emojiCategories,
  firstFilledCategory,
  getLoadedEmojiSearchIndex,
  loadEmojiSearchIndex,
  searchEmoji,
  type EmojiSearchIndex,
} from '@/lib/emoji-data';
import { PICKER_WIDTH, pickerHeight, placePicker, type PickerPlace } from '@/lib/emoji-picker-place';
import { searchCustomEmoji, useCustomEmoji, type CustomEmojiItem } from '@/hooks/use-custom-emoji';
import { CustomEmojiImage } from './custom-emoji';
import { CustomEmojiManager } from './custom-emoji-manager';
import { useOverlayDismiss } from './overlay-primitives';

const FREQUENT_KEY = 'deft-frequent-emoji';
const MAX_FREQUENT = 16;
const WORKSPACE = 'Workspace';

const isCustomFrequentKey = (emoji: string) =>
  emoji.startsWith('custom:') || /^:[a-zA-Z0-9_]+:$/.test(emoji);

function getFrequentEmoji(): string[] {
  try {
    const data = JSON.parse(localStorage.getItem(FREQUENT_KEY) || '{}');
    return Object.entries(data)
      .filter(([emoji]) => !isCustomFrequentKey(emoji))
      .sort(([, a], [, b]) => (b as number) - (a as number))
      .slice(0, MAX_FREQUENT)
      .map(([emoji]) => emoji);
  } catch { return []; }
}

function recordEmojiUse(emoji: string) {
  if (isCustomFrequentKey(emoji)) {
    return;
  }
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
  enableCustomEmoji?: boolean;
  customSelectMode?: 'token' | 'shortcode';
};

export function EmojiPicker(props: Props) {
  return props.enableCustomEmoji ? (
    <CustomEnabledEmojiPicker {...props} />
  ) : (
    <EmojiPickerInner {...props} custom={null} />
  );
}

function CustomEnabledEmojiPicker(props: Props) {
  const custom = useCustomEmoji({ enabled: true });
  return <EmojiPickerInner {...props} custom={custom.canUse ? custom : null} />;
}

function EmojiPickerInner({
  onSelect,
  onClose,
  anchorRef,
  customSelectMode = 'token',
  custom,
}: Props & { custom: ReturnType<typeof useCustomEmoji> | null }) {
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
  const [view, setView] = useState<'grid' | 'add' | 'manage'>('grid');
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
    () =>
      search.trim()
        ? searchIndex
          ? searchEmoji(search, categories, 50, searchIndex)
          : searchEmoji(search, categories)
        : null,
    [search, categories, searchIndex],
  );
  const customResults = useMemo(
    () => (custom && search.trim() ? searchCustomEmoji(search, custom.items) : []),
    [custom, search],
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
  const handleSelectCustom = (item: CustomEmojiItem) =>
    onSelect(customSelectMode === 'shortcode' ? `:${item.name}:` : `custom:${item.id}`);

  const effectiveView = custom ? view : 'grid';
  const showingWorkspace = Boolean(custom) && activeCategory === WORKSPACE;
  const effectiveCategory = showingWorkspace
    ? WORKSPACE
    : categories[activeCategory]
      ? activeCategory
      : firstFilledCategory(categories);
  const displayEmoji = searchResults || (showingWorkspace ? [] : categories[effectiveCategory]?.emoji || []);
  const showFrequentTab = frequent.length > 0;
  const gridClass =
    'grid grid-cols-[repeat(auto-fill,minmax(32px,1fr))] gap-0.5 ' +
    'max-[720px]:grid-cols-[repeat(auto-fill,minmax(44px,1fr))] ' +
    'pointer-coarse:grid-cols-[repeat(auto-fill,minmax(44px,1fr))]';
  const tabClass =
    'inline-flex h-8 max-[720px]:h-11 max-[720px]:min-h-[44px] ' +
    'pointer-coarse:h-11 pointer-coarse:min-h-[44px] min-w-[24px] flex-1 ' +
    'items-center justify-center rounded-[var(--radius-sm)] text-[15px] leading-none ' +
    'text-[var(--on-surface-variant)] transition-colors ' +
    'hover:bg-[var(--surface-container-high)] hover:text-[var(--on-surface)] ' +
    'aria-pressed:text-[var(--primary)] aria-pressed:hover:text-[var(--primary)] ' +
    'forced-colors:aria-pressed:border-2 forced-colors:aria-pressed:border-[Highlight] ' +
    'active:bg-[var(--surface-container-highest)] ' +
    'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--primary)] ' +
    'forced-colors:focus-visible:outline-[3px]! forced-colors:focus-visible:outline-offset-[1px]! ' +
    'forced-colors:focus-visible:outline-[CanvasText]!';
  const activeTabStyle: CSSProperties = {
    background: 'var(--bg-active)',
  };

  // It draws on the page itself, not inside the message toolbar or composer: a clipped, transformed or
  // scrolling parent would otherwise move or cut it.
  const picker = (
    <div ref={ref}
      role="dialog"
      aria-label="Emoji"
      onClick={(e) => e.stopPropagation()}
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
      {effectiveView !== 'grid' && custom ? (
        <CustomEmojiManager
          mode={effectiveView}
          items={custom.items}
          canDelete={custom.canDelete}
          deletingId={custom.deletingId}
          sessionScope={custom.sessionCacheScope}
          role={custom.role}
          onUpload={custom.uploadCustomEmoji}
          onDelete={custom.deleteCustomEmoji}
          onBack={() => setView('grid')}
          onOpenAdd={() => setView('add')}
          onDone={() => {
            setActiveCategory(WORKSPACE);
            setView('grid');
          }}
        />
      ) : (
        <>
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
        <div
          data-emoji-tabs
          className="no-scrollbar flex flex-shrink-0 items-center gap-0.5 overflow-x-auto px-1.5 py-1.5"
          style={{ borderBottom: '1px solid var(--ghost-border)' }}
        >
          {categoryNames.map((cat) => {
            if (cat === 'Frequent' && !showFrequentTab) {
              return null;
            }
            const active = effectiveCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setActiveCategory(cat);
                }}
                className={tabClass}
                style={active ? activeTabStyle : undefined}
                aria-pressed={active}
                aria-label={cat}
                title={cat}
              >
                {categories[cat]?.icon}
              </button>
            );
          })}
          {custom && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setActiveCategory(WORKSPACE);
              }}
              className={tabClass}
              style={showingWorkspace ? activeTabStyle : undefined}
              aria-pressed={showingWorkspace}
              aria-label={WORKSPACE}
              title={WORKSPACE}
            >
              <Building size={15} strokeWidth={1.7} aria-hidden />
            </button>
          )}
        </div>
      )}

      {/* Emoji grid */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {searchResults && searchResults.length === 0 && customResults.length === 0 && (
          <div className="py-4 text-center text-[13px]" style={{ color: 'var(--outline)' }}>No emoji found</div>
        )}
        {showingWorkspace && !searchResults && custom && (
          custom.items.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <p className="text-[13px]" style={{ color: 'var(--outline)' }}>
                No workspace emoji yet
              </p>
              <button
                type="button"
                onClick={() => setView('add')}
                className="deft-btn deft-btn-primary deft-btn-sm"
              >
                Add emoji
              </button>
            </div>
          ) : (
            <div className={gridClass}>
              {custom.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectCustom(item);
                  }}
                  aria-label={`:${item.name}:`}
                  title={`:${item.name}:`}
                  className={
                    'deft-control flex h-8 max-[720px]:h-11 pointer-coarse:h-11 ' +
                    'items-center justify-center rounded-[var(--radius-sm)] ' +
                    'transition-colors hover:bg-[var(--bg-hover)]'
                  }
                >
                  <CustomEmojiImage
                    emoji={item}
                    size={20}
                    sessionScope={custom.sessionCacheScope}
                    role={custom.role}
                  />
                </button>
              ))}
            </div>
          )
        )}
        {displayEmoji.length > 0 && (
          <div className={gridClass}>
          {displayEmoji.map((emoji, i) => (
            <button key={`${emoji}-${i}`}
              type="button"
              onClick={(e) => { e.stopPropagation(); handleSelect(emoji); }}
              className={
                'deft-control flex h-8 max-[720px]:h-11 pointer-coarse:h-11 ' +
                'items-center justify-center rounded-[var(--radius-sm)] ' +
                'text-[18px] transition-colors hover:bg-[var(--bg-hover)]'
              }
            >
              {emoji}
            </button>
          ))}
          </div>
        )}
        {searchResults && custom && customResults.length > 0 && (
          <div
            className={
              searchResults.length > 0
                ? 'mt-2 flex flex-col gap-0.5 pt-2'
                : 'flex flex-col gap-0.5'
            }
            style={
              searchResults.length > 0
                ? { borderTop: '1px solid var(--ghost-border)' }
                : undefined
            }
          >
            {customResults.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleSelectCustom(item);
                }}
                aria-label={`:${item.name}:`}
                title={`:${item.name}:`}
                className={
                  'deft-control flex min-h-8 max-[720px]:min-h-11 pointer-coarse:min-h-11 ' +
                  'w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 ' +
                  'text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]'
                }
              >
                <CustomEmojiImage
                  emoji={item}
                  size={20}
                  sessionScope={custom.sessionCacheScope}
                  role={custom.role}
                />
                <span className="min-w-0 truncate" style={{ color: 'var(--on-surface)' }}>
                  :{item.name}:
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      {showingWorkspace && !searchResults && custom && custom.items.length > 0 && (
        <div
          className="flex flex-shrink-0 items-center justify-between gap-2 px-2 py-1.5"
          style={{ borderTop: '1px solid var(--ghost-border)' }}
        >
          <button
            type="button"
            onClick={() => setView('add')}
            className="deft-btn deft-btn-secondary deft-btn-sm"
          >
            Add emoji
          </button>
          <button
            type="button"
            onClick={() => setView('manage')}
            className="deft-btn deft-btn-ghost deft-btn-sm"
          >
            Manage
          </button>
        </div>
      )}
        </>
      )}
    </div>
  );

  return (
    <>
      <span ref={markerRef} hidden />
      {typeof document === 'undefined' ? picker : createPortal(picker, document.body)}
    </>
  );
}
