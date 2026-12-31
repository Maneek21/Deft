import type { NextConfig } from 'next';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Load the repo-root .env into process.env so NEXT_PUBLIC_* vars defined
// there are visible to Next.js. Without this, Next only sees
// apps/web/.env.local which most contributors don't have. Next then
// inlines NEXT_PUBLIC_* values at build / dev-reload time. Uses a minimal
// inline parser so we don't add a new dependency.
try {
  const raw = readFileSync(resolve(__dirname, '..', '..', '.env'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    if (process.env[key] === undefined) process.env[key] = value;
  }
} catch {
  // fall through — root .env is optional
}

// connect-src: fetch, XHR, WebSocket, EventSource and beacon requests may go
// only to the page itself and to the configured API and live-connection
// addresses (the defaults match lib/api.ts and lib/socket.ts). Each address
// is listed as its http(s) origin plus its WebSocket form, because a CSP
// source `https://host` does not match `wss://host`; either form may be
// configured (NEXT_PUBLIC_WS_URL=wss://host is accepted). The prebuilt image
// is built with placeholders (`__DEFT_API_URL__`); for those the policy names
// `__DEFT_API_ORIGIN__` / `__DEFT_API_WS_ORIGIN__`, which
// scripts/inject-public-env.mjs fills with the real origins at start.
function connectSources(url: string): string[] {
  const placeholder = /^__DEFT_([A-Z]+)_URL__$/.exec(url);
  if (placeholder) return [`__DEFT_${placeholder[1]}_ORIGIN__`, `__DEFT_${placeholder[1]}_WS_ORIGIN__`];
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error(`Invalid public URL for the content security policy: ${url}`); }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error(`Public URL must be http(s) or ws(s) for the content security policy: ${url}`);
  }
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  return [`${secure ? 'https' : 'http'}://${parsed.host}`, `${secure ? 'wss' : 'ws'}://${parsed.host}`];
}

