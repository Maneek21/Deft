#!/usr/bin/env bash
# Runs the Android UI tests on the emulator that is already up. Usage: android-ui.sh <app.apk> <uitest.apk> <results>
set -uo pipefail
APP="$1"; TESTS="$2"; OUT="$3"
cd "$(dirname "$0")/../.."
mkdir -p "$OUT/screens"
# What is still running after the tests keeps the emulator step waiting until the job's time is up.
trap 'pkill -f mobile/testing/helper.mjs; pkill -f src/server.ts; pkill -f "next.*start"; pkill netsimd; true' EXIT
command -v ffmpeg > /dev/null || sudo apt-get install -y -qq ffmpeg > /dev/null 2>&1 || true
adb reverse tcp:4010 tcp:4010
adb reverse tcp:4020 tcp:4020
adb install -r -t "$APP" && adb install -r -t "$TESTS" || exit 1
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell dumpsys webviewupdate | grep -m1 "Current WebView" || true
adb logcat -c || true
# The phone stops a recording after 3 minutes, so it is made in pieces and joined.
( n=0; while [ ! -e "$OUT/stop" ]; do n=$((n+1)); adb shell screenrecord --size 540x1200 --bit-rate 1500000 --time-limit 170 "/sdcard/part-$(printf %02d $n).mp4"; done ) >/dev/null 2>&1 &
recorder=$!
DELIVER=android mobile/testing/stack.sh start || exit 1
timeout 900 adb shell am instrument -w -r ing.deft.uitest/androidx.test.runner.AndroidJUnitRunner > "$OUT/instrument.txt"
touch "$OUT/stop"
adb shell pkill -INT screenrecord; sleep 3; kill "$recorder" 2>/dev/null; wait "$recorder" 2>/dev/null
adb pull /sdcard/Android/data/ing.deft.uitest/files/. "$OUT/screens" >/dev/null
adb logcat -d -v time > "$OUT/logcat.txt"
for part in $(adb shell 'ls /sdcard/part-*.mp4' | tr -d '\r'); do adb pull "$part" "$OUT/" >/dev/null; done
(cd "$OUT" && ls part-*.mp4 2>/dev/null | sed "s/.*/file '&'/" > parts.txt && ffmpeg -v error -y -f concat -safe 0 -i parts.txt -c copy android.mp4 && rm -f part-*.mp4 parts.txt stop) || true
cp -r "${LOGS:-/tmp/deft-phone-logs}" "$OUT/server-logs" 2>/dev/null || true
python3 mobile/testing/android-results.py "$OUT/instrument.txt"
