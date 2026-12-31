#!/bin/sh
set -eu

api_pid=''
web_pid=''
sleep_pid=''

stop_children() {
  for child_pid in "$api_pid" "$web_pid" "$sleep_pid"; do
    if [ -n "$child_pid" ]; then
      kill -TERM "$child_pid" 2>/dev/null || true
    fi
  done

  if [ -n "$api_pid" ]; then wait "$api_pid" 2>/dev/null || true; fi

  # The API has stored everything by now. The web server stores nothing, but waits as long as a proxy or a browser keeps a
  # connection to it: longer than the 10 seconds a container gets to stop. So it gets two seconds more.
  if [ -n "$web_pid" ]; then
    (sleep 2; kill -KILL "$web_pid") >/dev/null 2>&1 &
    limit_pid=$!
    wait "$web_pid" 2>/dev/null || true
    kill -TERM "$limit_pid" 2>/dev/null || true
  fi

  if [ -n "$sleep_pid" ]; then wait "$sleep_pid" 2>/dev/null || true; fi
}

shutdown() {
  trap - TERM INT
  stop_children
  exit 0
}

trap shutdown TERM INT

# Give node the uploads that belong to another user, such as the files of a
# release that ran as root. Fails when the servers would lose something as node:
# the container may not change user, or node cannot write to a folder root can.
hand_over_to_node() {
  su node -c true || return 1
  if [ -n "${DEFT_APP_CONNECTION_HTTP_CONFIG:-}" ] && [ -r "$DEFT_APP_CONNECTION_HTTP_CONFIG" ]; then
    su node -c 'test -r "$DEFT_APP_CONNECTION_HTTP_CONFIG"' 2>/dev/null || return 1
  fi
  for uploads in /app/uploads/ /app/apps/api/uploads/; do
    [ -w "$uploads" ] || continue
    find "$uploads" ! -user node -exec chown -h node {} + 2>/dev/null || true
    # Pass the terminator to find, and distinguish a failed scan from an empty result.
    blocked=$(su node -c "find '$uploads' -type d ! -exec test -w {} ';' -print" 2>/dev/null) || return 1
    [ -z "$blocked" ] || return 1
  done
}

# The container starts as root, prepares its files, then starts this script again
# as the unprivileged node user, so both servers run without root.
if [ "${1:-}" != servers ]; then
  node /app/scripts/inject-public-env.mjs
  if [ "$(id -u)" = 0 ]; then
    if hand_over_to_node; then
      exec su node "$0" servers
    fi
    echo 'Deft is running as root: it could not switch to the node user, read the configured connection file, or write to every uploads folder as node. See "The user Deft runs as" in docs/self-hosting.md.' >&2
  fi
fi

# The image holds the API built into one file. Without that file the API starts from its
# sources, which the image also holds compiled; the first import finds them for tsx.
(cd /app/apps/api
NODE_OPTIONS="--max-old-space-size=${DEFT_API_HEAP_MB:-640}${NODE_OPTIONS:+ $NODE_OPTIONS}"
export NODE_OPTIONS
if [ -f dist/server/server.mjs ]; then exec node dist/server/server.mjs; fi
exec node --import /app/scripts/use-api-compile-cache.mjs --import tsx src/server.ts) &
api_pid=$!

# Keep idle connections open longer than a reverse proxy's (Caddy: 120 s), as the API does.
(cd /app/apps/web
NODE_OPTIONS="--max-old-space-size=${DEFT_WEB_HEAP_MB:-256}${NODE_OPTIONS:+ $NODE_OPTIONS}"
export NODE_OPTIONS
exec node node_modules/next/dist/bin/next start -p 3000 --keepAliveTimeout 125000) &
web_pid=$!

while :; do
  if ! kill -0 "$api_pid" 2>/dev/null; then
    if wait "$api_pid"; then child_status=0; else child_status=$?; fi
    api_pid=''
    break
  fi
  if ! kill -0 "$web_pid" 2>/dev/null; then
    if wait "$web_pid"; then child_status=0; else child_status=$?; fi
    web_pid=''
    break
  fi
  # Waiting for a background sleep lets TERM and INT run their trap at once.
  sleep 1 &
  sleep_pid=$!
  wait "$sleep_pid" || true
  sleep_pid=''
done

stop_children
exit "$child_status"
