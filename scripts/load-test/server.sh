#!/usr/bin/env bash
# Starts one version of Deft for the load test: a fresh, seeded database and the API, each in a container with one CPU
# and 1 GB unless told otherwise, on this machine's loopback address only. Needs docker, and Node and pnpm as the repository asks.
#
#   scripts/load-test/server.sh up [CHECKOUT]   default: the checkout this script is in
#   scripts/load-test/server.sh down
#
# CHECKOUT is any checkout of Deft, for example a git worktree of another commit. Its packages are installed and built.
# API_CPU and DB_CPU name the processors (0 and 1), API_PORT, DB_PORT and PROBE_PORT the ports, SEED the seed.
# API_CPUS and DB_CPUS (1) say how many processors' time each gets: name as many, as in API_CPUS=2 API_CPU=0,2.
# API_MEMORY and DB_MEMORY (1g) are the memory limits, DB_SETTINGS more words for postgres: "-c work_mem=8MB -c jit=off".
# UPLOADS_MB=500 fills the uploads folder with 500 MB of made-up files, on a volume that `down` removes.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
network=deft-load-test
api=deft-load-test-api
database=deft-load-test-db
api_port=${API_PORT:-3401}
db_port=${DB_PORT:-55432}
probe_port=${PROBE_PORT:-3402}
uploads=deft-load-test-uploads
uploads_mb=${UPLOADS_MB:-0}
api_cpu=${API_CPU:-0}
db_cpu=${DB_CPU:-1}
api_cpus=${API_CPUS:-1}
db_cpus=${DB_CPUS:-1}
api_memory=${API_MEMORY:-1g}
db_memory=${DB_MEMORY:-1g}
read -ra db_settings <<<"${DB_SETTINGS:-}"
# The images of Dockerfile and .github/workflows/ci.yml, through the same mirror of Docker Hub.
node_image=mirror.gcr.io/library/node:22-alpine@sha256:2c752226d477b4a886378baa95b9af252be59301b725fdb0b7e15208131505a8
db_image=mirror.gcr.io/pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b

down() {
  docker rm --force --volumes "$api" "$database" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker volume rm "$uploads" >/dev/null 2>&1 || true
}

# A container never gets more than the processors it may run on: "0,2-3" are three.
enough_processors() {
  local part named=0
  for part in ${1//,/ }; do named=$((named + ${part#*-} - ${part%-*} + 1)); done
  awk -v wanted="$2" -v named="$named" 'BEGIN { exit !(wanted <= named) }' && return
  echo "$2 processors wanted, but only $1 named: set API_CPU or DB_CPU too" >&2
  exit 1
}

# Files from 20 KB to 20 MB, as pictures, documents and clips are. They do not compress, as those do not.
fill_uploads() {
  docker volume create "$uploads" >/dev/null
  docker run --rm --volume "$uploads:/uploads" --env "LEFT=$((uploads_mb * 1024))" "$node_image" sh -ec '
    n=0
    while [ "$LEFT" -gt 0 ]; do
      for kb in 20 80 300 1200 5000 80 300 20000; do
        [ "$kb" -le "$LEFT" ] || kb=$LEFT
        [ "$kb" -gt 0 ] || break
        n=$((n + 1)); LEFT=$((LEFT - kb))
        head -c $((kb * 1024)) /dev/urandom > "/uploads/load-test-$n.bin"
      done
    done
    echo "Uploads: $n files"'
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
  [[ $uploads_mb =~ ^[0-9]+$ ]] || { echo "UPLOADS_MB must be a whole number" >&2; exit 1; }
  enough_processors "$api_cpu" "$api_cpus"
  enough_processors "$db_cpu" "$db_cpus"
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
    --cpus "$db_cpus" --cpuset-cpus "$db_cpu" --memory "$db_memory" --memory-swap "$db_memory" --shm-size 256m \
    --env POSTGRES_USER=postgres --env POSTGRES_PASSWORD=postgres --env POSTGRES_DB=deft_load_test \
    "$db_image" postgres -c shared_preload_libraries=pg_stat_statements \
    -c pg_stat_statements.max=10000 -c pg_stat_statements.track_planning=on "${db_settings[@]}" >/dev/null
  # Over TCP: the image's first start answers on its socket only, then restarts.
  wait_for docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d deft_load_test
  local sql=(docker exec "$database" psql -v ON_ERROR_STOP=1 -qU postgres -d deft_load_test -c)
  export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:$db_port/deft_load_test"
  "${sql[@]}" 'CREATE EXTENSION vector'
  (cd "$checkout" && pnpm --filter @deft/db push-full && pnpm db:seed) >/dev/null
  # After push-full, which only takes an empty schema.
  "${sql[@]}" 'CREATE EXTENSION pg_stat_statements'
  (cd "$here/../.." && pnpm exec tsx scripts/load-test/seed.mts --seed "${SEED:-1}")

  # As in docker-compose.yml one volume is both folders; without files they are empty and in memory.
  local folders=(--tmpfs /app/uploads --tmpfs /app/apps/api/uploads)
  if [ "$uploads_mb" -gt 0 ]; then
    fill_uploads
    folders=(--volume "$uploads:/app/uploads" --volume "$uploads:/app/apps/api/uploads")
  fi

  # docker-entrypoint.sh starts the API with the same command; the probe is the only addition.
  docker run --detach --name "$api" --network "$network" \
    --publish "127.0.0.1:$api_port:3001" --publish "127.0.0.1:$probe_port:9464" \
    --cpus "$api_cpus" --cpuset-cpus "$api_cpu" --memory "$api_memory" --memory-swap "$api_memory" \
    --volume "$checkout:/app:ro" --volume "$here/probe.cjs:/probe.cjs:ro" \
    "${folders[@]}" --workdir /app/apps/api \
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
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
