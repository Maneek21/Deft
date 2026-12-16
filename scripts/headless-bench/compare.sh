#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true ]]
role="$1"
mode="$2"
root="$PWD"
out="$RUNNER_TEMP/results"
mkdir -p "$out"
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=postgres
export FIXTURE_DAY="2026-12-16T00:00:00Z"
runner=apps/api/test/headless-bench/run.mjs
image=node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
container=''
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
select_side() {
  cd "$GITHUB_WORKSPACE/$1"
  export SOURCE_SHA="$(git rev-parse HEAD)"
  export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/bench_${1}_test"
  export DEFT_TEST_DATABASE_URL="$DATABASE_URL"
  private="$RUNNER_TEMP/$1"
}
rounds=1
if [[ "$mode" != quick ]]; then
  rounds=3
  docker pull "$image"
fi
for side in base head; do
  select_side "$side"
  mkdir -p "$private" "$out/$side"
  git rev-parse HEAD > "$out/$side/revision"
  createdb "bench_${side}_test"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector'
  pnpm --filter @deft/db push-full
  # Compare canonical schema, excluding dump-specific random psql restriction markers.
  docker exec "$DB_CONTAINER" pg_dump -U postgres --schema-only --no-owner --no-privileges "bench_${side}_test" |
    sed -E '/^\\(un)?restrict /d' > "$private/schema"
  status=0
  node --import tsx "$runner" seed "$role" "$private" >/dev/null 2>&1 || status=$?
  echo "$status" > "$out/$side/seed-exit"
  if ((status)); then
    echo "Seed exit $status"
    echo "Could not prepare $side fixtures"
    if [[ -f "$private/failure.txt" ]]; then cat "$private/failure.txt"; fi
    exit 1
  fi
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'ANALYZE'
done
cmp "$RUNNER_TEMP/base/schema" "$RUNNER_TEMP/head/schema"
cmp "$RUNNER_TEMP/base/fixture.json" "$RUNNER_TEMP/head/fixture.json"
failed=0
for ((round=1; round<=rounds; round++)); do
  order=(base head)
  if ((round == 2)); then order=(head base); fi
  for side in "${order[@]}"; do
    select_side "$side"
    echo "Measuring $side round $round"
    command=(node --import tsx "$runner" quick "$role" "$private" "$round")
    if [[ "$mode" != quick ]]; then
      quota=12500
      if [[ "$mode" == large ]]; then quota=50000; fi
      container="bench-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$role-$mode-$side-$round"
      command=(docker run --name "$container" --rm --network host --cgroupns private --cpu-period 200000 --cpu-quota "$quota"
        --user "$(id -u):$(id -g)" -e SOURCE_SHA -e DATABASE_URL -e DEFT_TEST_DATABASE_URL -e GITHUB_ACTIONS
        -e NODE_ENV -e JWT_SECRET -e JWT_REFRESH_SECRET -v "$PWD:$PWD:ro" -w "$PWD"
        -v "$private:/samples" "$image" node --import tsx "$runner" "$mode" "$role" /samples "$round")
    fi
    status=0
    timeout -k 15s 40m "${command[@]}" >/dev/null 2>&1 || status=$?
    echo "$side round $round exit $status"
    echo "$status" > "$out/$side/exit-$round"
    if [[ -f "$private/cpu.json" ]]; then
      mv "$private/cpu.json" "$out/$side/cpu-$round.json"
      cat "$out/$side/cpu-$round.json"
      echo
    fi
    if ((status)); then
      echo "Incomplete $side round $round"
      if [[ -f "$private/failure.txt" ]]; then cat "$private/failure.txt"; fi
      failed=1
    fi
    cleanup
    container=''
  done
  if ((failed)); then break; fi
done
for side in base head; do
  select_side "$side"
  if [[ ! -s "$private/samples.ndjson" ]]; then
    echo "No samples for $side"
    failed=1
    continue
  fi
  if ! node "$root/scripts/headless-bench/analyze.mjs" "$private" "$out/$side" "$(git rev-parse HEAD)" "$role" "$mode"; then
    failed=1
  fi
done
if [[ ! -s "$out/base/proof.json" || ! -s "$out/head/proof.json" ]]; then
  echo "Incomplete pair for $role $mode"
  exit 1
fi
node "$root/scripts/headless-bench/compare.mjs" "$out" "$RUNNER_TEMP/accepted.json" "$OWNER" "$BASE" "$SUBJECT" "$role" "$mode" || failed=1
exit "$failed"
