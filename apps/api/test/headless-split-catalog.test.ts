import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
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
async function catalogRoutes(t: TestContext) {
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
  return mcpServerV1Routes;
}

test('each setup choice exposes its promised tools through the suggested URL', async t => {
  const routes = await catalogRoutes(t);
  // Evaluate the guide's actual choices and URL selection without loading React or a browser.
  const page = readFileSync(new URL('../../web/src/app/(app)/settings/mcp-access/page.tsx', import.meta.url), 'utf8');
  const between = (start: string, end: string) => page.slice(page.indexOf(start), page.indexOf(end, page.indexOf(start)));
  const source = [
    between('const READ_SCOPES', 'type ClientId'),
    between('const PRESETS:', 'const CONTEXT_PACKET_CARDS'),
    'PRESETS.map(({ id: accessPreset, scopes: customScopes }) => {',
    between('const selectedScopes =', 'const load ='),
    between('const endpointForConfig =', 'const tokenForConfig ='),
    'return { id: accessPreset, scopes: selectedScopes, url: setupEndpointForConfig }; })',
  ].join('\n');
  const choices: { id: string; scopes: string[]; url: string }[] = runInNewContext(
    ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    { diagnostics: null, endpoint: 'https://example.test/api/mcp/v1', useMemo: (fn: () => unknown) => fn() },
  );
  const reads = ['document_get', 'memory_recall', 'wiki_search', 'task_get', 'messages_recent',
    'calendar_list', 'module_record_get', 'module_record_query'];
  const tasks = ['task_create', 'task_update', 'task_bulk_update', 'comment_on_task'];
  const records = ['module_record_create', 'module_record_update', 'module_record_bulk_create'];
  const collaborate = [...reads, ...tasks, ...records, 'send_message', 'wiki_upsert', 'memory_write'];
  const promised: Record<string, string[]> = {
    read: reads,
    work: collaborate,
    apps: ['task_get', ...tasks, ...records, 'module_record_get', 'module_record_archive',
      'capability_list', 'app_binding_invoke', 'app_run_get'],
    operate: [...collaborate, 'document_create', 'document_edit', 'note_archive', 'calendar_event_create',
      'calendar_event_update', 'calendar_event_cancel', 'inbox_mark_read', 'approval_approve', 'approval_reject',
      'project_create', 'project_update', 'agent_employee_update_state'],
    custom: reads,
  };
  assert.deepEqual(Array.from(choices, choice => choice.id).sort(), Object.keys(promised).sort());
  const missing: string[] = [];
  for (const { id, scopes, url } of choices) {
    Object.assign(globalThis, { catalogPrincipal: { org_id: 'org', user_id: 'user', role: 'admin', kind: 'oauth', scopes } });
    const response = await routes.request('/' + new URL(url).search, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const { result } = await response.json() as { result: { tools: { name: string }[] } };
    const names = new Set(result.tools.map(tool => tool.name));
    for (const tool of promised[id]!) if (!names.has(tool)) missing.push(id + ': ' + tool);
    if (id === 'read' || id === 'custom') assert.equal(names.has('wiki_upsert'), false);
  }
  assert.deepEqual(missing, []);
});

test('personal and employee catalogs retain their wire order and capabilities', async t => {
  const mcpServerV1Routes = await catalogRoutes(t);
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
    member: [99, 81779, '9be750cd9ef72ca8cd26a76c5e172058a26f53cc7ea2448e9ba62a8882685361', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3094, '2c2c3b341d702ad6edd6c15b91bca1ef36bffabbdba88434b603a21f0dda9a43'],
    admin: [99, 81779, '9be750cd9ef72ca8cd26a76c5e172058a26f53cc7ea2448e9ba62a8882685361', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3125, 'ffc2f028b05760c512c494cdc462dfaf52555934c9789915cfffa57a3a9d7f03'],
    guest: [59, 35964, '15350d0b98e524f787e8d1e69d6fd29c7b1b80c1bb48e51ed93bded1fcc91159', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 2116, 'fa3452770b24fced2a712fadeba207b3fc5ae6cca5aaf15bea80d19de0412a60'],
    tasks: [16, 12904, '228f103874b56afc46cc4503f548f390c5f1d118e82f1dce00f94f06e6ab164d', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    employee: [82, 79533, 'c78f087912f905f6fc8e5a38f3ae70e36ac9df9a52d9159f785c3b3efd96afbc', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    apps: [108, 90339, 'e909f3c3daa2d43306f639a7a0c0a9a984f2877566c76141fa9a9aaf4257246b', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3357, '47ecce23fb8828d643b499cd9b6fcb51940f8f80e21eb46a4373d0dd9003cb57'],
    private: [34, 17896, '82b6b6f46f2511e16982144e544328f2cee5141d4aa4219f9e9aa67e39404838', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 1502, '89482ea41483180972b427d7bfd2f73531d003e13a703aae7ed53e7b715afff3'],
    legacy: [144544, '71dff394dc5f55b4ac59a5adba533a1ab2770b05e382f4e18c86c3dd96803f21'],
  });
});
