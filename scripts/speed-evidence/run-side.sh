#!/usr/bin/env bash
# One side of the comparison: builds one commit, starts it on an empty database, fills in the made-up company, and
# runs one part of the pack (photos, numbers or videos).
#   run-side.sh <before|after> <commit> <photos|numbers|videos> <output folder>
# Needs Postgres with pgvector at PGHOST (default localhost, user and password postgres), and TZ set by the caller.
set -euo pipefail
label=$1 commit=$2 part=$3
mkdir -p "$4/$label"
out=$(cd "$4/$label" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
work=${SPEED_EVIDENCE_WORK:-${RUNNER_TEMP:-/tmp}/speed-evidence-work}
app=$work/$label
logs=$work/logs/$label-$part
[[ $label =~ ^(before|after)$ && $commit =~ ^[0-9a-f]{40}$ && $part =~ ^(photos|numbers|videos)$ ]] || { echo "Wrong arguments"; exit 2; }
: "${TZ:?TZ is not set}"
export TZ PGPASSWORD=postgres
server=postgres://postgres:postgres@${PGHOST:-localhost}:5432
database=speed_evidence_${label}_${part}
mkdir -p "$logs"
# shellcheck source=scripts/speed-evidence/start.sh
. "$here/start.sh"

if [ "$(cat "$app/.speed-evidence-built" 2> /dev/null)" != "$commit" ]; then
  echo "== $label: build $commit"
  git -C "$here" cat-file -e "$commit^{commit}" 2> /dev/null || git -C "$here" fetch --quiet --depth 1 origin "$commit"
  git -C "$here" worktree remove --force "$app" 2> /dev/null || true
  git -C "$here" worktree add --quiet --detach "$app" "$commit"
  (
    cd "$app"
    pnpm install --frozen-lockfile
    pnpm --filter @deft/app-kit build
    pnpm --filter @deft/api exec node --import tsx src/scripts/build-import-worker.ts
    # As the image does it, on a commit that builds its server into one file.
    if [ -f apps/api/src/scripts/build-server.ts ]; then pnpm --filter @deft/api exec node --import tsx src/scripts/build-server.ts; fi
    NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter @deft/web build
  ) > "$logs/build.log" 2>&1 || { tail -n 40 "$logs/build.log"; exit 1; }
  echo "$commit" > "$app/.speed-evidence-built"
fi

echo "== $label: empty database and made-up company"
export DATABASE_URL=$server/$database
psql -q "$server/postgres" -c "DROP DATABASE IF EXISTS $database WITH (FORCE)" -c "CREATE DATABASE $database"
(cd "$app" && pnpm db:push-full && pnpm db:seed) > "$logs/database.log" 2>&1 || { tail -n 40 "$logs/database.log"; exit 1; }
rm -rf "$app/apps/api/uploads"
trap stop_app EXIT
start_app "$app" "$logs"
node "$here/seed.mjs" --out "$out"
# The app's own background work on the new messages has to be done before they are moved to earlier days.
for _ in $(seq 1 60); do
  busy=$(psql -At "$DATABASE_URL" -c "SELECT count(*) FROM job_queue WHERE status::text NOT IN ('completed', 'failed') AND run_at <= now()")
  [ "$busy" = 0 ] && break
  sleep 1
done
psql -q -v ON_ERROR_STOP=1 "$DATABASE_URL" -f "$out/backdate.sql"

echo "== $label: $part"
API_PID=$API_PID node "$here/run-$part.mjs" --out "$out"
rm -rf "$out/raw" "$out/seed.json" "$out/backdate.sql"
