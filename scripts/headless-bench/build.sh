#!/bin/sh
set -eu
# Run only in the build container. Later read-only mounts need existing targets.
exec >/dev/null 2>&1
mkdir -p apps/api/test/headless-bench scripts/headless-bench || exit 41
pnpm install --frozen-lockfile --ignore-scripts || exit 42
pnpm --filter @deft/app-kit build || exit 43
node scripts/check-app-boundary.mjs || exit 44
