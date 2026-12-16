'use client';

import { useEffect, useRef } from 'react';

import { SegmentedTabs } from '@/components/segmented-tabs';
import { buildModuleCollectionNav } from '@/lib/module-collection-nav';

let pendingKeyboardFocus: string | null = null;

export function ModuleCollectionNav({
  moduleName,
  collections,
  activeKey,
  onSelect,
}: {
  moduleName: string;
  collections: ReadonlyArray<{ key: string; name: string }>;
  activeKey: string | null;
  onSelect: (key: string) => void;
}) {
  const nav = buildModuleCollectionNav(collections, activeKey);
  const navRef = useRef<HTMLDivElement>(null);
  const byKeyboard = useRef(false);
  // Choosing a record type is a navigation that can remount this: the keyboard's place is kept here, outside it.
  useEffect(() => {
    if (pendingKeyboardFocus !== `${moduleName}:${activeKey}`) return;
    navRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
    pendingKeyboardFocus = null;
  }, [moduleName, activeKey]);
  if (!nav.show) return null;

  return (
    <div
      ref={navRef}
      className="min-w-0 flex-shrink-0 px-3 py-2 md:px-6"
      style={{ borderBottom: '1px solid var(--ghost-border)' }}
      onKeyDownCapture={() => { byKeyboard.current = true; }}
      onPointerDownCapture={() => { byKeyboard.current = false; }}
      // The open record type, pressed again, goes back to its first view.
      onClick={(event) => { if (activeKey && (event.target as Element).closest('[aria-selected="true"]')) onSelect(activeKey); }}
    >
      <SegmentedTabs
        label={`${moduleName} record types`}
        items={nav.items.map((item) => ({ id: item.key, label: item.name }))}
        value={activeKey ?? ''}
        onChange={(key) => {
          if (byKeyboard.current) pendingKeyboardFocus = `${moduleName}:${key}`;
          onSelect(key);
        }}
      />
    </div>
  );
}
