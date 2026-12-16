#!/bin/sh
set -eu
# Run only in the build container. Later read-only mounts need existing targets.
mkdir -p apps/api/test/headless-bench scripts/headless-bench
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @deft/app-kit build
node scripts/check-app-boundary.mjs
