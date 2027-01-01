import assert from 'node:assert/strict';
import test from 'node:test';
import { getActiveSessionCacheScope, setActiveSessionCacheScope } from '../lib/session-cache';
import {
  QUICK_REACTION_EMOJIS,
  QUICK_REACTION_MIN_VIEWPORT,
  QUICK_REACTION_MIN_WIDTH,
  claimPendingReaction,
  getPendingReactionsSnapshot,
  pendingEmojisForMessage,
  subscribePendingReactions,
  watchQuickReactionsEnabled,
} from './use-message-reaction';

type ChangeListener = () => void;

type FakeMediaQuery = {
  matches: boolean;
  listeners: Set<ChangeListener>;
  addEventListener: (event: string, listener: ChangeListener) => void;
  removeEventListener: (event: string, listener: ChangeListener) => void;
};

type FakeResizeObserverEntry = {
  contentRect: { width: number };
};

type FakeWindowEnv = {
  viewport: FakeMediaQuery;
  fine: FakeMediaQuery;
  coarse: FakeMediaQuery;
  resizeListeners: Set<ChangeListener>;
  observerDisconnected: () => boolean;
  triggerResize: (innerWidth: number) => void;
  triggerMediaChange: (mq: FakeMediaQuery, matches: boolean) => void;
  triggerContainerResize: (width: number) => void;
  setMeasuredWidth: (width: number) => void;
  containerRef: { current: HTMLElement | null };
  restore: () => void;
};

function makeMediaQuery(matches: boolean): FakeMediaQuery {
  const listeners = new Set<ChangeListener>();
  return {
    matches,
    listeners,
    addEventListener(event: string, listener: ChangeListener) {
      if (event === 'change') {
        listeners.add(listener);
      }
    },
    removeEventListener(event: string, listener: ChangeListener) {
      if (event === 'change') {
        listeners.delete(listener);
      }
    },
  };
}

function installFakeWindow(options: {
  innerWidth: number;
  viewportMatches?: boolean;
  fineMatches: boolean;
  coarseMatches: boolean;
  containerWidth: number | null;
  omitMatchMedia?: boolean;
}): FakeWindowEnv {
  const globals = globalThis as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevResizeObserver = globals.ResizeObserver;
  const viewport = makeMediaQuery(options.viewportMatches ?? options.innerWidth >= QUICK_REACTION_MIN_VIEWPORT);
  const fine = makeMediaQuery(options.fineMatches);
  const coarse = makeMediaQuery(options.coarseMatches);
  const resizeListeners = new Set<ChangeListener>();
  let measuredWidth = options.containerWidth ?? 0;
  let observerCallback: ((entries: FakeResizeObserverEntry[]) => void) | null = null;
  let disconnected = false;

  const fakeWindow: Record<string, unknown> = {
    innerWidth: options.innerWidth,
    addEventListener(event: string, listener: ChangeListener) {
      if (event === 'resize') {
        resizeListeners.add(listener);
      }
    },
    removeEventListener(event: string, listener: ChangeListener) {
      if (event === 'resize') {
        resizeListeners.delete(listener);
      }
    },
  };
  if (!options.omitMatchMedia) {
    fakeWindow.matchMedia = (query: string) => {
      if (query.includes('min-width')) {
        return viewport;
      }
      if (query === '(pointer: fine)') {
        return fine;
      }
      if (query === '(pointer: coarse)') {
        return coarse;
      }
      return makeMediaQuery(false);
    };
  }

  class FakeResizeObserver {
    constructor(callback: (entries: FakeResizeObserverEntry[]) => void) {
      observerCallback = callback;
    }

    observe() {
      disconnected = false;
    }

    disconnect() {
      disconnected = true;
    }
  }

  globals.window = fakeWindow;
  globals.ResizeObserver = FakeResizeObserver;

  const element = options.containerWidth === null
    ? null
    : ({
        getBoundingClientRect: () => ({ width: measuredWidth }),
      } as unknown as HTMLElement);

  return {
    viewport,
    fine,
    coarse,
    resizeListeners,
    observerDisconnected: () => disconnected,
    triggerResize(innerWidth: number) {
      fakeWindow.innerWidth = innerWidth;
      for (const listener of [...resizeListeners]) {
        listener();
      }
    },
    triggerMediaChange(mq: FakeMediaQuery, matches: boolean) {
      mq.matches = matches;
      for (const listener of [...mq.listeners]) {
        listener();
      }
    },
    triggerContainerResize(width: number) {
      measuredWidth = width;
      if (!disconnected && observerCallback) {
        observerCallback([{ contentRect: { width } }]);
      }
    },
    setMeasuredWidth(width: number) {
      measuredWidth = width;
    },
    containerRef: { current: element },
    restore() {
      if (prevWindow === undefined) {
        delete globals.window;
      } else {
        globals.window = prevWindow;
      }
      if (prevResizeObserver === undefined) {
        delete globals.ResizeObserver;
      } else {
        globals.ResizeObserver = prevResizeObserver;
      }
    },
  };
}

