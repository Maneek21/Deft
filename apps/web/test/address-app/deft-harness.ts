// The real layout and sign-in of Deft around the pages that show an app at its own address, as one script. The router
// and the live connection are the stand-ins of test/mounted; the API is answered by the test.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const { build } = createRequire(path.join(web, 'package.json'))('esbuild');
const at = (file: string) => JSON.stringify(path.join(web, 'src', file));

const ENTRY = `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { usePathname } from 'next/navigation';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { ThemeProvider } from '@/components/theme-provider';
import AppLayout from ${at('app/(app)/layout.tsx')};
import { AddressAppPage } from '@/components/address-app-shell';
import { AppsClient } from ${at('app/(app)/settings/apps/apps-client.tsx')};
function SignIn() {
  const { login } = useAuth();
  return h('main', null, h('h1', null, 'Sign in'), ...['ada', 'ben'].map((id) => h('button', { key: id, onClick: () => login(id, 'x') }, 'As ' + id)));
}
function Pages() {
  window.__deftLogout = useAuth().logout;
  const path = usePathname();
  if (path === '/login') return h(SignIn);
  const app = /^\\/apps\\/at\\/([^/]+)$/.exec(path);
  return h(AppLayout, null, app ? h(AddressAppPage, { id: app[1] }) : path === '/settings/apps' ? h(AppsClient) : h('h1', { id: 'page' }, 'Page ' + path));
}
createRoot(document.getElementById('root')).render(h(ThemeProvider, null, h(AuthProvider, null, h(Pages))));`;

const NEXT: Record<string, string> = {
  'next/link': `import { createElement } from 'react'; import { useRouter } from 'next/navigation';
export default function Link({ href, children, prefetch, onClick, replace, scroll, ...rest }) { const router = useRouter();
  return createElement('a', { href, onClick: (e) => { onClick?.(e); if (rest.target || e.defaultPrevented) return; e.preventDefault(); router.push(href); }, ...rest }, children); }`,
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};

export const API = 'https://api.team.example';

export async function deftScript({ apps }: { apps: boolean }): Promise<string> {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(API), 'process.env.NEXT_PUBLIC_FEATURE_HUDDLES': '"true"', 'process.env.NEXT_PUBLIC_FEATURE_APPS': JSON.stringify(String(apps)) },
    alias: { 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'), '@': path.join(web, 'src') },
    plugins: [{ name: 'stubs', setup(b: any) {
      // The sign-in names it by its place.
      b.onResolve({ filter: /^\.\/socket$/ }, () => ({ path: path.join(web, 'test/mounted/deft-socket.ts') }));
      b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({ contents: NEXT[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  return result.outputFiles[0].text;
}
