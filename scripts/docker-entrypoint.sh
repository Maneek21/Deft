#!/bin/sh
set -eu

api_pid=''
web_pid=''

stop_children() {
  for child_pid in "$api_pid" "$web_pid"; do
    if [ -n "$child_pid" ]; then
      kill -TERM "$child_pid" 2>/dev/null || true
    fi
  done

  for child_pid in "$api_pid" "$web_pid"; do
    if [ -n "$child_pid" ]; then
      wait "$child_pid" 2>/dev/null || true
    fi
  done
}

shutdown() {
  trap - TERM INT
  stop_children
  exit 0
}

trap shutdown TERM INT

# True when the servers can run as node without losing anything root could do:
# the container may change user, and node can write where root can.
node_can_run() {
  su node -c true || return 1
  for uploads in /app/uploads/ /app/apps/api/uploads/; do
    if [ -w "$uploads" ] && ! su node -c 'test -w "$0"' "$uploads"; then return 1; fi
  done
}

# The container starts as root, prepares its files, then starts this script again
# as the unprivileged node user, so both servers run without root.
if [ "${1:-}" != servers ]; then
  node /app/scripts/inject-public-env.mjs
  if [ "$(id -u)" = 0 ]; then
    # Files written by a release that ran as root still belong to root.
    for uploads in /app/uploads/ /app/apps/api/uploads/; do
      if [ -w "$uploads" ]; then find "$uploads" ! -user node -exec chown -h node {} + || true; fi
    done
    if node_can_run; then
      exec su node "$0" servers
    fi
    echo 'Deft is running as root: it could not switch to the node user, or node cannot write to the uploads folder. See "The user Deft runs as" in docs/self-hosting.md.' >&2
  fi
fi

(cd /app/apps/api && exec node --import tsx src/server.ts) &
api_pid=$!

# Keep idle connections open longer than a reverse proxy's (Caddy: 120 s), as the API does.
(cd /app/apps/web && exec node node_modules/next/dist/bin/next start -p 3000 --keepAliveTimeout 125000) &
web_pid=$!

while :; do
  if ! kill -0 "$api_pid" 2>/dev/null; then
    if wait "$api_pid"; then child_status=0; else child_status=$?; fi
    break
  fi
  if ! kill -0 "$web_pid" 2>/dev/null; then
    if wait "$web_pid"; then child_status=0; else child_status=$?; fi
    break
  fi
  sleep 0.1
done

stop_children
exit "$child_status"