test('quick reaction constants match the toolbar shortcuts and gating thresholds', () => {
  assert.deepEqual([...QUICK_REACTION_EMOJIS], ['👍', '❤️', '🎉']);
  assert.equal(QUICK_REACTION_MIN_VIEWPORT, 768);
  assert.equal(QUICK_REACTION_MIN_WIDTH, 340);
});

test('watchQuickReactionsEnabled stays disabled without window or matchMedia', () => {
  const seenNoWindow: boolean[] = [];
  const cleanupNoWindow = watchQuickReactionsEnabled({ current: null }, (value) => {
    seenNoWindow.push(value);
  });
  cleanupNoWindow();
  assert.deepEqual(seenNoWindow, [false]);

  const env = installFakeWindow({
    innerWidth: 1440,
    fineMatches: true,
    coarseMatches: false,
    containerWidth: 600,
    omitMatchMedia: true,
  });
  try {
    const seen: boolean[] = [];
    const cleanup = watchQuickReactionsEnabled(env.containerRef, (value) => {
      seen.push(value);
    });
    cleanup();
    assert.deepEqual(seen, [false]);
  } finally {
    env.restore();
  }
});

test('watchQuickReactionsEnabled gates on >=768px viewport, fine non-coarse pointer, and >=340px row width', () => {
  const cases: Array<{
    name: string;
    innerWidth: number;
    viewportMatches?: boolean;
    fineMatches: boolean;
    coarseMatches: boolean;
    containerWidth: number | null;
    expected: boolean;
  }> = [
    {
      name: 'desktop 1440px fine pointer wide row',
      innerWidth: 1440,
      fineMatches: true,
      coarseMatches: false,
      containerWidth: 800,
      expected: true,
    },
    {
      name: 'exact 768px viewport and 340px width boundaries',
      innerWidth: 768,
      fineMatches: true,
      coarseMatches: false,
      containerWidth: 340,
      expected: true,
    },
    {
      name: '767px viewport is disabled',
      innerWidth: 767,
      fineMatches: true,
      coarseMatches: false,
      containerWidth: 600,
      expected: false,
    },
    {
      name: 'innerWidth below 768 stays disabled even if media query matches',
      innerWidth: 767,
      viewportMatches: true,
      fineMatches: true,
      coarseMatches: false,
      containerWidth: 600,
      expected: false,
    },
    {
      name: 'phone 390px coarse pointer is disabled',
      innerWidth: 390,
      fineMatches: false,
      coarseMatches: true,
      containerWidth: 360,
      expected: false,
    },
    {
      name: 'coarse pointer at desktop width is disabled',
      innerWidth: 1024,
      fineMatches: false,
      coarseMatches: true,
      containerWidth: 700,
      expected: false,
    },
    {
      name: 'hybrid coarse+fine pointer is disabled',
      innerWidth: 1280,
      fineMatches: true,
      coarseMatches: true,
      containerWidth: 700,
      expected: false,
    },
    {
      name: 'narrow row width 339px is disabled',
      innerWidth: 1440,
      fineMatches: true,
      coarseMatches: false,
      containerWidth: 339,
      expected: false,
    },
    {
      name: 'missing container ref is disabled',
      innerWidth: 1440,
      fineMatches: true,
      coarseMatches: false,
      containerWidth: null,
      expected: false,
    },
  ];

  for (const item of cases) {
    const env = installFakeWindow(item);
    try {
      let current: boolean | null = null;
      const cleanup = watchQuickReactionsEnabled(env.containerRef, (value) => {
        current = value;
      });
      assert.equal(current, item.expected, item.name);
      cleanup();
    } finally {
      env.restore();
    }
  }
});

