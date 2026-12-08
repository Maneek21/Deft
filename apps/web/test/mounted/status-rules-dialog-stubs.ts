/**
 * Stand-ins for the two modules the status rules dialog reads, for the mounted layout test
 * (test/status-rules-dialog-layout-mounted.test.mjs). The rules and the people come from `window.__rules`, which
 * the test sets before the dialog mounts. Nothing here reaches a server.
 */
type DialogState = { rules: unknown[]; members: unknown[] };

const state = (): DialogState => (window as unknown as { __rules: DialogState }).__rules;

const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

export const api = {
  get: async (path: string) => {
    if (path.startsWith('/api/modules/releases/status-rules')) return json({ rules: state().rules });
    if (path === '/api/members') return json({ members: state().members });
    return json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  },
  post: async () => json({}),
  patch: async () => json({}),
  delete: async () => json({}),
};

export function useAuth() {
  return { sessionCacheScope: 'layout-test' };
}
