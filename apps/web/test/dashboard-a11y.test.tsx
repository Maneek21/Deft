import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AddWidgetDrawer } from '../src/app/(app)/dashboard/grid/add-widget-drawer';
import { registerBuiltInWidgets } from '../src/app/(app)/dashboard/widgets/index';
import { focusDefinition } from '../src/app/(app)/dashboard/widgets/focus';
import { quickNoteDefinition } from '../src/app/(app)/dashboard/widgets/quick-note';
import {
  createDialogKeydownHandler,
  DialogStack,
  nextDialogFocusTarget,
} from '../src/app/(app)/dashboard/lib/use-dialog-a11y';
import { formatCalendarDayAriaLabel } from '../src/app/(app)/dashboard/lib/dashboard-helpers';
import type { WidgetContext } from '../src/app/(app)/dashboard/lib/widget-types';

const dashboardDir = path.resolve(import.meta.dirname, '../src/app/(app)/dashboard');
const readDashboardFile = (rel: string) => fs.readFileSync(path.join(dashboardDir, rel), 'utf8');

const stubCtx = {
  user: { id: 'u1', name: 'Asha', role: 'owner' },
  theme: { tokens: {} },
  api: {},
} as unknown as WidgetContext;

test('3a: AddWidgetDrawer is non-focusable when closed and an accessible modal dialog when open', () => {
  registerBuiltInWidgets();

  const closedHtml = renderToStaticMarkup(
    createElement(AddWidgetDrawer, {
      open: false,
      onClose: () => {},
      layout: { version: 2, placements: [] },
      ctx: stubCtx,
      onAdd: () => {},
    }),
  );
  assert.doesNotMatch(
    closedHtml,
    /<button\b/i,
    'Closed AddWidgetDrawer must not render focusable buttons into the DOM',
  );

  const openHtml = renderToStaticMarkup(
    createElement(AddWidgetDrawer, {
      open: true,
      onClose: () => {},
      layout: { version: 2, placements: [] },
      ctx: stubCtx,
      onAdd: () => {},
    }),
  );
  assert.match(openHtml, /role="dialog"/, 'Open AddWidgetDrawer must have role="dialog"');
  assert.match(openHtml, /aria-modal="true"/, 'Open AddWidgetDrawer must have aria-modal="true"');
  assert.match(openHtml, /aria-labelledby="/, 'Open AddWidgetDrawer must be labelled by its heading');
  assert.match(openHtml, /aria-label="Close[^"]*"/i, 'AddWidgetDrawer close button must have an accessible name');

  // Standup modal & 1:1 prep modal also expose dialog semantics, Escape/focus management, and close button names
  const pageSrc = readDashboardFile('page.tsx');
  assert.match(pageSrc, /role="dialog"/, 'Standup modal must have role="dialog"');
  assert.match(pageSrc, /aria-modal="true"/, 'Standup modal must have aria-modal="true"');
  assert.match(pageSrc, /aria-labelledby=/, 'Standup modal must have aria-labelledby');
  assert.match(pageSrc, /aria-label="Close daily standup"/i, 'Standup close button must have an accessible name');
  assert.match(pageSrc, /useDialogA11y/, 'Standup modal must manage Escape and focus');

  const teamSrc = readDashboardFile('widgets/team.tsx');
  assert.match(teamSrc, /role="dialog"/, '1:1 prep modal must have role="dialog"');
  assert.match(teamSrc, /aria-modal="true"/, '1:1 prep modal must have aria-modal="true"');
  assert.match(teamSrc, /aria-labelledby=/, '1:1 prep modal must have aria-labelledby');
  assert.match(teamSrc, /aria-label="Close 1:1 prep"/i, '1:1 prep close button must have an accessible name');
  assert.match(teamSrc, /useDialogA11y/, '1:1 prep modal must manage Escape and focus');
});

test('3b: Icon-only controls, calendar cells, agent filter, focus timer, and quick note have accessible names', () => {
  const focusHtml = renderToStaticMarkup(
    createElement(focusDefinition.Component, {
      instanceId: 'focus-1',
      size: { w: 3, h: 4 },
      config: null,
      editMode: false,
    }),
  );
  assert.match(focusHtml, /aria-label="Start focus timer"/i, 'Focus play button must have an accessible name');
  assert.match(focusHtml, /aria-label="Reset focus timer"/i, 'Focus reset button must have an accessible name');

  const noteHtml = renderToStaticMarkup(
    createElement(quickNoteDefinition.Component, {
      instanceId: 'note-1',
      size: { w: 3, h: 3 },
      config: { text: '' },
      editMode: false,
    }),
  );
  assert.match(noteHtml, /<textarea[^>]*aria-label="Quick note"/i, 'Quick note textarea must have an accessible name');

  const calendarSrc = readDashboardFile('widgets/calendar.tsx');
  assert.match(calendarSrc, /aria-label="Previous month"/, 'Calendar previous month button must be labelled');
  assert.match(calendarSrc, /aria-label="Next month"/, 'Calendar next month button must be labelled');
  assert.match(calendarSrc, /formatCalendarDayAriaLabel/, 'Calendar day cells must have full-date aria-labels');

  const agentSrc = readDashboardFile('widgets/agent.tsx');
  assert.match(agentSrc, /<select[\s\S]*?aria-label="Filter by agent"/, 'Agent filter select must have an accessible name');
});

test('3c: Phone widths and coarse pointers enforce 44px touch targets on dashboard controls', () => {
  const pageSrc = readDashboardFile('page.tsx');
  assert.match(pageSrc, /pointer:\s*coarse/, 'page.tsx must define coarse-pointer touch target rule');
  assert.match(pageSrc, /min-height:\s*44px/, 'Touch targets must enforce 44px min-height');
  assert.match(pageSrc, /min-width:\s*44px/, 'Touch targets must enforce 44px min-width');
  assert.match(pageSrc, /dash-touch-target/, 'EditBar buttons must opt into 44px touch target class');

  const shellSrc = readDashboardFile('grid/widget-shell.tsx');
  const shellTouchCount = (shellSrc.match(/dash-touch-target/g) ?? []).length;
  assert.ok(shellTouchCount >= 2, 'WidgetShell remove button and View link must both opt into 44px touch targets');

  const calendarSrc = readDashboardFile('widgets/calendar.tsx');
  const calTouchCount = (calendarSrc.match(/dash-touch-target/g) ?? []).length;
  assert.ok(calTouchCount >= 2, 'Calendar prev/next buttons must opt into 44px touch targets');
});

test('3d: My work stacks via CSS container query and Today keeps titles readable on narrow screens', () => {
  const pageSrc = readDashboardFile('page.tsx');
  assert.match(pageSrc, /@container\s+my-work/, 'My work stacking must use a CSS @container query');
  assert.match(pageSrc, /@container\s+today-widget/, 'Today task rows must adapt via a CSS @container query');

  const myWorkSrc = readDashboardFile('widgets/my-work.tsx');
  assert.match(myWorkSrc, /my-work-container/, 'My work widget must wrap grid in a container-query host');
  assert.match(myWorkSrc, /my-work-grid/, 'My work widget must use responsive grid class');

  const todaySrc = readDashboardFile('widgets/today.tsx');
  assert.match(todaySrc, /today-widget-container/, 'Today widget must wrap rows in a container-query host');
  assert.match(todaySrc, /today-task-meta/, 'Today task row must group metadata for two-line mobile layout');
});

test('3e: Light theme replaces dark-only rgba(255,255,255,...) widget backgrounds with theme tokens', () => {
  for (const rel of [
    'widgets/projects.tsx',
    'widgets/team.tsx',
    'widgets/unread.tsx',
    'widgets/activity.tsx',
    'widgets/agent.tsx',
  ]) {
    const src = readDashboardFile(rel);
    assert.doesNotMatch(
      src,
      /rgba\(\s*255\s*,\s*255\s*,\s*255/i,
      `${rel} must not use dark-only rgba(255,255,255,...) backgrounds`,
    );
  }
});

test('3f: Agent status icon background uses valid color-mix CSS instead of var(--status-*)14', () => {
  const agentSrc = readDashboardFile('widgets/agent.tsx');
  assert.doesNotMatch(agentSrc, /\$\{color\}14/, 'agent.tsx must not emit invalid var(--status-*)14 CSS');
  assert.match(agentSrc, /color-mix\(in srgb, \$\{color\} 12%, transparent\)/, 'agent.tsx must use color-mix()');
});

test('3a + 3b helpers: Tab-trap cycling wraps at boundaries and calendar day aria-labels include full date and item counts', () => {
  const items = ['close', 'first', 'last'] as const;
  // Forward Tab wraps from last -> first, and from outside -> first, while leaving middle alone
  assert.equal(nextDialogFocusTarget(items, 'last', false), 'close');
  assert.equal(nextDialogFocusTarget(items, null, false), 'close');
  assert.equal(nextDialogFocusTarget(items, 'close', false), null);
  assert.equal(nextDialogFocusTarget(items, 'first', false), null);
  // Reverse Shift+Tab wraps from first -> last, and from outside -> last, while leaving middle alone
  assert.equal(nextDialogFocusTarget(items, 'close', true), 'last');
  assert.equal(nextDialogFocusTarget(items, null, true), 'last');
  assert.equal(nextDialogFocusTarget(items, 'last', true), null);
  // Single focusable wraps to itself at both boundaries
  assert.equal(nextDialogFocusTarget(['only'], 'only', false), 'only');
  assert.equal(nextDialogFocusTarget(['only'], 'only', true), 'only');
  // Empty focusables returns null
  assert.equal(nextDialogFocusTarget([], null, false), null);

  const sampleDay = new Date(2026, 11, 5);
  assert.equal(formatCalendarDayAriaLabel(sampleDay, 0), 'Saturday, December 5, 2026');
  assert.equal(formatCalendarDayAriaLabel(sampleDay, 1), 'Saturday, December 5, 2026, 1 item');
  assert.equal(formatCalendarDayAriaLabel(sampleDay, 3), 'Saturday, December 5, 2026, 3 items');
});

test('3a concurrent dialogs: async Standup opening over Add-widget/1:1 prep restricts Tab and Escape to topmost dialog', () => {
  type FakeEl = { name: string; focus: () => void };
  let active: FakeEl | null = null;
  const makeEl = (name: string): FakeEl => {
    const el: FakeEl = { name, focus: () => { active = el; } };
    return el;
  };

  const stack = new DialogStack<FakeEl>();
  const drawerId = Symbol('drawer');
  const standupId = Symbol('standup');

  const drawerPanel = makeEl('drawer-panel');
  const drawerClose = makeEl('drawer-close');
  const drawerAdd = makeEl('drawer-add');

  const standupPanel = makeEl('standup-panel');
  const standupClose = makeEl('standup-close');
  const standupRetry = makeEl('standup-retry');

  let drawerClosed = 0;
  let standupClosed = 0;

  // 1. User opens Add-widget drawer while async Standup generation is pending
  stack.push({ id: drawerId, getPanel: () => drawerPanel });
  const drawerHandler = createDialogKeydownHandler<FakeEl>({
    id: drawerId,
    stack,
    getPanel: () => drawerPanel,
    getFocusable: () => [drawerClose, drawerAdd],
    getActiveElement: () => active,
    onClose: () => { drawerClosed++; stack.remove(drawerId); },
  });

  // 2. Async Standup resolves and opens on top of the drawer
  stack.push({ id: standupId, getPanel: () => standupPanel });
  const standupHandler = createDialogKeydownHandler<FakeEl>({
    id: standupId,
    stack,
    getPanel: () => standupPanel,
    getFocusable: () => [standupClose, standupRetry],
    getActiveElement: () => active,
    onClose: () => { standupClosed++; stack.remove(standupId); },
  });

  const dispatchKey = (key: string, shiftKey = false) => {
    let prevented = false;
    let stoppedImmediate = false;
    const ev = {
      key,
      shiftKey,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
      stopImmediatePropagation: () => { stoppedImmediate = true; },
    };
    // Both document listeners are installed; underlying drawer registered first
    drawerHandler(ev);
    if (!stoppedImmediate) standupHandler(ev);
    return { prevented };
  };

  // Focus starts on standupClose; pressing Tab must NOT be hijacked by drawerHandler
  active = standupClose;
  const tabMid = dispatchKey('Tab', false);
  assert.equal(tabMid.prevented, false, 'drawer must not intercept Tab while Standup is topmost');
  assert.equal(active, standupClose, 'focus advances natively inside Standup without drawer redirection');

  // From Standup last focusable, Tab wraps to Standup first focusable (not drawer)
  active = standupRetry;
  const tabWrap = dispatchKey('Tab', false);
  assert.equal(tabWrap.prevented, true);
  assert.equal(active, standupClose, 'Tab wraps within topmost Standup dialog');

  // Escape closes ONLY topmost Standup dialog, leaving drawer open
  dispatchKey('Escape');
  assert.equal(standupClosed, 1, 'Escape closes topmost Standup dialog');
  assert.equal(drawerClosed, 0, 'Escape must not close underlying drawer');
  assert.equal(stack.isTop(drawerId), true, 'drawer becomes topmost once Standup closes');

  // Next Escape closes the now-topmost drawer
  dispatchKey('Escape');
  assert.equal(drawerClosed, 1, 'subsequent Escape closes the underlying drawer');
});
