# Deft for iPhone and Android

Two small native apps around the web app of one Deft server. [CONTRACT.md](CONTRACT.md) says how the apps, the web app and the push relay fit together.

| Folder | What it is |
|---|---|
| `ios` | Swift, iOS 16 and later, WKWebView, no packages |
| `android` | Kotlin, Android 8 and later, WebView, AndroidX and Firebase Messaging only |
| `testing` | Cases both apps share (`vectors.json`), and a real Deft with a real push relay for the UI tests |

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

In the Apple developer account, `ing.deft.app` needs Push Notifications and Keychain Sharing, and `ing.deft.app.notifications` needs Keychain Sharing, with the group `ing.deft.app.shared` and no other: it is the default for both, so the code names none. A debug build registers for Apple's sandbox, a release for production.

`DEFT_TEST_DEVICE_TOKEN` replaces Apple's or Google's token in a debug build, for the UI tests. A release never reads it.

## Who can reach what

- **The bridge** is given only to the page itself, on exactly the saved origin. On Android the web view enforces the origin and the native side checks origin and frame on each call. On iOS WebKit shows the message handler to every frame, so the native side checks what WebKit reports about the sender on each call.
- **Navigation**: only the saved origin loads in the app. Other web addresses, `mailto:` and `tel:` go to the phone; everything else (`javascript:`, `file:`, `data:`, `intent:`, an address with a user name in it) goes nowhere. On iPhone a frame in the page may only open an `https` link, in the browser, and only when a person tapped it.
- **Files** on iPhone: a download, or a file opened in a new window, is saved in a temporary folder, shown with Quick Look, which can share and save it, and deleted when that is closed.
- **Files** on Android: a file the page made is copied into the app's own cache, at most 200 MB. A download is then written to the place the person chooses, and the copy deleted; a file to look at is lent to the app the person chooses, for reading only, and deleted when it is a day old. A file of the server is handed to the phone's browser.
- **Printing**: `window.print()` opens the phone's print panel for the page, never for a frame in it.
- **Pictures and the camera** on Android: where a page asks for a picture, the person takes a photo or chooses a file. Only taking one asks for the camera. The photo stays in the app's cache until it is a day old, and is offered again if Android ended the app behind the camera. Another app can never name one of this app's own files as its answer. On iPhone all this is WebKit's own. In a call, the camera and microphone go to the page itself, never to a frame, once the person has agreed.
- **The private key** is in the Keychain (this phone only, shared with the notification extension) or encrypted with an Android Keystore key. No bridge method returns it.
- **A notification** opens a page of the saved server or the inbox. On iPhone the page's address must come out of the encrypted message. On Android the screen that opens it is not exported, so another app cannot ask for a page.
- Choosing another address first ends the page, then removes cookies, storage, keys and shown notifications.

## Tests

`.github/workflows/phone-apps.yml` runs everything: the relay's tests, unit tests on both platforms, then a journey through the app in the iOS simulator and an Android emulator against a real Deft (API, web app, Postgres) and the real relay, each twice on a phone of its own. Pictures of each step and one video per phone are kept as artifacts for 14 days; the jobs also print small copies of the pictures in their logs.

Notifications go the whole way. The person turns them on in the web app's own card, the app registers at the relay, a colleague writes, the Deft server sends, and the relay passes it on. Only Apple and Google are played by `testing/push.mjs`: what the relay sends them goes unchanged to `simctl push` (iPhone) or into a broadcast only `adb` may send (Android, debug builds only).

Deft sends only to `https` on port 443 at a public address, also here. So `testing/stack.sh network` gives the machine a made-up host name in `/etc/hosts`, an address outside the private ranges on its loopback interface, and a certificate made on the spot. It changes the machine, so run it only on one made for tests.

`testing/page-shim.js` tells the tests what the page sees, and has buttons for what no page of an empty workspace offers. The simulator does not start the notification extension for `simctl push`, so in the UI tests' build the app does the extension's reading itself, with the same function, while it is in front; the extension's own class runs in the unit tests.

What no test here shows: Apple's and Google's own delivery, their real device tokens, and a real phone.
