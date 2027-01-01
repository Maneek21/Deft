// Runs one part of the shared-look tests (apps/web/src/ui-tests), so the
// Shared UI job of ci.yml can run its 4 parts side by side with bounded
// concurrency.
//
//   node scripts/run-ui-tests.mjs 1/4
//
// Part 4 is a dedicated solo part for the longest mounted file; parts 1-3 each
// receive a balanced set of pinned heavy files plus the remaining mounted and
// non-mounted files dealt round-robin. ui-test-parts.test.mjs checks that the
// parts add up to the full list.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = fileURLToPath(new URL('../apps/web', import.meta.url));
export const UI_TEST_PATTERN = 'src/ui-tests/**/*.test.{ts,tsx}';

// Large mounted files (by size) are spread across parts 1-3, while
// task-screens-mounted.test.ts runs alone in part 4 so it runs without CPU
// contention.
export const PINNED_PARTS = [
  [
    'chat-emoji-text-mounted.test.ts',
    'document-toc-mounted.test.ts',
    'place-settings-mounted.test.ts',
    'address-apps-mounted.test.ts',
    'home-layout-mounted.test.ts',
    'knowledge-dot-mounted.test.ts',
  ],
  [
    'knowledge-mounted.test.ts',
    'notifications-mounted.test.ts',
    'thread-reply-menu-mounted.test.ts',
    'sheet-typing-mounted.test.ts',
    'sim-ui-1-mounted.test.ts',
    'app-record-faults-mounted.test.ts',
  ],
  [
    'bottom-dock-mounted.test.ts',
    'custom-emoji-mounted.test.ts',
    'documents-mounted.test.ts',
    'speed-rooms-mounted.test.ts',
    'controls-mounted.test.ts',
    'chat-hands-mounted.test.ts',
  ],
  [
    'task-screens-mounted.test.ts',
  ],
];

export function allUiTests() {
  return globSync(UI_TEST_PATTERN, { cwd: webDir }).map((file) => file.replaceAll(path.sep, '/')).sort();
}

export function uiTestParts() {
  const pinnedSet = new Set(PINNED_PARTS.flat().map((name) => `src/ui-tests/${name}`));
  const all = allUiTests();
  const allSet = new Set(all);
  const parts = PINNED_PARTS.map((list) =>
    list.map((name) => `src/ui-tests/${name}`).filter((file) => allSet.has(file)),
  );
  const remaining = all.filter((file) => !pinnedSet.has(file));
  const mounted = remaining.filter((file) => /(^|\/|-)mounted\.test\.tsx?$/.test(file));
  const other = remaining.filter((file) => !/(^|\/|-)mounted\.test\.tsx?$/.test(file));
  mounted.forEach((file, index) => {
    parts[index % 3].push(file);
  });
  other.forEach((file, index) => {
    parts[index % 3].push(file);
  });
  return parts.map((part) => part.sort());
}

export function uiTestConcurrency(cpus = availableParallelism()) {
  return Math.min(2, Math.max(cpus - 1, 1));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const parts = uiTestParts();
  const part = parts.find((_, index) => process.argv[2] === `${index + 1}/${parts.length}`);
  if (!part?.length) {
    console.error(`usage: node scripts/run-ui-tests.mjs <part>/${parts.length}`);
    process.exit(1);
  }
  const concurrency = Math.min(uiTestConcurrency(), part.length);
  console.log(
    `[ui-tests] part ${process.argv[2]}: ${part.length} of ${parts.flat().length} files (concurrency=${concurrency}, cpus=${availableParallelism()})`,
  );
  const run = spawnSync('pnpm', ['exec', 'tsx', '--test', `--test-concurrency=${concurrency}`, ...part], {
    cwd: webDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}
