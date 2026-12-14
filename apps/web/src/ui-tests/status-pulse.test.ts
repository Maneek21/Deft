// The pulsing In progress mark stays visible at its faintest (170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { css, over, ratio, resolve, SURFACES, tokensFor } from './theme-tokens';

test('at its faintest the In progress mark is still 3:1 on every surface', () => {
  const frames = /@keyframes status-pulse\s*\{([^]*?)\n\}/.exec(css)?.[1];
  assert.ok(frames, 'the status-pulse keyframes');
  const faintest = Math.min(...[...frames.matchAll(/opacity:\s*([\d.]+)/g)].map((match) => Number(match[1])));
  assert.ok(faintest < 1, 'it still pulses');
  const low: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    const tokens = tokensFor(theme);
    for (const surface of SURFACES) {
      const ground = resolve(tokens, surface);
      const value = ratio(over(resolve(tokens, '--status-progress-fg'), ground, faintest), ground);
      if (value < 3) low.push(`${theme} ${surface}: ${value.toFixed(2)}`);
    }
  }
  assert.deepEqual(low, []);
});

test('the pulse stops for people who ask for less motion', () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.status-pulse \{ animation: none; \}/);
});
