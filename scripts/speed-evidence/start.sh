#!/usr/bin/env bash
# Sourced by run-side.sh: the settings of the app under test, and starting and stopping it.
# No real key is used. The signing strings are made fresh for each run and thrown away.
export NEXT_PUBLIC_APP_URL=http://localhost:4010
export NEXT_PUBLIC_API_URL=http://localhost:4011
export NEXT_PUBLIC_WS_URL=http://localhost:4011
export NEXT_PUBLIC_FEATURE_HUDDLES=true
export NEXT_TELEMETRY_DISABLED=1
export DEFT_TELEMETRY=off

start_app() { # <app folder> <log folder>
  local app=$1 logs=$2 name
  export API_PORT=4011
  for name in JWT_SECRET JWT_REFRESH_SECRET ENCRYPTION_KEY; do export "$name=$(openssl rand -hex 32)"; done
  # Everyone in the pack shares one address, so the per-address limits are raised.
  for name in AUTH INVITE LOGIN_IP UPLOAD DEFAULT; do export "DEFT_${name}_RATE_LIMIT_PER_MINUTE=100000"; done
  # The API starts as in the image of its commit: from one built file where there is one, else from its sources.
  (
    cd "$app/apps/api"
    export NODE_ENV=production
    if [ -f dist/server/server.mjs ]; then exec node dist/server/server.mjs; fi
    exec node --import tsx src/server.ts
  ) > "$logs/api.log" 2>&1 &
  API_PID=$!
  (cd "$app/apps/web" && NODE_ENV=production exec node node_modules/next/dist/bin/next start -p 4010) > "$logs/web.log" 2>&1 &
  WEB_PID=$!
  for _ in $(seq 1 120); do
    if curl -fsS "$NEXT_PUBLIC_API_URL/health/ready" > /dev/null 2>&1 && curl -fsS "$NEXT_PUBLIC_APP_URL/login" > /dev/null 2>&1; then return 0; fi
    if ! kill -0 "$API_PID" 2> /dev/null || ! kill -0 "$WEB_PID" 2> /dev/null; then break; fi
    sleep 1
  done
  echo "The app did not come up. Last lines:"
  tail -n 30 "$logs/api.log" "$logs/web.log" | cut -c1-300
  return 1
}

stop_app() {
  kill "$API_PID" "$WEB_PID" 2> /dev/null || true
  wait "$API_PID" "$WEB_PID" 2> /dev/null || true
}