test('watchQuickReactionsEnabled reacts to container resize, viewport resize, and pointer changes, then cleans up', () => {
  const env = installFakeWindow({
    innerWidth: 1440,
    fineMatches: true,
    coarseMatches: false,
    containerWidth: 320,
  });
  try {
    const seen: boolean[] = [];
    const cleanup = watchQuickReactionsEnabled(env.containerRef, (value) => {
      seen.push(value);
    });
    assert.deepEqual(seen, [false]);

    env.triggerContainerResize(340);
    assert.equal(seen.at(-1), true);

    env.triggerContainerResize(339);
    assert.equal(seen.at(-1), false);

    env.triggerContainerResize(500);
    assert.equal(seen.at(-1), true);

    env.triggerMediaChange(env.coarse, true);
    assert.equal(seen.at(-1), false);

    env.triggerMediaChange(env.coarse, false);
    assert.equal(seen.at(-1), true);

    env.triggerResize(767);
    assert.equal(seen.at(-1), false);

    env.triggerResize(768);
    assert.equal(seen.at(-1), true);

    const countBeforeCleanup = seen.length;
    cleanup();
    assert.equal(env.observerDisconnected(), true);
    assert.equal(env.resizeListeners.size, 0);
    assert.equal(env.viewport.listeners.size, 0);
    assert.equal(env.fine.listeners.size, 0);
    assert.equal(env.coarse.listeners.size, 0);

    env.triggerContainerResize(200);
    env.triggerResize(390);
    env.triggerMediaChange(env.fine, false);
    assert.equal(seen.length, countBeforeCleanup);
  } finally {
    env.restore();
  }
});

test('claimPendingReaction refuses duplicate claims across independent callers until released', () => {
  let notifications = 0;
  const unsubscribe = subscribePendingReactions(() => {
    notifications += 1;
  });
  const initialSnapshot = getPendingReactionsSnapshot();
  let releaseFirst: (() => void) | null = null;
  let releaseSecond: (() => void) | null = null;
  try {
    releaseFirst = claimPendingReaction('msg-dup', '👍');
    assert.ok(releaseFirst);
    assert.equal(notifications, 1);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'msg-dup').has('👍'), true);

    assert.equal(claimPendingReaction('msg-dup', '👍'), null);
    assert.equal(notifications, 1);

    releaseFirst();
    assert.equal(notifications, 2);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'msg-dup').has('👍'), false);
    assert.equal(getPendingReactionsSnapshot(), initialSnapshot);

    releaseFirst();
    assert.equal(notifications, 2);

    releaseSecond = claimPendingReaction('msg-dup', '👍');
    assert.ok(releaseSecond);
    assert.equal(notifications, 3);
  } finally {
    releaseFirst?.();
    releaseSecond?.();
    unsubscribe();
  }
  assert.equal(getPendingReactionsSnapshot(), initialSnapshot);
});

