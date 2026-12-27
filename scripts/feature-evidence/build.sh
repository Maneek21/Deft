#!/usr/bin/env bash
# Puts one commit in its own folder and builds it as for production.
#   build.sh <commit> <folder> [archive]
# With an archive that exists, the built files come from it. With one that does not, it is written after the build.
set -euo pipefail
commit=$1 app=$2 archive=${3:-}
here=$(cd "$(dirname "$0")" && pwd)
[[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "Not a full commit id"; exit 2; }
if [ "$(cat "$app/.feature-evidence-built" 2> /dev/null)" = "$commit" ]; then echo "Already built: $commit"; exit 0; fi

export NEXT_PUBLIC_APP_URL=http://localhost:4010
export NEXT_PUBLIC_API_URL=http://localhost:4011
export NEXT_PUBLIC_WS_URL=http://localhost:4011
export NEXT_PUBLIC_FEATURE_HUDDLES=true
export NEXT_PUBLIC_DEFT_SELF_HOSTED=true
export NEXT_TELEMETRY_DISABLED=1

git -C "$here" cat-file -e "$commit^{commit}" 2> /dev/null || git -C "$here" fetch --quiet --depth 1 origin "$commit"
git -C "$here" worktree remove --force "$app" 2> /dev/null || true
git -C "$here" worktree prune
mkdir -p "$(dirname "$app")"
git -C "$here" worktree add --quiet --detach "$app" "$commit"
app=$(cd "$app" && pwd)
log=$app.build.log
built=(apps/web/.next apps/web/public packages/app-kit/dist apps/api/dist)

cd "$app"
{
  pnpm install --frozen-lockfile
  if [ -n "$archive" ] && [ -f "$archive" ]; then
    tar -xzf "$archive"
  else
    pnpm --filter @deft/app-kit build
    pnpm --filter @deft/api exec node --import tsx src/scripts/build-import-worker.ts
    NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter @deft/web build
    if [ -n "$archive" ]; then
      found=()
      for part in "${built[@]}"; do [ -e "$part" ] && found+=("$part"); done
      tar -czf "$archive" --exclude=apps/web/.next/cache "${found[@]}"
    fi
  fi
} > "$log" 2>&1 || { tail -n 40 "$log"; exit 1; }
echo "$commit" > .feature-evidence-built
echo "Built $commit"
