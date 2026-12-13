import { Hono, type Context } from 'hono';

// The /mcp address came before the standard MCP endpoint at /api/mcp/v1. It
// announced its end (RFC 8594 headers) from 20 April 2026 and is switched off
// since 0.3.0-preview.169. Its route code in mcp-server.ts is no longer mounted.
const SUNSET_DATE = 'Sun, 19 Jul 2026 00:00:00 GMT';

export function setMcpRetirementHeaders(c: Context): void {
  c.res.headers.set('Deprecation', 'true');
  c.res.headers.set('Sunset', SUNSET_DATE);
  c.res.headers.set(
    'Link',
    '</api/mcp/v1>; rel="successor-version"; title="Standard MCP streamable-http endpoint"',
  );
}

export const retiredMcpRoutes = new Hono();
retiredMcpRoutes.all('*', (c) => {
  c.res = c.json({ error: 'This address is switched off. Use /api/mcp/v1.', code: 'MCP_ADDRESS_RETIRED' }, 410);
  setMcpRetirementHeaders(c);
  return c.res;
});
