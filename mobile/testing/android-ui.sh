#!/usr/bin/env bash
# Runs the Android UI tests on the emulator that is already up. Usage: android-ui.sh <app.apk> <uitest.apk> <results>
set -uo pipefail
APP="$1"; TESTS="$2"; OUT="$3"
cd "$(dirname "$0")/../.."
mkdir -p "$OUT/screens"
command -v ffmpeg > /dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg; } > "$OUT/apt.log" 2>&1 || tail -3 "$OUT/apt.log"
# The relay's made-up name leads the phone to this machine, and the phone trusts the authority made for it.
export RELAY_HOST=push.deft-phone.test TLS="${RUNNER_TEMP:-/tmp}/deft-phone-tls"
mobile/testing/stack.sh network || exit 1
adb root > /dev/null; sleep 3; adb wait-for-device
for port in 4010 4020 443 4443; do adb reverse "tcp:$port" "tcp:$port" > /dev/null || { echo "::error title=emulator::port $port does not lead here"; exit 1; }; done
adb push "$TLS/ca.pem" /data/local/tmp/ca.pem > /dev/null
adb shell "set -e
  own=/data/misc/user/0/cacerts-added; name=\$own/$(openssl x509 -subject_hash_old -noout -in "$TLS/ca.pem").0
  mkdir -p \$own; cp /data/local/tmp/ca.pem \$name; chmod 755 \$own; chmod 644 \$name; chown -R system:system \$own; restorecon -R \$own
  cp /system/etc/hosts /data/local/tmp/hosts; echo '127.0.0.1 $RELAY_HOST' >> /data/local/tmp/hosts
  chmod 644 /data/local/tmp/hosts; chcon u:object_r:system_file:s0 /data/local/tmp/hosts
  mount --bind /data/local/tmp/hosts /system/etc/hosts" || { echo "::error title=emulator::the relay's name or certificate could not be set"; exit 1; }
adb shell ping -c 1 -W 2 "$RELAY_HOST" | head -1
adb install -r -t "$APP" && adb install -r -t "$TESTS" || exit 1
adb shell settings put secure show_ime_with_hard_keyboard 1
# On a phone that has only just started, "isn't responding" about some system app can lie over everything.
adb shell settings put global hide_error_dialogs 1
# "Booted" comes long before the phone can start an app. Ready is: its start screen in front and mostly idle, five times in a row.
front() { adb shell dumpsys window 2> /dev/null | grep -m1 mCurrentFocus=Window | tr -d '\r'; }
idle() { # Percent of the last two seconds in which the phone's processors had nothing to do.
  adb shell 'head -1 /proc/stat; sleep 2; head -1 /proc/stat' 2> /dev/null | tr -d '\r' \
    | awk '{ all = 0; for (i = 2; i <= 9; i++) all += $i; if (NR == 1) { a = all; b = $5 } else if (all > a) printf "%d", 100 * ($5 - b) / (all - a) }'
}
calm=0
for try in $(seq 1 120); do
  now=$(idle)
  if [[ "$(front)" == *[Ll]auncher* && "${now:-0}" -ge 60 ]]; then calm=$((calm+1)); else calm=0; fi
  [ "$calm" -ge 5 ] && break
  [ $((try % 10)) = 0 ] && { echo "not ready yet: idle ${now:-?} %, in front: $(front)"; adb shell input keyevent KEYCODE_WAKEUP; adb shell wm dismiss-keyguard; adb shell input keyevent KEYCODE_HOME; }
done
[ "$calm" -ge 5 ] || { echo "::error title=emulator::it did not settle; in front: $(front)"; exit 1; }
echo "The phone is ready after $try looks: $(front)"
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell dumpsys webviewupdate | grep -m1 "Current WebView" || true
# The browser shows a page at once, without its own welcome.
adb shell am set-debug-app --persistent com.android.chrome
adb shell pm grant com.android.chrome android.permission.POST_NOTIFICATIONS
adb shell 'echo "chrome --disable-fre --no-default-browser-check --no-first-run" > /data/local/tmp/chrome-command-line'
# The app's first start prepares the web view for every later one.
for _ in 1 2 3; do
  adb shell am start -W -n ing.deft.app/.MainActivity > "$OUT/first-start.txt"
  grep -q "Status: ok" "$OUT/first-start.txt" && break
  sleep 5
done
grep -E "Status|TotalTime" "$OUT/first-start.txt"
adb shell input keyevent KEYCODE_HOME
adb logcat -c || true
# The phone stops a recording after 3 minutes, so it is made in pieces and joined.
( n=0; while [ ! -e "$OUT/stop" ]; do n=$((n+1)); adb shell screenrecord --size 540x1200 --bit-rate 1500000 --time-limit 170 "/sdcard/part-$(printf %02d $n).mp4"; done ) >/dev/null 2>&1 &
recorder=$!
DELIVER=android mobile/testing/stack.sh start || exit 1
timeout 1200 adb shell am instrument -w -r ing.deft.uitest/androidx.test.runner.AndroidJUnitRunner > "$OUT/instrument.txt"
touch "$OUT/stop"
echo "What Deft decided for each notification:"; mobile/testing/stack.sh sent
adb shell pkill -INT screenrecord; sleep 3; kill "$recorder" 2>/dev/null; wait "$recorder" 2>/dev/null
adb pull /sdcard/Android/data/ing.deft.uitest/files/. "$OUT/screens" >/dev/null
adb logcat -d -v time > "$OUT/logcat.txt"
echo "What the phone says about the app:"
grep -E "ANR in|FATAL EXCEPTION|Displayed ing.deft.app|Process ing.deft.app.*(died|killed)|isn.t responding" "$OUT/logcat.txt" | cut -c1-200 | head -20
for part in $(adb shell 'ls /sdcard/part-*.mp4' | tr -d '\r'); do adb pull "$part" "$OUT/" >/dev/null; done
(cd "$OUT" && ls part-*.mp4 2>/dev/null | sed "s/.*/file '&'/" > parts.txt && ffmpeg -v error -y -f concat -safe 0 -i parts.txt -c copy android.mp4 && rm -f part-*.mp4 parts.txt stop) || true
echo "The video: $(ffprobe -v error -show_entries format=duration,size -of csv=p=0 "$OUT/android.mp4" 2>&1) (seconds, bytes)"
cp -r "${LOGS:-/tmp/deft-phone-logs}" "$OUT/server-logs" 2>/dev/null || true
# Small copies of the pictures in the log, for whoever can read the log but not the artifact: grep PICTURE, base64 -d.
echo "::group::Pictures"
for picture in "$OUT"/screens/*.png; do
  ffmpeg -v error -y -i "$picture" -vf "scale='if(gt(iw,ih),800,400)':-2" -q:v 60 "$OUT/small.webp" < /dev/null || continue
  base64 -w 3000 "$OUT/small.webp" | sed "s/^/PICTURE $(basename "$picture" .png) /"
done
rm -f "$OUT/small.webp"
echo "::endgroup::"
python3 mobile/testing/android-results.py "$OUT/instrument.txt"
