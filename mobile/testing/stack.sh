#!/usr/bin/env bash
# Starts a real Deft for the UI tests: database, API, web app and helper.mjs in front of them.
#   stack.sh prepare   an empty database becomes one with two made-up people in it
#   stack.sh network   gives this machine a push relay's name, address and certificate. Only for a machine made for tests
#   stack.sh sent      prints what Deft decided for each notification
#   stack.sh start     serves it all. Needs DATABASE_URL, a built apps/web/.next and DELIVER=ios|android
set -euo pipefail
cd "$(dirname "$0")/../.."
LOGS="${LOGS:-${TMPDIR:-/tmp}/deft-phone-logs}"
mkdir -p "$LOGS"
export JWT_SECRET=phone-app-tests-only-secret JWT_REFRESH_SECRET=phone-app-tests-only-refresh
export ENCRYPTION_KEY=phone-app-tests-only-encryption-key-0001
export API_PORT=4011 WEB_PORT=4009
export NEXT_PUBLIC_APP_URL=http://localhost:4010 NEXT_PUBLIC_API_URL=http://localhost:4010 NEXT_PUBLIC_WS_URL=http://localhost:4010
# Deft sends notifications only to https on port 443 at a public address, and that is not loosened for tests. So the
# relay has one here: a made-up name, and an address no network uses, on this machine's own loopback interface.
export RELAY_HOST=push.deft-phone.test TLS="${TLS:-${TMPDIR:-/tmp}/deft-phone-tls}"
RELAY_ADDRESS=192.0.1.10
export TEST_COLLEAGUE='{"name":"Sam Example","email":"sam@example.org","password":"made-up-pass-2"}'
export TEST_PERSON='{"name":"Robin Example","email":"robin@example.org","password":"made-up-pass-1"}'

