#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true ]]
role="$1"
mode="$2"
root="$PWD"
out="$RUNNER_TEMP/results"
mkdir -p "$out"
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=postgres
database() {
  export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/bench_${1}_test"
  export DEFT_TEST_DATABASE_URL="$DATABASE_URL"
}
database seed
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector'
pnpm --filter @deft/db push-full
runner=apps/api/test/headless-bench/run.mjs
# Application diagnostics stay in the disposable runner. Only allowlisted data is published.
if ! node --import tsx "$runner" seed "$role" "$RUNNER_TEMP" >/dev/null 2>&1; then
  echo 'Could not prepare workspace fixtures'
  exit 1
fi
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'ANALYZE'
failed=0
for side in base head; do
  cd "$root"
  if [[ "$side" == base ]]; then cd "$GITHUB_WORKSPACE/base"; fi
  revision=$(git rev-parse HEAD)
  createdb -T bench_seed_test "bench_${side}_test"
  database "$side"
  private="$RUNNER_TEMP/$side"
  mkdir -p "$private" "$out/$side"
  cp "$RUNNER_TEMP/fixture.json" "$private/"
  command=(node --import tsx "$runner" quick "$role" "$private")
  if [[ "$mode" != quick ]]; then
    quota=6250
    if [[ "$mode" == large ]]; then quota=25000; fi
    command=(docker run --rm --network host --cpu-period 100000 --cpu-quota "$quota"
      --user "$(id -u):$(id -g)" -e DATABASE_URL -e DEFT_TEST_DATABASE_URL -e GITHUB_ACTIONS
      -e NODE_ENV -e JWT_SECRET -e JWT_REFRESH_SECRET -v "$PWD:$PWD:ro" -w "$PWD"
      -v "$private:/samples" node:22-bookworm-slim node --import tsx "$runner" "$mode" "$role" /samples)
  fi
  if ! timeout 25m "${command[@]}" >/dev/null 2>&1; then
    echo "Incomplete $side measurement"
    if [[ -f "$private/failure.txt" ]]; then cat "$private/failure.txt"; fi
    failed=1
  fi
  args=()
  if [[ "$side" == head && "$mode" != quick ]]; then args+=("$out/base"); fi
  if ! node "$root/scripts/headless-bench/analyze.mjs" "$private" "$out/$side" "$revision" "${args[@]}"; then
    # Existing budget failures are recorded separately. Missing evidence always fails.
    if [[ "$side" == head || ! -s "$out/$side/summary.json" ]]; then failed=1; fi
  fi
done
exit "$failed"
