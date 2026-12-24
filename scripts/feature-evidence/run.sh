#!/usr/bin/env bash
# Builds the commit under test, prepares the database and runs stories.
#   run.sh [--commit <ref>] [--archive <file>] [--out <folder>] [story ...]
# Without --commit it is the newest commit before the evidence branch's own ones. Without names, every story runs.
# Needs Postgres with pgvector on this machine (postgres://postgres:postgres@localhost:5432, or FEATURE_EVIDENCE_POSTGRES).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=${FEATURE_EVIDENCE_WORK:-${RUNNER_TEMP:-/tmp}/feature-evidence-work}
commit='' archive='' out=$work/pack
while [[ ${1:-} == --* ]]; do
  case $1 in
    --commit) commit=$2 ;;
    --archive) archive=$(realpath -m "$2") ;;
    --out) out=$(realpath -m "$2") ;;
    *) echo "Unknown option: $1"; exit 2 ;;
  esac
  shift 2
done
if [ -n "$commit" ]; then commit=$(git -C "$here" rev-parse --verify "$commit^{commit}"); else commit=$(node "$here/plan.mjs" commit); fi
# A timezone in which it is about ten in the morning, so the day does not change during a run.
TZ=${FEATURE_EVIDENCE_ZONE:-$(bash "$here/zone.sh")}
export TZ
bash "$here/build.sh" "$commit" "$work/app" "$archive"
mkdir -p "$out"
status=0
node "$here/run-stories.mjs" --app "$work/app" --out "$out" --stories "$*" || status=$?
echo "Written to $out"
exit "$status"