wait_for() {
  for _ in $(seq 1 90); do curl -fsS -o /dev/null "$1" 2>/dev/null && return 0; sleep 1; done
  echo "::error title=stack::$1 did not answer: $(grep -A 5 'is taken' "$LOGS/$2" | tr '\n' ' ') $(tail -c 600 "$LOGS/$2" | tr '\n' ' ')"
  return 1
}
# A certificate authority made on the spot with a certificate for the relay, and one that nobody trusts.
certificates() (
  mkdir -p "$TLS" && cd "$TLS"
  key() { openssl ecparam -name prime256v1 -genkey -noout -out "$1"; }
  key ca-key.pem; key key.pem; key other-key.pem
  printf '[req]\ndistinguished_name=n\n[n]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n' > openssl.cnf
  printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$RELAY_HOST" > leaf.cnf
  openssl req -x509 -new -config openssl.cnf -extensions ca -key ca-key.pem -sha256 -days 7 -subj '/CN=Deft phone tests' -out ca.pem
  openssl req -new -config openssl.cnf -key key.pem -subj "/CN=$RELAY_HOST" -out relay.csr
  openssl x509 -req -in relay.csr -CA ca.pem -CAkey ca-key.pem -set_serial 2 -sha256 -days 7 -extfile leaf.cnf -out cert.pem
  openssl req -x509 -new -config openssl.cnf -extensions ca -key other-key.pem -sha256 -days 7 -subj '/CN=localhost' -out other-cert.pem
)
network() {
  if [ "$(uname)" = Darwin ]; then
    sudo ifconfig lo0 alias "$RELAY_ADDRESS" 255.255.255.255
  else
    sudo ip address replace "$RELAY_ADDRESS/32" dev lo
    sudo sysctl -q -w net.ipv4.ip_unprivileged_port_start=443
  fi
  grep -q " $RELAY_HOST\$" /etc/hosts || echo "$RELAY_ADDRESS $RELAY_HOST" | sudo tee -a /etc/hosts > /dev/null
  if [ "$(uname)" = Darwin ]; then
    # Node reads the file, but the simulator asks the system's name service, which keeps what it knew before.
    sudo dscacheutil -flushcache
    sudo killall -HUP mDNSResponder
    dscacheutil -q host -a name "$RELAY_HOST"
  fi
  certificates > "$LOGS/certificates.log" 2>&1 || { cat "$LOGS/certificates.log"; return 1; }
}
# The way a message takes: name, address, port 443, and a certificate that is trusted only when the authority is.
check_relay() {
  local answer; answer=$(node -e '
    fetch(`https://${process.env.RELAY_HOST}/health`).then((reply) => reply.text())
      .then((text) => console.log(text), (error) => { console.log(String(error), String(error.cause)); process.exitCode = 1; })' 2>&1) \
    || { echo "::error title=relay::https://$RELAY_HOST: $answer; $(tail -c 600 "$LOGS/helper.log" | tr '\n' ' ')"; return 1; }
  echo "The relay at https://$RELAY_HOST answers $answer"
}
start_api() {
  (cd apps/api && exec nohup node --import tsx src/server.ts > "$LOGS/api.log" 2>&1 & echo $! > "$LOGS/api.pid")
  wait_for http://localhost:4011/health api.log
}

case "${1:?prepare, network, start or sent}" in
  sent) # What Deft decided for each notification, in order.
    psql "$DATABASE_URL" -At -F ' | ' -c "select to_char(d.created_at, 'HH24:MI:SS'), d.status, i.title, i.body, coalesce(d.last_error, ''), i.state, i.version,
      (select string_agg(to_char(e.created_at, 'HH24:MI:SS') || ' ' || e.event_type, ', ' order by e.created_at) from attention_events e where e.attention_item_id = i.id),
      (select n.metadata->>'shown_in_app_at' from notifications n where n.id = i.metadata->>'legacy_notification_id')
      from attention_deliveries d join attention_items i on i.id = d.attention_item_id order by d.created_at"
    echo "What the pages changed on the server:"; grep -F '[page]' "$LOGS/helper.log" | grep -v socket.io | tail -40
    ;;
  prepare)
    pnpm db:push-full
    start_api
    answer=$(curl -fsS http://localhost:4011/api/auth/signup -H 'content-type: application/json' \
      -d '{"name":"Robin Example","email":"robin@example.org","password":"made-up-pass-1","org_name":"Example Bakery"}')
    token=$(node -e 'const a=JSON.parse(process.argv[1]);process.stdout.write(a.access_token??a.accessToken??a.token)' "$answer")
    curl -fsS -X PATCH http://localhost:4011/api/auth/onboarding -H "authorization: Bearer $token" \
      -H 'content-type: application/json' -d '{"profile_set":true,"completed":true}' > /dev/null
    invite=$(curl -fsS http://localhost:4011/api/members/invite -H "authorization: Bearer $token" \
      -H 'content-type: application/json' -d '{"email":"sam@example.org","role":"member"}')
    curl -fsS http://localhost:4011/api/invites/accept -H 'content-type: application/json' > /dev/null \
      -d "$(node -e 'const { invite_url } = JSON.parse(process.argv[1]); const { name, password } = JSON.parse(process.env.TEST_COLLEAGUE);
        process.stdout.write(JSON.stringify({ token: new URLSearchParams(new URL(invite_url).hash.slice(1)).get("token"), name, password }))' "$invite")"
    kill "$(cat "$LOGS/api.pid")" || true
    ;;
  network)
    network
    ;;
  start)
    [ -e "$TLS/cert.pem" ] || { echo "::error title=stack::run stack.sh network first"; exit 1; }
    export NODE_EXTRA_CA_CERTS="$TLS/ca.pem"
    # Deft with notifications, as an operator turns them on.
    read -r VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY < <(cd apps/api && node -e 'const { publicKey, privateKey } = require("web-push").generateVAPIDKeys(); console.log(publicKey, privateKey)')
    export VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT=mailto:robin@example.org PUSH_MESSAGE_PREVIEWS_ENABLED=true
    start_api
    (cd apps/web && nohup node node_modules/next/dist/bin/next start --port "$WEB_PORT" > "$LOGS/web.log" 2>&1 &)
    wait_for http://localhost:4009/login web.log
    (nohup node mobile/testing/helper.mjs > "$LOGS/helper.log" 2>&1 &)
    wait_for http://localhost:4010/health helper.log
    check_relay
    ;;
esac
