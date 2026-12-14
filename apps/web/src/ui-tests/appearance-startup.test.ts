// A browser that refuses storage from the very first line: the app still starts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage } from './appearance-dom';
import { router, settled } from './appearance-server';

test('with storage refused from the start, the app loads and nobody is signed in', async (t) => {
  const page = openPage({ path: '/login' });
  page.blockStorage();
  t.after(() => page.close());
  // Loaded only now: what runs while a module loads runs with storage already refused.
  const { ThemeProvider } = await import('@/components/theme-provider');
  const { AuthProvider, useAuth } = await import('@/lib/auth-context');
  const seen = { auth: null as unknown as ReturnType<typeof useAuth> };
  const Probe = () => { seen.auth = useAuth(); return null; };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
  await act(async () => {
    root.render(createElement(AppRouterContext.Provider, { value: router },
      createElement(PathnameContext.Provider, { value: '/login' },
        createElement(ThemeProvider, null, createElement(AuthProvider, null, createElement(Probe))))));
    await settled();
  });
  assert.equal(seen.auth.loading, false);
  assert.equal(seen.auth.user, null);
  await act(async () => root.unmount());
});
