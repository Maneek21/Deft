# Deft push relay

The phone apps cannot take Web Push directly: only Apple and Google can wake a phone, and only with the app's own keys.
This service stands between. A Deft server sends an ordinary encrypted Web Push message to it, and it passes the message
on to Apple (APNs) or Google (FCM) unread. How the parts fit: [`../CONTRACT.md`](../CONTRACT.md).

It keeps no database and stores nothing about devices. It has no runtime packages, only Node 22.

## Addresses

| Request | Answer |
|---|---|
| `POST /v1/devices` with `{ platform, token, sandbox?, application_server_key }` | `201 { endpoint }` |
| `POST /v1/push/{sealed}` with an encrypted Web Push message | `201`, or a refusal below |
| `GET /health` | `200 { status, apns, fcm }`: which providers are set |

Refusals are `{ error, code }`.

| Status | When |
|---|---|
| `400` | Malformed fields, an altered endpoint, or one sealed with a key this relay does not have |
| `401`, `403` | The VAPID token is missing or unreadable; it does not allow this send |
| `410` | Apple or Google says the device is gone. Deft then sends nothing more to it |
| `413` | More than 2,800 bytes |
| `429` | Too many requests here or at the provider, with `Retry-After` |
| `502` | Apple or Google refused the relay itself: check its keys, the topic or the project |
| `503` | Apple or Google did not answer, or that provider is not set here (`PLATFORM_NOT_CONFIGURED`) |

A mistake in the relay's own settings never answers `410`, so it cannot make Deft servers forget their devices.

## Settings

| Name | Meaning |
|---|---|
| `RELAY_PUBLIC_URL` | Required. The relay's public `https://` address, no path. Endpoints start with it, and a VAPID token must name it |
| `RELAY_SEAL_KEYS` | Required. `id:key` entries separated by commas. The first one seals, all of them open |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY` | Apple's token key: its id, the team id and the `.p8` text (line breaks may be `\n`). All three or none |
| `APNS_TOPIC` | The app's bundle id. Default `ing.deft.app` |
| `FCM_SERVICE_ACCOUNT` | Google: the service account's JSON, in one line |
| `PORT` | Default `8080` |
| `RELAY_TRUSTED_PROXIES` | How many proxies in front each add an `X-Forwarded-For` entry. Default `0`: the header is ignored |
| `RELAY_DEVICES_PER_HOUR` | New endpoints per address. Default `60` |
| `RELAY_PUSHES_PER_ADDRESS_PER_MINUTE` | Default `3000`. A Deft server sends all its messages from one address |
| `RELAY_PUSHES_PER_ENDPOINT_PER_MINUTE` | Per device and server key. Default `60` |

Set Apple, Google or both. With one of them, the other one's devices get a clear refusal. A wrong setting stops the
start; the message names the setting and never its value.

**Set `RELAY_TRUSTED_PROXIES` to the real number.** Too low, and everybody shares the proxy's limit. Too high, and a caller
can make up its address.

Make a sealing key:

```bash
echo "$(date +%Y%m):$(openssl rand -base64 32)"
```

To change it, put the new entry first and keep the old ones after it. Endpoints made with a removed key stop working, and
their phones get nothing until the person turns notifications on again. A phone keeps its endpoint until it signs out or its
token changes, so keep old keys for a long time, unless one leaked.

## Run

```bash
docker build -t deft-push-relay mobile/push-relay
docker run --env-file relay.env -p 127.0.0.1:8080:8080 deft-push-relay
```

`docker run --env-file` takes one line per setting, with no quotes. Put a proxy with HTTPS in front: the relay itself speaks
plain HTTP. On `SIGTERM` it finishes what is under way, for up to 12 seconds. Limits are counted in memory, per
process; several copies need the same settings and share nothing else.

On hosted Deft servers, set `PUSH_RELAY_HOST` to the relay's host name (see `.env.example` in the repository's root).
Self-hosted servers accept any public HTTPS push address and need nothing.

Without Docker, with Node 22.18 or later:

```bash
npm ci
npm test        # also needs openssl
npm run typecheck
npm run build && npm start
```

## What it can see

- The phone's device token, whether it is an Apple or Google device, and the Deft server's public VAPID key. They pass
  through it at registration and are inside every endpoint, which only the relay can open.
- When a message comes, from which address, how long it is, and for which device. So the operator could count a phone's
  notifications and tell which phones belong to the same Deft server.
- The VAPID token, which holds the contact address the server's operator chose (`VAPID_SUBJECT`).

## What it cannot see or do

- It cannot read a message. The text is encrypted for a key that never leaves the phone. Apple and Google see the same
  encrypted text and the general words "Open Deft to review."
- It cannot be made to contact any address but Apple's and Google's. Those are fixed in the code, and a device token can hold
  only characters that mean nothing in an address.
- Nobody else can send to a phone's endpoint: every message needs a signature from the server key the endpoint was made for.
- Its log has the route, the answer, the provider's error name and the time taken. Never a token, an endpoint, an address or
  a body.

## Limits of this design

- **A device token works like a secret.** The relay cannot check that a token belongs to the phone that registers it. Someone
  who learned a phone's token could make an endpoint for it with their own key and make an iPhone list the general text, without a
  sound, but no words of their own, because the phone cannot decrypt them. An Android phone shows nothing.
- **An endpoint cannot be taken back here**, because nothing is stored. It ends when Deft deletes it, when Apple or
  Google ends the token, or when its sealing key is removed.
- A leaked sealing key lets somebody open endpoints they already have. It does not let them send without the server's own key,
  or read messages.
