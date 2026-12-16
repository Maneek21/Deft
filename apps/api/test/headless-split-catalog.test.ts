import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { REMOTE_MCP_READ_SCOPES, REMOTE_MCP_WRITE_SCOPES, REMOTE_MCP_SCOPES } from '../src/lib/oauth-mcp.js';

const broad = [...REMOTE_MCP_READ_SCOPES, ...REMOTE_MCP_WRITE_SCOPES];
const profiles = {
  member: broad,
  admin: broad,
  guest: [...REMOTE_MCP_READ_SCOPES],
  tasks: ['read:tasks', 'write:tasks'],
  employee: [...REMOTE_MCP_SCOPES],
  apps: [...REMOTE_MCP_SCOPES],
  private: ['read:workspace', 'read:app-private-resources'],
};
function fingerprint(text: string) {
  return [Buffer.byteLength(text), createHash('sha256').update(text).digest('hex')];
}

// Keep the HTTP handler, schema transforms, sorting and serialization real.
// Supply only fixture identities, private availability and in-memory event sinks.
test('personal and employee catalogs retain their wire order and capabilities', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const route = context.parentURL?.endsWith('/routes/mcp-server-v1.ts');
      const privateTools = context.parentURL?.endsWith('/lib/app-private-mcp-dispatch.ts');
      let fixture = '';
      if (route && specifier === '../lib/mcp-token.js') {
        fixture = 'export const resolveMcpPrincipal = async () => globalThis.catalogPrincipal;';
      } else if (route && specifier === '../lib/oauth-mcp.js') {
        fixture = 'export const auditOAuth = async () => {};';
      } else if (route && specifier === '../lib/db.js') {
        fixture = 'export const db = { insert: () => ({values: async () => {}}), execute: async () => {} };';
      } else if (privateTools && specifier === './mcp-token.js') {
        fixture = 'export const firstClassMcpAuthentication = principal => principal;';
      } else if (privateTools && specifier === './app-private-mcp-authority.js') {
        fixture = 'export const privateMcpEnabled = () => true;';
      }
      if (!fixture) return nextResolve(specifier, context);
      const real = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href;
      const source = 'export * from ' + JSON.stringify(real) + ';' + fixture;
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, 'catalogPrincipal'); });
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const human = await import('../src/lib/mcp-tools/human.js');
  const { toolSchemas } = await import('../src/lib/mcp-tools/index.js');
  const employee = JSON.stringify(toolSchemas);
  const snapshot: Record<string, unknown> = {};
  for (const [name, scopes] of Object.entries(profiles)) {
    const principal = {
      org_id: 'org', user_id: 'user', token_id: 'fixture', scopes,
      role: name === 'admin' || name === 'guest' ? name : 'member',
      kind: name === 'employee' ? 'agent' : 'oauth',
      gateway_employees: [{ employee_id: 'employee', disabled_tools: [] }],
    };
    Object.assign(globalThis, { catalogPrincipal: principal });
    async function rpc(method: string, params = {}) {
      const start = performance.now();
      const response = await mcpServerV1Routes.request('/', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await response.text();
      const elapsed = performance.now() - start;
      assert.equal(response.status, 200, name + ' ' + method);
      assert.ok(JSON.parse(text).result);
      t.diagnostic(JSON.stringify({ name, method, bytes: Buffer.byteLength(text), ms: elapsed }));
      return text;
    }
    const list = await rpc('tools/list');
    const names = JSON.parse(list).result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, [...names].sort());
    assert.equal(names.includes('app_private_resource_read'), name === 'private');
    const capabilities = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    const workspace = names.includes('workspace_capabilities') && name !== 'employee'
      ? await rpc('tools/call', { name: 'workspace_capabilities', arguments: {} }) : null;
    snapshot[name] = [names.length, ...fingerprint(list), ...fingerprint(JSON.stringify(JSON.parse(capabilities).result.capabilities)),
      ...(workspace ? fingerprint(workspace) : [])];
  }
  assert.equal(JSON.stringify(toolSchemas), employee);
  const { HUMAN_TOOLS: tools, HUMAN_TOOL_SCOPES, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS } = human;
  assert.equal(tools.wiki_search, tools.memory_recall);
  assert.deepEqual(Object.keys(tools).filter(name => name.startsWith('agent_employee_')),
    ['agent_employee_list', 'agent_employee_get', 'agent_employee_update_state']);
  const ctx = { org_id: 'org', user_id: 'user', role: 'member' as const, scopes: [] };
  const responses = [];
  for (const name of ['task_get', 'note_get', 'native_mentions_search', 'calendar_list', 'space_list', 'workspace_capabilities']) {
    const result = await tools[name]!({}, ctx);
    assert.equal(result.isError, true);
    responses.push(result);
  }
  snapshot.legacy = fingerprint(JSON.stringify([Object.keys(human).sort(), Object.keys(tools), HUMAN_TOOL_SCOPES,
    [...HUMAN_READ_TOOLS], [...HUMAN_WRITE_TOOLS], responses, human.buildHumanToolSchemas([]), employee]));
  // Count, list bytes/hash, initialize capabilities bytes/hash, then workspace result bytes/hash when listed.
  assert.deepEqual(snapshot, {
    member: [97, 79184, '9e07dbfd6e7143e76e96961e0c6169a073a9ff9d167a85ddd2e356adf63a5a62', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3023, 'e6525afbc30ca215ae77f68dd498a36fd8b8a4f22cd680d4d974d8744ad1f17e'],
    admin: [97, 79184, '9e07dbfd6e7143e76e96961e0c6169a073a9ff9d167a85ddd2e356adf63a5a62', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3054, '2f2ad00fb1a2578bbb3137112d8ac761ab310561893b7f79a5edac17cc209208'],
    guest: [59, 35964, '15350d0b98e524f787e8d1e69d6fd29c7b1b80c1bb48e51ed93bded1fcc91159', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 2116, 'fa3452770b24fced2a712fadeba207b3fc5ae6cca5aaf15bea80d19de0412a60'],
    tasks: [16, 12904, '228f103874b56afc46cc4503f548f390c5f1d118e82f1dce00f94f06e6ab164d', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    employee: [76, 71924, '13ad9d046729a4ab79fa0a293b7df04c9d8e092eab9a2091b2228feab42fa9e7', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    apps: [106, 87744, '446c8879c2102ff458d40ae91b521e9a57eee66ffba124222b2f64709dd85444', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3286, '12a4ebce47959eadbc9d37924ea5951263968eeb54d9e6cd5da4a4d2ac8b8df3'],
    private: [34, 17896, '82b6b6f46f2511e16982144e544328f2cee5141d4aa4219f9e9aa67e39404838', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 1502, '89482ea41483180972b427d7bfd2f73531d003e13a703aae7ed53e7b715afff3'],
    legacy: [132185, 'b040bddb6e23bc10f4b39ee22eca14f96fe3e49b31519c9837e1f1353df3535a'],
  });
});
