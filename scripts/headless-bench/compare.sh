#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true ]]
role="$1"
mode="$2"
root="$PWD"
out="$RUNNER_TEMP/results"
mkdir -p "$out"
umask 077
pgimage=pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b
declare -A databases passwords
export FIXTURE_DAY="2026-12-16T00:00:00Z"
runner=apps/api/test/headless-bench/run.mjs
image=node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
container=''
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
}
cleanup_all() {
  cleanup
  for db in "${databases[@]}"; do [[ -n "$db" ]] || continue; docker rm -fv "$db" >/dev/null 2>&1 || true; done
}
trap cleanup_all EXIT
trap 'exit 130' INT TERM

# Subject commands see one checkout. The gates, comparator inputs, workflow
# command files, other checkout and upload directory are outside the container.
select_side() {
  checkout="$GITHUB_WORKSPACE/$side"
  SOURCE_SHA="$BASE"
  if [[ "$side" == head ]]; then SOURCE_SHA="$SUBJECT"; fi
  export SOURCE_SHA
  database="${databases[$side]}"
  export BENCH_DATABASE="$database" BENCH_SIDE="$side"
  dbname="bench_${side}_test"
  appuser="bench_${side}_app"
  export DATABASE_URL="postgres://$appuser:${passwords[$side]}@127.0.0.1:5432/$dbname"
  export DEFT_TEST_DATABASE_URL="$DATABASE_URL"
  private="$RUNNER_TEMP/$side"
  common=(--rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges
    -w /work -e HOME=/tmp -e CI=true -e PATH=/opt/pm/node_modules/.bin:/usr/local/bin:/usr/bin:/bin
    -v "$RUNNER_TEMP/pm:/opt/pm:ro")
  runtime=("${common[@]}" --network "container:$database" --cgroupns private
    -v "$checkout:/work:ro" -v "$root/apps/api/test/headless-bench:/work/apps/api/test/headless-bench:ro"
    -v "$root/scripts/headless-bench:/work/scripts/headless-bench:ro"
    -e SOURCE_SHA -e DATABASE_URL -e DEFT_TEST_DATABASE_URL -e GITHUB_ACTIONS -e FIXTURE_DAY
    -e NODE_ENV -e JWT_SECRET -e JWT_REFRESH_SECRET)
}
execute() {
  local phase="$1" duration="$2" status=0
  shift 2
  container="bench-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$role-$mode-$side-$phase"
  local command=(docker run --name "$container")
  if [[ "$phase" == round-* ]]; then
    command=(node "$root/scripts/headless-bench/driver.mjs" "$private" "$mode" "$role" "$round"
      run -i --cidfile "$private/worker-$round.cid" --name "$container")
  fi
  timeout -k 15s "$duration" "${command[@]}" "$@" >/dev/null 2>&1 || status=$?
  cleanup
  container=''
  echo "$side $phase exit $status"
  if [[ "$phase" == build ]]; then
    case "$status" in
      41) echo "Could not prepare benchmark directories" ;;
      42) echo "Dependency install failed" ;;
      43) echo "App Kit build failed" ;;
      44) echo "App boundary check failed" ;;
    esac
  fi
  case "$status" in
    55) echo "Worker quota check failed" ;;
    58) echo "Route loader failed" ;;
    66) echo "Sample storage failed" ;;
    67) echo "Request timed out" ;;
    71) echo "Database observation failed" ;;
    70) echo "Read-only or inaccessible path" ;;
    124|137) echo "Phase deadline or forced stop" ;;
  esac
  echo "$status" > "$out/$side/exit-$phase"
  return "$status"
}
diagnose() {
  # Only numeric quota readings may leave the private folder.
  node "$root/scripts/headless-bench/diagnose.mjs" "$private" "$out/$side" "$1" "$mode"
}
admin_sql() {
  docker exec -i "$database" psql -X -U postgres -d "$dbname" -v ON_ERROR_STOP=1 -q "$@"
}
start_database() {
  # One isolated loopback namespace per revision. No published port or shared admin login.
  local password
  password=$(openssl rand -hex 32)
  databases[$side]=$(POSTGRES_PASSWORD="$password" docker run -d --network none \
    -e POSTGRES_PASSWORD -e "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust" \
    -e "POSTGRES_DB=bench_${side}_test" "$pgimage" -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.max=10000)
  passwords[$side]=$(openssl rand -hex 32)
  select_side
  timeout 90s docker exec "$database" sh -ec 'until pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done'
  docker exec "$database" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -q -c 'CREATE EXTENSION pg_stat_statements'
  local owner="bench_${side}_owner" key
  key=$(openssl rand -hex 32)
  admin_sql >/dev/null 2>&1 <<SQL
CREATE ROLE $owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '$key';
CREATE ROLE $appuser LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${passwords[$side]}';
ALTER DATABASE $dbname OWNER TO $owner;
CREATE EXTENSION IF NOT EXISTS vector;
SQL
  local setup="postgres://$owner:$key@127.0.0.1:5432/$dbname"
  DATABASE_URL="$setup" DEFT_TEST_DATABASE_URL="$setup" execute schema 5m "${runtime[@]}" "$image" pnpm --filter @deft/db push-full
  admin_sql >/dev/null 2>&1 <<SQL
ALTER ROLE $owner NOLOGIN;
GRANT USAGE ON SCHEMA public TO $appuser;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $appuser;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $appuser;
SQL
}
docker pull "$image"
docker pull "$pgimage"
rounds=1
limits=()
if [[ "$mode" != quick ]]; then
  rounds=3
  quota=12500
  if [[ "$mode" == large ]]; then quota=50000; fi
  limits=(--cpu-period 200000 --cpu-quota "$quota")
