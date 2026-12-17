import { authenticate } from './observe.mjs';
import { resolveMcpPrincipal as resolve } from '../../src/lib/mcp-token.ts';
export * from '../../src/lib/mcp-token.ts';

export function resolveMcpPrincipal(...args) {
  return authenticate(() => resolve(...args));
}
