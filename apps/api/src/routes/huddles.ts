// GET /api/huddles/ice-servers: the servers a new call uses to connect
// (lib/huddle-ice-servers.ts). Mounted behind authMiddleware, so only a
// signed-in, active member of the workspace (guests included: they join calls
// in rooms they belong to) gets an answer. The answer holds short-lived relay
// credentials when a TURN key is set, so no browser or proxy may store it.
import { Hono } from 'hono';
import { createIceServerSource } from '../lib/huddle-ice-servers.js';

export const huddleRoutes = new Hono();

const iceServers = createIceServerSource();

huddleRoutes.get('/ice-servers', async (c) => {
  const servers = await iceServers();
  c.header('Cache-Control', 'no-store');
  return c.json({ ice_servers: servers });
});
