#!/usr/bin/env bash
# Starts the API (its workers run inside it) and waits for /health. The log stays on the runner and is never uploaded.
set -euo pipefail
mkdir -p "$RUNNER_TEMP/ai-assistants-logs"
pnpm --filter @deft/api exec tsx src/server.ts > "$RUNNER_TEMP/ai-assistants-logs/api.log" 2>&1 &
for attempt in $(seq 1 120); do
  if curl -fsS "http://localhost:${API_PORT}/health" >/dev/null 2>&1; then echo "API up after ${attempt}s"; exit 0; fi
  sleep 1
done
echo "The API did not come up. Its last lines:"; tail -n 40 "$RUNNER_TEMP/ai-assistants-logs/api.log" | cut -c1-400; exit 1
