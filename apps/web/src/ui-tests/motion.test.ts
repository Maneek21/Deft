// Motion (170): the tokens, the one reduced-motion rule, and the rules for what counts as a new screen or a new message.
// Pure: no browser. motion-mounted.test.ts plays them in one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { block, css } from './theme-tokens';
import { ArrivalTracker, MOTION_MS, screenChanged } from '../lib/motion';

const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
/** The motion block of globals.css, between its two marks. */
const motion = css.slice(css.indexOf('── Motion (170) ──'), css.indexOf('── End of motion (170) ──')).replace(/\/\*[\s\S]*?\*\//g, '');
const ms = (value: string) => (value.endsWith('ms') ? Number.parseFloat(value) : Number.parseFloat(value) * 1000);

test('the motion tokens are on :root with their values, and nothing lasts over 240 ms', () => {
  const root = block(':root');
  assert.equal(root['--motion-fast'], '120ms');
  assert.equal(root['--motion-base'], '180ms');
  assert.equal(root['--motion-slow'], '240ms');
  assert.deepEqual(MOTION_MS, { fast: 120, base: 180, slow: 240 }, 'the fallback in JS is the same');
  assert.ok(root['--ease-enter'], 'an easing for what enters');
  assert.ok(root['--ease-leave'], 'an easing for what leaves');
  const rise = Number.parseFloat(root['--motion-rise'] ?? '');
  assert.ok(rise >= 4 && rise <= 8, `a rise of 4 to 8 px: ${root['--motion-rise']}`);
  // Every animation and transition of the motion block uses the tokens, never a longer time of its own.
  assert.ok(motion.length > 100, 'the motion block');
  for (const [, time] of motion.matchAll(/(?:animation|transition)[^;{}]*?\b(\d+(?:\.\d+)?m?s)\b/g)) assert.ok(ms(time!) <= 240, time);
});

test('the easings never overshoot: nothing bounces', () => {
  const root = block(':root');
  for (const name of ['--ease-enter', '--ease-leave']) {
    const points = /^cubic-bezier\(([^)]+)\)$/.exec(root[name]!)?.[1]!.split(',').map(Number);
    assert.ok(points?.length === 4, `${name} is a cubic-bezier`);
    for (const value of points!) assert.ok(value >= 0 && value <= 1, `${name}: ${root[name]}`);
  }
});

test('under reduced motion the central rule zeroes the durations and stops every motion class', () => {
  const rules = [...plain.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]!);
  const central = rules.find((body) => body.includes('--motion-base'));
  assert.ok(central, 'one reduced-motion rule sets the tokens');
  for (const token of ['--motion-fast', '--motion-base', '--motion-slow']) assert.match(central!, new RegExp(`${token}: 0ms;`));
  assert.match(central!, /--motion-rise: 0px;/);
  const classes = [...new Set([...plain.matchAll(/\.(deft-motion-[\w-]+)/g)].map((m) => m[1]!))];
  assert.ok(classes.length >= 4, `the motion classes: ${classes}`);
  for (const name of classes) assert.ok(central!.includes(`.${name}`), `${name} stops under reduced motion`);
  assert.match(central!, /animation: none/);
  for (const name of ['.skeleton', '.deft-menu-surface', '.deft-scrim']) assert.ok(central!.includes(name), `${name} stops under reduced motion`);
});

test('only transform and opacity move: no keyframes of the motion block touch the layout', () => {
  assert.ok(motion.includes('@keyframes'), 'the motion block has its keyframes');
  for (const [, name, body] of motion.matchAll(/@keyframes ([\w-]+) \{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
    const props = [...body!.replace(/^\s*(?:from|to|[\d.]+%)\s*/gm, '').matchAll(/([\w-]+):/g)].map((m) => m[1]!);
    for (const prop of props) assert.ok(['opacity', 'transform', 'translate', 'scale'].includes(prop), `${name} animates ${prop}`);
  }
});

test('no animation library: the web app stays lean', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'));
  const all = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  for (const name of ['framer-motion', 'motion', 'react-spring', '@react-spring/web', 'gsap', 'animejs', 'react-transition-group', 'tailwindcss-animate']) assert.ok(!all.includes(name), name);
});

test('a screen changes on a new route or channel, not on the first load and not while it is not known yet', () => {
  assert.equal(screenChanged(null, '/tasks'), false, 'the first load');
  assert.equal(screenChanged('/tasks', '/tasks'), false, 'a re-render');
  assert.equal(screenChanged('/tasks', '/knowledge'), true);
  assert.equal(screenChanged('/chat#a', '/chat#b'), true, 'another channel');
  assert.equal(screenChanged('/chat#a', null), false, 'not known yet');
});

test('a message is new when it arrives while the list is on screen; not the list at load, nor older pages, nor a burst', () => {
  const list = new ArrivalTracker();
  assert.deepEqual([...list.see('a', [])], [], 'still loading');
  assert.deepEqual([...list.see('a', ['1', '2', '3'])], [], 'the list at load');
  assert.deepEqual([...list.see('a', ['1', '2', '3', '4'])], ['4'], 'one that arrived');
  assert.deepEqual([...list.see('a', ['1', '2', '3', '4'])], ['4'], 'a re-render keeps it, so its class stays');
  assert.deepEqual([...list.see('a', ['-1', '0', '1', '2', '3', '4'])], ['4'], 'older pages read back');
  assert.deepEqual([...list.see('a', ['-1', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])], ['4'], 'a burst after a reconnect');
  assert.deepEqual([...list.see('a', ['50', '51', '52'])], ['4'], 'a list that was replaced, as by a jump to an old message');
  assert.deepEqual([...list.see('a', ['50', '51', '52', '53'])], ['4', '53']);
  assert.deepEqual([...list.see('b', ['x', 'y'])], [], 'another channel starts afresh');
  assert.deepEqual([...list.see('b', ['x', 'y', 'z'])], ['z']);
});
