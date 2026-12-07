// AI-assistants evidence, stage 0: the agent employee's side of the tool catalog, read from the code that serves it.
// Writes the tool names and each tool's approval tier to $AI_EVIDENCE_DIR/tool-catalog/agent.json. Calls nothing and
// changes nothing. A head this file cannot read is reported in the file, not as a failed run.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.env.AI_EVIDENCE_DIR;
if (!out) throw new Error('AI_EVIDENCE_DIR is required');
mkdirSync(join(out, 'tool-catalog'), { recursive: true });
const target = join(out, 'tool-catalog', 'agent.json');

try {
  const tools = await import('../../src/lib/mcp-tools/index.js');
  const approval = await import('../../src/lib/agent-approval.js');
  const schemas = tools.toolSchemas as Array<{ name: string; inputSchema?: unknown }>;
  const names = schemas.map((schema) => schema.name);
  const serialized = JSON.stringify(schemas);
  const tiers = approval.TOOL_APPROVAL_TIERS as Record<string, string>;
  const about = (pattern: RegExp) => Object.fromEntries(Object.entries(tiers).filter(([action]) => pattern.test(action)));
  writeFileSync(target, JSON.stringify({
    tools: names.length,
    characters: serialized.length,
    about_tokens: Math.round(serialized.length / 4),
    has: Object.fromEntries(['document_send', 'document_edit', 'document_comment', 'document_create', 'drive_list', 'sheet_read_range', 'sheet_write_cells',
      'module_record_create', 'module_record_bulk_create'].map((name) => [name, names.includes(name)])),
    sheet_or_file_tools: names.filter((name) => /sheet|file|attachment|upload|csv/.test(name)),
    // The tier each listed tool gets when nothing overrides it (auto: no approval; quick or full: by trust level).
    tier_by_tool: Object.fromEntries(names.map((name) => [name, approval.getApprovalTier(name)])),
    // The approval table's own entries for sheets, documents and apps (its keys are action names, not always tool names).
    tier_table_sheets: about(/sheet/),
    tier_table_documents: about(/document|drive/),
    tier_table_apps: about(/module/),
    names,
  }, null, 1));
  console.log(`Agent tool catalog saved: ${names.length} tools.`);
} catch (error) {
  writeFileSync(target, JSON.stringify({ could_not_read: error instanceof Error ? error.message.slice(0, 600) : String(error).slice(0, 600) }, null, 1));
  console.log('Agent tool catalog could not be read on this head; the reason is in tool-catalog/agent.json.');
}
process.exit(0);
