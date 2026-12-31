/**
 * UI regression tests for ClipCard deleted state (H-5).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, beforeEach, test } from 'node:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const docSchema = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url));
const { Window } = docSchema('happy-dom') as { Window: new (options: object) => Window & typeof globalThis };
const win = new Window({ url: 'https://deft.test/' });
for (const [name, value] of Object.entries({
  window: win,
  document: win.document,
  localStorage: win.localStorage,
  HTMLElement: win.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

let api: typeof import('@/lib/api').api;
let ClipCard: typeof import('@/components/clip-card').ClipCard;

before(async () => {
  ({ api } = await import('@/lib/api'));
  ({ ClipCard } = await import('@/components/clip-card'));
});

const jwt = (who: string) => `h.${btoa(JSON.stringify({ id: who, org_id: 'org', sid: `${who}-1` }))}.s`;
beforeEach(() => {
  api.setTokens(jwt('ana'), jwt('ana'));
});

test('H-5: ClipCard hides summary and renders deleted placeholder when clipStatus is deleted', async () => {
  const container = win.document.body.appendChild(win.document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(ClipCard, {
        clipId: 'clip-deleted',
        clipStatus: 'deleted',
        clipSummary: { tldr: 'SENSITIVE_SUMMARY_TEXT', decisions: ['D1'], actions: ['A1'], blockers: ['B1'] },
        clipDuration: 12,
      }));
    });
    assert.ok(container.textContent?.includes('This clip was deleted.'));
    assert.equal(container.textContent?.includes('SENSITIVE_SUMMARY_TEXT'), false);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('H-5: ClipCard switches to deleted placeholder and hides summary when clip fetch returns 404', async (t) => {
  t.mock.method(api, 'fetch', async () => new Response(JSON.stringify({ error: 'Clip not found', code: 'NOT_FOUND' }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  }));

  const container = win.document.body.appendChild(win.document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(ClipCard, {
        clipId: 'clip-gone-404',
        clipStatus: 'ready',
        clipSummary: { tldr: 'STALE_SUMMARY_TEXT', decisions: [], actions: [], blockers: [] },
        clipDuration: 8,
      }));
    });
    assert.ok(container.textContent?.includes('STALE_SUMMARY_TEXT'));

    // Clicking Transcript triggers GET /api/clips/:id -> 404 -> card hides summary and shows deleted state.
    await act(async () => {
      const btn = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes('Transcript'));
      assert.ok(btn, 'Transcript button should exist');
      btn!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.ok(container.textContent?.includes('This clip was deleted.'));
    assert.equal(container.textContent?.includes('STALE_SUMMARY_TEXT'), false);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
