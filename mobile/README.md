# Deft for iPhone and Android

Two small native apps around the web app of one Deft server. [CONTRACT.md](CONTRACT.md) says how the apps, the web app and the push relay fit together.

| Folder | What it is |
|---|---|
| `ios` | Swift, iOS 16 and later, WKWebView, no packages |
| `android` | Kotlin, Android 8 and later, WebView, AndroidX and Firebase Messaging only |
| `testing` | Cases both apps share (`vectors.json`), and a real Deft with a stand-in relay for the UI tests |

This is the first round: signing in and notifications.

## Build

**iPhone**, on a Mac with Xcode 26 and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (the project file is made from `project.yml`, not kept):

```sh
cd mobile/ios
xcodegen generate
open Deft.xcodeproj
```

**Android**, with JDK 17 or later and the Android SDK:

```sh
cd mobile/android
./gradlew :app:assembleDebug        # app/build/outputs/apk/debug
./gradlew :app:testDebugUnitTest
```

Both build without any account. A debug build also accepts `http://localhost` and `http://10.0.2.2`; a release accepts only `https://`.

## Settings of a real phone build

Without the push settings the app works, and `push.enable` answers `PUSH_UNAVAILABLE`. None of these values belongs in this repository.

| What | iPhone: `ios/Config/Local.xcconfig` | Android: environment, or `-P…` |
|---|---|---|
| Relay address | `DEFT_PUSH_RELAY` (written `https:/$()/relay.example.org`) | `DEFT_PUSH_RELAY` or `deftPushRelay` |
| Firebase app | not used | `DEFT_FIREBASE_APP_ID`, `DEFT_FIREBASE_API_KEY`, `DEFT_FIREBASE_PROJECT_ID`, `DEFT_FIREBASE_SENDER_ID` |
| Signing | `DEVELOPMENT_TEAM` | a signing config; the release APK is unsigned |
| Version | `MARKETING_VERSION`, `CURRENT_PROJECT_VERSION` | `DEFT_VERSION_NAME`, `DEFT_VERSION_CODE` |

In the Apple developer account, `ing.deft.app` needs Push Notifications and Keychain Sharing, and `ing.deft.app.notifications` needs Keychain Sharing, with the group `ing.deft.app.shared`. A debug build registers for Apple's sandbox, a release for production.

`DEFT_TEST_DEVICE_TOKEN` replaces Apple's or Google's token in a debug build, for the UI tests. A release never reads it.

## Who can reach what

- **The bridge** is given only to the page itself, on exactly the saved origin. On Android the web view enforces the origin and the native side checks origin and frame on each call. On iOS WebKit shows the message handler to every frame, so the native side checks what WebKit reports about the sender on each call.
- **Navigation**: only the saved origin loads in the app. Other web addresses, `mailto:` and `tel:` go to the phone; everything else (`javascript:`, `file:`, `data:`, `intent:`, an address with a user name in it) goes nowhere.
- **The private key** is in the Keychain (this phone only, shared with the notification extension) or encrypted with an Android Keystore key. No bridge method returns it.
- **A notification** opens a page of the saved server or the inbox. On Android the screen that opens it is not exported, so another app cannot ask for a page.
- Choosing another address first ends the page, then removes cookies, storage, keys and shown notifications.

## Tests

`.github/workflows/phone-apps.yml` runs everything: unit tests on both platforms, then a journey through the app in the iOS simulator and an Android emulator against a real Deft (API, web app, Postgres). Pictures of each step and one video per platform are kept as artifacts for 14 days.

The web app does not call `window.deftApp` yet, so `testing/page-shim.js` plays its part in the tests. Notifications are encrypted with the library the server uses, and delivered with `simctl push` (iPhone) or a broadcast only `adb` may send (Android, debug builds only). The simulator does not start the notification extension for `simctl push`, so in the UI tests' build the app does the extension's reading itself, with the same function; the extension's own class runs in the unit tests.

## Not done

- Nothing has run on a real phone, or through Apple's, Google's or the real relay's service. The iPhone's notification extension has not yet been started by the system itself.
- The camera, the microphone and choosing a file are built but have no test.
- Saving files: a download goes to the phone's browser, which is not signed in to Deft. A `blob:` download does nothing.
- Pages that finish on another site, such as connecting an outside account, continue in the browser and do not come back.
- A call ends or goes silent when the app is in the background; there is no call notification.
- On iPhone, after signing out, a notification still on its way can appear with the general text "Open Deft to review." iOS gives an app no way to withhold it.
- No links from other apps into this one, no share sheet, no tablet layout, English only.
- Store listings, signing and release builds in CI.