const connectSrc = [...new Set([
  "'self'",
  ...connectSources(process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001'),
  ...connectSources(process.env.NEXT_PUBLIC_WS_URL || 'http://localhost:3001'),
])].join(' ');

// The agent bridge file this build offers for download, as scripts/agent-bridge/build.mjs named it.
// Read from the folder, so a screen never points at a file that is not there; '' when it was not built.
function agentBridgeFile(): string {
  try {
    return readdirSync(resolve(__dirname, 'public', 'downloads')).find((name) => /^deft-agent-bridge-[A-Za-z0-9._-]+\.tgz$/.test(name)) ?? '';
  } catch {
    return '';
  }
}

const nextConfig: NextConfig = {
  env: { NEXT_PUBLIC_AGENT_BRIDGE_FILE: agentBridgeFile() },
  webpack(config) {
    config.resolve.extensionAlias = { ...config.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
  transpilePackages: ['@deft/shared', '@deft/doc-schema', '@deft/sheet-schema'],
  // App Kit keeps .js specifiers for its emitted Node ESM package. The host
  // imports these reviewed TypeScript sources directly, so resolve only those
  // source-to-source requests to their existing .ts files for Turbopack.
  turbopack: {
    resolveAlias: {
      './structured-address.js': '../../packages/app-kit/src/structured-address.ts',
      './resource-record-list.js': '../../packages/app-kit/src/resource-record-list.ts',
      './runtime-authoring.js': '../../packages/app-kit/src/runtime-authoring.ts',
      './safe-rich-text.js': '../../packages/app-kit/src/safe-rich-text.ts',
      './safe-uri.js': '../../packages/app-kit/src/safe-uri.ts',
      './safe-raster.js': '../../packages/app-kit/src/safe-raster.ts',
    },
  },
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  // Hide the floating Next.js dev-tools indicator — it overlapped composer/FAB
  // on mobile audits. The badge is dev-only either way; this also hides the
  // build-activity spinner during dev.
  devIndicators: false,
  // Task 4 (private-alpha): security headers. `unsafe-inline` + `unsafe-eval`
  // on script-src are temporary — Next.js 16 + Tailwind v4 + TipTap need them
  // today. Tightening to nonce-based CSP is post-alpha. `microphone=(self)`
  // keeps the voice-clip recorder working. `connect-src` is narrowed to the
  // page itself and the configured API and live-connection addresses: that
  // stops fetch, XHR, WebSocket and beacon connections to other addresses.
  // It does NOT by itself stop a script already running on the page from
  // leaking data another way: `img-src` still allows any https address
  // (external avatars and link-preview images need it), and navigation is
  // not restricted. `form-action` and `base-uri 'self'` close two
  // cheap routes: every form in the app submits through script to the page
  // itself, except the one that starts a download, which goes to the API in a
  // hidden frame (`frame-src`); nothing uses <base>. `object-src` is left to `default-src
  // 'self'`: PDF previews open as blob documents that inherit this policy,
  // and 'none' could block the browser's PDF viewer there.
  async headers() {
    // Where a form may be sent, and what a frame may open beside the players of a document: this site and the API, for the downloads the browser saves itself (lib/your-data-download.ts).
    const siteAndApi = connectSrc.split(' ').slice(0, 2).join(' ');
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // Calls (huddles) use the microphone, and the camera for video (#791), and can share a screen: this site only, never embedded pages.
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(self), display-capture=(self), geolocation=()' },
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
              // Next SPA navigation retains the original document policy.
              // Trusted Host pages may create Blob Workers; opaque srcdoc children
              // apply an additional hash-only/connect-none policy.
              "worker-src 'self' blob:",
              // Fonts are served from this app (app/layout.tsx), not Google.
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob: https:",
              "font-src 'self' data:",
              `connect-src ${connectSrc}`,
              "media-src 'self' blob:",
              // This app's own frames, and the three players a document can
              // show after a press on Load (@deft/doc-schema's
              // EMBED_FRAME_ORIGINS). On every page, not only on documents:
              // going to a document from another page inside the app keeps
              // the policy of the page that was opened first.
              // The API is the hidden frame that starts a download.
              `frame-src ${siteAndApi} https://embed.figma.com https://www.youtube-nocookie.com https://www.loom.com`,
              "frame-ancestors 'none'",
              `form-action ${siteAndApi}`,
              "base-uri 'self'",
            ].join('; '),
          },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          // The four the API already sends (Hono secureHeaders defaults), so
          // the two halves of a workspace match. COOP: a page on another
          // address that opens this one in a new window keeps no handle to
          // it. Origin-Agent-Cluster: ask for this origin's own process and
          // turn off document.domain (nothing here uses it). CORP: another
          // address cannot embed this app's files with <img>/<script> etc.
          // (Experience frames are srcdoc with inline script and Blob
          // Workers; print frames use blob: images; neither loads from
          // here.) DNS prefetch off: link hrefs on the page are not looked
          // up ahead of a click.
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Origin-Agent-Cluster', value: '?1' },
          { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
          { key: 'X-DNS-Prefetch-Control', value: 'off' },
        ],
      },
      {
        // The MCP authorization page (oauth/authorize) is opened by outside
        // MCP clients, some in a pop-up whose callback page reports back to
        // its opener. COOP same-origin here would cut that link for the
        // whole pop-up, so this one page keeps the browser default.
        source: '/oauth/authorize',
        headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'unsafe-none' }],
      },
      // The sign-in steps on the way back to authorization:
      // `/login?from=oauth` (where it sends a signed-out person, also after a
      // session expires there) and `/two-step-setup?from=oauth` (enrolment or
      // a recovery code during that sign-in). A reload of either in the pop-up
      // must not cut the opener. The pages drop the marker unless the tab is
      // returning to /oauth/authorize (lib/oauth-popup-marker.ts); ordinary
      // sign-in keeps COOP.
      {
        source: '/login',
        has: [{ type: 'query', key: 'from', value: 'oauth' }],
        headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'unsafe-none' }],
      },
      {
        source: '/two-step-setup',
        has: [{ type: 'query', key: 'from', value: 'oauth' }],
        headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'unsafe-none' }],
      },
      {
        // The only frameable page is the trusted, opaque Experience bootstrap.
        // Author bytes arrive only by checked parent-to-frame message.
        source: '/app-experience-bootstrap',
        headers: [
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Content-Security-Policy', value: "default-src 'none'; script-src 'self'; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      },
      {
        // The bootstrap page above runs in a sandboxed frame with an opaque
        // origin, so its one script request is cross-origin by definition;
        // CORP same-origin would block it. The script is the fixed trusted
        // bootstrap (no user data), so any origin may load it.
        source: '/app-experience-bootstrap.js',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' }],
      },
      // Invite and password recovery pages can be opened with a one-time
      // token in the address (old-style links). Send no Referer from them,
      // so the token cannot leak onward. Later entries override the
      // site-wide Referrer-Policy above.
      ...['/invite', '/invite/:path*', '/reset-password', '/confirm-email', '/stop-emails'].map((source) => ({
        source,
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      })),
      {
        // A file shared outside the workspace (app/f/link): anyone can open
        // it. The token is after `#`, so it is never sent; the page is kept
        // out of caches and search all the same.
        source: '/f/link',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'private, no-store' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      },
      {
        // A copy of a doc shared outside (app/d-shared): the same. Its
        // stricter content policy is set by proxy.ts.
        source: '/d-shared',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'private, no-store' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      },
      {
        // Versioned public English emoji search index (static CLDR metadata,
        // zero workspace names or bytes). Immutable caching applies strictly
        // to this versioned URL and never to authenticated workspace endpoints
        // such as /api/files/emoji/*.
        source: '/emoji/cldr-en-v1.json',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
      },
    ];
  },
};

export default nextConfig;
