#!/bin/sh
set -eu
# Wait for the host to confirm the quota before loading any application code.
if [ "$1" != quick ]; then
  printf '%s\n' '@bench {"waiting":true}'
  IFS= read -r signal
  [ "$signal" = ready ] || exit 55
fi
exec node --import tsx apps/api/test/headless-bench/run.mjs "$@"