fi
for side in base head; do
  # Build separately before exposing even this revision's database.
  databases[$side]=''
  passwords[$side]=''
  select_side
  mkdir -p "$private/seed" "$out/$side"
  echo "$SOURCE_SHA" > "$out/$side/revision"
  execute build 10m "${common[@]}" -v "$checkout:/work" -v "$checkout/.git:/work/.git:ro" \
    -v "$root/scripts/headless-bench/build.sh:/build.sh:ro" "$image" sh /build.sh
  start_database
  docker exec "$database" pg_dump -U postgres --schema-only --no-owner --no-privileges "bench_${side}_test" |
    sed -E '/^\\(un)?restrict /d' > "$RUNNER_TEMP/$side.schema"
  if ! execute seed 5m "${runtime[@]}" -v "$private/seed:/seed" "$image" node --import tsx "$runner" seed "$role" /seed; then
    exit 1
  fi
  [[ -f "$private/seed/fixture.json" && ! -L "$private/seed/fixture.json" ]]
  cp "$private/seed/fixture.json" "$private/fixture.json"
  admin_sql -c 'ANALYZE'
done
cmp "$RUNNER_TEMP/base.schema" "$RUNNER_TEMP/head.schema"
cmp "$RUNNER_TEMP/base/fixture.json" "$RUNNER_TEMP/head/fixture.json"
failed=0
for ((round=1; round<=rounds; round++)); do
  order=(base head)
  if ((round == 2)); then order=(head base); fi
  for side in "${order[@]}"; do
    select_side
    if ! execute "round-$round" 40m "${runtime[@]}" "${limits[@]}" -v "$private/seed:/seed:ro" \
        "$image" sh /work/scripts/headless-bench/start.sh "$mode" "$role" /seed "$round"; then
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
  cmp "$private/fixture.json" "$private/seed/fixture.json"
  if ! node "$root/scripts/headless-bench/analyze.mjs" "$private" "$out/$side" "$SOURCE_SHA" "$role" "$mode"; then
    failed=1
  fi
done
if ((failed)); then echo "Incomplete pair for $role $mode"; exit 1; fi
node "$root/scripts/headless-bench/compare.mjs" "$out" "$RUNNER_TEMP/accepted.json" "$OWNER" "$BASE" "$SUBJECT" "$role" "$mode"
