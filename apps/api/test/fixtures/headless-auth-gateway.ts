// Standalone historical gateway contract for comparison tests only.
// This fixture never supplies authority to MCP requests.
import { and, eq, isNotNull } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { agentEmployees } from '@deft/db/schema';
import { db } from '../../src/lib/db.js';
import { McpAuthError, type ResolvedGateway } from '../../src/lib/mcp-token.js';
import type { TrustLevel } from '../../src/lib/mcp-tools/types.js';
import { VerifiedBearerCache, verifiedBearerKey } from '../../src/lib/verified-bearer-cache.js';

const cache = new VerifiedBearerCache();
let comparisons = 0;
export function directComparisons() { return comparisons; }

const columns = {
  id: agentEmployees.id, org_id: agentEmployees.org_id, slug: agentEmployees.slug,
  mcp_token_hash: agentEmployees.mcp_token_hash, trust_level: agentEmployees.trust_level,
  disabled_tools: agentEmployees.disabled_tools, unhealthy: agentEmployees.unhealthy,
  unhealthy_reason: agentEmployees.unhealthy_reason,
};

export async function resolveGatewayToken(bearer: string): Promise<ResolvedGateway> {
  if (!bearer || bearer.length < 16) throw new McpAuthError(401, 'unauthorized', 'Missing or malformed bearer token');
  const key = verifiedBearerKey(bearer);
  const live = and(isNotNull(agentEmployees.mcp_token_hash), eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false));
  const read = (id: string, org?: string) => db.select(columns).from(agentEmployees).where(and(
    live, eq(agentEmployees.id, id), org === undefined ? undefined : eq(agentEmployees.org_id, org),
  )).limit(1);
  const cached = cache.candidate(key, 'agent_employee');
  let row = cached ? (await read(cached))[0] : undefined;
  if (!row || !cache.confirm(key, 'agent_employee', row.id, row.mcp_token_hash)) {
    cache.forget(key, 'agent_employee');
    row = undefined;
    const candidates = await db.select(columns).from(agentEmployees).where(live);
    for (const candidate of candidates) {
      if (!candidate.mcp_token_hash) continue;
      comparisons++;
      if (!await bcrypt.compare(bearer, candidate.mcp_token_hash)) continue;
      const [fresh] = await read(candidate.id, candidate.org_id);
      if (!fresh || fresh.mcp_token_hash !== candidate.mcp_token_hash) break;
      cache.remember(key, 'agent_employee', fresh.id, fresh.mcp_token_hash);
      row = fresh;
      break;
    }
  }
  if (!row) throw new McpAuthError(401, 'unauthorized', 'Invalid bearer token');
  return {
    org_id: row.org_id,
    gateway_employees: [{
      employee_id: row.id, slug: row.slug, trust_level: row.trust_level as TrustLevel,
      disabled_tools: row.disabled_tools ?? [], unhealthy: row.unhealthy, unhealthy_reason: row.unhealthy_reason,
    }],
  };
}
