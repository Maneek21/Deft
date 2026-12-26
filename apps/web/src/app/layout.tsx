import type { Metadata, Viewport } from 'next';
// Every font is served from this app (bundled by Next under
// /_next/static/media), never from Google: no page, the signup and setup pages
// included, makes a request outside the app's origin for fonts. A browser
// fetches only the files whose characters (unicode-range) are on the page.
// - Instrument Sans: the interface. It covers Latin only.
// - Inter: Cyrillic, Greek and Vietnamese, in all the same weights.
// - Literata (upright, with its optical sizes): page, place and document titles.
// - JetBrains Mono: code and record keys.
import '@fontsource/instrument-sans/400.css';
import '@fontsource/instrument-sans/500.css';
import '@fontsource/instrument-sans/600.css';
import '@fontsource/instrument-sans/700.css';
import '@fontsource-variable/literata/opsz.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './globals.css';
import { Providers } from './providers';
import { DEFT_APP_NAME, DEFT_ICON_PATH, DEFT_THEME_COLOR, DEFT_THEME_COLOR_LIGHT } from '@/lib/web-app-identity';
import { DEFT_APP_MARK_SCRIPT } from '@/lib/deft-app-bridge';
import { THEME_FIRST_PAINT_SCRIPT } from '@/lib/theme-first-paint';

// The two weights every page shows first, asked for with the page itself. The build gives each file one address, the
// one the stylesheet uses, so a file is fetched once.
const FIRST_FONTS = [
  new URL('@fontsource/instrument-sans/files/instrument-sans-latin-400-normal.woff2', import.meta.url),
  new URL('@fontsource/instrument-sans/files/instrument-sans-latin-500-normal.woff2', import.meta.url),
].map((url) => url.pathname);

export const metadata: Metadata = {
  title: {
    default: 'Deft',
    template: '%s — Deft',
  },
  description: 'AI-native workspace',
  // The <link rel="manifest"> tag comes from app/manifest.ts (Next adds it).
  // appleWebApp emits mobile-web-app-capable, apple-mobile-web-app-title and
  // apple-mobile-web-app-status-bar-style.
  appleWebApp: process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL === 'true' ? {
    capable: true,
    title: DEFT_APP_NAME,
    statusBarStyle: 'black',
  } : undefined,
};

export const viewport: Viewport = {
  themeColor: process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL === 'true' ? [
    { media: '(prefers-color-scheme: light)', color: DEFT_THEME_COLOR_LIGHT },
    { media: '(prefers-color-scheme: dark)', color: DEFT_THEME_COLOR },
  ] : undefined,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* The person's theme, on <html> before the first paint (lib/theme-first-paint.ts). A constant: nothing
            from a request or a person is ever put into it. Without it the page is dark until the bundle runs. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_FIRST_PAINT_SCRIPT }} />
        {/* Inside the phone app: a mark on <html> before the first paint (lib/deft-app-bridge.ts). A constant too. */}
        <script dangerouslySetInnerHTML={{ __html: DEFT_APP_MARK_SCRIPT }} />
        {FIRST_FONTS.map((href) => <link key={href} rel="preload" as="font" type="font/woff2" crossOrigin="anonymous" href={href} />)}
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        {/* Older iPhone Safari reads only the apple- prefixed tag for Add to
            Home Screen; Next's appleWebApp emits the unprefixed one. */}
        {process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL === 'true' && <>
          <meta name="apple-mobile-web-app-capable" content="yes" />
          <link rel="apple-touch-icon" href={DEFT_ICON_PATH} />
        </>}
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
