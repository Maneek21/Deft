'use client';

/**
 * DashboardGrid — thin wrapper over react-grid-layout's Responsive layout.
 *
 * Phase 1: read-only layout. The grid uses compactType="vertical" so widgets
 * pack against each other automatically — this is what fixes the gap from
 * /dashboard3. Edit mode (drag + resize + add/remove) is Phase 2; flip the
 * `editMode` prop to enable.
 *
 * RGL is an implementation detail — the rest of the app talks to widgets via
 * the registry + contract, not RGL. Swapping the engine later is contained
 * to this file.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Responsive, verticalCompactor, type EventCallback, type Layout, type LayoutItem, type ResponsiveLayouts } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import { getWidget } from '../lib/registry';
import { WidgetShell } from './widget-shell';
import {
  buildStackedLayout,
  dashboardGridInteractionConfig,
  ownNarrowHeight,
  type StackedLayoutSource,
} from './responsive-layout';
import type { BreakpointLayoutEntry, DashboardLayout, WidgetContext, WidgetPlacement } from '../lib/widget-types';

type ViewLinkResolver = (widgetId: string) => string | undefined;

/** Narrower than this the cards stand in one column. 900 keeps two columns on a 1280 px laptop beside the side menu. */
const ONE_COLUMN_BELOW = 900;
/** The grid's row and gap, and the most a one-column card takes when the person gave it no height. */
const ROW = 60;
const GAP = 12;
const COLUMN_CARD_MAX = 480;

const DEFAULT_VIEW_LINKS: Record<string, string> = {
  'deft.today': '/tasks',
  'deft.my-work': '/tasks',
  'deft.calendar': '/calendar',
  'deft.unread': '/chat',
  'deft.projects': '/tasks',
  'deft.activity': '',
  'deft.agent': '/chat',
  'deft.team': '',
  'deft.insights': '',
};

/** A card as the one-column layouts read it. */
function sourceOf(p: WidgetPlacement): StackedLayoutSource {
  const def = getWidget(p.widgetId)!;
  return { i: p.instanceId, x: p.x, y: p.y, w: p.w, h: p.h, minH: def.minSize.h, maxH: def.maxSize?.h };
}

export type DashboardGridProps = {
  layout: DashboardLayout;
  ctx: WidgetContext;
  editMode?: boolean;
  onLayoutChange?: (next: DashboardLayout) => void;
  onRemove?: (instanceId: string) => void;
  onConfigChange?: (instanceId: string, config: unknown) => void;
  viewLink?: ViewLinkResolver;
};

