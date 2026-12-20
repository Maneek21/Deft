import { parseBroadcast } from '../../src/lib/mentions.js';

function medianScanMs(content: string): number {
  return Array.from({ length: 3 }, () => {
    const started = performance.now();
    parseBroadcast(content);
    return performance.now() - started;
  }).sort((a, b) => a - b)[1]!;
}

// On a busy runner, verify growth as well as a hard ceiling. Quadrupling
// input must remain well below quadratic growth even on a slower CPU.
export function measureBroadcastScan(content: string) {
  const took = medianScanMs(content);
  if (took < 100) return { took, pass: true };
  const quarter = medianScanMs(content.slice(0, Math.ceil(content.length / 4)));
  return { took, pass: took < 500 && took < 7 * quarter };
}
