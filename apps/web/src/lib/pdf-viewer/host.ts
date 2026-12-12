// The parent side of the PDF viewer (council ruling, B2 and B3). The frame
// (scripts/pdf-viewer/frame-boot.js, built into public/pdf-viewer/<version>/frame.html)
// runs pdf.js in an opaque sandboxed srcdoc with connect-src 'none'. This file:
//   - makes one iframe and one MessageChannel per document, and pushes that
//     document's bytes; no message the frame can send names a file;
//   - answers the frame's asset requests only from the exact build-time map
//     (assets.json, looked up with Object.hasOwn), at most MAX_ASSET_REQUESTS per
//     document, from a module cache;
//   - reads only fields it checks from the frame's messages, never spreads them,
//     and never tells the frame the parent's origin;
//   - holds the deadlines the frame cannot defeat: on expiry it removes the iframe,
//     closes the port and reports 'timeout'.
// A second load of the iframe (the frame navigated itself) ends the session too (S2).

export const PDF_VIEWER_VERSION = '6.5.438';
export const PDF_VIEWER_BASE = `/pdf-viewer/${PDF_VIEWER_VERSION}/`;

/** The frame must say it is ready within this, from the iframe being added. */
export const READY_TIMEOUT_MS = 10_000;
/** The first page must finish within this, from the document being sent. */
export const FIRST_PAGE_TIMEOUT_MS = 20_000;
/** Every later page must finish within this, from its start. */
export const PAGE_TIMEOUT_MS = 15_000;
/** The most asset requests one document may make (fonts, cMaps, WASM, the worker). */
export const MAX_ASSET_REQUESTS = 300;
/** The frame lays out at most this many pages (frame-boot.js MAX_PAGES_SHOWN); a longer document shows the notice. */
export const PDF_MAX_PAGES_SHOWN = 2_000;

const ASSET_KINDS = ['worker', 'wasmUrl', 'standardFontDataUrl', 'cMapUrl'] as const;
type AssetKind = (typeof ASSET_KINDS)[number];
const FAILURE_CODES = ['worker', 'password', 'open', 'render', 'unsupported'] as const;
export type PdfFailureCode = (typeof FAILURE_CODES)[number];
/** Why a session ended without the caller asking. */
export type PdfEndReason = PdfFailureCode | 'timeout' | 'assets' | 'reloaded' | 'setup';

export type PdfViewerManifest = {
  version: string;
  assets: Record<AssetKind, Record<string, string>>;
};

export type PdfViewerEvent =
  | { type: 'opened'; pages: number; raw: boolean }
  | { type: 'page-done'; page: number }
  | { type: 'images-missing'; page: number }
  | { type: 'ended'; reason: PdfEndReason };

export type PdfViewerOptions = {
  /** The document. The session sends the frame a copy; the caller keeps this one. */
  bytes: ArrayBuffer;
  /** Images travel as raw pixels (no ImageBitmap) from the start. */
  raw: boolean;
  theme: 'light' | 'dark';
  /** The page to open at (1-based). */
  page: number;
  title: string;
  onEvent: (event: PdfViewerEvent) => void;
};

/** What the host needs from the page; tests pass their own. */
export type PdfViewerLoader = {
  manifest: () => Promise<PdfViewerManifest>;
  frameHtml: () => Promise<string>;
  asset: (path: string, kind: AssetKind) => Promise<ArrayBuffer | string>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;

/** Reads assets.json into a map with only the four kinds and string paths under the base. */
export function parseManifest(value: unknown): PdfViewerManifest {
  if (!isRecord(value) || value.version !== PDF_VIEWER_VERSION || !isRecord(value.assets)) throw new Error('pdf viewer: bad manifest');
  const assets = {} as Record<AssetKind, Record<string, string>>;
  for (const kind of ASSET_KINDS) {
    const entries = value.assets[kind];
    if (!isRecord(entries)) throw new Error(`pdf viewer: manifest has no ${kind}`);
    const map: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [name, assetPath] of Object.entries(entries)) {
      if (typeof assetPath !== 'string' || !/^[A-Za-z0-9_]+\/?[A-Za-z0-9_.-]*$/.test(assetPath) || assetPath.includes('..')) {
        throw new Error('pdf viewer: bad manifest path');
      }
      map[name] = assetPath;
    }
    assets[kind] = map;
  }
  return { version: PDF_VIEWER_VERSION, assets };
}

