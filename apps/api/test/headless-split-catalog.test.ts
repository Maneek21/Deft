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
    for (const tool of ['drive_upload_prepare', 'drive_upload_finalize']) {
      assert.equal(names.includes(tool), name !== 'employee' && scopes.some(scope => scope === 'write:workspace'), name + ' ' + tool);
    }
    for (const tool of ['renew_work_lease', 'cancel_work_lease', 'work_record_get', 'work_record_upsert',
      'request_external_decision', 'report_external_outcome']) {
      assert.equal(names.includes(tool), name === 'employee', name + ' ' + tool);
    }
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
    member: [99, 81619, '799d07a748673076ffec24bd2ff6fc8d6246d1c8b3568a0b931b645b1b7db522', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3094, '2c2c3b341d702ad6edd6c15b91bca1ef36bffabbdba88434b603a21f0dda9a43'],
    admin: [99, 81619, '799d07a748673076ffec24bd2ff6fc8d6246d1c8b3568a0b931b645b1b7db522', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3125, 'ffc2f028b05760c512c494cdc462dfaf52555934c9789915cfffa57a3a9d7f03'],
    guest: [59, 35964, '15350d0b98e524f787e8d1e69d6fd29c7b1b80c1bb48e51ed93bded1fcc91159', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 2116, 'fa3452770b24fced2a712fadeba207b3fc5ae6cca5aaf15bea80d19de0412a60'],
    tasks: [16, 12904, '228f103874b56afc46cc4503f548f390c5f1d118e82f1dce00f94f06e6ab164d', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    employee: [82, 79533, 'c78f087912f905f6fc8e5a38f3ae70e36ac9df9a52d9159f785c3b3efd96afbc', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    apps: [108, 90179, '7723ba8a5b003f44b1bd8274c8e521ad01c28369b2b42896ae0228bde1cc2f5f', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3357, '47ecce23fb8828d643b499cd9b6fcb51940f8f80e21eb46a4373d0dd9003cb57'],
    private: [34, 17896, '82b6b6f46f2511e16982144e544328f2cee5141d4aa4219f9e9aa67e39404838', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 1502, '89482ea41483180972b427d7bfd2f73531d003e13a703aae7ed53e7b715afff3'],
    legacy: [144384, '13d1b5cfd8371b477d07e449ba2df9f8733757ffe433355a12358d1bc2bc5175'],
  });
});
