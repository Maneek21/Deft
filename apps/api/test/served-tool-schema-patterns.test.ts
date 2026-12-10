/**
 * No served tool schema carries a regular expression a tool-calling client may refuse.
 *
 * OpenAI's function-schema check refuses the whole request (HTTP 400 invalid_function_parameters, even with
 * strict:false) when any tool's `pattern` holds a lookaround, and other clients differ in what they compile. One
 * such pattern in one tool stops every call over that tool list, not only calls to that tool. So:
 * - no pattern anywhere holds a lookaround, a backreference or a UTF-16 surrogate escape, and every pattern
 *   compiles with and without the Unicode flag (the App and module tools' plain id and slug patterns pass;
 *   GPT accepted them before the sheet schema's lookarounds arrived);
 * - the spreadsheet write tools serve no pattern at all: their bounds are minLength/maxLength and the parser.
 *
 * The lists walked are every catalog Deft serves: an employee's MCP list (toolSchemas; a token's list is a
 * filtered subset), a person's MCP list at every grant (owner, member and guest are all served
 * buildHumanToolSchemas(toolSchemas) filtered by scope; a full grant, the read-only grant and the default read
 * grant are each walked), and Defty's own tools (AGENT_TOOLS and CALENDAR_READ_TOOLS).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_TOOLS, CALENDAR_READ_TOOLS } from '../src/lib/agent-tools.js';
import { buildHumanToolSchemas, humanToolHasRequiredScope } from '../src/lib/mcp-tools/human.js';
import { toolSchemas } from '../src/lib/mcp-tools/index.js';
import { REMOTE_MCP_DEFAULT_READ_SCOPES, REMOTE_MCP_READ_SCOPES, REMOTE_MCP_WRITE_SCOPES } from '../src/lib/oauth-mcp.js';

type Json = Record<string, unknown>;

/** Lookarounds, a backreference (numbered or named), or a surrogate escape (\uD800 to \uDFFF). */
const UNSAFE = /\(\?<?[=!]|\\[1-9]|\\k<|\\u[dD][89a-fA-F][0-9a-fA-F]{2}/;

type Found = { list: string; tool: string; path: string; pattern: string };

/** Every `pattern` keyword in a schema. A field named "pattern" under `properties` is a field, not the keyword. */
function patternsIn(schema: unknown, list: string, tool: string): Found[] {
  const found: Found[] = [];
  const visit = (node: unknown, path: string) => {
    if (Array.isArray(node)) { node.forEach((item, i) => visit(item, `${path}[${i}]`)); return; }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Json)) {
      if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [field, child] of Object.entries(value as Json)) visit(child, path ? `${path}.${field}` : field);
      } else if (key === 'patternProperties' && value && typeof value === 'object') {
        for (const [regex, child] of Object.entries(value as Json)) {
          found.push({ list, tool, path: `${path}{patternProperties}`, pattern: regex });
          visit(child, `${path}{${regex}}`);
        }
      } else if (key === 'pattern' && typeof value === 'string') {
        found.push({ list, tool, path, pattern: value });
      } else {
        visit(value, path);
      }
    }
  };
  visit(schema, '');
  return found;
}

const allScopes = [...REMOTE_MCP_READ_SCOPES, ...REMOTE_MCP_WRITE_SCOPES];
const humanList = (scopes: readonly string[]) => buildHumanToolSchemas(toolSchemas as unknown as Json[])
  .filter((schema) => humanToolHasRequiredScope(scopes, String(schema.name ?? '')));

const LISTS: Array<{ list: string; tools: Array<{ name: string; schema: unknown }> }> = [
  { list: 'MCP employee', tools: toolSchemas.map((tool) => ({ name: tool.name, schema: tool.inputSchema })) },
  { list: 'MCP person, full grant (owner, member, guest)', tools: humanList(allScopes).map((tool) => ({ name: String(tool.name), schema: tool.inputSchema })) },
  { list: 'MCP person, read-only grant', tools: humanList(REMOTE_MCP_READ_SCOPES).map((tool) => ({ name: String(tool.name), schema: tool.inputSchema })) },
  { list: 'MCP person, default read grant', tools: humanList(REMOTE_MCP_DEFAULT_READ_SCOPES).map((tool) => ({ name: String(tool.name), schema: tool.inputSchema })) },
  { list: 'Defty', tools: [...AGENT_TOOLS, ...CALENDAR_READ_TOOLS].map((tool) => ({ name: tool.name, schema: tool.input_schema })) },
];

test('every served tool list is walked, and the sheet write tool is in the MCP lists', () => {
  for (const { list, tools } of LISTS) assert.ok(tools.length > 0, `${list}: has tools`);
  for (const { list, tools } of LISTS.slice(0, 2)) {
    assert.ok(tools.some((tool) => tool.name === 'sheet_write_cells'), `${list}: serves sheet_write_cells`);
  }
  assert.ok(LISTS[4]!.tools.some((tool) => tool.name === 'write_sheet_cells'), 'Defty has write_sheet_cells');
});

test('the spreadsheet write tools serve no pattern, and every served pattern compiles in both modes', () => {
  let patterns = 0;
  const broken: string[] = [];
  for (const { list, tools } of LISTS) {
    for (const { name, schema } of tools) {
      const found = patternsIn(schema, list, name);
      if (name === 'sheet_write_cells' || name === 'write_sheet_cells') {
        assert.deepEqual(found.map((entry) => entry.path), [], `${list} / ${name}: no pattern`);
      }
      for (const entry of found) {
        patterns += 1;
        for (const flags of ['', 'u']) {
          try { new RegExp(entry.pattern, flags); } catch { broken.push(`${list} / ${name} / ${entry.path} (flags "${flags}")`); }
        }
      }
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(patterns > 0, 'the walk finds the patterns other tools serve');
});

test('no served pattern holds a lookaround, a backreference or a surrogate escape', () => {
  const unsafe: string[] = [];
  for (const { list, tools } of LISTS) {
    for (const { name, schema } of tools) {
      for (const found of patternsIn(schema, list, name)) if (UNSAFE.test(found.pattern)) unsafe.push(`${list} / ${name} / ${found.path}`);
    }
  }
  assert.deepEqual(unsafe, []);
  // The check itself catches what the 9a9a2fd17 schema served.
  for (const bad of ['(?![\\uDC00-\\uDFFF])', '(?=x)', '(?<=x)', '(?<!x)', '(a)\\1', '(?<n>a)\\k<n>', '[\\uD800-\\uDBFF]']) {
    assert.ok(UNSAFE.test(bad), `caught: ${bad}`);
  }
  assert.ok(!UNSAFE.test('^[a-f0-9]{64}$'), 'a plain class is fine');
});