export function DashboardGrid({
  layout, ctx, editMode = false, onLayoutChange, onRemove, onConfigChange, viewLink,
}: DashboardGridProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;

    const measure = () => {
      const nextWidth = node.getBoundingClientRect().width;
      if (nextWidth > 0) {
        setContainerWidth((current) => Math.abs(current - nextWidth) < 0.5 ? current : nextWidth);
      }
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  const placements = useMemo(() => layout.placements.filter(p => {
    const def = getWidget(p.widgetId);
    if (!def) return false;
    if (def.visibleWhen && !def.visibleWhen(ctx)) return false;
    return true;
  }), [layout.placements, ctx]);

  const layouts = useMemo(() => {
    const placementById = new Map(placements.map(p => [p.instanceId, p]));
    const lg: LayoutItem[] = placements.map(p => {
      const def = getWidget(p.widgetId)!;
      return {
        i: p.instanceId,
        x: p.x, y: p.y, w: p.w, h: p.h,
        minW: def.minSize.w, minH: def.minSize.h,
        maxW: def.maxSize?.w, maxH: def.maxSize?.h,
      };
    });
    const fromOverride = (entries?: BreakpointLayoutEntry[]): LayoutItem[] | undefined => {
      if (!entries) return undefined;
      const seen = new Set<string>();
      const out: LayoutItem[] = [];
      for (const e of entries) {
        const p = placementById.get(e.i);
        if (!p) continue; // widget removed since this breakpoint layout was saved
        const def = getWidget(p.widgetId)!;
        out.push({
          i: e.i,
          x: e.x, y: e.y, w: e.w, h: e.h,
          minW: def.minSize.w, minH: def.minSize.h,
          maxW: def.maxSize?.w, maxH: def.maxSize?.h,
        });
        seen.add(e.i);
      }
      // Append any placements added since this breakpoint was last saved so they
      // still appear (RGL will compact them into place).
      for (const p of placements) {
        if (seen.has(p.instanceId)) continue;
        const def = getWidget(p.widgetId)!;
        out.push({
          i: p.instanceId,
          x: p.x, y: p.y, w: p.w, h: p.h,
          minW: def.minSize.w, minH: def.minSize.h,
          maxW: def.maxSize?.w, maxH: def.maxSize?.h,
        });
      }
      return out;
    };
    const stackedSources = placements.map(sourceOf);
    const overrides = layout.responsiveLayouts ?? {};
    return {
      lg,
      md: fromOverride(overrides.md) ?? lg,
      sm: buildStackedLayout(stackedSources, 6, overrides.sm),
      xs: buildStackedLayout(stackedSources, 4, overrides.xs),
      xxs: buildStackedLayout(stackedSources, 2, overrides.xxs),
    };
  }, [placements, layout.responsiveLayouts]);

  // The narrow layout in use at this width, by the grid's own breakpoints.
  const narrow = containerWidth > 768 ? 'sm' as const : containerWidth > 480 ? 'xs' as const : 'xxs' as const;

  // What the person has just moved or resized. The grid also reports on mount, on resizing and on entering edit mode.
  const arranged = useRef<{ resized: string | null } | null>(null);
  const noteArranged: EventCallback = (next, from) => {
    const to = from && next.find((item) => item.i === from.i);
    if (!from || !to || (from.x === to.x && from.y === to.y && from.w === to.w && from.h === to.h)) return;
    arranged.current = { resized: from.h === to.h ? null : to.i };
  };

  const handleChange = (_current: Layout, all: ResponsiveLayouts) => {
    // Only what a person arranged is saved.
    if (!onLayoutChange || !editMode) return;
    const change = arranged.current;
    if (!change) return;
    arranged.current = null;
    const lgEntries = all.lg ?? [];
    const byId = new Map(lgEntries.map(n => [n.i, n]));
    const nextPlacements = layout.placements.map(p => {
      const n = byId.get(p.instanceId);
      if (!n) return p;
      return { ...p, x: n.x, y: n.y, w: n.w, h: n.h };
    });
    const stripMeta = (entries?: Layout): BreakpointLayoutEntry[] | undefined =>
      entries?.map(e => ({ i: e.i, x: e.x, y: e.y, w: e.w, h: e.h }));
    // A narrow height nobody set follows the two-column one, so that it is not later read as the person's own.
    const carried = (name: 'sm' | 'xs' | 'xxs') => stripMeta(all[name])?.map(entry => {
      const before = layout.placements.find(p => p.instanceId === entry.i);
      const after = nextPlacements.find(p => p.instanceId === entry.i);
      if (!before || !after || !getWidget(before.widgetId)) return entry;
      const own = (change.resized === entry.i && narrow === name && containerWidth < ONE_COLUMN_BELOW)
        || ownNarrowHeight(sourceOf(before), layout.responsiveLayouts?.[name]) !== undefined;
      return own ? entry : { ...entry, h: after.h };
    });
    onLayoutChange({
      version: 2,
      placements: nextPlacements,
      responsiveLayouts: { md: stripMeta(all.md), sm: carried('sm'), xs: carried('xs'), xxs: carried('xxs') },
    });
  };

  const { dragConfig, resizeConfig } = dashboardGridInteractionConfig(editMode);

  // After a card is removed the keyboard goes to the next card's remove button, or to Add widget.
  const removedAt = useRef<number | null>(null);
  useEffect(() => {
    const at = removedAt.current;
    if (at === null) return;
    removedAt.current = null;
    // A card's own button: what is inside a card being arranged cannot be reached.
    const buttons = containerRef.current?.querySelectorAll<HTMLElement>('[data-remove-widget]');
    const next = buttons?.length ? buttons[Math.min(at, buttons.length - 1)] : document.querySelector<HTMLElement>('[data-add-widget]');
    next?.focus();
  }, [placements]);
  const remove = (instanceId: string) => {
    removedAt.current = placements.filter((p) => !getWidget(p.widgetId)!.fixed).findIndex((p) => p.instanceId === instanceId);
    // Removing is arranging too: the closed-up places are saved.
    arranged.current = { resized: null };
    onRemove!(instanceId);
  };

  /** `maxHeight`: in one column the card is as tall as what is in it, up to this. */
  const card = (p: WidgetPlacement, maxHeight?: number) => {
    const def = getWidget(p.widgetId)!;
    const Component = def.Component;
    const hrefResolved = viewLink?.(p.widgetId) ?? DEFAULT_VIEW_LINKS[p.widgetId];
    return (
      <WidgetShell
        title={def.title}
        href={hrefResolved || undefined}
        editMode={editMode}
        maxHeight={maxHeight}
        onRemove={onRemove && !def.fixed ? () => remove(p.instanceId) : undefined}
      >
        <Component
          instanceId={p.instanceId}
          size={{ w: p.w, h: p.h }}
          config={(p.config ?? null) as any}
          onConfigChange={onConfigChange ? (c: unknown) => onConfigChange(p.instanceId, c) : undefined}
          editMode={editMode}
        />
      </WidgetShell>
    );
  };

  // Outside edit mode a single column is plain flow, in the order the narrow layout keeps (a person's own, if they moved
  // cards there). It is the same grid and the same cards, only laid out by CSS, so nothing in a card starts over on
  // Customize, Done or a turned phone.
  const flow = containerWidth < ONE_COLUMN_BELOW && !editMode;
  const order = new Map(flow ? layouts[narrow].map(entry => [entry.i, entry.y]) : []);
  const columnMax = (p: WidgetPlacement) => {
    const own = ownNarrowHeight(sourceOf(p), layout.responsiveLayouts?.[narrow]);
    return own === undefined ? COLUMN_CARD_MAX : own * (ROW + GAP) - GAP;
  };

  return (
    <div ref={containerRef} className="dashboard4-grid" data-edit={editMode || undefined} data-flow={flow || undefined}>
      {containerWidth > 0 && (
        <Responsive
          className="dashboard4-responsive-grid"
          width={containerWidth}
          layouts={layouts}
          breakpoints={{ lg: 1200, md: ONE_COLUMN_BELOW, sm: 768, xs: 480, xxs: 0 }}
          cols={{ lg: 12, md: 12, sm: 6, xs: 4, xxs: 2 }}
          rowHeight={ROW}
          margin={[GAP, GAP]}
          containerPadding={[0, 0]}
          compactor={verticalCompactor}
          dragConfig={dragConfig}
          resizeConfig={resizeConfig}
          onDragStop={noteArranged}
          onResizeStop={noteArranged}
          onLayoutChange={handleChange}
        >
          {placements.map(p => (
            <div key={p.instanceId} style={flow ? { order: order.get(p.instanceId) } : undefined}>
              {card(p, flow ? columnMax(p) : undefined)}
            </div>
          ))}
        </Responsive>
      )}
    </div>
  );
}
