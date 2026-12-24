#!/usr/bin/env bash
# Runs the Android UI tests on the emulator that is already up. Usage: android-ui.sh <app.apk> <uitest.apk> <results>
set -uo pipefail
APP="$1"; TESTS="$2"; OUT="$3"
cd "$(dirname "$0")/../.."
mkdir -p "$OUT/screens"
command -v ffmpeg > /dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg; } > "$OUT/apt.log" 2>&1 || tail -3 "$OUT/apt.log"
adb reverse tcp:4010 tcp:4010
adb reverse tcp:4020 tcp:4020
adb install -r -t "$APP" && adb install -r -t "$TESTS" || exit 1
adb shell settings put secure show_ime_with_hard_keyboard 1
# On a phone that has only just started, "isn't responding" about some system app can lie over everything.
adb shell settings put global hide_error_dialogs 1
for _ in $(seq 1 30); do adb shell dumpsys window | grep mCurrentFocus | grep -qi launcher && break; sleep 2; done
adb shell dumpsys window | grep mCurrentFocus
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
echo "What the phone says about the app:"
grep -E "ANR in|FATAL EXCEPTION|Displayed ing.deft.app|Process ing.deft.app.*(died|killed)|isn.t responding" "$OUT/logcat.txt" | cut -c1-200 | head -20
for part in $(adb shell 'ls /sdcard/part-*.mp4' | tr -d '\r'); do adb pull "$part" "$OUT/" >/dev/null; done
(cd "$OUT" && ls part-*.mp4 2>/dev/null | sed "s/.*/file '&'/" > parts.txt && ffmpeg -v error -y -f concat -safe 0 -i parts.txt -c copy android.mp4 && rm -f part-*.mp4 parts.txt stop) || true
cp -r "${LOGS:-/tmp/deft-phone-logs}" "$OUT/server-logs" 2>/dev/null || true
python3 mobile/testing/android-results.py "$OUT/instrument.txt"
