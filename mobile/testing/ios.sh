#!/usr/bin/env bash
# The iPhone app on a Mac with Xcode. Usage: ios.sh build|unit|release|ui <folder for everything it makes>
set -euo pipefail
STEP="$1"; OUT="$2"
cd "$(dirname "$0")/../.."
mkdir -p "$OUT/results"
RELAY="${TEST_RELAY:-https://push.deft-phone.test}"; TOKEN="${TEST_APPLE_TOKEN:-$(printf "ab12%.0s" {1..16})}"

# Runs xcodebuild, keeps its log and turns what went wrong into ::error lines.
build() {
  local log="$OUT/results/$1.log"; shift
  if ! xcodebuild "$@" > "$log" 2>&1; then
    grep -E "(error|fatal error): |^\*\* .* FAILED|Testing failed|xcodebuild: error" "$log" | sort -u | head -30 | while read -r line; do echo "::error title=xcodebuild::${line//$PWD\//}"; done
    tail -40 "$log"
    return 1
  fi
}
simulator() {
  local id
  id=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
phones = [d for runtime, devices in sorted(json.load(sys.stdin)["devices"].items()) if "iOS" in runtime for d in devices if d["name"].startswith("iPhone")]
print(phones[0]["udid"] if phones else "")')
  [ -n "$id" ] || { echo "::error title=simulator::there is no iPhone simulator" >&2; return 1; }
  echo "$id"
}
start_simulator() {
  # So that the keyboard on the screen is used, as on a phone.
  defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
  xcrun simctl boot "$1" 2>/dev/null || true
  xcrun simctl bootstatus "$1" -b > /dev/null
  xcrun simctl list devices booted | tail -2
}
# Counts, failures and pictures out of a result bundle.
report() {
  python3 mobile/testing/ios-results.py "$1" "$2" || return 1
}

case "$STEP" in
  build)
    command -v xcodegen > /dev/null || brew install --quiet xcodegen
    xcodebuild -version
    (cd mobile/ios && xcodegen generate --quiet)
    # Signed "to run locally": the simulator then honours the shared Keychain group.
    build build build-for-testing -project mobile/ios/Deft.xcodeproj -scheme Deft -destination 'generic/platform=iOS Simulator' \
      -derivedDataPath "$OUT/derived" CODE_SIGN_IDENTITY=- ARCHS=arm64 DEFT_PUSH_RELAY="$RELAY" DEFT_TEST_DEVICE_TOKEN="$TOKEN"
    grep -E "warning: " "$OUT/results/build.log" | grep "/mobile/ios/" | sort -u | head -20 || true
    rm -rf "$OUT/products"; cp -R "$OUT/derived/Build/Products" "$OUT/products"
    ;;
  unit)
    id=$(simulator); start_simulator "$id"
    status=0
    build unit test-without-building -xctestrun "$(ls "$OUT"/products/*.xctestrun)" -destination "id=$id" \
      -only-testing:DeftTests -resultBundlePath "$OUT/unit.xcresult" || status=1
    report "$OUT/unit.xcresult" "iPhone unit tests" || status=1
    exit $status
    ;;
  release)
    build release build -project mobile/ios/Deft.xcodeproj -scheme Deft -configuration Release -destination 'generic/platform=iOS' \
      -derivedDataPath "$OUT/derived" CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual AD_HOC_CODE_SIGNING_ALLOWED=YES
    app="$OUT/derived/Build/Products/Release-iphoneos/Deft.app"
    [ -d "$app/PlugIns/NotificationService.appex" ] && [ -f "$app/PrivacyInfo.xcprivacy" ] || { echo "::error title=Release::a part is missing"; exit 1; }
    if plutil -p "$app/Info.plist" | grep -E "NSAppTransportSecurity|$TOKEN|$RELAY|localhost"; then echo "::error title=Release::a test setting is in it"; exit 1; fi
    # Signed for nobody, to see the entitlements as Xcode makes them out of the settings.
    for part in "$app" "$app/PlugIns/NotificationService.appex"; do
      codesign -d --entitlements - --xml "$part" 2> /dev/null > "$OUT/entitlements.plist"
      python3 - "$OUT/entitlements.plist" "$part" <<'PY'
