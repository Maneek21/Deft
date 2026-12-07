# PDF frame spike: result (for the council)

pdf.js **6.5.438** (pinned exactly), inside an opaque `sandbox="allow-scripts"` srcdoc frame, under Deft's app CSP.
The frame never fetches. The parent answers every request (the PDF, the worker code, WASM, standard fonts and cMaps) from a fixed manifest, over a MessageChannel.

All numbers below come from GitHub Actions runs on this branch: 47846744040, 47848386476, 47851709936 and 47853404295. Engines:

- Playwright 1.64.1: Chromium 156, Firefox 157, WebKit 27.2 (Linux);
- real Safari 27.2 (macOS 15 runner);
- Mobile Safari 26.2 in the iOS 18.7 Simulator.

Corpus: made-up PDFs only:

- embedded and standard fonts;
- JPEG 2000, CCITT G4 and JBIG2 (MMR) images;
- a hostile file (OpenAction JS, Names JS, URI, Launch and JS links);
- `photos.pdf` (one page, 24 JPEG photos);
- `big.pdf` (51.6 MB, 10 JPEG pages).

The JPX, CCITT and JBIG2 renders are checked against MuPDF's, to within 4 levels of mean luminance.

## Verdict

It works in every engine, with three conditions:

1. **A classic blob worker.** The build rewrites `import.meta.url` in the worker; see "Worker" below.
2. **`'wasm-unsafe-eval'` in the frame CSP.**
3. **A raw-pixel image fallback for Safari**, driven by the missing-images signal; see "Images on Safari".

Isolation was 14/14 in every engine for the WASM variants, and the hostile file did nothing. (The no-WASM variant counts one more check, "WASM compile blocked", which Mobile Safari 26.2 failed: see the iOS oddity below. Its other 13 held.)

## The frame

```html
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="…">
```

The srcdoc carries this meta CSP. The hashes are this build's; the viewer computes its own at build time.

```
default-src 'none'; script-src 'sha256-<pdf.js + bootstrap>' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'none'; img-src blob: data:; font-src data:; style-src 'sha256-<text layer css>'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'
```

| Directive | Why |
|---|---|
| `default-src 'none'` | Anything not named below is refused. |
| `script-src 'sha256-…'` | Only the one inline module: pdf.js plus our bootstrap. No `'unsafe-inline'` or `'unsafe-eval'`. `eval` and `new Function` are blocked; the probes confirm it, and pdf.js never tried either. |
| `'wasm-unsafe-eval'` | Needed for the OpenJPEG and JBIG2/CCITT WASM decoders. Without it those images are blank, in every engine. The JS fallback is a dynamic `import()` the frame can't make. |
| `worker-src blob:` | The worker is built from code the parent hands over the port, as a blob URL. |
| `connect-src 'none'` | No fetch, XHR, WebSocket or beacon. Every byte arrives over the MessageChannel. |
| `img-src blob: data:` | pdf.js's internal image URLs only. No network images (the image beacon probe is blocked). |
| `font-src data:` | pdf.js's `@font-face` fallback path. The FontFace API with an ArrayBuffer needs no source; no font violations were seen. |
| `style-src 'sha256-…'` | The text-layer stylesheet only. pdf.js's per-span styles are set through the CSSOM, which CSP allows. |
| `object-src`, `frame-src`, `base-uri`, `form-action` `'none'` | Nothing for a PDF to embed, frame, rebase or post. |

A srcdoc frame also inherits Deft's page CSP, and both policies apply. Deft's `'unsafe-eval'` permits WASM, so the frame's own policy is the one that bites.

**Oddity, iOS only.** In the no-WASM variant, Mobile Safari 26.2 allowed `WebAssembly.compile` on the frame's main thread, even though `'wasm-unsafe-eval'` was absent. The worker was still blocked: its images stayed blank. So the design must not count on the CSP to keep WASM out on iOS. It doesn't need to, because isolation doesn't depend on it.

## Isolation (14/14 in every engine, WASM variants)

All of these held in every engine. One check depends on the variant: "WASM compile allowed" for the WASM variants and "WASM compile blocked" for the no-WASM one, which Mobile Safari 26.2 failed (the oddity above), so the no-WASM variant there is 13/14:

