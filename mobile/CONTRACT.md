# Deft phone apps: how the parts fit

Three parts share this contract. Change it only together with every part that uses it.

| Part | Folder |
|---|---|
| iPhone app (Swift, WKWebView) | `mobile/ios` |
| Android app (Kotlin, WebView) | `mobile/android` |
| Push relay (Node, TypeScript) | `mobile/push-relay` |

`mobile/` is not part of the pnpm workspace. Each part has its own lockfile, and the server image does not change because of it.

## The app

The app shows the web app of one Deft server, whose address the person types on a native first screen. It is not tied to one server: `https://` addresses only (plain `http://` only in debug builds, for `localhost` and `10.0.2.2`). The session lives in the web view's own storage, as in a browser. Links to any other origin open in the phone's browser.

Application id on both platforms: `ing.deft.app`.

## The bridge: `window.deftApp`

Added at document start, in the main frame only, and only on the exact origin of the saved server. Never in frames, never on another origin; the native side checks the origin again on every call.

```ts
interface DeftApp {
  version: 1;
  platform: 'ios' | 'android';
  call(method: string, params?: object): Promise<unknown>; // rejects with { code, message }
}
```

| Method | Params | Result |
|---|---|---|
| `push.state` | none | `{ permission: 'granted' \| 'denied' \| 'prompt', subscription: Subscription \| null }` |
| `push.enable` | `{ applicationServerKey: string }` (base64url, as `/api/push/status` gives it) | `{ subscription: Subscription }`; asks for permission first |
| `push.disable` | none | `{}`; forgets the keys and the device token, removes shown notifications and whatever else is kept for the session |

`Subscription` is what a browser's `PushSubscription.toJSON()` gives: `{ endpoint, keys: { p256dh, auth } }`, base64url without padding. The page sends it to the existing `POST /api/push/subscribe`, with `replaces`: the endpoints this phone had under other accounts and that may still be on the server. The server deletes those, because a phone has one device token for everybody who uses it. An endpoint is the proof that it was this phone's: only the phone and the server know it, and no answer of the server gives it, not even to its own account. A hash is refused, and so is anything but one phone subscription in the place of another: a browser keeps its endpoint when the account in it changes. Error codes: `PERMISSION_DENIED`, `PUSH_UNAVAILABLE`, `RELAY_FAILED`, `UNKNOWN_METHOD`, `BAD_PARAMS`.

The app dispatches `deft-app:push-changed` on `window` when the device token changed. `push.state` then gives `subscription: null`, and the page calls `push.enable` for a new one and saves it, if this account had turned notifications on here.

Signing out: the page calls `push.disable` at once, then deletes this device with `DELETE /api/push/:id`, where the SHA-256 hash (hex) of the endpoint can stand for the id; a device that could not be deleted is deleted when its person signs in here again, or when somebody else turns notifications on here. Notifications stay off until somebody turns them on.

`GET /api/push/status` names the account's endpoints by their hashes: in `devices` those that work, in `expired` those whose device token has ended (`410` below). The server keeps an expired one until the phone replaces it.

Removed on another device: at its next start, or at the next sign-in of its person, the page sees that the hash of its endpoint is in neither list, forgets the subscription and calls `push.disable`. Notifications stay off here too. When it is in `expired`, the page calls `push.enable`. The app then asks the phone for its device token again: with a new one it makes a new subscription, which the page saves; with the same one it answers with the subscription it has. The page saves that one too: the server had given it up, perhaps only for a fault of the relay.

"Sign out everywhere else" (`POST /api/auth/sign-ins/end-others`) deletes every device of the account but the one whose hash the page sends. In the app that is the hash of this phone's endpoint, and nothing is sent when it is not certain: then all devices stay.

A renewal, which is every save that no person asked for with Enable, also sends `renews`: the hash of the endpoint this phone had. The server then changes that row in one step. If it is gone, somebody has removed the phone meanwhile: the server saves nothing and answers `409` with the code `DEVICE_REMOVED`, and the page does the same as above.

An answer to `POST /api/push/subscribe` can be lost after the server saved the device. So the page notes the endpoint before it asks, and at its next start or at a sign-out it either finds the device on the server or deletes it.

A session that ends without Sign out (refused by the server, or signed out in another tab): the page calls `push.disable` on its way to the sign-in page and waits for it for one second at most; it calls it again when it starts signed out. `push.disable` must therefore be safe to call at any time and more than once. The page remembers whose device it was: when the same account signs in again and `push.state` still says `granted`, the page calls `push.enable` and saves the new subscription, without asking the person.

Every `push.enable` after a `push.disable` makes new keys and a new endpoint.

## Files and printing

The page does these as in a browser, and calls nothing of the bridge for them. The app does the browser's part.

- **A file the page made**: a click on a link to a `blob:` address with `download`, or with `target="_blank"` to look at it. The link need not be in the document, and its address may be withdrawn right after the click. A file of the server is an ordinary link to it.
- **What the app does with it**: iPhone saves it in a temporary folder and shows it with Quick Look, from where the person shares or keeps it. Android asks where to save a download, and hands a file to look at to another app; a file of the server opens in the phone's browser, which has no session of the app. The page stays where it is.
- **`window.print()`** opens the phone's print panel for the page, with its `@media print` styles. It returns at once, unlike in a browser. The page hears `beforeprint` once before its pages are made and `afterprint` once when the panel is closed, so what is there only for printing has to stay until `afterprint`.
- **A frame has no `print()`** in the apps. To print something else than the page, put it into the page for the time of printing (`printInApp` in `apps/web/src/lib/app-experience-safe-document.ts`).

## Push

The Deft server keeps sending ordinary Web Push (RFC 8030, VAPID RFC 8292, `aes128gcm` RFC 8291). The endpoint is on the relay instead of a browser's push service.

1. The app makes a P-256 key pair and a 16-byte auth secret. The private key never leaves the phone.
2. `POST {relay}/v1/devices` with `{ platform: 'apns' | 'fcm', token, sandbox?: boolean, application_server_key }` answers `201 { endpoint }`.
3. The endpoint is `{relay}/v1/push/{sealed}`: the fields of step 2, sealed with a key only the relay has (AEAD, with a key id so keys can be rotated). The relay stores nothing about devices.
4. The server posts the encrypted message to the endpoint. The relay checks the VAPID token (ES256 signature, `aud` is the relay's origin, `exp` at most 24 hours ahead, key equal to the sealed `application_server_key`), then passes the body on unread.
5. The phone decrypts and shows it. The plain text is Deft's existing push payload: `{ title, body, tag, url }`. A tap opens `url` on the saved server, same origin only. A call also rings in an open page; there the page leaves the sound to this notification when the phone gets one.

To Apple: `{ aps: { alert: { title: 'Deft', body: 'Open Deft to review.' }, 'mutable-content': 1, sound: 'default' }, d: '<base64url body>' }`; a notification service extension replaces the text. If the phone has no keys (it was not unlocked since it started), the general text stays. If its keys do not fit, the message was for somebody who used the phone before: the general text stands in the list without a sound, because iOS lets an app drop a notification only with a special permission. To Google: a high-priority data message `{ d }`; the app shows the notification itself, and nothing when its keys do not fit.

Relay answers: `201` accepted; `400` malformed; `401`/`403` VAPID missing or wrong; `410` when Apple or Google says the device is gone (Deft then sends nothing more to it, and keeps it as `expired`); `413` over 2,800 bytes; `429` with `Retry-After`; `502`/`503` when Apple or Google fails, so Deft tries again. The relay never logs a token, an endpoint or a body.
