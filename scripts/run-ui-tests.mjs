// Runs one part of the shared-look tests (apps/web/src/ui-tests), so the
// Shared UI job of ci.yml can run its parts side by side.
//
//   node scripts/run-ui-tests.mjs 1/2
//
// The files named below are part 2; every other file, a new one included, is
// part 1. ui-test-parts.test.mjs checks that the parts add up to the full list.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = fileURLToPath(new URL('../apps/web', import.meta.url));
export const UI_TEST_PATTERN = 'src/ui-tests/**/*.test.{ts,tsx}';

// Chosen from measured times so that both parts take about as long. The two
// longest files, bottom-dock-mounted and task-screens-mounted, are in different
// parts. Move files between the parts when one becomes clearly slower.
export const PART_TWO = [
  'agent-setup-mounted.test.ts',
  'approval-card-mounted.test.ts',
  'approval-decision.test.ts',
  'approval-place.test.ts',
  'apps-screens-mounted.test.ts',
  'frame-layout-mounted.test.ts',
  'knowledge-mounted.test.ts',
  'task-screens-mounted.test.ts',
];

export function allUiTests() {
  return globSync(UI_TEST_PATTERN, { cwd: webDir }).map((file) => file.replaceAll(path.sep, '/')).sort();
}

export function uiTestParts() {
  const second = new Set(PART_TWO.map((name) => `src/ui-tests/${name}`));
  const all = allUiTests();
  return [all.filter((file) => !second.has(file)), all.filter((file) => second.has(file))];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const parts = uiTestParts();
  const part = parts.find((_, index) => process.argv[2] === `${index + 1}/${parts.length}`);
  if (!part?.length) {
    console.error(`usage: node scripts/run-ui-tests.mjs <part>/${parts.length}`);
    process.exit(1);
  }
  console.log(`[ui-tests] part ${process.argv[2]}: ${part.length} of ${parts.flat().length} files`);
  const run = spawnSync('pnpm', ['exec', 'tsx', '--test', ...part], { cwd: webDir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}
