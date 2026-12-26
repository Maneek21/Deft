import assert from 'node:assert/strict';
import test from 'node:test';
import { HUMAN_TOOLS, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS, HUMAN_TOOL_SCOPES } from '../src/lib/mcp-tools/human.js';

test('every personal handler belongs to one domain and backs its legacy registration', async () => {
  const { domains } = await import('../src/lib/mcp-tools/human/registry.js');
  assert.deepEqual(Object.keys(domains), [
    'search', 'tasks', 'agents', 'chat', 'people', 'triage', 'calendar', 'knowledge',
    'docs', 'personal', 'apps', 'records', 'jobs', 'resources', 'files', 'admin', 'writing',
  ]);
  assert.ok(domains.people.some(tool => tool.name === 'space_list'));
  const tools = Object.values(domains).flat();
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(HUMAN_TOOLS).sort());
  for (const tool of tools) {
    assert.equal(typeof tool.handler, 'function', tool.name);
    assert.equal(tool.handler, HUMAN_TOOLS[tool.name]);
    assert.equal(HUMAN_READ_TOOLS.has(tool.name), tool.mode === 'read');
    assert.equal(HUMAN_WRITE_TOOLS.has(tool.name), tool.mode === 'write');
    assert.deepEqual(tool.scope, HUMAN_TOOL_SCOPES[tool.name]);
    if (tool.schema) assert.equal(tool.schema().name, tool.name);
  }
});
