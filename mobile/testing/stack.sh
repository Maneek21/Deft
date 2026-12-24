#!/usr/bin/env bash
# Starts a real Deft for the UI tests: database, API, web app and helper.mjs in front of them.
#   stack.sh prepare   an empty database becomes one with a made-up person signed up; dumped to $DUMP
#   stack.sh start     serves it. Needs DATABASE_URL, a built apps/web/.next and DELIVER=ios|android
set -euo pipefail
cd "$(dirname "$0")/../.."
LOGS="${LOGS:-${TMPDIR:-/tmp}/deft-phone-logs}"
mkdir -p "$LOGS"
export JWT_SECRET=phone-app-tests-only-secret JWT_REFRESH_SECRET=phone-app-tests-only-refresh
export ENCRYPTION_KEY=phone-app-tests-only-encryption-key-0001
export API_PORT=4011 WEB_PORT=4009
export NEXT_PUBLIC_APP_URL=http://localhost:4010 NEXT_PUBLIC_API_URL=http://localhost:4010 NEXT_PUBLIC_WS_URL=http://localhost:4010
export TEST_PERSON='{"name":"Robin Example","email":"robin@example.org","password":"made-up-pass-1"}'

wait_for() {
  for _ in $(seq 1 90); do curl -fsS -o /dev/null "$1" 2>/dev/null && return 0; sleep 1; done
  echo "::error title=stack::$1 did not answer: $(tail -c 600 "$LOGS/$2" | tr '\n' ' ')"
  return 1
}
start_api() {
  (cd apps/api && exec nohup node --import tsx src/server.ts > "$LOGS/api.log" 2>&1 & echo $! > "$LOGS/api.pid")
  wait_for http://localhost:4011/health api.log
}

case "${1:?prepare or start}" in
  prepare)
    pnpm db:push-full
    start_api
    answer=$(curl -fsS http://localhost:4011/api/auth/signup -H 'content-type: application/json' \
      -d '{"name":"Robin Example","email":"robin@example.org","password":"made-up-pass-1","org_name":"Example Bakery"}')
    token=$(node -e 'const a=JSON.parse(process.argv[1]);process.stdout.write(a.access_token??a.accessToken??a.token)' "$answer")
    curl -fsS -X PATCH http://localhost:4011/api/auth/onboarding -H "authorization: Bearer $token" \
      -H 'content-type: application/json' -d '{"profile_set":true,"completed":true}' > /dev/null
    kill "$(cat "$LOGS/api.pid")" || true
    ;;
  start)
    start_api
    (cd apps/web && nohup node node_modules/next/dist/bin/next start --port "$WEB_PORT" > "$LOGS/web.log" 2>&1 &)
    wait_for http://localhost:4009/login web.log
    (nohup node mobile/testing/helper.mjs > "$LOGS/helper.log" 2>&1 &)
    wait_for http://localhost:4010/health helper.log
    ;;
esac
