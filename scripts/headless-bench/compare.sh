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

# Subject commands see one checkout. The gates, comparator inputs, workflow
# command files, other checkout and upload directory are outside the container.
select_side() {
  checkout="$GITHUB_WORKSPACE/$side"
  SOURCE_SHA="$BASE"
  if [[ "$side" == head ]]; then SOURCE_SHA="$SUBJECT"; fi
  export SOURCE_SHA
  export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/bench_${side}_test"
  export DEFT_TEST_DATABASE_URL="$DATABASE_URL"
  private="$RUNNER_TEMP/$side"
  common=(--rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges
    -w /work -e HOME=/tmp -e CI=true -e PATH=/opt/pm/node_modules/.bin:/usr/local/bin:/usr/bin:/bin
    -v "$RUNNER_TEMP/pm:/opt/pm:ro")
  runtime=("${common[@]}" --network host --cgroupns private
    -v "$checkout:/work:ro" -v "$root/apps/api/test/headless-bench:/work/apps/api/test/headless-bench:ro"
    -v "$root/scripts/headless-bench:/work/scripts/headless-bench:ro"
    -e SOURCE_SHA -e DATABASE_URL -e DEFT_TEST_DATABASE_URL -e GITHUB_ACTIONS -e FIXTURE_DAY
    -e NODE_ENV -e JWT_SECRET -e JWT_REFRESH_SECRET)
}
execute() {
  local phase="$1" duration="$2" status=0
  shift 2
  container="bench-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$role-$mode-$side-$phase"
  timeout -k 15s "$duration" docker run --name "$container" "$@" >/dev/null 2>&1 || status=$?
  cleanup
  container=''
  echo "$side $phase exit $status"
  echo "$status" > "$out/$side/exit-$phase"
  return "$status"
}
diagnose() {
  # Only numeric readings and a bounded stage label may leave the private folder.
  node "$root/scripts/headless-bench/diagnose.mjs" "$private" "$out/$side" "$1" "$mode"
}
docker pull "$image"
rounds=1
limits=()
if [[ "$mode" != quick ]]; then
  rounds=3
  quota=12500
  if [[ "$mode" == large ]]; then quota=50000; fi
  limits=(--cpu-period 200000 --cpu-quota "$quota")
fi
for side in base head; do
  select_side
  mkdir -p "$private" "$out/$side"
  echo "$SOURCE_SHA" > "$out/$side/revision"
  execute build 10m "${common[@]}" -v "$checkout:/work" -v "$checkout/.git:/work/.git:ro" \
    -v "$root/scripts/headless-bench/build.sh:/build.sh:ro" "$image" sh /build.sh
  createdb "bench_${side}_test"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector'
  execute schema 5m "${runtime[@]}" "$image" pnpm --filter @deft/db push-full
  docker exec "$DB_CONTAINER" pg_dump -U postgres --schema-only --no-owner --no-privileges "bench_${side}_test" |
    sed -E '/^\\(un)?restrict /d' > "$RUNNER_TEMP/$side.schema"
  if ! execute seed 5m "${runtime[@]}" -v "$private:/samples" "$image" node --import tsx "$runner" seed "$role" /samples; then
    diagnose seed
    exit 1
  fi
  [[ -f "$private/fixture.json" && ! -L "$private/fixture.json" ]]
  cp "$private/fixture.json" "$RUNNER_TEMP/$side.fixture"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'ANALYZE'
done
cmp "$RUNNER_TEMP/base.schema" "$RUNNER_TEMP/head.schema"
cmp "$RUNNER_TEMP/base.fixture" "$RUNNER_TEMP/head.fixture"
failed=0
for ((round=1; round<=rounds; round++)); do
  order=(base head)
  if ((round == 2)); then order=(head base); fi
  for side in "${order[@]}"; do
    select_side
    if ! execute "round-$round" 40m "${runtime[@]}" "${limits[@]}" -v "$private:/samples" \
        "$image" node --import tsx "$runner" "$mode" "$role" /samples "$round"; then
      failed=1
    fi
    diagnose "$round" || failed=1
  done
  if ((failed)); then break; fi
done
for side in base head; do
  select_side
  for file in samples.ndjson fixture.json; do
    [[ -f "$private/$file" && ! -L "$private/$file" && -s "$private/$file" ]] || { echo "Missing $side $file"; exit 1; }
  done
  cmp "$private/fixture.json" "$RUNNER_TEMP/$side.fixture"
  if ! node "$root/scripts/headless-bench/analyze.mjs" "$private" "$out/$side" "$SOURCE_SHA" "$role" "$mode"; then
    failed=1
  fi
done
if ((failed)); then echo "Incomplete pair for $role $mode"; exit 1; fi
node "$root/scripts/headless-bench/compare.mjs" "$out" "$RUNNER_TEMP/accepted.json" "$OWNER" "$BASE" "$SUBJECT" "$role" "$mode"
