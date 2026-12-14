#!/usr/bin/env bash
# The throwaway stack for the look pictures: one database server, one app at a
# time, a local HTTPS proxy and the stand-in seat server. GitHub Actions only.
#   stack.sh init
#   stack.sh schema  <image> <database>
#   stack.sh upgrade <image> <database>
#   stack.sh start   <image> <database> <uploads name> [live]   (uploads name "seed", or "live", keeps background jobs on)
#   stack.sh clock   story|real
#   stack.sh stop
set -euo pipefail
cmd=$1
db_url() { echo "postgres://postgres:postgres@localhost:5432/$1"; }
run_once() { docker run --rm --network host --env-file "$PRIVATE/app.env" -e "DATABASE_URL=$(db_url "$2")" -v "$PRIVATE/cert.pem:/certs/cert.pem:ro" "$1" sh -c "$3"; }

case "$cmd" in
init)
  umask 077
  openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj "/CN=localhost" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" -addext "basicConstraints=critical,CA:TRUE" \
    -keyout "$PRIVATE/key.pem" -out "$PRIVATE/cert.pem" 2>/dev/null
  chmod 755 "$PRIVATE"; chmod 644 "$PRIVATE/cert.pem" "$PRIVATE/key.pem"
  instance="proof-$(openssl rand -hex 4)"
  seat=$(node lib/seat.mjs init "$PRIVATE/seat-state.json" "$instance" "6")
  setup_token=$(openssl rand -hex 24)
  echo "::add-mask::$setup_token"
  keyring=$(node -e "const k=()=>require('crypto').randomBytes(32).toString('base64');console.log(JSON.stringify({schema_version:'deft.app_run_keyring.v1',run_encryption:{current:'enc-v1',keys:{'enc-v1':k()}},receipt_signing:{current:'sign-v1',keys:{'sign-v1':k()}},fingerprint:{current:'fp-v1',keys:{'fp-v1':k()}}}))")
  {
    echo "NODE_ENV=production"
    echo "DEFT_HOSTED=true"
    echo "DEFT_PAUSED_START=false"
    echo "API_PORT=3001"
    # One build id and version for both sides, so a version label is never a difference.
    echo "DEFT_BUILD_COMMIT=look170"
    for k in NEXT_PUBLIC_APP_URL NEXT_PUBLIC_API_URL NEXT_PUBLIC_WS_URL DEFT_PUBLIC_URL; do echo "$k=$BASE"; done
    for k in DEFAULT LOGIN_IP MCP AGENT UPLOAD INVITE AUTH; do echo "DEFT_${k}_RATE_LIMIT_PER_MINUTE=6000"; done
    echo "DEFT_INVITE_TRUSTED_PROXIES=127.0.0.1,::1"
    echo "DEFT_HOSTED_SEATS_URL=https://localhost:9443/seats"
    echo "DEFT_PDF_VIEWER_ENABLED=true"
    echo "DEFT_NATIVE_MENTIONS_ENABLED=true"
    for k in DEFT_APPS_ENABLED DEFT_APP_RUNS_ENABLED DEFT_APP_RUN_APP_ORIGIN_ENABLED DEFT_APP_RUNTIME_CHANNEL_ENABLED \
      DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED DEFT_APP_ATTACHMENT_BROKER_ENABLED \
      DEFT_APP_OWNER_CONNECTIONS_ENABLED DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED DEFT_APP_PRIVATE_STATE_ENABLED; do echo "$k=true"; done
    for k in DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED DEFT_APP_DEVELOPER_PAIRING_ENABLED DEFT_APP_PUBLIC_INGRESS_ENABLED \
      DEFT_APP_AUTOMATIONS_ENABLED DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED DEFT_APP_NATIVE_CALENDAR_ENABLED \
      DEFT_APP_PRIVATE_SHARING_ENABLED DEFT_APP_PRIVATE_MCP_ENABLED DEFT_APP_PRIVATE_DEFTY_ENABLED; do echo "$k=false"; done
    echo "JWT_SECRET=$(openssl rand -hex 32)"
    echo "JWT_REFRESH_SECRET=$(openssl rand -hex 32)"
    echo "ENCRYPTION_KEY=$(openssl rand -hex 32)"
    echo "METRICS_SCRAPE_TOKEN=$(openssl rand -hex 24)"
    echo "DEFT_CELL_ID=$instance"
    echo "DEFT_SEAT_PUBLIC_KEYS=$(node -e "console.log(JSON.parse(process.argv[1]).publicKey)" "$seat")"
    echo "DEFT_SEAT_STATEMENT_URL=https://localhost:9443/statement"
    echo "DEFT_SEAT_FETCH_TOKEN=$(node -e "console.log(JSON.parse(process.argv[1]).fetchToken)" "$seat")"
    echo "DEFT_SETUP_TOKEN_SHA256=$(printf '%s' "$setup_token" | sha256sum | cut -d' ' -f1)"
    echo "DEFT_SETUP_TOKEN_EXPIRES_AT=$(date -u -d '+6 hours' +%Y-%m-%dT%H:%M:%SZ)"
    echo "DEFT_APP_RUN_KEYRINGS=$keyring"
    node -e "const c=require('crypto');const {publicKey,privateKey}=c.generateKeyPairSync('ec',{namedCurve:'prime256v1'});const p=publicKey.export({format:'jwk'}),k=privateKey.export({format:'jwk'});const b=(s)=>Buffer.from(s,'base64url');console.log('VAPID_PUBLIC_KEY='+Buffer.concat([Buffer.from([4]),b(p.x),b(p.y)]).toString('base64url'));console.log('VAPID_PRIVATE_KEY='+k.d)"
    echo "VAPID_SUBJECT=mailto:push@example.com"
    echo "NODE_EXTRA_CA_CERTS=/certs/cert.pem"
  } > "$PRIVATE/app.env"
  grep -E '^[A-Z_]*(SECRET|KEY|TOKEN|KEYRING|SHA256)[A-Z_]*=' "$PRIVATE/app.env" | cut -d= -f2- | while IFS= read -r v; do [ -n "$v" ] && echo "::add-mask::$v"; done
  echo "$setup_token" > "$PRIVATE/setup-token"
  nohup node lib/seat.mjs serve "$PRIVATE/seat-state.json" 9443 "$PRIVATE/cert.pem" "$PRIVATE/key.pem" > "$PRIVATE/seat.log" 2>&1 &
  cat > "$PRIVATE/Caddyfile" <<'CADDY'
{
  auto_https off
  admin off
}
https://localhost:8443 {
  tls /certs/cert.pem /certs/key.pem
  @machine path /api /api/* /health /health/* /.well-known /.well-known/* /oauth/token /oauth/register /oauth/revoke /mcp /mcp/* /socket.io /socket.io/*
  handle @machine {
    reverse_proxy 127.0.0.1:3001 {
      flush_interval -1
    }
  }
  handle {
    reverse_proxy 127.0.0.1:3000
  }
}
CADDY
  chmod 644 "$PRIVATE/Caddyfile"
  docker run -d --name proxy --network host -v "$PRIVATE/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$PRIVATE:/certs:ro" caddy:2 > /dev/null
  ;;
schema) run_once "$2" "$3" "pnpm db:assert-fresh && pnpm db:push-full && pnpm db:seed" ;;
upgrade) run_once "$2" "$3" "pnpm db:upgrade" ;;
start)
  uploads="$PRIVATE/uploads-$4"; sudo mkdir -p "$uploads"; sudo chmod 777 "$uploads"
  # While pictures are taken no background job runs, so nothing changes between two pictures.
  # Both sides start at the same second of the same day.
  [ "$4" = seed ] || sudo date -u -s '2026-12-14 16:30:00' > /dev/null
  # Only while the company is made does the app look for private App records to fetch.
  quiet=(); [ "$4" != seed ] || quiet=(-e DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED=true)
  [ "$4" = seed ] || [ "${5:-}" = live ] || quiet=(-e DEFT_WORKER_POLL_INTERVAL_MS=2000000000)
  docker run -d --name deft --network host --env-file "$PRIVATE/app.env" -e "DATABASE_URL=$(db_url "$3")" "${quiet[@]}" \
    -v "$uploads:/app/apps/api/uploads" -v "$PRIVATE/cert.pem:/certs/cert.pem:ro" "$2" > /dev/null
  for attempt in $(seq 1 150); do
    if curl -ksf "$BASE/health/ready" >/dev/null && curl -ksf "$BASE/login" >/dev/null; then echo "up after ${attempt}x2s"; exit 0; fi
    sleep 2
  done
  echo "The app did not come up. Last lines:"; docker logs deft 2>&1 | tail -n 60 | cut -c1-400; exit 1
  ;;
clock)
  # The whole runner goes to the pictures' day, or back to the real time.
  if [ "$2" = story ]; then
    sudo systemctl stop chrony systemd-timesyncd 2>/dev/null || true
    sudo date -u -s '2026-12-14 15:45:00'
  else
    sudo date -u -s "$(curl -skI https://github.com | tr -d '\r' | sed -n 's/^[Dd]ate: //p')"
    sudo systemctl start chrony 2>/dev/null || true
  fi
  ;;
stop) docker stop -t 15 deft > /dev/null; docker rm deft > /dev/null ;;
*) echo "unknown command"; exit 2 ;;
esac