test('pendingEmojisForMessage returns a stable empty set and isolates per-message set references', () => {
  const initialSnapshot = getPendingReactionsSnapshot();
  const emptyA = pendingEmojisForMessage(initialSnapshot, 'msg-a');
  const emptyB = pendingEmojisForMessage(initialSnapshot, 'msg-b');
  const emptyC = pendingEmojisForMessage(initialSnapshot, 'msg-c');
  assert.equal(emptyA, emptyB);
  assert.equal(emptyB, emptyC);
  assert.equal(emptyA.size, 0);

  let releaseB: (() => void) | null = null;
  let releaseAThumbs: (() => void) | null = null;
  let releaseAParty: (() => void) | null = null;
  try {
    releaseB = claimPendingReaction('msg-b', '❤️');
    assert.ok(releaseB);
    const snapshotAfterB = getPendingReactionsSnapshot();
    const pendingB = pendingEmojisForMessage(snapshotAfterB, 'msg-b');
    assert.equal(pendingB.has('❤️'), true);
    assert.equal(pendingEmojisForMessage(snapshotAfterB, 'msg-a'), emptyA);
    assert.equal(pendingEmojisForMessage(snapshotAfterB, 'msg-c'), emptyC);

    releaseAThumbs = claimPendingReaction('msg-a', '👍');
    assert.ok(releaseAThumbs);
    const snapshotAfterAClaim = getPendingReactionsSnapshot();
    assert.equal(pendingEmojisForMessage(snapshotAfterAClaim, 'msg-a').has('👍'), true);
    assert.equal(pendingEmojisForMessage(snapshotAfterAClaim, 'msg-b'), pendingB);
    assert.equal(pendingEmojisForMessage(snapshotAfterAClaim, 'msg-c'), emptyC);

    releaseAParty = claimPendingReaction('msg-a', '🎉');
    assert.ok(releaseAParty);
    const snapshotAfterASecond = getPendingReactionsSnapshot();
    assert.equal(pendingEmojisForMessage(snapshotAfterASecond, 'msg-a').has('👍'), true);
    assert.equal(pendingEmojisForMessage(snapshotAfterASecond, 'msg-a').has('🎉'), true);
    assert.equal(pendingEmojisForMessage(snapshotAfterASecond, 'msg-b'), pendingB);

    releaseAThumbs();
    const snapshotAfterAPartialRelease = getPendingReactionsSnapshot();
    assert.equal(pendingEmojisForMessage(snapshotAfterAPartialRelease, 'msg-a').has('👍'), false);
    assert.equal(pendingEmojisForMessage(snapshotAfterAPartialRelease, 'msg-a').has('🎉'), true);
    assert.equal(pendingEmojisForMessage(snapshotAfterAPartialRelease, 'msg-b'), pendingB);

    releaseAParty();
    const snapshotAfterAFullRelease = getPendingReactionsSnapshot();
    assert.equal(pendingEmojisForMessage(snapshotAfterAFullRelease, 'msg-a'), emptyA);
    assert.equal(pendingEmojisForMessage(snapshotAfterAFullRelease, 'msg-b'), pendingB);
    assert.equal(pendingEmojisForMessage(snapshotAfterAFullRelease, 'msg-c'), emptyC);
  } finally {
    releaseAThumbs?.();
    releaseAParty?.();
    releaseB?.();
  }
  assert.equal(getPendingReactionsSnapshot(), initialSnapshot);
});

test('session scope change clears pending reaction claims and invalidates stale release callbacks', () => {
  const prevScope = getActiveSessionCacheScope();
  const initialSnapshot = getPendingReactionsSnapshot();
  let notifications = 0;
  const unsubscribe = subscribePendingReactions(() => {
    notifications += 1;
  });
  let releaseA: (() => void) | null = null;
  let releaseB: (() => void) | null = null;
  let releaseB2: (() => void) | null = null;
  try {
    setActiveSessionCacheScope('org-1:user-a');
    releaseA = claimPendingReaction('m-shared', '👍');
    assert.ok(releaseA);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').has('👍'), true);
    const notificationsBeforeSwitch = notifications;

    setActiveSessionCacheScope('org-1:user-b');
    assert.equal(notifications, notificationsBeforeSwitch + 1);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').size, 0);
    assert.equal(getPendingReactionsSnapshot(), initialSnapshot);

    releaseB = claimPendingReaction('m-shared', '👍');
    assert.ok(releaseB);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').has('👍'), true);
    const notificationsBeforeLateRelease = notifications;

    releaseA();
    assert.equal(notifications, notificationsBeforeLateRelease);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').has('👍'), true);
    assert.equal(claimPendingReaction('m-shared', '👍'), null);

    releaseB();
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').size, 0);

    releaseB2 = claimPendingReaction('m-shared', '👍');
    assert.ok(releaseB2);
    const notificationsBeforeStaleB = notifications;

    releaseB();
    assert.equal(notifications, notificationsBeforeStaleB);
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').has('👍'), true);

    releaseB2();
    assert.equal(pendingEmojisForMessage(getPendingReactionsSnapshot(), 'm-shared').size, 0);
    assert.equal(getPendingReactionsSnapshot(), initialSnapshot);
  } finally {
    releaseA?.();
    releaseB?.();
    releaseB2?.();
    setActiveSessionCacheScope(prevScope);
    unsubscribe();
  }
});