import plistlib, sys
found = plistlib.load(open(sys.argv[1], 'rb'))
app = sys.argv[2].endswith('.app')
print(sys.argv[2].rsplit('/', 1)[1], found)
# One group, so it is the default for the Keychain in both; a team's build puts its prefix before it. Only the app registers with Apple.
wanted = {'keychain-access-groups': ['ing.deft.app.shared'], 'aps-environment': 'production' if app else None}
for name, value in wanted.items():
    if found.get(name) != value:
        sys.exit(f'::error title=Release::{name} is {found.get(name)}, not {value}')
PY
    done
    if grep -rl DeftKeychainGroup "$app"; then echo "::error title=Release::the Keychain group is named in it"; exit 1; fi
    plutil -p "$app/Info.plist" | grep -E "Deft|Bundle(Identifier|ShortVersion)"
    ;;
  ui)
    export TLS="$OUT/tls"
    mobile/testing/stack.sh network
    id=$(simulator); start_simulator "$id"
    xcrun simctl keychain "$id" add-root-cert "$TLS/ca.pem"
    SIMULATOR="$id" DELIVER=ios mobile/testing/stack.sh start
    # The browser's first start takes a minute or more; the journey is not about that.
    xcrun simctl launch "$id" com.apple.mobilesafari > /dev/null; sleep 45
    xcrun simctl terminate "$id" com.apple.mobilesafari || true
    xcrun simctl io "$id" recordVideo --codec h264 --force "$OUT/results/ios.mp4" > /dev/null 2>&1 &
    recorder=$!
    status=0
    # Which test runs and how far it is, while it runs; and an end before the job's own, so there are always results.
    touch "$OUT/results/ui.log"
    tail -f "$OUT/results/ui.log" | grep --line-buffered -E "^Test Case|error: |notification not received|    t = .*(Tap|Type|Wait|Open|Activate|Launch|Terminate|idle|Swipe|Press)" | cut -c1-220 &
    # Its output goes nowhere: whatever holds a step's output open keeps the step from ending.
    (for _ in $(seq 360); do sleep 5; done; pkill -INT xcodebuild) > /dev/null 2>&1 < /dev/null &
    watchdog=$!
    trap 'kill "$watchdog" 2> /dev/null || true' EXIT
    build ui test-without-building -xctestrun "$(ls "$OUT"/products/*.xctestrun)" -destination "id=$id" \
      -only-testing:DeftUITests -test-timeouts-enabled YES -default-test-execution-time-allowance 300 -maximum-test-execution-time-allowance 600 -resultBundlePath "$OUT/ui.xcresult" || status=1
    kill "$watchdog" 2> /dev/null || true
    echo "What Deft decided for each notification:"; mobile/testing/stack.sh sent || true
    pkill -f "tail -f $OUT/results/ui.log" || true
    kill -INT "$recorder"; wait "$recorder" 2>/dev/null || true
    xcrun xcresulttool export attachments --path "$OUT/ui.xcresult" --output-path "$OUT/attachments" > /dev/null || true
    report "$OUT/ui.xcresult" "iPhone UI tests" || status=1
    python3 mobile/testing/ios-results.py --pictures "$OUT/attachments" "$OUT/results/screens" || true
    python3 mobile/testing/ios-results.py --print "$OUT/results/screens" || true
    echo "Lines the notification extension wrote to the simulator's log (0: the system never started it):" \
      "$(xcrun simctl spawn "$id" log show --last 25m --style compact --predicate 'process == "NotificationService"' 2>/dev/null | grep -c NotificationService || true)"
    cp -R "$LOGS" "$OUT/results/server-logs" || true
    exit $status
    ;;
esac
