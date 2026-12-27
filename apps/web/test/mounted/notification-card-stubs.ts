/**
 * Stand-ins for the three modules the Browser notifications card reads, for the mounted layout test
 * (test/notification-card-layout-mounted.test.mjs). The card's state comes from `window.__card`, which the
 * test sets before the card mounts. Nothing here reaches a server, a service worker or the push service.
 */
type CardState = {
  configured: boolean;
  push: Record<string, unknown> | null;
  devices: Array<{ id: string; endpoint_hash: string; device_name: string | null; user_agent: string | null; last_used_at: string | null; created_at: string }>;
  currentDeviceId: string | null;
};

const state = (): CardState => (window as unknown as { __card: CardState }).__card;

const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

export const api = {
  get: async (path: string) => (path === '/api/push/status'
    ? json({ configured: state().configured, public_key: state().configured ? 'c3R1Yi1rZXk' : null, devices: state().devices })
    : json({}, 404)),
  post: async () => json({ sent: 1 }),
  patch: async () => json({}),
  delete: async () => json({}),
};

export function useAuth() {
  return { user: { notification_preferences: { push: state().push } }, refreshUser: async () => undefined };
}

export async function activePushRegistration() {
  throw new Error('the layout test never registers for push');
}

export const subscribeBrowserPush = activePushRegistration;

export async function currentPushDevice() {
  return state().currentDeviceId;
}