/** The asset's path in the build-time map, or null: only own entries of a known kind. */
export function lookupAsset(manifest: PdfViewerManifest, kind: unknown, name: unknown): { kind: AssetKind; path: string } | null {
  if (typeof kind !== 'string' || typeof name !== 'string' || name.length > 200) return null;
  if (!(ASSET_KINDS as readonly string[]).includes(kind)) return null;
  const map = manifest.assets[kind as AssetKind];
  if (!Object.hasOwn(map, name)) return null;
  return { kind: kind as AssetKind, path: map[name] };
}

const cache = new Map<string, Promise<ArrayBuffer | string>>();
let manifestPromise: Promise<PdfViewerManifest> | null = null;
let framePromise: Promise<string> | null = null;

async function fetchOk(path: string): Promise<Response> {
  const res = await fetch(`${PDF_VIEWER_BASE}${path}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`pdf viewer: ${res.status}`);
  return res;
}

/** The app's own loader: same-origin files from the build, each fetched once per page load. */
export const defaultLoader: PdfViewerLoader = {
  manifest: () => {
    manifestPromise ??= fetchOk('assets.json').then((res) => res.json()).then(parseManifest);
    manifestPromise.catch(() => { manifestPromise = null; });
    return manifestPromise;
  },
  frameHtml: () => {
    framePromise ??= fetchOk('frame.html').then((res) => res.text());
    framePromise.catch(() => { framePromise = null; });
    return framePromise;
  },
  asset: (assetPath, kind) => {
    let got = cache.get(assetPath);
    if (!got) {
      got = fetchOk(assetPath).then((res): Promise<ArrayBuffer | string> => (kind === 'worker' ? res.text() : res.arrayBuffer()));
      got.catch(() => cache.delete(assetPath));
      cache.set(assetPath, got);
    }
    return got;
  },
};

/**
 * One document in one sandboxed frame. `start` adds the frame to `container`;
 * `destroy` removes it without an event. Every other end reports
 * `{ type: 'ended', reason }` once, after the frame is gone.
 */
export class PdfViewerSession {
  private iframe: HTMLIFrameElement | null = null;
  private port: MessagePort | null = null;
  private manifest: PdfViewerManifest | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private loads = 0;
  private assetRequests = 0;
  private pages = 0;
  /** The page whose render is running (0: none): one render, one deadline. */
  private renderingPage = 0;
  private firstPageDone = false;
  private done = false;
  private readonly onWindowMessage = (event: MessageEvent) => this.windowMessage(event);

  constructor(private readonly container: HTMLElement, private readonly options: PdfViewerOptions,
    private readonly loader: PdfViewerLoader = defaultLoader) {}

  async start(): Promise<void> {
    let html: string;
    try {
      [this.manifest, html] = await Promise.all([this.loader.manifest(), this.loader.frameHtml()]);
    } catch {
      this.end('setup');
      return;
    }
    if (this.done) return;
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', this.options.title);
    iframe.setAttribute('data-pdf-viewer', '');
    iframe.style.cssText = 'display:block;width:100%;height:100%;border:0;';
    iframe.addEventListener('load', () => {
      this.loads += 1;
      if (this.loads > 1) this.end('reloaded');
    });
    this.iframe = iframe;
    window.addEventListener('message', this.onWindowMessage);
    this.arm(READY_TIMEOUT_MS);
    iframe.srcdoc = html;
    this.container.append(iframe);
  }

  /** Removes the frame; no event. */
  destroy(): void {
    this.teardown();
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.end('timeout'), ms);
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private teardown(): boolean {
    if (this.done) return false;
    this.done = true;
    this.disarm();
    window.removeEventListener('message', this.onWindowMessage);
    const variant = (window as unknown as { __pdfVariant?: string }).__pdfVariant ?? 'base';
    const { port, iframe } = this;
    this.port = null;
    this.iframe = null;
    const gone = () => { console.log(`mark remove ${variant}`); iframe?.remove(); console.log('mark removed'); };
    console.log(`mark teardown ${variant}`);
    if (variant === 'stop' && port && iframe) {
      iframe.style.display = 'none';
      let once = false;
      const finish = () => { if (once) return; once = true; port.onmessage = null; port.close(); gone(); };
      port.onmessage = (message) => { if (isRecord(message.data) && message.data.t === 'closed') finish(); };
      port.postMessage({ t: 'close' });
      setTimeout(finish, 1000);
    } else {
      if (port) { port.onmessage = null; port.close(); }
      if (variant === 'keep') { if (iframe) iframe.style.display = 'none'; }
      else if (variant === 'later') setTimeout(gone, 0);
      else gone();
    }
    return true;
  }

  private end(reason: PdfEndReason): void {
    if (this.teardown()) this.options.onEvent({ type: 'ended', reason });
  }

  private windowMessage(event: MessageEvent): void {
    // Only the frame's own window, only its one ready message, only once.
    if (this.done || this.port || !this.iframe || event.source !== this.iframe.contentWindow) return;
    if (!isRecord(event.data) || event.data.t !== 'deft-pdf-ready') return;
    const channel = new MessageChannel();
    this.port = channel.port1;
    this.port.onmessage = (message) => this.portMessage(message.data);
    // The frame's origin is opaque, so '*' is the only target; the port is the binding.
    this.iframe.contentWindow?.postMessage({ t: 'deft-pdf-init' }, '*', [channel.port2]);
    window.removeEventListener('message', this.onWindowMessage);
    const { bytes, raw, theme, page } = this.options;
    this.port.postMessage({ t: 'open', bytes: bytes.slice(0), raw, theme, page });
    this.arm(FIRST_PAGE_TIMEOUT_MS);
  }

  private portMessage(data: unknown): void {
    if (this.done || !isRecord(data)) return;
    switch (data.t) {
      case 'asset': {
        if (!isCount(data.id, Number.MAX_SAFE_INTEGER)) return;
        const id = data.id;
        this.assetRequests += 1;
        if (this.assetRequests > MAX_ASSET_REQUESTS) { this.end('assets'); return; }
        const found = this.manifest ? lookupAsset(this.manifest, data.kind, data.name) : null;
        if (!found) { this.port?.postMessage({ t: 'asset', id, error: true }); return; }
        this.loader.asset(found.path, found.kind).then(
          (value) => {
            if (this.done) return;
            if (typeof value === 'string') this.port?.postMessage({ t: 'asset', id, text: value });
            else this.port?.postMessage({ t: 'asset', id, bytes: value.slice(0) });
          },
          () => { if (!this.done) this.port?.postMessage({ t: 'asset', id, error: true }); },
        );
        return;
      }
      case 'opened':
        if (!isCount(data.pages, 1_000_000) || typeof data.raw !== 'boolean') return;
        this.pages = data.pages;
        this.options.onEvent({ type: 'opened', pages: data.pages, raw: data.raw });
        return;
      case 'page-start':
        if (!isCount(data.n, this.pages) || data.n < 1) return;
        // One render at a time, each with one deadline: a repeated or overlapping start never
        // extends it (Sol review, 7 Dec). The first page keeps its own deadline from the open.
        if (this.renderingPage !== 0) return;
        this.renderingPage = data.n;
        if (this.firstPageDone) this.arm(PAGE_TIMEOUT_MS);
        return;
      case 'page-done':
        // Only the running render can finish, and only once.
        if (!isCount(data.n, this.pages) || data.n < 1 || data.n !== this.renderingPage) return;
        this.renderingPage = 0;
        this.firstPageDone = true;
        this.disarm();
        this.options.onEvent({ type: 'page-done', page: data.n });
        return;
      case 'images-missing':
        if (!isCount(data.page, Math.max(this.pages, 1))) return;
        this.options.onEvent({ type: 'images-missing', page: Math.max(1, data.page) });
        return;
      case 'failed':
        if (typeof data.code !== 'string' || !(FAILURE_CODES as readonly string[]).includes(data.code)) return;
        this.end(data.code as PdfFailureCode);
        return;
      default:
    }
  }
}
