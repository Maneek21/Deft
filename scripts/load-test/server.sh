#!/usr/bin/env bash
# Starts one version of Deft for the load test: a fresh, seeded database and the API, each in a container with one CPU
# and 1 GB, on this machine's loopback address only. Needs docker, and Node and pnpm as the repository asks.
#
#   scripts/load-test/server.sh up [CHECKOUT]   default: the checkout this script is in
#   scripts/load-test/server.sh down
#
# CHECKOUT is any checkout of Deft, for example a git worktree of another commit. Its packages are installed and built.
# API_CPU and DB_CPU name the processors (0 and 1), API_PORT, DB_PORT and PROBE_PORT the ports, SEED the seed.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
network=deft-load-test
api=deft-load-test-api
database=deft-load-test-db
api_port=${API_PORT:-3401}
db_port=${DB_PORT:-55432}
probe_port=${PROBE_PORT:-3402}
# The images of Dockerfile and .github/workflows/ci.yml, through the same mirror of Docker Hub.
node_image=mirror.gcr.io/library/node:22-alpine@sha256:2c752226d477b4a886378baa95b9af252be59301b725fdb0b7e15208131505a8
db_image=mirror.gcr.io/pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b

down() {
  docker rm --force --volumes "$api" "$database" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}

wait_for() {
  for _ in $(seq 1 120); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 0.5
  done
  echo "Timed out: $*" >&2
  return 1
}

up() {
  local checkout
  checkout=$(cd "${1:-$here/../..}" && pwd)
  down
  # A checkout that has a .env would bring its own settings and keys into the test.
  if [ -e "$checkout/.env" ] || [ -e "$checkout/apps/api/.env" ]; then
    echo "The checkout has a .env file: use a clean checkout (git worktree add)" >&2
    exit 1
  fi

  # As the Dockerfile builds the API: it runs from its sources with tsx.
  (cd "$checkout" && pnpm install --frozen-lockfile \
    && pnpm --filter @deft/app-kit build \
    && pnpm --filter @deft/api exec node --import tsx src/scripts/build-import-worker.ts)

  # Mount points for the only folders the API writes to; git ignores them.
  mkdir -p "$checkout/uploads" "$checkout/apps/api/uploads"
  docker network create "$network" >/dev/null
  docker run --detach --name "$database" --network "$network" --publish "127.0.0.1:$db_port:5432" \
    --cpus 1 --cpuset-cpus "${DB_CPU:-1}" --memory 1g --memory-swap 1g --shm-size 256m \
    --env POSTGRES_USER=postgres --env POSTGRES_PASSWORD=postgres --env POSTGRES_DB=deft_load_test \
    "$db_image" postgres -c shared_preload_libraries=pg_stat_statements \
    -c pg_stat_statements.max=10000 -c pg_stat_statements.track_planning=on >/dev/null
  # Over TCP: the image's first start answers on its socket only, then restarts.
  wait_for docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d deft_load_test
  local sql=(docker exec "$database" psql -v ON_ERROR_STOP=1 -qU postgres -d deft_load_test -c)
  export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:$db_port/deft_load_test"
  "${sql[@]}" 'CREATE EXTENSION vector'
  (cd "$checkout" && pnpm --filter @deft/db push-full && pnpm db:seed) >/dev/null
  # After push-full, which only takes an empty schema.
  "${sql[@]}" 'CREATE EXTENSION pg_stat_statements'
  (cd "$here/../.." && pnpm exec tsx scripts/load-test/seed.mts --seed "${SEED:-1}")

  # docker-entrypoint.sh starts the API with the same command; the probe is the only addition.
  docker run --detach --name "$api" --network "$network" \
    --publish "127.0.0.1:$api_port:3001" --publish "127.0.0.1:$probe_port:9464" \
    --cpus 1 --cpuset-cpus "${API_CPU:-0}" --memory 1g --memory-swap 1g \
    --volume "$checkout:/app:ro" --volume "$here/probe.cjs:/probe.cjs:ro" \
    --tmpfs /app/uploads --tmpfs /app/apps/api/uploads --workdir /app/apps/api \
    --env NODE_ENV=production --env API_PORT=3001 --env DEFT_SELF_HOSTED=true --env LOAD_TEST_PROBE_PORT=9464 \
    --env "DATABASE_URL=postgres://postgres:postgres@$database:5432/deft_load_test" \
    --env "NEXT_PUBLIC_APP_URL=http://localhost:3000" --env "NEXT_PUBLIC_API_URL=http://localhost:$api_port" \
    --env "JWT_SECRET=$(openssl rand -hex 32)" --env "JWT_REFRESH_SECRET=$(openssl rand -hex 32)" --env "ENCRYPTION_KEY=$(openssl rand -hex 32)" \
    "$node_image" node --require /probe.cjs --import tsx src/server.ts >/dev/null
  wait_for curl --fail --silent --noproxy '*' "http://127.0.0.1:$api_port/health/ready" || { docker logs --tail 40 "$api" >&2; exit 1; }
  echo "Ready: API http://127.0.0.1:$api_port, probe http://127.0.0.1:$probe_port, database port $db_port"
}

case "${1:-}" in
  up) up "${2:-}" ;;
  down) down ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