- the frame's origin is `null`;
- localStorage, cookies (WebKit's jar reads empty and keeps nothing), the parent DOM, fetch, `eval` and `new Function`, popups and top navigation are all blocked;
- form posts, image beacons and WebSockets never reach the server (zero server hits);
- no script dialogs.

The hostile file's OpenAction JS, Names JS, URI, Launch and JavaScript links produced no dialog, no navigation and no request, and no links were rendered.

## Worker

- **A classic blob worker works everywhere.** The worker's Emscripten glue (JBIG2 and OpenJPEG) reads `import.meta.url` to find its own address, which is a syntax error in a classic worker.
  - The build rewrites it to `self.location.href`, which is the blob URL.
  - That address is never fetched: the WASM bytes come through `BinaryDataFactory`, and `connect-src` is `'none'`.
  - The build fails if any `import.meta` is left.
  - This is a build-time change to vendored code, so it is a security design choice for the council.
- **A module blob worker never loads in Chromium's opaque frame.** It times out, and once it crashed the tab. It works in Firefox, WebKit, Safari and iOS. So: classic.
- **pdf.js on the frame's own thread** (its "fake worker") works in every engine. This is a fallback if the worker ever fails to start.

## Images on Safari

- **Cause.** In Safari 27.2's worker, `createImageBitmap(ImageData)` works, but `createImageBitmap(OffscreenCanvas)` throws `InvalidStateError: Cannot create ImageBitmap from canvas that can't be rendered`.
  - pdf.js hands every decoded image to the page that way whenever OffscreenCanvas exists.
  - So every image is blank: JPEG 2000, CCITT, JBIG2 and ordinary JPEGs, with `Unable to decode image … UnknownError`.
  - This is not the WASM load: WASM compiles and runs.
  - It may only happen on the runner's GPU-less VM, which CI can't tell apart from real hardware. The iOS Simulator (Safari 26.2) and Playwright WebKit are not affected.
- **Raw pixels.** `isOffscreenCanvasSupported: false` and `isImageDecoderSupported: false` make pdf.js send images as raw pixels. Every engine then renders everything.

### Timings (first page, ms; `rendered` = no missing-images signal and a non-blank page)

| Engine | File | Default, desktop | Raw pixels, desktop | Default, phone CPU 4× | Raw pixels, phone CPU 4× |
|---|---|---|---|---|---|
| Chromium | big.pdf | 600 | 574 | 833 | 839 |
| Chromium | photos.pdf | 560 | 550 | 785 | 850 |
| Firefox | big.pdf | 617 | 1180 (1.9×) | 572 | 1164 |
| Firefox | photos.pdf | 197 | 879 (4.5×) | 198 | 876 |
| WebKit | big.pdf | 1031 | 1281 | 1058 | 1295 |
| WebKit | photos.pdf | 246 | 640 (2.6×) | 273 | 653 |
| Safari 27.2 | big.pdf | 798 **blank, flagged** | 864 | — | — |
| Safari 27.2 | photos.pdf | 885 **blank, flagged** | 906 | — | — |
| iOS Simulator | big.pdf | 1736 | 2938 | — | — |
| iOS Simulator | photos.pdf | 1221 | 1423 | — | — |

- Every row rendered, except Safari's two defaults, which were flagged.
- Peak memory (browser tree): Chromium 0.6 GB, Firefox 0.9–1.3 GB, WebKit 0.8–1.1 GB. Safari's WebContent processes peaked at 0.5–0.6 GB.

**Raw pixels more than doubles desktop first-page time in Firefox (photos 4.5×, big 1.9×) and WebKit (photos 2.6×).** So, as asked, here is the fallback.

**Fallback plan (proposed): no browser sniffing.**

1. Open with the default image path.
2. If the frame's missing-images signal fires for that file, destroy the document and re-open the same bytes with `isOffscreenCanvasSupported: false, isImageDecoderSupported: false`. Keep raw pixels for the rest of the session.
3. If the signal fires again with raw pixels, show the notice.

Cost on Safari is about one extra open: roughly 0.8 s plus 0.9 s on these files. Everyone else keeps the default speed.

## Missing-images notice

- **The signal.** The frame counts pdf.js's own warnings per file: "Dependent image isn't ready yet" on the main thread, and "Unable to decode image".
- **How it did.** Over 174 renders on all engines and variants, it flagged **27/27** renders with blank images and **0/147** good ones. In the timing pass it flagged both of Safari's blank defaults and none of the rest.
- **The notice.** When the signal survives the fallback, the viewer shows: "Some images in this PDF can't be shown here. Download the file to see them." It never leaves a silent blank.
- **Its weak point.** These are pdf.js's internal warning strings. So:
  - pdf.js stays pinned at exactly 6.5.438;
  - a corpus test fails if the flag stops firing;
  - any pdf.js version bump must re-run that corpus test;
  - no automatic dependency update may merge a pdf.js bump.

## getDocument settings used

```
enableXfa: false, useWorkerFetch: false, disableRange: true, disableStream: true, disableAutoFetch: true,
useSystemFonts: false, disableFontFace: false, useWasm: true, BinaryDataFactory: <port-backed>,
cMapUrl / standardFontDataUrl / wasmUrl: "deft-asset:<kind>/" (resolved by the parent's manifest, never fetched),
cMapPacked: true, maxImageSize: 24_000_000, canvasMaxAreaInBytes: 64 MiB, pdfBug: false,
disableWorkerRendering: true (kept: rendering stays on the frame's main thread, the one the frame CSP and the probes cover),
render: annotationMode DISABLE
+ fallback only: isOffscreenCanvasSupported: false, isImageDecoderSupported: false
```

- Approved provisionally by the orchestrator: the two image settings, either always or as the fallback above. The council decides which.
- `isEvalSupported` is **not** set: 6.5.438's `getDocument` no longer reads it, so it would be a no-op that looks like a control (council ruling 4). The built files have no `eval(` and no `Function(` call: the one `new Function` a plain text search finds in the worker is `new FunctionBasedShading`, a class name. Dynamic `import(` and `import.meta` do occur in the pinned inputs (six sites); the viewer's build rewrites or neutralises each one and then requires zero matches (see "Viewer build" below).

## Fonts

- Embedded TrueType loads through the FontFace API.
- Standard 14 fonts (`LiberationSans-Regular.ttf`) are asked for over the port and load through FontFace.
- No `font-src` violation in any engine.

## For the council

1. Default image path plus the Safari fallback, or raw pixels always? Measured cost of always: up to 4.5× slower first page in Firefox and 2.6× in WebKit.
2. The build-time `import.meta.url` → `self.location.href` rewrite in vendored pdf.js (worker glue only, asserted).
3. `'wasm-unsafe-eval'` in the frame CSP. Required: without it, three image types are blank everywhere.
4. Whether Safari's OffscreenCanvas failure happens on real hardware. That can't be settled on CI; one check on a real Mac would.
5. The iOS oddity: WASM compiled despite the frame CSP, on Mobile Safari 26.2's main thread.

## Council ruling (summary)

All three reviewers: APPROVE WITH CHANGES. Default image path + a worker boot probe (4×4 OffscreenCanvas → createImageBitmap; raw pixels at once if it throws) + the signal-driven re-open as the safety net; the import.meta rewrite with SHA-256 pin, exactly 2 replacements and no import.meta / `import(` / `eval(` / `new Function` left; 'wasm-unsafe-eval' with a hash-only script-src and an exact WASM file list; no isEvalSupported; real hardware (a GPU Mac, a real iPhone) before the viewer is switched on. Blocking in the viewer: B1 no silent blanks (a narrow worker→frame warning-count channel and three more corpus files), B2 the parent binds the document, B3 a kill path the frame can't defeat.

## Viewer build (7 Dec, `drive/pdf-viewer-v1`)

The viewer is built from the pinned inputs by `apps/web/scripts/pdf-viewer/build.mjs`; any pin mismatch fails the build, so a pdf.js upgrade needs a new review. Each rewrite is anchored on a context string that must occur exactly once (orchestrator's ruling on the guard sites, 7 Dec):

| Site | File | What it is | Reachable with our settings? | Build change |
|---|---|---|---|---|
| W1 | worker | JBIG2 Emscripten glue reads `import.meta.url` | Only into `new URL(".", a)` in a try; a SyntaxError in a classic worker | rewritten to `self.location.href` |
| W2 | worker | OpenJPEG glue, the same | as W1 | rewritten to `self.location.href` |
| W3 | worker | WasmImage's JS-decoder fallback, `import()` by address when WASM fails | Only if WASM fails | neutralised: rejects; the image reports "Unable to decode image" and the notice shows |
| M1 | frame | NodeCanvasFactory `createRequire(import.meta.url)` | Node only | neutralised (`"about:invalid"`) |
| M2 | frame | cross-origin workerSrc wrapper text `await import("…")` | Only with a workerSrc; we pass our own port | neutralised (`throw 0;`) |
| M3 | frame | fake-worker `import(this.workerSrc)` | Only without a worker port | neutralised: rejects |

After the rewrites the build requires zero matches of `import\s*\.\s*meta`, `\bimport\s*\(`, `\beval\s*\(`, `\bFunction\s*\(` and `importScripts` in the built worker and the frame module.

- **WASM files shipped:** `jbig2.wasm` (JBIG2 and, in 6.5, CCITT) and `openjpeg.wasm`. Not `qcms_bg.wasm`: pdf.js loads it only with `useWorkerFetch` (off here, and its loader is a synchronous XHR the frame's `connect-src 'none'` blocks), so an ICCBased image uses its Alternate colour space. The corpus checks nothing asks for it.
- **Signals counted (worker → frame, by index only):** 0 "Image exceeded maximum allowed size and was removed."; 1 "Unable to decode inline image: "; 2 "Unable to decode image "; 3 "getOperatorList - ignoring XObject: "; 4 "getTransferableImage - failed: "; 5 "Invalid stream: " (the parser dropped a stream); 6 `Filter "…" is not supported.` (a stream passed through raw); plus the main thread's "Dependent image isn't ready yet". 5 and 6 can be any stream, so the notice is generic: "Part of this file may not show here. Download it to see everything." Any signal re-opens the document once with raw pixels; if it comes back, the notice shows.

### Known limits

- **A JBIG2 stream that is garbage from its first byte decodes blank, with no warning.** `jbig2.wasm` returns a page of the default colour and pdf.js has nothing to report, so no warning-based signal can catch it. A JBIG2 scan cut short (a truncated upload) does raise index 3 and shows the notice.
- **Browser floor.** The pinned modern build needs `Map.prototype.getOrInsertComputed` and `Uint8Array.prototype.toHex` on the main thread and in the worker. From MDN browser-compat-data:

  | Built-in | Chrome / Edge | Firefox | Safari / iOS Safari |
  |---|---|---|---|
  | `Map.prototype.getOrInsertComputed` | 145 | 144 | 26.2 |
  | `Uint8Array.prototype.toHex` | 140 | 133 | 18.2 |
  | **Viewer floor** | **145** | **144** | **26.2** |

  Chrome for Android, Edge, Samsung Internet and Android WebView mirror Chrome; iOS Safari mirrors Safari. Below the floor, the frame (before pdf.js runs) or the worker (at boot) reports `unsupported` at once, and the page shows the download card. Measuring the legacy build (pins, guard counts, whether it passes the zero guard) is a follow-up, not v1.
- Process isolation of the sandboxed frame is the browser's: a frame whose main thread never yields can only be ended by the parent's deadlines if the engine runs it apart from the page.
- **S3: WebRTC is not governed by CSP** (rulings 7 Dec). Before pdf.js runs, `frame-check.js` removes `RTCPeerConnection`, `webkitRTCPeerConnection`, `RTCDataChannel`, `RTCRtpSender` and `RTCRtpReceiver` from the frame's window (undefined, non-configurable), and the frame's CSP has `frame-src 'none'; child-src 'none'`. A pdf.js bug that let code run in the frame could still find other paths. The frame holds only the PDF's own bytes, with no app data and no parentOrigin.

  **Nested frame, per engine** (the corpus test appends an `about:blank` iframe in the frame and reads its window's `RTCPeerConnection`; CI run 47892350498 at `034a9858b`, Playwright 1.64.1). Recorded, not chased (ruling 7 Dec: no pinning of `createElement` or the iframe paths):

  | Engine | Nested frame | Top-level constructors |
  |---|---|---|
  | Chromium 156 | `blocked: SecurityError` (its window can't be read) | undefined, non-configurable or absent |
  | Firefox 157 | `blocked: SecurityError` | undefined, non-configurable or absent |
  | WebKit 27.2 | `blocked: SecurityError` | undefined, non-configurable or absent |

- **Real Safari and iOS have not been run; the CI WebKit pass is a proxy.** Playwright's WebKit is not Safari, and a blob: worker started from an opaque-origin (sandboxed, no allow-same-origin) frame is the kind of thing Safari has had its own rules about. (In CI, Playwright's WebKit routes blob: URLs through the test's request routing, which Chromium and Firefox do not; the corpus test now lets blob: through.) The Mac run's first check: one real PDF opening in Safari 26.2+ with the worker up, no download fallback, and the S3 probes.
