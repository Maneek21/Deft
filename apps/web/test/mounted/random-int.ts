// Stands for node:crypto's randomInt where the API's repair runs in a test's browser: the same numbers for the same seed.
let state = 1;

export function repairSeed(seed: number): void { state = seed; }

export function randomInt(min: number, max: number): number {
  state = (Math.imul(state, 48_271) >>> 0) % 0x7fffffff || 1;
  return min + (state % (max - min));
}
