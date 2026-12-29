import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { encrypt } from '../../src/lib/encryption.js';
import { sha256 } from '../../src/lib/oauth-mcp.js';
import { mcpResourceUrl } from '../../src/lib/public-url.js';
import { createWebSession } from '../../src/lib/web-sessions.js';
import { createAgentAccessWorkspace } from './agent-access-workspace.js';

type App = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
type Provider = 'anthropic' | 'openai' | 'openrouter' | 'ollama';

/** A throwaway workspace whose connected apps may ask Defty to write, with the ways an app calls in. */
export async function createWritingWorkspace(app: App, label: string) {
  const base = await createAgentAccessWorkspace(label);
  const { orgId, run } = base;

  const people: string[] = [];
  const person: typeof base.person = async (name, role) => { const id = await base.person(name, role); people.push(id); return id; };

  /** An app this person connected over OAuth, with these permissions. */
  async function connect(userId: string, scopes = ['read:workspace', 'ask:defty']) {
    const token = `deft_oat_${randomUUID()}`, grant = randomUUID(), client = `writing-${randomUUID()}`;
    const list = sql`ARRAY[${sql.join(scopes.map((scope) => sql`${scope}`), sql`, `)}]::text[]`;
    await run(sql`INSERT INTO oauth_grants (id, org_id, user_id, client_id, app_name, connector_profile, scopes) VALUES (${grant}, ${orgId}, ${userId}, ${client}, 'Letters', 'knowledge', ${list})`);
    await run(sql`INSERT INTO oauth_access_tokens (id, token_hash, grant_id, org_id, user_id, client_id, resource, scopes, expires_at)
      VALUES (${randomUUID()}, ${sha256(token)}, ${grant}, ${orgId}, ${userId}, ${client}, ${mcpResourceUrl()}, ${list}, now() + interval '1 hour')`);
    return { token, client };
  }

  /** What an app gets back from one tool, over either way in. */
  async function call(token: string, name: string, args: unknown = {}, way: 'jsonrpc' | 'legacy' = 'jsonrpc', init: RequestInit = {}): Promise<{ status: number; isError?: boolean; body: any; code?: string; structured?: any }> {
    const res = await app.request(way === 'jsonrpc' ? '/api/mcp/v1' : '/api/mcp/v1/tools/call', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(way === 'jsonrpc' ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } : { name, arguments: args }), ...init,
    });
    const said = await res.json() as any;
    const result = way === 'jsonrpc' ? said.result : said.content ? said : undefined;
    if (!result) return { status: res.status, body: said, code: said.error?.data?.code ?? said.error?.code };
    const text = result.content[0].text as string;
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* words */ }
    return { status: res.status, isError: Boolean(result.isError), body, code: body?.code, structured: result.structuredContent };
  }

  async function tools(token: string): Promise<string[]> {
    const res = await app.request('/api/mcp/v1', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    return ((await res.json()) as any).result.tools.map((tool: { name: string }) => tool.name);
  }

  /** What the settings of a workspace keep. A key is given plain and stored encrypted. */
  async function configure(config: { keys?: Partial<Record<Provider, string>>; reason?: { provider: Provider; model: string; baseUrl?: string; reasoning_effort?: string }; ollama_url?: string }) {
    const stored = {
      ...(config.keys ? { api_keys: Object.fromEntries(Object.entries(config.keys).map(([name, key]) => [name, encrypt(key)])) } : {}),
      ...(config.reason ? { ai_models: { reason: config.reason } } : {}), ...(config.ollama_url ? { ollama_url: config.ollama_url } : {}),
    };
    await run(sql`UPDATE orgs SET ai_config = ${JSON.stringify(stored)}::jsonb WHERE id = ${orgId}`);
  }

  const turn = (enabled: boolean) => run(sql`INSERT INTO workspace_connected_writing (org_id, enabled) VALUES (${orgId}, ${enabled}) ON CONFLICT (org_id) DO UPDATE SET enabled = ${enabled}`);
  const questions = async () => (await run(sql`SELECT *, extract(epoch FROM run_until - asked_at)::int AS runs_for FROM connected_writing_questions WHERE org_id = ${orgId} ORDER BY asked_at, id`)).rows as any[];
  const session = async (userId: string) => (await createWebSession({ id: userId, email: `${userId}@test.invalid`, org_id: orgId })).accessToken;

  async function drop() {
    // The questions and the switch go with the workspace.
    for (const table of ['oauth_access_tokens', 'oauth_authorization_codes', 'oauth_grants', 'oauth_audit_events', 'web_sessions']) await run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
    await base.drop();
  }

  return { ...base, person, people, connect, call, tools, configure, turn, questions, session, drop };
}

/** Waits until a statement with these words waits for a lock in the database. */
export async function untilItWaits(run: Awaited<ReturnType<typeof createAgentAccessWorkspace>>['run'], words: string) {
  for (;;) {
    const { rows } = await run(sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${`%${words}%`}`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
